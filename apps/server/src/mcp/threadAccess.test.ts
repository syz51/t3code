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
  resolveThreadShell,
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

const seedThreads = (existing: ReadonlyArray<ThreadId>) =>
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
  });

const readSeeded = (
  existing: ReadonlyArray<ThreadId>,
  scope: McpInvocationContext.McpInvocationScope = client,
  threadId: ThreadId = bareId,
) =>
  seedThreads(existing).pipe(
    Effect.andThen(readThread(threadId)),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provide(makeThreadsLayer()),
  );

const readBare = (
  existing: ReadonlyArray<ThreadId>,
  scope: McpInvocationContext.McpInvocationScope = client,
  threadId: ThreadId = bareId,
) =>
  seedThreads(existing).pipe(
    Effect.andThen(readThread(threadId).pipe(Effect.flip)),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provide(makeThreadsLayer()),
  );

it.effect(
  "resolves bare uuids, context ids, and decoded delegated/project ids to stored threads",
  () =>
    Effect.gen(function* () {
      const mcpStored = ThreadId.make(`mcp:${bareId}`);
      const delegatedCommand = `command:mcp:${bareId}:delegate-task:${bareId}`;
      const delegatedStored = ThreadId.make(
        `thread:delegated-task:${encodeURIComponent(delegatedCommand)}`,
      );
      const projectStored = ThreadId.make(
        `thread:project:${encodeURIComponent("mcp:proj-1")}:${bareId}`,
      );
      const launchHash = "a".repeat(64);
      const launchStored = ThreadId.make(`mcp:launch:${launchHash}`);

      const fromBareMcp = yield* readSeeded([mcpStored], client, bareId);
      expect(fromBareMcp.projection.thread.id).toBe(mcpStored);

      const fromUrlEncodedMcp = yield* readSeeded(
        [mcpStored],
        client,
        ThreadId.make(encodeURIComponent(mcpStored)),
      );
      expect(fromUrlEncodedMcp.projection.thread.id).toBe(mcpStored);

      const fromContextId = yield* readSeeded([bareId], client, ThreadId.make(`thread_${bareId}`));
      expect(fromContextId.projection.thread.id).toBe(bareId);

      const fromDecodedDelegated = yield* readSeeded(
        [delegatedStored],
        client,
        ThreadId.make(`thread:delegated-task:${delegatedCommand}`),
      );
      expect(fromDecodedDelegated.projection.thread.id).toBe(delegatedStored);

      const fromPrefixlessDelegated = yield* readSeeded(
        [delegatedStored],
        client,
        ThreadId.make(`delegated-task:${delegatedCommand}`),
      );
      expect(fromPrefixlessDelegated.projection.thread.id).toBe(delegatedStored);

      const fromEncodedPrefixlessDelegated = yield* readSeeded(
        [delegatedStored],
        client,
        ThreadId.make(`delegated-task:${encodeURIComponent(delegatedCommand)}`),
      );
      expect(fromEncodedPrefixlessDelegated.projection.thread.id).toBe(delegatedStored);

      const fromBareUuidDelegated = yield* readSeeded([delegatedStored], client, bareId);
      expect(fromBareUuidDelegated.projection.thread.id).toBe(delegatedStored);

      const fromBareUuidProject = yield* readSeeded([projectStored], client, bareId);
      expect(fromBareUuidProject.projection.thread.id).toBe(projectStored);

      const fromDecodedProject = yield* readSeeded(
        [projectStored],
        client,
        ThreadId.make(`thread:project:mcp:proj-1:${bareId}`),
      );
      expect(fromDecodedProject.projection.thread.id).toBe(projectStored);

      const fromPrefixlessDecodedProject = yield* readSeeded(
        [projectStored],
        client,
        ThreadId.make(`project:mcp:proj-1:${bareId}`),
      );
      expect(fromPrefixlessDecodedProject.projection.thread.id).toBe(projectStored);

      const fromPrefixlessEncodedProject = yield* readSeeded(
        [projectStored],
        client,
        ThreadId.make(`project:${encodeURIComponent("mcp:proj-1")}:${bareId}`),
      );
      expect(fromPrefixlessEncodedProject.projection.thread.id).toBe(projectStored);

      const mcpCreatedStored = ThreadId.make(
        `thread:mcp:${encodeURIComponent("provider-session:sess-1")}:req-1:0`,
      );
      const fromDecodedMcpCreated = yield* readSeeded(
        [mcpCreatedStored],
        client,
        ThreadId.make("thread:mcp:provider-session:sess-1:req-1:0"),
      );
      expect(fromDecodedMcpCreated.projection.thread.id).toBe(mcpCreatedStored);

      const fromLaunchHash = yield* readSeeded([launchStored], client, ThreadId.make(launchHash));
      expect(fromLaunchHash.projection.thread.id).toBe(launchStored);
    }),
);

it.effect(
  "propagates listActiveShellIndex errors from resolveThreadShell instead of failing open",
  () =>
    Effect.gen(function* () {
      const readError = new Orchestrator.OrchestratorProjectionError({
        threadId: ThreadId.make("thread:shell"),
        cause: new Error("sqlite busy"),
      });
      const error = yield* resolveThreadShell(
        {
          getThreadShell: () => Effect.succeed(null),
          listActiveShellIndex: () => Effect.fail(readError),
        },
        bareId,
      ).pipe(Effect.flip);
      expect(error).toBe(readError);
    }),
);

it.effect(
  "keeps exact matches over aliases and refuses ambiguous or unmatched ids with guidance",
  () =>
    Effect.gen(function* () {
      const mcpStored = ThreadId.make(`mcp:${bareId}`);
      const exactMatch = yield* readSeeded([bareId, mcpStored], client, bareId);
      expect(exactMatch.projection.thread.id).toBe(bareId);

      const projectA = ThreadId.make(
        `thread:project:${encodeURIComponent("mcp:proj-a")}:${bareId}`,
      );
      const projectB = ThreadId.make(
        `thread:project:${encodeURIComponent("mcp:proj-b")}:${bareId}`,
      );
      const ambiguous = yield* readBare([projectA, projectB], client, bareId);
      expect(ambiguous.code).toBe("thread_not_found");
      expect(ambiguous.message).toContain("matches multiple threads");
      expect(ambiguous.message).toContain(projectA);
      expect(ambiguous.message).toContain(projectB);
      expect(ambiguous.message).toContain("t3-thread://v2/<environmentId>/<threadId>");

      const missing = yield* readBare(
        [],
        client,
        ThreadId.make("delegated-task:command:mcp:missing"),
      );
      expect(missing.code).toBe("thread_not_found");
      expect(missing.message).toContain("thread:delegated-task:<encodedCommandId>");
      expect(missing.message).toContain("thread:project:<encodedProjectId>:<uuid>");
      expect(missing.message).toContain("mcp:<uuid>");
      expect(missing.message).toContain("t3-thread://v2/<environmentId>/<threadId>");
      expect(missing.message).toContain(linksHint);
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
