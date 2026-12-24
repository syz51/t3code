import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
} from "../orchestration-v2/ProjectionStore.ts";
import {
  CommandId,
  EnvironmentId,
  isProviderNativeSubagentThread,
  isRuntimeModeAbove,
  OrchestratorMcpFailure,
  orchestratorMcpReadOnlySubagentSend,
  type ProjectId,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type RuntimeMode,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import {
  hasThreadLinks,
  parseThreadLinkHref,
  threadLinkCandidates,
  threadLinkRefs,
} from "@t3tools/shared/threadLinks";
import { routineSpan } from "@t3tools/shared/observability";
import { hasPendingBackgroundSubagent } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";

import type { OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { resolveInteractionMode, resolveRuntimeMode } from "./delegatedTaskModes.ts";
import { fencingLinkOrigin } from "./linkOrigin.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

const delegatedTaskPrefix = "thread:delegated-task:";
const bareDelegatedTaskPrefix = "delegated-task:";
const projectThreadPrefix = "thread:project:";
const bareProjectThreadPrefix = "project:";
const mcpThreadPrefix = "thread:mcp:";
// Attached-thread context ids are the thread id behind a `thread_` kind prefix.
const attachedThreadContextPrefix = "thread_";

const launchHash = /^[0-9a-f]{64}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const expectedThreadIdFormsHint =
  " Pass the stored `threadId` (for example `<uuid>`, `mcp:<uuid>`, `thread:delegated-task:<encodedCommandId>`, or `thread:project:<encodedProjectId>:<uuid>`) or a thread link (`t3-thread://v2/<environmentId>/<threadId>` or `[title](t3-thread://v2/<environmentId>/<threadId>)`).";

const encodeSegment = (value: string): string | null => {
  // encodeURIComponent throws on lone surrogates, which a JSON string can carry.
  if (!value.isWellFormed()) return null;
  const encoded = encodeURIComponent(value);
  return encoded === value ? null : encoded;
};

const safeDecodeURIComponent = (value: string): string | null => {
  if (!value.includes("%")) return null;
  try {
    const decoded = decodeURIComponent(value);
    return decoded !== value && decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
};

// A copied id with raw colons names the stored encoded id; a partly encoded one stays ambiguous.
const encodedDelegatedTaskId = (raw: string): ThreadId | null => {
  const rest = raw.startsWith(delegatedTaskPrefix)
    ? raw.slice(delegatedTaskPrefix.length)
    : raw.startsWith(bareDelegatedTaskPrefix)
      ? raw.slice(bareDelegatedTaskPrefix.length)
      : null;
  if (rest === null || rest.length === 0 || rest.includes("%")) return null;
  const encoded = encodeSegment(rest);
  return encoded === null ? null : ThreadId.make(`${delegatedTaskPrefix}${encoded}`);
};

const encodedProjectThreadId = (raw: string): ThreadId | null => {
  const rest = raw.startsWith(projectThreadPrefix)
    ? raw.slice(projectThreadPrefix.length)
    : raw.startsWith(bareProjectThreadPrefix)
      ? raw.slice(bareProjectThreadPrefix.length)
      : null;
  if (rest === null || rest.length === 0 || rest.includes("%")) return null;
  const lastColon = rest.lastIndexOf(":");
  if (lastColon <= 0 || lastColon === rest.length - 1) return null;
  const projectPart = rest.slice(0, lastColon);
  const suffix = rest.slice(lastColon + 1);
  if (!projectPart.includes(":")) return null;
  const encoded = encodeSegment(projectPart);
  return encoded === null ? null : ThreadId.make(`${projectThreadPrefix}${encoded}:${suffix}`);
};

const encodedMcpThreadId = (raw: string): ThreadId | null => {
  if (!raw.startsWith(mcpThreadPrefix)) return null;
  const rest = raw.slice(mcpThreadPrefix.length);
  if (rest.length === 0 || rest.includes("%")) return null;
  const lastColon = rest.lastIndexOf(":");
  if (lastColon <= 0) return null;
  const indexPart = rest.slice(lastColon + 1);
  if (!/^\d+$/.test(indexPart)) return null;
  const beforeIndex = rest.slice(0, lastColon);
  const prevColon = beforeIndex.lastIndexOf(":");
  if (prevColon <= 0 || prevColon === beforeIndex.length - 1) return null;
  const namespacePart = beforeIndex.slice(0, prevColon);
  const keyPart = beforeIndex.slice(prevColon + 1);
  if (!namespacePart.includes(":")) return null;
  const encodedNs = encodeSegment(namespacePart);
  if (encodedNs === null || !keyPart.isWellFormed()) return null;
  return ThreadId.make(
    `${mcpThreadPrefix}${encodedNs}:${encodeURIComponent(keyPart)}:${indexPart}`,
  );
};

const deterministicThreadIdCandidates = (threadId: ThreadId): ReadonlyArray<ThreadId> => {
  const candidates: Array<ThreadId> = [];
  const seen = new Set<string>([threadId]);
  const add = (candidate: ThreadId | null) => {
    if (candidate === null || candidate.length === 0 || seen.has(candidate)) return;
    seen.add(candidate);
    candidates.push(candidate);
  };

  const trimmed = threadId.trim();
  if (trimmed.length === 0) return [];
  if (trimmed !== threadId) add(ThreadId.make(trimmed));

  const bases = [trimmed];
  if (
    trimmed.startsWith(attachedThreadContextPrefix) &&
    trimmed.length > attachedThreadContextPrefix.length
  ) {
    const stripped = trimmed.slice(attachedThreadContextPrefix.length);
    add(ThreadId.make(stripped));
    bases.push(stripped);
  }

  for (const base of bases) {
    const decoded = safeDecodeURIComponent(base);
    if (decoded !== null) add(ThreadId.make(decoded));

    if (base.startsWith(bareDelegatedTaskPrefix)) {
      const rest = base.slice(bareDelegatedTaskPrefix.length);
      if (rest.length > 0) add(ThreadId.make(`${delegatedTaskPrefix}${rest}`));
    }
    add(encodedDelegatedTaskId(base));

    if (base.startsWith(bareProjectThreadPrefix)) {
      const rest = base.slice(bareProjectThreadPrefix.length);
      if (rest.length > 0) add(ThreadId.make(`${projectThreadPrefix}${rest}`));
    }
    add(encodedProjectThreadId(base));
    add(encodedMcpThreadId(base));

    if (launchHash.test(base)) {
      add(ThreadId.make(`mcp:launch:${base}`));
    } else if (uuidPattern.test(base)) {
      const lower = base.toLowerCase();
      if (lower !== base) add(ThreadId.make(lower));
      add(ThreadId.make(`mcp:${base}`));
      if (lower !== base) add(ThreadId.make(`mcp:${lower}`));
    }
  }

  return candidates;
};

const bareUuidOf = (threadId: ThreadId): string | null => {
  const trimmed = threadId.trim();
  const base =
    trimmed.startsWith(attachedThreadContextPrefix) &&
    trimmed.length > attachedThreadContextPrefix.length
      ? trimmed.slice(attachedThreadContextPrefix.length)
      : trimmed;
  return uuidPattern.test(base) ? base.toLowerCase() : null;
};

const matchesBareUuidSuffix = (id: ThreadId, uuid: string): boolean => {
  const lower = id.toLowerCase();
  return lower.endsWith(`:${uuid}`) || lower.endsWith(`%3a${uuid}`);
};

type ThreadShellLookup = Pick<
  ThreadManagement.ThreadManagementService["Service"],
  "getThreadShell"
> &
  Partial<Pick<ThreadManagement.ThreadManagementService["Service"], "listActiveShellIndex">>;

// Index-only active-shell lookup; propagates errors so writesThreads fails closed.
const findBareUuidMatches = Effect.fnUntraced(function* (
  threads: Pick<ThreadShellLookup, "listActiveShellIndex">,
  uuid: string,
) {
  if (threads.listActiveShellIndex === undefined) return [] as ReadonlyArray<ThreadId>;
  const active = yield* threads.listActiveShellIndex();
  return active.map((entry) => entry.id).filter((id) => matchesBareUuidSuffix(id, uuid));
});

/**
 * Resolves a caller-supplied thread id to its live stored shell across MCP tools and
 * `McpToolAccess.writesThreads` guards so permission checks and handlers always inspect
 * the same target thread. Exact matches win, and a deleted exact match never falls back.
 */
export const resolveThreadShell = Effect.fn("mcp.resolveThreadShell", { attributes: routineSpan })(
  function* (threads: ThreadShellLookup, threadId: ThreadId) {
    const exact = yield* threads.getThreadShell(threadId);
    if (exact !== null) {
      return exact.deletedAt === null ? exact : null;
    }
    if (hasThreadLinks(threadId)) return null;
    for (const candidate of deterministicThreadIdCandidates(threadId)) {
      const shell = yield* threads.getThreadShell(candidate);
      if (shell !== null && shell.deletedAt === null) {
        return shell;
      }
    }
    const bareUuid = bareUuidOf(threadId);
    if (bareUuid === null) return null;
    const suffixMatches = yield* findBareUuidMatches(threads, bareUuid);
    if (suffixMatches.length !== 1) return null;
    const matched = yield* threads.getThreadShell(suffixMatches[0]!);
    return matched !== null && matched.deletedAt === null ? matched : null;
  },
);

// A pasted link (bare, Markdown, or hosted) names its thread; only this environment's can be read here.
const candidateThreadIds = (threadId: ThreadId, environmentId: EnvironmentId) => {
  if (!hasThreadLinks(threadId)) {
    return deterministicThreadIdCandidates(threadId);
  }
  const link = parseThreadLinkHref(threadId);
  const refs =
    link === null
      ? threadLinkRefs(threadId, environmentId)
      : threadLinkCandidates(link, environmentId);
  return refs.filter((ref) => ref.environmentId === environmentId).map((ref) => ref.threadId);
};

/**
 * Builds a `thread_not_found` error with actionable guidance: environment-id misuse,
 * pasted thread links, ambiguous bare UUIDs, live candidate suggestions when called
 * without prior resolution, and the expected stored/link forms when no thread matches.
 * The link hint is static: listing links probes peers.
 */
export const threadNotFound = Effect.fn("OrchestratorMcpService.threadNotFound")(function* (
  threads: ThreadShellLookup,
  scope: McpInvocationContext.McpInvocationScope,
  threadId: ThreadId,
  message: string,
) {
  if ((threadId as string) === (scope.environmentId as string)) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: `\`${threadId}\` is this environment's id, not a thread id. In \`t3-thread://v2/<environmentId>/<threadId>\`, pass the final segment as \`threadId\`.`,
    });
  }
  const peerLinks = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  if (Option.isSome(peerLinks)) {
    const linked = yield* peerLinks.value
      .get(EnvironmentId.make(threadId))
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(linked)) {
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: `\`${threadId}\` is a linked environment's id, not a thread id. Pass it as \`environmentId\`, and pass the final segment of \`t3-thread://v2/<environmentId>/<threadId>\` as \`threadId\`.`,
      });
    }
  }
  let suggested: ThreadId | null = null;
  for (const candidate of candidateThreadIds(threadId, scope.environmentId)) {
    const shell = yield* threads.getThreadShell(candidate).pipe(Effect.orElseSucceed(() => null));
    if (shell !== null && shell.deletedAt === null) {
      suggested = shell.id;
      break;
    }
  }
  if (suggested !== null && hasThreadLinks(threadId)) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: `\`${threadId}\` is a thread link, not a thread id. Pass \`${suggested}\` instead.`,
    });
  }
  const caller =
    scope.thread === undefined
      ? null
      : yield* threads.getThreadShell(scope.thread.threadId).pipe(Effect.orElseSucceed(() => null));
  // A peer link's caller would be pointed at this machine's links, and a fenced one may not use them.
  const linksHint =
    scope.linkedEnvironments === false ||
    scope.client?.linked === true ||
    fencingLinkOrigin({ scope, caller: caller ?? undefined }) !== undefined
      ? ""
      : " Thread ids belong to one environment: for a thread on a linked one, find it with `t3_environment_links` and pass its `environmentId` to a tool that takes one.";
  if (suggested === null && !hasThreadLinks(threadId)) {
    const bareUuid = bareUuidOf(threadId);
    if (bareUuid !== null) {
      const exact = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
      if (exact === null) {
        const suffixMatches = yield* findBareUuidMatches(threads, bareUuid).pipe(
          Effect.orElseSucceed(() => [] as ReadonlyArray<ThreadId>),
        );
        if (suffixMatches.length > 1) {
          const listed = suffixMatches
            .slice(0, 3)
            .map((id) => `\`${id}\``)
            .join(", ");
          const more = suffixMatches.length > 3 ? `, and ${suffixMatches.length - 3} more` : "";
          return yield* new OrchestratorMcpFailure({
            code: "thread_not_found",
            message: `${message} \`${threadId}\` matches multiple threads (${listed}${more}); pass the full stored \`threadId\` or a \`t3-thread://v2/<environmentId>/<threadId>\` link.${linksHint}`,
          });
        }
      }
    }
  }
  const formHint =
    suggested === null ? expectedThreadIdFormsHint : ` Did you mean \`${suggested}\`?`;
  return yield* new OrchestratorMcpFailure({
    code: "thread_not_found",
    message: `${message}${formHint}${linksHint}`,
  });
});

