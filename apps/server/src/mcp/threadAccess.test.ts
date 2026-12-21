import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { threadShellFromProjection } from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import {
  assertLiveCaller,
  assertTargetWithinLimits,
  isLiveCallerShell,
  readThread,
} from "./threadAccess.ts";

const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
const claudeCode: McpInvocationContext.McpClientCaller = {
  sessionId: "thread-access",
  label: "Claude Code",
  access: "full-access",
};
const client: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:thread-access"),
  requestNamespace: "client:thread-access",
  thread: undefined,
  client: claudeCode,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const linksHint =
  "Thread ids belong to one environment: for a thread on a linked one, find it with `t3_environment_links` and pass its `environmentId` to a tool that takes one.";

const makeThreadsLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerOrchestrator = Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "thread-access" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
  return ThreadManagement.layer.pipe(
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
  );
};

const readBare = (
  existing: ReadonlyArray<ThreadId>,
  scope: McpInvocationContext.McpInvocationScope = client,
  threadId: ThreadId = bareId,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    for (const [index, id] of existing.entries()) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${index}:${id}`),
        threadId: id,
        projectId: ProjectId.make("project:thread-access"),
        title: id,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    }
    return yield* readThread(threadId).pipe(Effect.flip);
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provide(makeThreadsLayer()),
  );

it.effect("points a bare uuid at the mcp: thread it belongs to", () =>
  Effect.gen(function* () {
    const error = yield* readBare([ThreadId.make(`mcp:${bareId}`)]);

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toBe(
      `The thread was not found. Did you mean \`mcp:${bareId}\`? ${linksHint}`,
    );
  }),
);

it.effect("points an attached thread's thread_ context id at the thread it names", () =>
  Effect.gen(function* () {
    const error = yield* readBare([bareId], client, ThreadId.make(`thread_${bareId}`));

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toBe(
      `The thread was not found. Did you mean \`${bareId}\`? ${linksHint}`,
    );
  }),
);

it.effect("identifies the target and effective caller ceiling when a thread write is refused", () =>
  Effect.gen(function* () {
    for (const [runtimeMode, interactionMode, code] of [
      ["approval-required", "default", "runtime_mode_escalation_denied"],
      ["full-access", "plan", "interaction_mode_escalation_denied"],
      ["approval-required", "plan", "runtime_mode_escalation_denied"],
    ] as const) {
      const target = liveThreadShell(bareId, { runtimeMode: "full-access" });
      const error = yield* assertTargetWithinLimits({ runtimeMode, interactionMode }, target).pipe(
        Effect.flip,
      );

      expect(error.code).toBe(code);
      expect(error.message).toContain(bareId);
      expect(error.message).toContain("full-access/default");
      expect(error.message).toContain(`${runtimeMode}/${interactionMode}`);
      expect(error.message).not.toMatch(/child|parent mode/i);
    }
  }),
);

const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
const codexInstanceId = ProviderInstanceId.make("codex");
const requestedAt = DateTime.makeUnsafe("2026-11-08T12:32:48.852Z");
const completedAt = DateTime.makeUnsafe("2026-11-08T12:32:31.797Z");

