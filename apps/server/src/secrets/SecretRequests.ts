// Answers stay in the secret store behind one-use refs; orchestration records only request status.
// Consuming tools keep values out of transcripts, projections, clients and model context.
// A `file` request instead moves its value to an owner-only file for the agent's own shell.
// A secret the user pasted in chat goes straight to such a file, with no card.
import {
  CommandId,
  MessageId,
  type NodeId,
  type OrchestrationV2TurnItem,
  type ProjectId,
  type RunId,
  SECRET_REQUEST_UNSAVED_NOTE,
  SecretRef,
  SecretRequestError,
  type SecretReference,
  type SecretRequestAnswerInput,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

const SECRET_REF_PREFIX = "secret-ref:";
const storeName = (ref: SecretRef) => `secret-request-${ref.slice(SECRET_REF_PREFIX.length)}`;
const REF_PATTERN = /^secret-ref:[0-9a-f]{32}$/;
const SECRET_REF_TTL_MS = 24 * 60 * 60 * 1000;
const STORE_NAME_PATTERN = /^(secret-request-[0-9a-f]{32})\.bin$/;
const FILE_NAME_PATTERN = /^[0-9a-f]{32}(\.partial)?$/;

const StoredSecret = Schema.fromJsonString(
  Schema.Struct({ projectId: Schema.String, value: Schema.String, savedAt: Schema.Number }),
);
const encodeStored = Schema.encodeEffect(StoredSecret);
const decodeStored = Schema.decodeUnknownOption(StoredSecret);

type SecretRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "secret_request" }>;
/** `undefined` names the value of a request without fields. */
type FieldName = string | undefined;
const fieldNames = (item: SecretRequestItem): ReadonlyArray<FieldName> =>
  item.fields?.map((field) => field.name) ?? [undefined];

/**
 * The answer's value per answered field, or undefined unless it answers every required field,
 * no unknown ones, and at least one.
 */
function answerValues(
  item: SecretRequestItem,
  answer: Exclude<SecretRequestAnswerInput["answer"], { readonly type: "decline" }>,
): ReadonlyArray<readonly [FieldName, string]> | undefined {
  if (item.fields === undefined)
    return "secret" in answer ? [[undefined, answer.secret]] : undefined;
  if (!("values" in answer)) return undefined;
  const { values } = answer;
  const entries: Array<readonly [string, string]> = [];
  for (const field of item.fields) {
    const value = Object.hasOwn(values, field.name) ? values[field.name] : undefined;
    if (value !== undefined) entries.push([field.name, value]);
    else if (field.optional !== true) return undefined;
  }
  return entries.length > 0 && entries.length === Object.keys(values).length ? entries : undefined;
}

export interface DetachedSecretRequestInput {
  readonly threadId: ThreadId;
  readonly turnItemId: TurnItemId;
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly label: string;
  readonly reason: string;
  readonly url?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly delivery?: "file" | undefined;
  readonly fields?: SecretRequestItem["fields"];
  readonly expiresAt: number;
}

export type DetachSecretRequestResult =
  | { readonly kind: "detached" }
  | { readonly kind: "answered"; readonly status: "saved" | "declined" }
  | { readonly kind: "cancelled_in_run" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "timed_out" };

