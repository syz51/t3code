import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("codex");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by delegated completion tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerServerSettings = ServerSettings.layerTest();
const layerCore = ProviderReplayHarness.layerWithRegistry(
  { name: "delegated-completion-fork" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  { databaseLayer: layerDatabase, runEffectWorker: false },
);
const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
const layerThreads = Layer.fresh(ThreadManagementService.layer).pipe(
  Layer.provide(Layer.mergeAll(layerCore, layerReceipts, layerServerSettings)),
);
const layerTest = Layer.mergeAll(
  layerCore,
  layerOutbox,
  layerReceipts,
  layerServerSettings,
  layerThreads,
).pipe(Layer.provideMerge(NodeCrypto.layer));

const reconcileCommandId = (name: string) => CommandId.make(`command:runtime-reconcile:${name}`);

const runEvent = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly now: DateTime.Utc;
  readonly providerThreadId?: ProviderThreadId;
  readonly userMessageId?: MessageId;
  readonly delegatedCompletion?: OrchestrationV2Run["delegatedCompletion"];
}) => ({
  id: EventId.make(`event:${input.runId}:${input.status}`),
  type: "run.updated" as const,
  threadId: input.threadId,
  runId: input.runId,
  providerInstanceId: modelSelection.instanceId,
  occurredAt: input.now,
  payload: {
    id: input.runId,
    threadId: input.threadId,
    ordinal: input.ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: input.providerThreadId ?? null,
    userMessageId: input.userMessageId ?? MessageId.make(`message:${input.runId}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: input.status,
    requestedAt: input.now,
    startedAt: input.now,
    completedAt: input.status === "running" ? null : input.now,
    checkpointId: null,
    contextHandoffId: null,
    ...(input.delegatedCompletion === undefined
      ? {}
      : { delegatedCompletion: input.delegatedCompletion }),
  },
});

const seedParentWithTerminalTask = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly taskId: NodeId;
  readonly deliveryState: "pending" | "delivered" | "claimed" | "acknowledged" | "disposed";
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const providerThreadId = ProviderThreadId.make(
      `provider-thread:${String(input.threadId).replace("thread:", "")}`,
    );

    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:seed-create:${input.threadId}`),
      threadId: input.threadId,
      projectId: input.projectId,
      title: "Delegated completion delivery",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });

    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-projection:${input.threadId}`),
      events: [
        {
          id: EventId.make(`event:seed-provider-thread:${input.threadId}`),
          type: "provider-thread.updated",
          threadId: input.threadId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId: null,
            appThreadId: input.threadId,
            ownerNodeId: input.rootNodeId,
            nativeThreadRef: {
              driver,
              nativeId: `native:${input.threadId}`,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: input.now,
            updatedAt: input.now,
          },
        },
        {
          id: EventId.make(`event:seed-run:${input.threadId}`),
          type: "run.updated",
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: input.runId,
            threadId: input.threadId,
            ordinal: 1,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:seed-user:${input.threadId}`),
            rootNodeId: input.rootNodeId,
            activeAttemptId: null,
            status: "running",
            requestedAt: input.now,
            startedAt: input.now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
            delegatedCompletion: {
              disposition: "open",
              nextGeneration: 2,
              delivery: null,
            },
          },
        },
        {
          id: EventId.make(`event:seed-task:${input.threadId}:${input.taskId}`),
          type: "subagent.updated" as const,
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.taskId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: input.taskId,
            threadId: input.threadId,
            runId: input.runId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned" as const,
            createdBy: "agent" as const,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Inspect the delivered ownership edge.",
            title: null,
            model: null,
            completionWake: "settled_only",
            completionDelivery: {
              state: input.deliveryState,
              observedByRunId: input.deliveryState === "acknowledged" ? input.runId : null,
            },
            status: "completed" as const,
            result: "child finished",
            startedAt: input.now,
            completedAt: input.now,
            updatedAt: input.now,
          },
        },
      ],
    });
  });