const makeRun = (
  threadId: ThreadId,
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run => ({
  id: RunId.make("run:wake"),
  threadId,
  ordinal: 1,
  providerInstanceId: claudeInstanceId,
  modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" },
  providerThreadId: ProviderThreadId.make("provider-thread:1"),
  userMessageId: MessageId.make("message:1"),
  rootNodeId: NodeId.make("node:1"),
  activeAttemptId: RunAttemptId.make("attempt:1"),
  status: "queued",
  queuePosition: 1,
  requestedAt,
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

it("isLiveCallerShell accepts an unheld queued continuation for the same provider and refuses settled, held, or foreign shells", () => {
  const threadId = ThreadId.make("thread:wake-shell");
  const baseShell: OrchestrationV2ThreadShell = {
    ...liveThreadShell(threadId, { activeRunId: null }),
    providerInstanceId: claudeInstanceId,
    modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" },
  };
  const settledRun = makeRun(threadId, {
    id: RunId.make("run:settled"),
    ordinal: 1,
    status: "completed",
    queuePosition: null,
    startedAt: completedAt,
    completedAt,
  });
  const queuedWake = makeRun(threadId, {
    id: RunId.make("run:queued-wake"),
    ordinal: 2,
    status: "queued",
  });
  const heldWake = makeRun(threadId, {
    id: RunId.make("run:held-wake"),
    ordinal: 2,
    status: "queued",
    queueHeld: true,
  });

  const queuedShell = threadShellFromProjection({
    ...idleThreadProjection(baseShell),
    runs: [settledRun, queuedWake],
  });
  const settledShell = threadShellFromProjection({
    ...idleThreadProjection(baseShell),
    runs: [settledRun],
  });
  const heldShell = threadShellFromProjection({
    ...idleThreadProjection(baseShell),
    runs: [settledRun, heldWake],
  });
  const idleShell = threadShellFromProjection(idleThreadProjection(baseShell));

  expect(isLiveCallerShell(queuedShell, claudeInstanceId)).toBe(true);
  expect(isLiveCallerShell(queuedShell, codexInstanceId)).toBe(false);
  expect(isLiveCallerShell({ ...queuedShell, archivedAt: requestedAt }, claudeInstanceId)).toBe(
    false,
  );
  expect(isLiveCallerShell(settledShell, claudeInstanceId)).toBe(false);
  expect(isLiveCallerShell(heldShell, claudeInstanceId)).toBe(false);
  expect(isLiveCallerShell(idleShell, claudeInstanceId)).toBe(false);
});

it.effect(
  "assertLiveCaller verifies queued run ownership so another provider's queued run cannot revive a stale caller",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const threadId = ThreadId.make("thread:queued-owner");
      const baseShell: OrchestrationV2ThreadShell = {
        ...liveThreadShell(threadId, { activeRunId: null }),
        providerInstanceId: claudeInstanceId,
        modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" },
      };
      const queuedRunId = RunId.make("run:queued");
      const scope: McpInvocationContext.McpInvocationScope = {
        ...client,
        client: undefined,
        thread: {
          threadId,
          providerSessionId: "provider:claude",
          providerInstanceId: claudeInstanceId,
        },
      };
      let eventOrdinal = 0;
      const seedRuns = (id: ThreadId, runs: ReadonlyArray<OrchestrationV2Run>) =>
        Effect.gen(function* () {
          const shell: OrchestrationV2ThreadShell = { ...baseShell, id };
          yield* projections.apply({
            id: EventId.make(`thread:${++eventOrdinal}`),
            type: "thread.created",
            threadId: id,
            occurredAt: requestedAt,
            payload: idleThreadProjection(shell).thread,
          });
          for (const run of runs) {
            yield* projections.apply({
              id: EventId.make(`run:${++eventOrdinal}`),
              type: "run.updated",
              threadId: id,
              runId: run.id,
              occurredAt: requestedAt,
              payload: run,
            });
          }
          return threadShellFromProjection({
            ...idleThreadProjection(shell),
            runs,
          });
        });
      const scopeFor = (id: ThreadId): McpInvocationContext.McpInvocationScope => ({
        ...scope,
        thread: { ...scope.thread!, threadId: id },
      });

      // Unheld queued wake run for the same provider passes.
      const ownQueuedId = ThreadId.make("thread:queued-owner:own");
      const ownQueuedShell = yield* seedRuns(ownQueuedId, [
        makeRun(ownQueuedId, { id: queuedRunId, status: "queued" }),
      ]);
      yield* assertLiveCaller({
        caller: ownQueuedShell,
        scope: scopeFor(ownQueuedId),
        threads,
        limits: {
          runtimeMode: ownQueuedShell.runtimeMode,
          interactionMode: ownQueuedShell.interactionMode,
        },
      });

      // A run that transitioned from queued to running before the run check still passes.
      const transitionedId = ThreadId.make("thread:queued-owner:transitioned");
      yield* seedRuns(transitionedId, [
        makeRun(transitionedId, { id: queuedRunId, status: "running", startedAt: requestedAt }),
      ]);
      const shellStillQueued: OrchestrationV2ThreadShell = {
        ...baseShell,
        id: transitionedId,
        status: "queued",
        latestRunId: queuedRunId,
        latestRunRequestedAt: requestedAt,
        latestRunCompletedAt: null,
      };
      yield* assertLiveCaller({
        caller: shellStillQueued,
        scope: scopeFor(transitionedId),
        threads,
        limits: {
          runtimeMode: shellStillQueued.runtimeMode,
          interactionMode: shellStillQueued.interactionMode,
        },
      });

      // Another provider queued a run behind Claude's queued wake run: Claude still passes.
      const multiQueuedId = ThreadId.make("thread:queued-owner:multi");
      const claudeQueued = makeRun(multiQueuedId, {
        id: RunId.make("run:claude-wake"),
        ordinal: 2,
        status: "queued",
      });
      const codexQueuedBehind = makeRun(multiQueuedId, {
        id: RunId.make("run:codex-followup"),
        ordinal: 3,
        status: "queued",
        providerInstanceId: codexInstanceId,
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5" },
      });
      const multiQueuedShell = yield* seedRuns(multiQueuedId, [claudeQueued, codexQueuedBehind]);
      expect(multiQueuedShell.latestRunId).toBe(codexQueuedBehind.id);
      yield* assertLiveCaller({
        caller: multiQueuedShell,
        scope: scopeFor(multiQueuedId),
        threads,
        limits: {
          runtimeMode: multiQueuedShell.runtimeMode,
          interactionMode: multiQueuedShell.interactionMode,
        },
      });

      // Another provider queued a run while thread.providerInstanceId still names Claude.
      const foreignQueuedId = ThreadId.make("thread:queued-owner:foreign");
      const foreignShell = yield* seedRuns(foreignQueuedId, [
        makeRun(foreignQueuedId, {
          id: queuedRunId,
          status: "queued",
          providerInstanceId: codexInstanceId,
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5" },
        }),
      ]);
      const foreignQueuedError = yield* assertLiveCaller({
        caller: foreignShell,
        scope: scopeFor(foreignQueuedId),
        threads,
        limits: {
          runtimeMode: foreignShell.runtimeMode,
          interactionMode: foreignShell.interactionMode,
        },
      }).pipe(Effect.flip);
      expect(foreignQueuedError.code).toBe("parent_not_active");

      // A held queued run cannot revive a stale caller even if a stale shell reported status queued.
      const heldQueuedId = ThreadId.make("thread:queued-owner:held");
      yield* seedRuns(heldQueuedId, [
        makeRun(heldQueuedId, { id: queuedRunId, status: "queued", queueHeld: true }),
      ]);
      const heldError = yield* assertLiveCaller({
        caller: { ...shellStillQueued, id: heldQueuedId },
        scope: scopeFor(heldQueuedId),
        threads,
        limits: {
          runtimeMode: shellStillQueued.runtimeMode,
          interactionMode: shellStillQueued.interactionMode,
        },
      }).pipe(Effect.flip);
      expect(heldError.code).toBe("parent_not_active");
    }).pipe(Effect.provide(makeThreadsLayer())),
);

it.effect("tells callers when an environmentId was passed as threadId", () =>
  Effect.gen(function* () {
    const error = yield* readBare([], client, ThreadId.make(client.environmentId));

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toContain("this environment's id, not a thread id");
    expect(error.message).toContain("t3-thread://v2/<environmentId>/<threadId>");
    expect(error.message).not.toContain("t3_environment_links");
  }),
);