export const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "The operation could not be completed.",
  });

export const dispatchFailure = (
  error: OrchestratorV2Error | ThreadManagement.ThreadManagementProviderInstanceDisabledError,
) =>
  error._tag === "ThreadManagementProviderInstanceDisabledError" ||
  error._tag === "OrchestratorRuntimeModeAboveCeilingError" ||
  error._tag === "OrchestratorProviderSelectionBusyError"
    ? new OrchestratorMcpFailure({ code: "invalid_request", message: error.message })
    : error._tag === "OrchestratorSteerBlockedByQuestionError" ||
        error._tag === "OrchestratorSubagentThreadReadOnlyError" ||
        error._tag === "OrchestratorThreadMovedError"
      ? new OrchestratorMcpFailure({ code: "thread_not_sendable", message: error.message })
      : (error._tag === "OrchestratorDispatchError" ||
            error._tag === "OrchestratorCommandRejectedError") &&
          typeof error.cause === "string" &&
          error.cause.length > 0
        ? new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: Array.from(error.cause).slice(0, 1000).join(""),
          })
        : error._tag === "OrchestratorCommandPreviouslyRejectedError"
          ? new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: Array.from(error.detail).slice(0, 1000).join(""),
            })
          : unavailable();

export interface CallerLimits {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export interface Caller {
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  readonly caller: OrchestrationV2ThreadShell | undefined;
  readonly limits: CallerLimits;
}

export const readCaller = Effect.fn("mcp.readCaller", { attributes: routineSpan })(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (!scope.capabilities.has("orchestration")) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential cannot control threads.",
    });
  }
  return yield* loadCaller();
});