const seedChild = (input: {
  readonly parentThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly parentRunId: RunId;
  readonly rootNodeId: NodeId;
  readonly name: string;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const taskId = NodeId.make(`node:${input.name}`);
    const childThreadId = ThreadId.make(`thread:${input.name}`);
    const childRunId = RunId.make(`run:${input.name}:1`);
    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-child:${input.name}`),
      events: [
        {
          id: EventId.make(`event:${input.name}:thread`),
          type: "thread.created",
          threadId: childThreadId,
          occurredAt: input.now,
          payload: {
            createdBy: "agent",
            creationSource: "server",
            id: childThreadId,
            projectId: input.projectId,
            title: input.name,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: input.parentThreadId,
              relationshipToParent: "subagent",
              rootThreadId: input.parentThreadId,
            },
            forkedFrom: { type: "node", nodeId: taskId },
            createdAt: input.now,
            updatedAt: input.now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
        {
          id: EventId.make(`event:${input.name}:task`),
          type: "subagent.updated",
          threadId: input.parentThreadId,
          runId: input.parentRunId,
          nodeId: taskId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: taskId,
            threadId: input.parentThreadId,
            runId: input.parentRunId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId,
            nativeTaskRef: null,
            prompt: `Run ${input.name}.`,
            title: null,
            model: null,
            completionWake: "always",
            status: "running",
            result: null,
            startedAt: input.now,
            completedAt: null,
            updatedAt: input.now,
          },
        },
      ],
    });
    yield* eventSink.writeWithEffects({
      commandId: reconcileCommandId(input.name),
      events: [
        runEvent({
          threadId: childThreadId,
          runId: childRunId,
          ordinal: 1,
          status: "completed",
          now: input.now,
        }),
      ],
      effects: [],
    });
    return { taskId, childThreadId, childRunId };
  });

it.layer(layerTest)("delegated completion delivery fork behavior", (it) => {
  it.effect(
    "retries a delegated run stopped by a rate limit, and fails it after the last retry",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:rate-limit-parent");
        const projectId = ProjectId.make("project:rate-limit-parent");
        const runId = RunId.make("run:rate-limit-parent");
        const rootNodeId = NodeId.make("node:rate-limit-parent-root");
        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId,
          rootNodeId,
          taskId: NodeId.make("node:rate-limit-parent-settled"),
          deliveryState: "delivered",
          now,
        });
        const makeChild = (name: string) =>
          seedChild({
            parentThreadId: threadId,
            projectId,
            parentRunId: runId,
            rootNodeId,
            name,
            now,
          });
        const rateLimit = {
          class: "usage_limit" as const,
          message: "Claude API rate limit reached. Try again later.",
          code: "api_error_429",
          retryable: true,
          resetAt: null,
        };
        const failedRun = (
          childThreadId: ThreadId,
          ordinal: number,
          failure:
            | typeof rateLimit
            | { class: "provider_error"; message: string; code: null; retryable: null },
          continuationOf?: RunId,
        ) => {
          const run = runEvent({
            threadId: childThreadId,
            runId: RunId.make(`${childThreadId}:run:${ordinal}`),
            ordinal,
            status: "failed",
            now,
          });
          return [
            {
              id: EventId.make(`event:${run.runId}:error`),
              type: "turn-item.updated" as const,
              threadId: childThreadId,
              runId: run.runId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`turn-item:${run.runId}:error`),
                type: "error" as const,
                threadId: childThreadId,
                runId: run.runId,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "failed" as const,
                title: "Provider failure",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure,
              },
            },
            continuationOf === undefined
              ? run
              : { ...run, payload: { ...run.payload, restartContinuationOfRunId: continuationOf } },
          ];
        };
        const limited = yield* makeChild("rate-limited-child");
        const stopped = yield* makeChild("rate-limited-stopped-child");
        // A settled task no longer owns later turns in its thread.
        const done = yield* makeChild("rate-limited-done-child");
        const doneTask = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
          (row) => row.id === done.taskId,
        )!;
        yield* eventSink.write({
          commandId: reconcileCommandId("rate-limited-done-child"),
          events: [
            {
              id: EventId.make("event:rate-limited-done-child:settled"),
              type: "subagent.updated",
              threadId,
              runId,
              nodeId: done.taskId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: { ...doneTask, status: "completed", result: "Done.", completedAt: now },
            },
          ],
        });
        const broken = yield* makeChild("provider-error-child");
        const exhausted = yield* makeChild("rate-limit-exhausted-child");
        // Three earlier tries already hit the limit; reconcile writes skip the run-update handler.
        const history = [2, 3, 4].flatMap((ordinal) =>
          failedRun(
            exhausted.childThreadId,
            ordinal,
            rateLimit,
            ordinal === 2 ? undefined : RunId.make(`${exhausted.childThreadId}:run:${ordinal - 1}`),
          ),
        );
        yield* eventSink.write({
          commandId: reconcileCommandId("rate-limit-history"),
          events: history,
        });

        const afterSequence = yield* eventSink.latestSequence();
        yield* eventSink.write({
          commandId: CommandId.make("command:rate-limit-children:failed"),
          events: [
            ...failedRun(limited.childThreadId, 2, rateLimit),
            ...failedRun(done.childThreadId, 2, rateLimit),
            ...failedRun(stopped.childThreadId, 2, rateLimit).map((event) =>
              event.type === "run.updated"
                ? {
                    ...event,
                    payload: {
                      ...event.payload,
                      rootNodeId: NodeId.make(`node:${event.runId}:root`),
                      providerThreadId: ProviderThreadId.make(`provider:${event.runId}`),
                    },
                  }
                : event,
            ),
            ...failedRun(broken.childThreadId, 2, {
              class: "provider_error",
              message: "Provider failed.",
              code: null,
              retryable: null,
            }),
            ...failedRun(
              exhausted.childThreadId,
              5,
              rateLimit,
              RunId.make(`${exhausted.childThreadId}:run:4`),
            ),
          ],
        });
        // The handler takes runs in order, so the later children settling means the first was handled.
        const settledIds = yield* eventSink
          .stream({ afterSequence, eventType: "subagent.updated" })
          .pipe(
            Stream.map((stored) =>
              stored.event.type === "subagent.updated" && stored.event.payload.status === "failed"
                ? stored.event.payload.id
                : null,
            ),
            Stream.filter((id) => id === broken.taskId || id === exhausted.taskId),
            Stream.take(2),
            Stream.runCollect,
          );
        assert.sameMembers([...settledIds], [broken.taskId, exhausted.taskId]);

        const limitedRunId = RunId.make(`${limited.childThreadId}:run:2`);
        const retry = yield* outbox.get(`effect:restart-continuation:${limitedRunId}`);
        assert.isTrue(Option.isSome(retry));
        assert.equal(
          Option.getOrThrow(retry).availableAt,
          DateTime.formatIso(DateTime.add(now, { seconds: 30 })),
        );
        assert.deepEqual(Option.getOrThrow(retry).request, {
          type: "provider-runtime.continue",
          sourceRunId: limitedRunId,
        });
        assert.isTrue(yield* orchestrator.delegatedTaskResultPending(limited.childThreadId));
        const parent = yield* orchestrator.getThreadProjection(threadId);
        const task = (id: NodeId) => parent.subagents.find((row) => row.id === id);
        assert.equal(task(limited.taskId)?.status, "running");
        assert.include(task(exhausted.taskId)?.result ?? "", "rate limit");
        for (const candidateRunId of [
          RunId.make(`${done.childThreadId}:run:2`),
          RunId.make(`${broken.childThreadId}:run:2`),
          RunId.make(`${exhausted.childThreadId}:run:5`),
        ])
          assert.isTrue(
            Option.isNone(yield* outbox.get(`effect:restart-continuation:${candidateRunId}`)),
          );

        // The due retry passes the dispatch gate even while restarts do not continue.
        const continueRun = (childThreadId: ThreadId) =>
          continueRestartedRun({
            threadId: childThreadId,
            sourceRunId: RunId.make(`${childThreadId}:run:2`),
          }).pipe(
            Effect.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false })),
          );
        yield* continueRun(limited.childThreadId);
        assert.isTrue(
          (yield* orchestrator.getThreadProjection(limited.childThreadId)).runs.some(
            (run) => run.restartContinuationOfRunId === limitedRunId,
          ),
        );

        // Stop reaches a task whose retry is still pending: the retry starts nothing, and the
        // task settles with its rate-limit failure.
        yield* orchestrator.cancelDelegatedTask({
          parentThreadId: threadId,
          taskId: stopped.taskId,
          command: {
            type: "thread.stop",
            commandId: CommandId.make("command:rate-limited-stopped-child:stop"),
            threadId: stopped.childThreadId,
            stopDelegatedTasks: false,
          },
          stopDescendants: () => Effect.void,
        });
        yield* continueRun(stopped.childThreadId);
        const stoppedTask = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
          (row) => row.id === stopped.taskId,
        );
        assert.equal(stoppedTask?.status, "failed");
        assert.include(stoppedTask?.result ?? "", "rate limit");
        assert.isFalse(
          (yield* orchestrator.getThreadProjection(stopped.childThreadId)).runs.some(
            (run) => run.restartContinuationOfRunId !== undefined,
          ),
        );
      }),
  );

  it.effect(
    "records a child run's interruptReason on the parent task and wake notice, and finds tasks by request-key suffix",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("mcp:8c3ddbeb-1111-4222-8333-444444444444");
        const projectId = ProjectId.make("project:interrupt-reason-delivery");
        const parentRunId = RunId.make("run:interrupt-reason-parent");
        const parentRootNodeId = NodeId.make("node:interrupt-reason-parent-root");
        const requestKey = "c5aa9215-76d7-43c3-803f-1d504c5eac47";
        const commandId = CommandId.make(`command:mcp:session-1:delegate-task:${requestKey}`);
        const taskId = IdAllocator.derive.delegatedTaskNode({ commandId });
        const childThreadId = IdAllocator.derive.delegatedTaskThread({ commandId });
        const childRunId = RunId.make(`run:${childThreadId}:1`);
        const reason = "Claude aborted tool execution.";

        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId: parentRunId,
          rootNodeId: parentRootNodeId,
          taskId: NodeId.make("node:interrupt-reason-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const childRun = runEvent({
          threadId: childThreadId,
          runId: childRunId,
          ordinal: 1,
          status: "running",
          now,
        });
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:interrupt-reason:child-thread"),
              type: "thread.created",
              threadId: childThreadId,
              occurredAt: now,
              payload: {
                createdBy: "agent",
                creationSource: "mcp",
                id: childThreadId,
                projectId,
                title: "Investigate t3code-108",
                providerInstanceId: modelSelection.instanceId,
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: null,
                lineage: {
                  parentThreadId: threadId,
                  relationshipToParent: "subagent",
                  rootThreadId: threadId,
                },
                forkedFrom: { type: "node", nodeId: taskId },
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
            },
            {
              id: EventId.make("event:interrupt-reason:task"),
              type: "subagent.updated",
              threadId,
              runId: parentRunId,
              nodeId: taskId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: taskId,
                threadId,
                runId: parentRunId,
                parentNodeId: parentRootNodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver,
                providerInstanceId: modelSelection.instanceId,
                providerThreadId: null,
                childThreadId,
                nativeTaskRef: null,
                prompt: "Work on t3code-108",
                title: "t3code-108",
                model: modelSelection.model,
                completionWake: "always",
                status: "running",
                result: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            },
            childRun,
          ],
        });

        // SQLite subagentQuery locates the parent's task by its bare request-key UUID suffix,
        // handles double-encoded clientRequestIds, and escapes '%' in '%3A'.
        const slashCommandId = CommandId.make(
          `command:mcp:session-1:delegate-task:${encodeURIComponent("team/slash-key")}`,
        );
        const slashTaskId = IdAllocator.derive.delegatedTaskNode({ commandId: slashCommandId });
        const decoyTaskId = NodeId.make(
          "node:delegated-task:prefix3ac5aa9215-76d7-43c3-803f-1d504c5eac47",
        );
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:interrupt-reason:slash-task"),
              type: "subagent.updated",
              threadId,
              runId: parentRunId,
              nodeId: slashTaskId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: slashTaskId,
                threadId,
                runId: parentRunId,
                parentNodeId: parentRootNodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver,
                providerInstanceId: modelSelection.instanceId,
                providerThreadId: null,
                childThreadId: ThreadId.make("thread:delegated-task:slash"),
                nativeTaskRef: null,
                prompt: "Slash key",
                title: "Slash",
                model: modelSelection.model,
                completionWake: "always",
                status: "running",
                result: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("event:interrupt-reason:decoy-task"),
              type: "subagent.updated",
              threadId,
              runId: parentRunId,
              nodeId: decoyTaskId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: decoyTaskId,
                threadId,
                runId: parentRunId,
                parentNodeId: parentRootNodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver,
                providerInstanceId: modelSelection.instanceId,
                providerThreadId: null,
                childThreadId: ThreadId.make("thread:delegated-task:decoy"),
                nativeTaskRef: null,
                prompt: "Decoy",
                title: "Decoy",
                model: modelSelection.model,
                completionWake: "always",
                status: "running",
                result: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            },
          ],
        });
        const queried = yield* orchestrator.getThreadRecords(threadId, ["subagents"], {
          subagentQuery: requestKey,
        });
        assert.deepEqual(
          queried.subagents.map((task) => task.id),
          [taskId],
        );
        const queriedSlash = yield* orchestrator.getThreadRecords(threadId, ["subagents"], {
          subagentQuery: "team/slash-key",
        });
        assert.deepEqual(
          queriedSlash.subagents.map((task) => task.id),
          [slashTaskId],
        );

        const beforeEnd = yield* sink.latestSequence();
        const settled = sink
          .stream({ afterSequence: beforeEnd, eventType: "subagent.updated" })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === taskId &&
                stored.event.payload.status === "interrupted",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
        yield* sink.write({
          events: [
            {
              ...childRun,
              id: EventId.make("event:interrupt-reason:child-run-ended"),
              type: "run.updated",
              payload: {
                ...childRun.payload,
                status: "interrupted",
                interruptReason: reason,
                startedAt: now,
                completedAt: now,
              },
            },
          ],
        });
        yield* settled;

        const parentAfter = yield* orchestrator.getThreadProjection(threadId);
        const finishedTask = parentAfter.subagents.find((task) => task.id === taskId);
        assert.equal(finishedTask?.status, "interrupted");
        assert.equal(finishedTask?.interruptReason, reason);
        assert.include(finishedTask?.result ?? "", reason);

        // A later background-work-cancelled event preserves the run's existing interruptReason.
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:interrupt-reason:bg-cancel"),
              type: "run.background-work-cancelled",
              threadId: childThreadId,
              runId: childRunId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                runId: childRunId,
                restartCancelledBackgroundWork: [
                  { kind: "shell", label: "bg", id: "bg-1", awaited: true },
                ],
                interruptReason: "Later fallback reason",
              },
            },
          ],
        });
        const childAfterBgCancel = yield* orchestrator.getThreadProjection(childThreadId);
        assert.equal(
          childAfterBgCancel.runs.find((run) => run.id === childRunId)?.interruptReason,
          reason,
        );

        const delivery = parentAfter.runs.find((run) => run.id === parentRunId)?.delegatedCompletion
          ?.delivery;
        assert.isNotNull(delivery);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:interrupt-reason:wake"),
          threadId,
          messageId: delivery!.messageId,
          text: "Delegated task ended.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
          delegatedCompletion: {
            parentRunId,
            generation: delivery!.generation,
            taskIds: delivery!.taskIds,
          },
        });
        const wakeMessage = (yield* orchestrator.getThreadProjection(threadId)).messages.find(
          (message) => message.id === delivery!.messageId,
        );
        assert.include(
          wakeMessage?.text ?? "",
          `Delegated task "t3code-108" [interrupted] in child thread ${childThreadId} (${reason}) (…${taskId.slice(-4)})`,
        );
      }),
  );
});