export class SecretRequests extends Context.Service<
  SecretRequests,
  {
    readonly answer: (input: SecretRequestAnswerInput) => Effect.Effect<void, SecretRequestError>;
    /**
     * Keeps a pending secret card alive after a client's short MCP tool-call wait slice ends:
     * answers submitted before `expiresAt` wake the thread with only the ref or file path.
     */
    readonly detach: (
      input: DetachedSecretRequestInput,
    ) => Effect.Effect<DetachSecretRequestResult, SecretRequestError>;
    /** Cancels a detached card's timer when a retried call resumes waiting on the same card. */
    readonly reattach: (input: {
      readonly turnItemId: TurnItemId;
    }) => Effect.Effect<Option.Option<number>>;
    readonly savedRef: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: string;
    }) => Effect.Effect<Option.Option<SecretRef>>;
    readonly consume: (input: {
      readonly ref: SecretRef;
      readonly projectId: ProjectId;
    }) => Effect.Effect<string, SecretRequestError>;
    /** Moves a saved `file` request's values to owner-only files, one per field. */
    readonly saveToFile: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: string;
    }) => Effect.Effect<
      { readonly file: string } | { readonly files: { readonly [name: string]: string } },
      SecretRequestError
    >;
    /** Writes a secret the user pasted in chat, or one read through `reference`, to an owner-only file and returns its path. */
    readonly savePasted: (
      input: {
        readonly threadId: ThreadId;
        /** The provider session's namespace, so two sessions' keys never share a file. */
        readonly requestNamespace: string;
        readonly requestKey: string;
      } & ({ readonly value: string } | { readonly reference: SecretReference }),
    ) => Effect.Effect<string, SecretRequestError>;
  }
>()("t3/secrets/SecretRequests") {}