export const loadCaller = Effect.fn("mcp.loadCaller", { attributes: routineSpan })(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threads = yield* ThreadManagement.ThreadManagementService;
  if (scope.thread === undefined) {
    return {
      scope,
      threads,
      caller: undefined,
      limits: McpInvocationContext.clientModeCeiling(scope.client),
    } satisfies Caller;
  }
  const caller = yield* threads
    .getThreadShell(scope.thread.threadId)
    .pipe(Effect.mapError(unavailable));
  if (caller === null || caller.deletedAt !== null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: "The calling thread was not found.",
    });
  }
  return {
    scope,
    threads,
    caller,
    limits: { runtimeMode: caller.runtimeMode, interactionMode: caller.interactionMode },
  } satisfies Caller;
});

// A peer link's approved access, not the caller's own modes, refused a target running above it.
const refusedByLinkAccess = (
  client: McpInvocationContext.McpClientCaller | undefined,
  target: Pick<OrchestrationV2ThreadShell, "runtimeMode">,
) =>
  client?.linked === true &&
  client.access !== "read-only" &&
  isRuntimeModeAbove(target.runtimeMode, client.access) &&
  (client.narrowedTo === undefined ||
    isRuntimeModeAbove(client.narrowedTo.runtimeMode, client.access));

export const assertTargetWithinLimits = (
  limits: CallerLimits,
  target: Pick<OrchestrationV2ThreadShell, "id" | "runtimeMode" | "interactionMode">,
  client?: McpInvocationContext.McpClientCaller,
) =>
  resolveRuntimeMode(limits.runtimeMode, target.runtimeMode).pipe(
    Effect.andThen(resolveInteractionMode(limits.interactionMode, target.interactionMode)),
    Effect.asVoid,
    Effect.mapError(
      (error) =>
        new OrchestratorMcpFailure({
          code: error.code,
          message: refusedByLinkAccess(client, target)
            ? `Thread "${target.id}" runs in ${target.runtimeMode}/${target.interactionMode}, above the environment link's approved ${limits.runtimeMode} access, not the caller's own mode. Link the environments again with broader access to allow this. This call does not create an approval request. Have the user act directly in the target thread through an authorized client.`
            : `Thread "${target.id}" runs in ${target.runtimeMode}/${target.interactionMode}, above this caller's ${limits.runtimeMode}/${limits.interactionMode} limit. For linked calls, this limit is also capped by the link's approved access. This call does not create an approval request. Have the user act directly in the target thread through an authorized client.`,
        }),
    ),
  );

/** Sends refuse provider-run subagents before any dispatch or claim, so the refusal can name the parent. */
export const assertSendableThread = (
  target: Pick<OrchestrationV2ThreadShell, "id" | "lineage" | "creationSource">,
  callerId: ThreadId | undefined,
) =>
  isProviderNativeSubagentThread(target)
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "thread_not_sendable",
          message: orchestratorMcpReadOnlySubagentSend({
            threadId: target.id,
            parentThreadId: target.lineage.parentThreadId,
            callerIsParent: callerId === target.lineage.parentThreadId,
          }),
        }),
      )
    : Effect.void;

const hasPendingQueuedRun = (
  shell: Pick<
    OrchestrationV2ThreadShell,
    "status" | "latestRunId" | "latestRunRequestedAt" | "latestRunCompletedAt"
  >,
) =>
  shell.status === "queued" &&
  shell.latestRunId !== null &&
  shell.latestRunRequestedAt != null &&
  shell.latestRunCompletedAt === null;

/**
 * Shell-level liveness check for archived state, provider instance, active runs, background
 * subagents, and unheld queued runs. A queued provider switch leaves `shell.providerInstanceId`
 * on the previous owner until it starts, so callers enforcing access must use `assertLiveCallerShell`.
 */
export const isLiveCallerShell = (
  shell: Pick<
    OrchestrationV2ThreadShell,
    | "archivedAt"
    | "activeRunId"
    | "providerInstanceId"
    | "pendingBackgroundTasks"
    | "status"
    | "latestRunId"
    | "latestRunRequestedAt"
    | "latestRunCompletedAt"
  > | null,
  providerInstanceId: ProviderInstanceId | undefined,
) =>
  shell !== null &&
  shell.archivedAt === null &&
  shell.providerInstanceId === providerInstanceId &&
  (shell.activeRunId !== null ||
    hasPendingQueuedRun(shell) ||
    hasPendingBackgroundSubagent(shell.pendingBackgroundTasks, providerInstanceId));