const make = Effect.gen(function* () {
  const serviceScope = yield* Effect.scope;
  const store = yield* ServerSecretStore.ServerSecretStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const resolver = yield* SecretResolver.SecretResolver;
  // Beside the store's own files so the same owner-only directory and cleanup rules apply.
  const filesDir = store.directory === undefined ? undefined : path.join(store.directory, "files");

  interface DetachedCardEntry extends DetachedSecretRequestInput {
    readonly token: number;
    readonly expirationFiber: Fiber.Fiber<void>;
  }
  const detachedCards = new Map<TurnItemId, DetachedCardEntry>();
  let nextDetachToken = 0;

  const clearDetached = (turnItemId: TurnItemId) => {
    const existing = detachedCards.get(turnItemId);
    if (existing === undefined) return Effect.void;
    detachedCards.delete(turnItemId);
    return Fiber.interrupt(existing.expirationFiber);
  };

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const remaining = Array.from(detachedCards.values());
      detachedCards.clear();
      yield* Effect.forEach(remaining, (entry) => closeDetachedCard(entry), {
        concurrency: 4,
        discard: true,
      }).pipe(Effect.timeoutOption("5 seconds"), Effect.ignore);
    }),
  );

  const mac = yield* Mac.Mac;
  // Keyed by the salt's hex text, as refs saved by earlier versions were.
  const refKey = yield* Mac.key(
    Mac.hmacSha256,
    new TextEncoder().encode(
      Hex.encode(yield* store.getOrCreateRandom("secret-request-salt", 32).pipe(Effect.orDie)),
    ),
  ).pipe(Effect.orDie);
  const refFor = (threadId: ThreadId, turnItemId: string, field?: string) =>
    mac
      .sign(
        refKey,
        new TextEncoder().encode(
          field === undefined
            ? `${threadId}\u0000${turnItemId}`
            : `${threadId}\u0000${turnItemId}\u0000${field}`,
        ),
      )
      .pipe(
        Effect.orDie,
        Effect.map((tag) => SecretRef.make(`${SECRET_REF_PREFIX}${Hex.encode(tag).slice(0, 32)}`)),
      );
  const removeAnswered = (threadId: ThreadId, item: SecretRequestItem) =>
    Effect.forEach(fieldNames(item), (field) =>
      refFor(threadId, item.id, field).pipe(Effect.flatMap((ref) => removeLogged(storeName(ref)))),
    );

  const readReference = Effect.fn("SecretRequests.readReference")(function* (
    reference: SecretReference,
  ) {
    // The resolver keeps failed reads for the server's life; a retry after unlocking must re-read.
    yield* resolver.invalidate([reference]);
    const [value] = yield* resolver.read([reference]);
    if (value === undefined || value.trim() === "") {
      return yield* new SecretRequestError({
        reason: "reference_unreadable",
        provider: yield* resolver.label(reference.provider),
      });
    }
    return value;
  });

  // One answer at a time: fields are stored one by one, so two racing answers could otherwise
  // each keep some of their values on one card.
  const answerLock = yield* Semaphore.make(1);

  const closeDetachedCard = (entry: DetachedSecretRequestInput) =>
    threadManagement
      .dispatch({
        type: "secret_request.record",
        commandId: CommandId.make(`secret-request:${entry.turnItemId}:expired`),
        threadId: entry.threadId,
        runId: entry.runId,
        nodeId: entry.nodeId,
        turnItemId: entry.turnItemId,
        label: entry.label,
        reason: entry.reason,
        ...(entry.url === undefined ? {} : { url: entry.url }),
        ...(entry.placeholder === undefined ? {} : { placeholder: entry.placeholder }),
        ...(entry.delivery === undefined ? {} : { delivery: entry.delivery }),
        ...(entry.fields === undefined ? {} : { fields: entry.fields }),
        secretStatus: "cancelled",
      })
      .pipe(
        Effect.asVoid,
        Effect.catch((error) =>
          Effect.logWarning("Could not close an expired detached secret request card", {
            errorTag: error._tag,
          }),
        ),
      );

  const expireDetached = Effect.fn("SecretRequests.expireDetached")(function* (
    turnItemId: TurnItemId,
    token: number,
  ) {
    const entry = detachedCards.get(turnItemId);
    if (entry === undefined || entry.token !== token) return;
    detachedCards.delete(turnItemId);
    yield* closeDetachedCard(entry);
  }, answerLock.withPermits(1));

  const detach: SecretRequests["Service"]["detach"] = Effect.fn("SecretRequests.detach")(function* (
    input,
  ) {
    const records = yield* threadManagement
      .getThreadRecords(input.threadId, ["runs", "turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })));
    const item = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
    const run = records.runs.find((candidate) => candidate.id === input.runId);
    if (item?.type === "secret_request" && item.secretStatus !== "pending") {
      yield* clearDetached(input.turnItemId);
      if (item.secretStatus !== "cancelled") {
        return { kind: "answered" as const, status: item.secretStatus };
      }
      return run !== undefined &&
        !ThreadManagementService.isTerminalRunStatus(run.status) &&
        run.rootNodeId === input.nodeId
        ? { kind: "cancelled_in_run" as const }
        : { kind: "cancelled" as const };
    }
    if (
      run === undefined ||
      ThreadManagementService.isTerminalRunStatus(run.status) ||
      run.rootNodeId !== input.nodeId
    ) {
      yield* clearDetached(input.turnItemId);
      return { kind: "cancelled" as const };
    }
    const remainingMs = input.expiresAt - (yield* Clock.currentTimeMillis);
    if (remainingMs <= 0) {
      yield* clearDetached(input.turnItemId);
      return { kind: "timed_out" as const };
    }
    yield* clearDetached(input.turnItemId);
    const token = ++nextDetachToken;
    const expirationFiber = yield* Effect.sleep(Duration.millis(remainingMs)).pipe(
      Effect.andThen(expireDetached(input.turnItemId, token)),
      Effect.forkIn(serviceScope),
    );
    detachedCards.set(input.turnItemId, { ...input, token, expirationFiber });
    return { kind: "detached" as const };
  }, answerLock.withPermits(1));

  const reattach: SecretRequests["Service"]["reattach"] = Effect.fn("SecretRequests.reattach")(
    function* (input) {
      const existing = detachedCards.get(input.turnItemId);
      if (existing === undefined) return Option.none<number>();
      detachedCards.delete(input.turnItemId);
      yield* Fiber.interrupt(existing.expirationFiber);
      return Option.some(existing.expiresAt);
    },
    answerLock.withPermits(1),
  );

  const deliverDetachedWake = Effect.fn("SecretRequests.deliverDetachedWake")(function* (input: {
    readonly threadId: ThreadId;
    readonly item: SecretRequestItem & { readonly runId: RunId };
    readonly secretStatus: "saved" | "declined";
  }) {
    const { threadId, item, secretStatus } = input;
    const writtenFiles: Array<string> = [];
    const cleanup =
      secretStatus !== "saved"
        ? Effect.void
        : removeAnswered(threadId, item).pipe(
            Effect.andThen(
              Effect.forEach(
                writtenFiles,
                (file) => fileSystem.remove(file, { force: true }).pipe(Effect.ignore),
                { discard: true },
              ),
            ),
          );
    let wakeText: string;
    if (secretStatus !== "saved") {
      wakeText = `The user declined the secret request "${item.label}". ${SECRET_REQUEST_UNSAVED_NOTE.declined}`;
    } else if (item.delivery === "file") {
      const saved = yield* saveToFile({ threadId, turnItemId: item.id }).pipe(
        Effect.onError(() => cleanup),
      );
      if ("file" in saved) {
        writtenFiles.push(saved.file);
        wakeText = `The user saved the secret for "${item.label}" in owner-only file \`${saved.file}\`. Read it inside commands and never print it (deleted after 24 hours).`;
      } else {
        writtenFiles.push(...Object.values(saved.files));
        const entries = Object.entries(saved.files)
          .map(([name, file]) => `${name}=\`${file}\``)
          .join(", ");
        wakeText = `The user saved the secrets for "${item.label}" in owner-only files: ${entries}. Read them inside commands and never print them (deleted after 24 hours).`;
      }
    } else {
      const ref = yield* savedRef({ threadId, turnItemId: item.id });
      if (Option.isNone(ref)) {
        yield* cleanup;
        return yield* new SecretRequestError({ reason: "record_failed" });
      }
      wakeText = `The user saved the secret for "${item.label}". Use one-use secretRef \`${ref.value}\` with the tool that accepts it (never ask for or print the secret).`;
    }
    yield* threadManagement
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`secret-request:${item.id}:wake:${secretStatus}`),
        threadId,
        messageId: MessageId.make(`message:secret-request:${item.id}`),
        text: wakeText,
        notification: {
          source: { kind: "background_task" },
          outcome: secretStatus === "saved" ? "completed" : "cancelled",
          summary:
            secretStatus === "saved"
              ? `Saved secret for ${item.label}`
              : `Declined secret for ${item.label}`,
          sourceRunId: item.runId,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.mapError((cause) => new SecretRequestError({ reason: "record_failed", cause })),
        Effect.onError(() => cleanup),
      );
  });

  const answer: SecretRequests["Service"]["answer"] = Effect.fn("SecretRequests.answer")(function* (
    input,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.thread_id": input.threadId,
      "secret_request.answer": input.answer.type,
    });
    const records = yield* threadManagement
      .getThreadRecords(input.threadId, ["runs", "turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })));
    const item = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
    if (item?.type !== "secret_request" || item.runId === null || item.nodeId === null) {
      return yield* new SecretRequestError({ reason: "not_found" });
    }
    const detached = detachedCards.get(item.id);
    if (item.secretStatus !== "pending") {
      yield* clearDetached(item.id);
      return yield* new SecretRequestError({ reason: "already_answered" });
    }
    const run = records.runs.find((candidate) => candidate.id === item.runId);
    if (detached !== undefined) {
      const now = yield* Clock.currentTimeMillis;
      if (
        records.thread.archivedAt !== null ||
        records.thread.deletedAt !== null ||
        now > detached.expiresAt
      ) {
        yield* clearDetached(item.id);
        yield* closeDetachedCard(detached);
        return yield* new SecretRequestError({ reason: "agent_stopped" });
      }
      if (item.delivery === "file" && input.answer.type !== "decline" && filesDir === undefined) {
        return yield* new SecretRequestError({ reason: "store_failed" });
      }
    } else if (run === undefined || ThreadManagementService.isTerminalRunStatus(run.status)) {
      return yield* new SecretRequestError({ reason: "agent_stopped" });
    }
    // Overwrite before recording under answerLock so retries replace stale values from failed attempts.
    const values =
      input.answer.type === "decline"
        ? undefined
        : input.answer.type === "reference" && item.fields === undefined
          ? [[undefined, yield* readReference(input.answer.reference)] as const]
          : (answerValues(item, input.answer) ??
            (yield* new SecretRequestError({ reason: "fields_mismatch" })));
    const removeField = (field: FieldName) =>
      refFor(input.threadId, item.id, field).pipe(
        Effect.flatMap((ref) => store.remove(storeName(ref))),
        Effect.mapError(
          (error) => new SecretRequestError({ reason: "store_failed", cause: error }),
        ),
      );
    if (values === undefined) {
      yield* Effect.forEach(fieldNames(item), removeField);
    } else {
      const savedAt = yield* Clock.currentTimeMillis;
      const answeredFields = new Set(values.map(([field]) => field));
      const omittedFields = fieldNames(item).filter((field) => !answeredFields.has(field));
      // Cleared when interrupted too, or a retry would keep these values beside its own.
      yield* Effect.gen(function* () {
        yield* Effect.forEach(values, ([field, value]) =>
          Effect.gen(function* () {
            const encoded = yield* encodeStored({
              projectId: records.thread.projectId,
              value,
              savedAt,
            }).pipe(Effect.orDie);
            yield* store
              .set(
                storeName(yield* refFor(input.threadId, item.id, field)),
                new TextEncoder().encode(encoded),
              )
              .pipe(
                Effect.mapError(
                  (error) => new SecretRequestError({ reason: "store_failed", cause: error }),
                ),
              );
          }),
        );
        yield* Effect.forEach(omittedFields, removeField);
      }).pipe(Effect.onError(() => removeAnswered(input.threadId, item)));
    }
    const secretStatus = values === undefined ? "declined" : "saved";
    yield* threadManagement
      .dispatch({
        type: "secret_request.record",
        commandId: CommandId.make(`secret-request:${item.id}:${secretStatus}`),
        threadId: input.threadId,
        runId: item.runId,
        nodeId: item.nodeId,
        turnItemId: item.id,
        label: item.label,
        reason: item.reason,
        ...(item.url === undefined ? {} : { url: item.url }),
        ...(item.placeholder === undefined ? {} : { placeholder: item.placeholder }),
        ...(item.delivery === undefined ? {} : { delivery: item.delivery }),
        ...(item.fields === undefined ? {} : { fields: item.fields }),
        secretStatus,
      })
      .pipe(
        Effect.mapError((cause) => new SecretRequestError({ reason: "record_failed", cause })),
        // Clear failed saves so the pending card can be answered again.
        Effect.tapError(() =>
          values !== undefined ? removeAnswered(input.threadId, item) : Effect.void,
        ),
      );
    if (values === undefined && detached === undefined) return;
    // The wait may have closed the card; delete unrecorded answers because no one receives their refs.
    const recorded = yield* threadManagement
      .getThreadRecords(input.threadId, ["turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "record_failed", cause })));
    const card = recorded.turnItems.find((candidate) => candidate.id === item.id);
    if (values !== undefined && card?.type === "secret_request" && card.secretStatus !== "saved") {
      yield* removeAnswered(input.threadId, item);
      yield* clearDetached(item.id);
      return yield* new SecretRequestError({ reason: "agent_stopped" });
    }
    if (detached === undefined) return;
    yield* clearDetached(item.id);
    if (
      values === undefined &&
      card?.type === "secret_request" &&
      card.secretStatus !== "declined"
    ) {
      return;
    }
    yield* deliverDetachedWake({
      threadId: input.threadId,
      item: { ...item, runId: item.runId },
      secretStatus,
    });
  }, answerLock.withPermits(1));

  const savedRef: SecretRequests["Service"]["savedRef"] = Effect.fn("SecretRequests.savedRef")(
    function* (input) {
      const ref = yield* refFor(input.threadId, input.turnItemId);
      const stored = yield* store.get(storeName(ref)).pipe(Effect.orElseSucceed(Option.none));
      return Option.map(stored, () => ref);
    },
  );

  const removeLogged = (name: string) =>
    store.remove(name).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("Could not delete a secret request value", {
          errorTag: error._tag,
        }).pipe(Effect.as(false)),
      ),
    );

  // Serialize get/remove so concurrent consumers cannot read the same one-use ref.
  const consumeLock = yield* Semaphore.make(1);
  const consume: SecretRequests["Service"]["consume"] = (input) =>
    consumeRef(input).pipe(
      consumeLock.withPermits(1),
      Effect.tap(() => Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "used" })),
      Effect.tapError(() =>
        Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "rejected" }),
      ),
      Effect.withSpan("SecretRequests.consume"),
    );

  /** A live ref's value, left in the store. */
  const readRef = Effect.fn("SecretRequests.readRef")(function* (input: {
    readonly ref: SecretRef;
    readonly projectId: ProjectId;
  }) {
    if (!REF_PATTERN.test(input.ref))
      return yield* new SecretRequestError({ reason: "invalid_ref" });
    const stored = yield* store
      .get(storeName(input.ref))
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "read_failed", cause })));
    const decoded = Option.flatMap(stored, (bytes) =>
      decodeStored(new TextDecoder().decode(bytes)),
    );
    if (Option.isNone(decoded) || decoded.value.projectId !== input.projectId) {
      return yield* new SecretRequestError({ reason: "ref_unavailable" });
    }
    if ((yield* Clock.currentTimeMillis) - decoded.value.savedAt > SECRET_REF_TTL_MS) {
      yield* removeLogged(storeName(input.ref));
      return yield* new SecretRequestError({ reason: "ref_expired" });
    }
    return decoded.value.value;
  });

  const consumeRef = Effect.fn("SecretRequests.consumeRef")(function* (input: {
    readonly ref: SecretRef;
    readonly projectId: ProjectId;
  }) {
    const value = yield* readRef(input);
    // One use: the value moves into whatever consumed it. If it cannot be
    // deleted, it is not handed out, so a ref is never used twice.
    if (!(yield* removeLogged(storeName(input.ref)))) {
      return yield* new SecretRequestError({ reason: "consume_failed" });
    }
    return value;
  });

  const writeSecretFile = (dir: string, file: string, value: string) => {
    const partial = `${file}.partial`;
    return fileSystem.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(
      Effect.andThen(fileSystem.chmod(dir, 0o700)),
      Effect.andThen(fileSystem.remove(partial, { force: true })),
      // `wx` never follows or replaces an existing path.
      Effect.andThen(
        fileSystem.writeFile(partial, new TextEncoder().encode(value), {
          flag: "wx",
          mode: 0o600,
        }),
      ),
      Effect.andThen(fileSystem.rename(partial, file)),
      Effect.mapError((cause) => new SecretRequestError({ reason: "store_failed", cause })),
    );
  };

  const saveToFile: SecretRequests["Service"]["saveToFile"] = Effect.fn(
    "SecretRequests.saveToFile",
  )(function* (input) {
    const records = yield* threadManagement
      .getThreadRecords(input.threadId, ["turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })));
    const item = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
    // Only a card that told the user the agent's commands can read the value may write it out.
    if (
      item?.type !== "secret_request" ||
      item.secretStatus !== "saved" ||
      item.delivery !== "file"
    ) {
      return yield* new SecretRequestError({ reason: "not_a_file_request" });
    }
    if (filesDir === undefined) return yield* new SecretRequestError({ reason: "store_failed" });
    const projectId = records.thread.projectId;
    const deliver = Effect.fn("SecretRequests.deliverFile")(function* (field: FieldName) {
      const ref = yield* refFor(input.threadId, item.id, field);
      const file = path.join(filesDir, ref.slice(SECRET_REF_PREFIX.length));
      // One use: the file counts as delivered only once the stored copy is gone. A retry with the
      // same clientRequestId gets the file the first call wrote and finishes that removal.
      const removeStored = removeLogged(storeName(ref)).pipe(
        Effect.flatMap((removed) =>
          removed ? Effect.succeed(file) : new SecretRequestError({ reason: "consume_failed" }),
        ),
      );
      if (yield* fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false))) {
        return yield* removeStored;
      }
      // The stored value goes only after the file is complete, so a failed write can retry.
      const value = yield* readRef({ ref, projectId });
      yield* writeSecretFile(filesDir, file, value);
      return yield* removeStored;
    });
    const { fields } = item;
    return yield* Effect.gen(function* () {
      if (fields === undefined) return { file: yield* deliver(undefined) };
      const files: Record<string, string> = {};
      for (const field of fields) {
        const file = yield* deliver(field.name).pipe(
          // An optional field the user left empty was never stored.
          Effect.catchIf(
            (error) => field.optional === true && error.reason === "ref_unavailable",
            () => Effect.undefined,
          ),
        );
        if (file !== undefined) files[field.name] = file;
      }
      return { files };
    }).pipe(consumeLock.withPermits(1));
  });

  const savePasted: SecretRequests["Service"]["savePasted"] = Effect.fn(
    "SecretRequests.savePasted",
  )(function* (input) {
    if (filesDir === undefined) return yield* new SecretRequestError({ reason: "store_failed" });
    const ref = yield* refFor(
      input.threadId,
      `pasted\u0000${input.requestNamespace}\u0000${input.requestKey}`,
    );
    const file = path.join(filesDir, ref.slice(SECRET_REF_PREFIX.length));
    // Read outside the lock: a locked provider can wait on an unlock prompt.
    const value = "reference" in input ? yield* readReference(input.reference) : input.value;
    // A retry with the same clientRequestId gets the file the first call wrote, unchanged, so a
    // command already holding that path never reads another value.
    return yield* Effect.gen(function* () {
      if (yield* fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false))) return file;
      yield* writeSecretFile(filesDir, file, value);
      return file;
    }).pipe(consumeLock.withPermits(1));
  });

  const sweepExpired = Effect.gen(function* () {
    if (store.directory === undefined) return;
    const now = yield* Clock.currentTimeMillis;
    const names = (yield* fileSystem.readDirectory(store.directory)).flatMap((file) => {
      const match = STORE_NAME_PATTERN.exec(file);
      return match?.[1] === undefined ? [] : [match[1]];
    });
    let removed = 0;
    for (const name of names) {
      const stored = yield* store.get(name).pipe(Effect.orElseSucceed(Option.none));
      const decoded = Option.flatMap(stored, (bytes) =>
        decodeStored(new TextDecoder().decode(bytes)),
      );
      if (Option.isSome(decoded) && now - decoded.value.savedAt <= SECRET_REF_TTL_MS) continue;
      if (yield* removeLogged(name)) removed += 1;
    }
    yield* Effect.annotateCurrentSpan({ "secret_request.expired_removed": removed });
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not sweep expired secret refs", cause)),
    Effect.withSpan("SecretRequests.sweepExpired"),
  );
  const sweepExpiredFiles = Effect.gen(function* () {
    if (filesDir === undefined || !(yield* fileSystem.exists(filesDir))) return;
    const now = yield* Clock.currentTimeMillis;
    let removed = 0;
    for (const name of yield* fileSystem.readDirectory(filesDir)) {
      if (!FILE_NAME_PATTERN.test(name)) continue;
      const file = path.join(filesDir, name);
      const { mtime } = yield* fileSystem.stat(file);
      if (Option.exists(mtime, (time) => now - time.getTime() <= SECRET_REF_TTL_MS)) continue;
      yield* fileSystem.remove(file);
      removed += 1;
    }
    yield* Effect.annotateCurrentSpan({ "secret_request.expired_files_removed": removed });
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not sweep expired secret files", cause)),
    Effect.withSpan("SecretRequests.sweepExpiredFiles"),
  );
  const sweep = Effect.andThen(sweepExpired, sweepExpiredFiles);
  yield* sweep;
  yield* sweep.pipe(
    Effect.delay("1 hour"),
    Effect.repeat(Schedule.spaced("1 hour")),
    Effect.forkScoped,
  );

  return SecretRequests.of({ answer, detach, reattach, savedRef, consume, saveToFile, savePasted });
});

export const layer = Layer.effect(SecretRequests, make);