/**
 * Verifies a thread shell owns a live run, a background subagent, or an unheld queued run
 * for the calling provider. A queued provider switch leaves `shell.providerInstanceId` on
 * the previous owner until the run starts, so the queued path checks the run records themselves.
 */
export const assertLiveCallerShell = (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "getProjectThreadRecords">,
  shell: OrchestrationV2ThreadShell | null,
  providerInstanceId: ProviderInstanceId | undefined,
): Effect.Effect<void, OrchestratorMcpFailure> => {
  const notActive = new OrchestratorMcpFailure({
    code: "parent_not_active",
    message: "The calling provider no longer owns an active thread run.",
  });
  if (
    shell === null ||
    shell.archivedAt !== null ||
    shell.providerInstanceId !== providerInstanceId
  ) {
    return Effect.fail(notActive);
  }
  if (
    shell.activeRunId !== null ||
    hasPendingBackgroundSubagent(shell.pendingBackgroundTasks, providerInstanceId)
  ) {
    return Effect.void;
  }
  if (!hasPendingQueuedRun(shell)) {
    return Effect.fail(notActive);
  }
  return threads
    .getProjectThreadRecords({ projectId: shell.projectId, threadId: shell.id }, ["runs"], {
      runStatuses: ["queued", ...ThreadManagement.ACTIVE_RUN_STATUSES],
    })
    .pipe(
      Effect.mapError((error) =>
        error._tag === "ThreadManagementThreadNotFoundError" ? notActive : unavailable(),
      ),
      Effect.flatMap(({ runs }) =>
        runs.some(
          (run) =>
            run.providerInstanceId === providerInstanceId &&
            (ThreadManagement.isActiveRun(run) ||
              (run.status === "queued" && run.queueHeld !== true)),
        )
          ? Effect.void
          : Effect.fail(notActive),
      ),
    );
};

/** Thread callers need a live run, an unheld queued run, or a background subagent in an unarchived thread. OAuth clients rely on their session and ceiling. */
export function assertLiveCaller({ caller, scope, threads }: Caller) {
  if (caller === undefined) return Effect.void;
  return assertLiveCallerShell(threads, caller, scope.thread?.providerInstanceId);
}

export const assertFullAccess = (context: Caller, message: string) =>
  context.limits.runtimeMode === "full-access" && context.limits.interactionMode === "default"
    ? Effect.void
    : Effect.fail(new OrchestratorMcpFailure({ code: "capability_denied", message }));

/**
 * For work whose definition picks its own modes: the caller must hold the broadest modes a
 * thread may run in here, full access or an administrator's ceiling below it.
 */
export const assertBroadestAccess = (context: Caller, what: string) => {
  const broadest = context.scope.runtimeModeCeiling ?? "full-access";
  return !isRuntimeModeAbove(broadest, context.limits.runtimeMode) &&
    context.limits.interactionMode === "default"
    ? Effect.void
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Only a caller with ${broadest}/default access can ${what}, because that work picks its own modes. This caller is limited to ${context.limits.runtimeMode}/${context.limits.interactionMode}.`,
        }),
      );
};

export const resolveProjectId = (context: Caller, projectId: ProjectId | undefined) =>
  projectId !== undefined
    ? Effect.succeed(projectId)
    : context.caller !== undefined
      ? Effect.succeed(context.caller.projectId)
      : Effect.fail(
          new OrchestratorMcpFailure({
            code: "target_required",
            message: "Pass projectId: this MCP client is not running inside a T3 thread.",
          }),
        );

const resolveThreadId = (context: Caller, threadId: ThreadId | undefined) =>
  threadId !== undefined
    ? Effect.succeed(threadId)
    : context.caller !== undefined
      ? Effect.succeed(context.caller.id)
      : Effect.fail(
          new OrchestratorMcpFailure({
            code: "target_required",
            message: "Pass threadId: this MCP client is not running inside a T3 thread.",
          }),
        );

export const readThread = Effect.fn("mcp.readThread")(function* <
  K extends ProjectionRecordField = never,
>(threadId?: ThreadId, fields: ReadonlyArray<K> = [], filter?: ProjectionRecordFilter) {
  const context = yield* readCaller();
  const targetId = yield* resolveThreadId(context, threadId);
  const shell = yield* resolveThreadShell(context.threads, targetId).pipe(
    Effect.mapError(unavailable),
  );
  if (shell === null) {
    return yield* threadNotFound(
      context.threads,
      context.scope,
      targetId,
      "The thread was not found.",
    );
  }
  const projection = yield* context.threads
    .getProjectThreadRecords({ projectId: shell.projectId, threadId: shell.id }, fields, {
      turnItemTypes: ["user_input_request"],
      ...filter,
    })
    .pipe(
      Effect.mapError((error) =>
        error._tag === "ThreadManagementThreadNotFoundError"
          ? new OrchestratorMcpFailure({
              code: "thread_not_found",
              message: "The thread was not found.",
            })
          : unavailable(),
      ),
    );
  return { ...context, projection };
});

// Return recoverable handles before common MCP client timeouts and T3 Connect's ~100 s idle drop.
export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const MAX_WAIT_TIMEOUT_MS = 45_000;

export const validateThreadWaitTimeoutMs = (
  timeoutMs: number | undefined,
): Effect.Effect<number, OrchestratorMcpFailure> => {
  if (timeoutMs === undefined) return Effect.succeed(DEFAULT_WAIT_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `timeoutMs (${timeoutMs}) must be between 1 and ${MAX_WAIT_TIMEOUT_MS} ms for t3_thread_wait (default ${DEFAULT_WAIT_TIMEOUT_MS}).`,
      }),
    );
  }
  if (timeoutMs > MAX_WAIT_TIMEOUT_MS) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `timeoutMs (${timeoutMs}) exceeds the ${MAX_WAIT_TIMEOUT_MS} ms maximum for t3_thread_wait. Pass timeoutMs <= ${MAX_WAIT_TIMEOUT_MS} (default ${DEFAULT_WAIT_TIMEOUT_MS}) and call again on timeout.`,
      }),
    );
  }
  return Effect.succeed(timeoutMs);
};

/** A fixed-length id, so a long key fits in the scratch folder name derived from it. */
export const launchCommandId = Effect.fn("mcp.launchCommandId")(function* (
  namespace: string,
  key: string,
) {
  const crypto = yield* Digest.Digest;
  // oxlint-disable-next-line effecttsgo/global-json-in-effect -- a JSON pair keeps the caller apart from the key.
  const bytes = new TextEncoder().encode(JSON.stringify([namespace, key]));
  const digest = yield* crypto.digest(Digest.sha256, bytes).pipe(Effect.mapError(unavailable));
  return CommandId.make(`mcp:launch:${Hex.encode(digest)}`);
});

export const newCommandId = Effect.fn("mcp.newCommandId")(function* () {
  const random = yield* SecureRandom.SecureRandom;
  return CommandId.make(`mcp:${yield* random.uuidV4()}`);
});
