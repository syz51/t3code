import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  CommandId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import {
  compactDynamicToolOutput,
  htmlRenderFromToolItem,
  mcpAppFromToolItem,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import type * as Tracer from "effect/Tracer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { encodeThreadHistoryCursor } from "./threadHistoryPaging.ts";
import * as WireProjection from "./WireProjection.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import {
  makeDynamicToolItem,
  makeMessage,
  makeNode,
  makePersistenceLayers,
  makeProviderThread,
  makeRun,
  makeThread as makeFixtureThread,
  messageUpdatedEvent,
  nodeUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  TEST_MODEL_SELECTION,
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProjectionReplay from "../../testkit/ProjectionReplay.ts";

const database = SqlitePersistence.layerMemory;
const eventStoreProvided = EventStore.layer.pipe(Layer.provideMerge(database));
const projectionStoreProvided = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(database),
);
const stores = Layer.mergeAll(database, eventStoreProvided, projectionStoreProvided);
const layerTest = Layer.mergeAll(
  stores,
  OrchestrationEventStore.layer.pipe(Layer.provide(database)),
  EventSink.layer.pipe(Layer.provide(stores)),
  ProjectionMaintenance.layer.pipe(Layer.provide(stores)),
);

const providerInstanceId = ProviderInstanceId.make("codex");
const providerDriver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };

function makeThread(threadId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread {
  return {
    id: threadId,
    projectId: ProjectId.make(`project:${threadId}`),
    title: "Turn item compaction",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function threadCreated(thread: OrchestrationV2AppThread, now: DateTime.Utc) {
  return {
    id: EventId.make("event:turn-item-compaction:thread"),
    type: "thread.created",
    threadId: thread.id,
    providerInstanceId,
    occurredAt: now,
    payload: thread,
  } satisfies OrchestrationV2DomainEvent;
}

const itemSpecs = [
  { key: "command", type: "command_execution", ordinal: 10 },
  { key: "reasoning", type: "reasoning", ordinal: 20 },
  { key: "todo", type: "todo_list", ordinal: 30 },
  { key: "commanded", type: "command_execution", ordinal: 40 },
] as const;

function itemEvent(
  threadId: ThreadId,
  now: DateTime.Utc,
  spec: (typeof itemSpecs)[number],
  revision: number,
  eventId = `event:turn-item-compaction:${spec.key}:${revision}`,
): OrchestrationV2DomainEvent {
  const id = TurnItemId.make(`turn-item:compaction:${spec.key}`);
  const growing = `${spec.key}:${revision}:` + "x".repeat((revision + 1) * 192);
  const completed = revision === 69;
  const base = {
    id,
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: spec.ordinal,
    status: completed ? ("completed" as const) : ("running" as const),
    title: spec.key,
    startedAt: now,
    completedAt: completed ? now : null,
    updatedAt: now,
  };
  let payload: OrchestrationV2TurnItem;
  switch (spec.type) {
    case "command_execution":
      payload = {
        ...base,
        type: "command_execution",
        input: `run ${spec.key}`,
        output: growing,
      };
      break;
    case "reasoning":
      payload = { ...base, type: "reasoning", text: growing, streaming: !completed };
      break;
    case "todo_list":
      payload = {
        ...base,
        type: "todo_list",
        planId: PlanId.make("plan:turn-item-compaction"),
        steps: [{ id: "step", text: growing, status: completed ? "completed" : "running" }],
        explanation: growing,
      };
      break;
  }
  return {
    id: EventId.make(eventId),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload,
  };
}

function subagentEvents(
  threadId: ThreadId,
  now: DateTime.Utc,
  revision: number,
  eventSuffix = String(revision),
): ReadonlyArray<OrchestrationV2DomainEvent> {
  const id = NodeId.make("subagent:turn-item-compaction");
  const prompt = revision === 0 ? "Review prompt A. ".repeat(40) : "Review prompt B. ".repeat(40);
  const progress = `Review progress ${revision}`;
  return [
    {
      id: EventId.make(`event:turn-item-compaction:subagent:${eventSuffix}`),
      type: "subagent.updated",
      threadId,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: null,
        parentNodeId: NodeId.make("node:turn-item-compaction-parent"),
        origin: "provider_native",
        createdBy: "agent",
        driver: providerDriver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: {
          driver: providerDriver,
          nativeId: "compaction-review",
          strength: "strong",
        },
        prompt,
        progress,
        title: "Review",
        model: null,
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    },
    {
      id: EventId.make(`event:turn-item-compaction:subagent-item:${eventSuffix}`),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("turn-item:compaction:subagent"),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 50,
        status: "running",
        title: "Review",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: id,
        origin: "provider_native",
        driver: providerDriver,
        providerInstanceId,
        childThreadId: null,
        prompt,
        progress,
        result: null,
      },
    },
  ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>;
}

const insertRunningRunUpdate = (threadId: ThreadId) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly sequence: number }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        'event:prune:run-running', 'thread', ${threadId},
        (SELECT MAX(stream_version) + 1 FROM orchestration_events WHERE stream_id = ${threadId}),
        'run.updated', '2026-11-01T00:00:00.000Z', 'server', '{"status":"running"}', '{}', 2
      ) RETURNING sequence
    `,
  );

const remainingEventIds = (threadId: ThreadId) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly event_id: string }>`
      SELECT event_id FROM orchestration_events WHERE stream_id = ${threadId} ORDER BY sequence
    `,
  ).pipe(Effect.map((rows) => rows.map((row) => row.event_id)));

it.effect.each([false, true])(
  "prunes events the projections cover once the retained day has passed (offline=%s)",
  (offline) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:prune");
      yield* sink.write({ events: [threadCreated(makeThread(threadId, now), now)] });
      for (const revision of [0, 1, 2]) {
        yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[0], revision)] });
      }
      yield* sink.write({ events: subagentEvents(threadId, now, 0) });
      yield* insertRunningRunUpdate(threadId);
      yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[1], 0)] });

      // The first pass only marks the head; nothing is a day old yet.
      assert.equal((yield* prune()).deletedEventCount, 0);
      const markedThrough = yield* eventStore.latestSequence();

      // Repeating prompt A borrows it from the anchors written before the mark.
      yield* sink.write({ events: subagentEvents(threadId, now, 0, "repeat") });
      yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[0], 3)] });
      const highWater = yield* eventStore.latestSequence();
      const projection = yield* projections.getThreadProjection(threadId);

      // Before the day passes, only the command's middle updates go; its first and newest stay.
      yield* TestClock.adjust("23 hours");
      assert.equal((yield* prune()).deletedEventCount, 2);
      assert.notInclude(yield* remainingEventIds(threadId), "event:turn-item-compaction:command:1");
      assert.include(yield* remainingEventIds(threadId), "event:turn-item-compaction:command:0");
      yield* TestClock.adjust("1 hour");
      assert.equal((yield* prune()).deletedEventCount, 2);

      assert.deepEqual(yield* remainingEventIds(threadId), [
        "event:turn-item-compaction:thread",
        "event:turn-item-compaction:subagent:0",
        "event:turn-item-compaction:subagent-item:0",
        "event:prune:run-running",
        "event:turn-item-compaction:subagent:repeat",
        "event:turn-item-compaction:subagent-item:repeat",
        "event:turn-item-compaction:command:3",
      ]);
      assert.equal(yield* events.prunedThroughSequence, markedThrough);
      assert.equal(yield* eventStore.latestSequence(), highWater);
      assert.equal(yield* eventStore.latestSequence({ threadId }), highWater);
      assert.deepEqual(yield* projections.getThreadProjection(threadId), projection);
      const repeated = yield* eventStore
        .read({ threadId, eventType: "subagent.updated", afterSequence: markedThrough })
        .pipe(Stream.runCollect);
      assert.deepEqual(
        Array.from(repeated, (stored) =>
          stored.event.type === "subagent.updated" ? stored.event.payload.prompt : null,
        ),
        ["Review prompt A. ".repeat(40)],
      );
    }).pipe(Effect.provide(layerTest)),
);

function nodeEvent(
  threadId: ThreadId,
  now: DateTime.Utc,
  revision: number,
): OrchestrationV2DomainEvent {
  const nodeId = NodeId.make("node:superseded");
  const runId = RunId.make("run:superseded");
  return {
    id: EventId.make(`event:superseded:node:${revision}`),
    type: "node.updated",
    threadId,
    runId,
    nodeId,
    driver: providerDriver,
    occurredAt: now,
    payload: {
      id: nodeId,
      threadId,
      runId,
      rootNodeId: nodeId,
      parentNodeId: null,
      kind: "subagent",
      status: revision === 2 ? "completed" : "running",
      countsForRun: false,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: revision === 2 ? now : null,
    },
  };
}

it.effect("drops superseded updates an hour after the pass that marked them", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:superseded");
    yield* sink.write({ events: [threadCreated(makeThread(threadId, now), now)] });
    for (const revision of [0, 1, 2, 3]) {
      yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[0], revision)] });
    }
    for (const revision of [0, 1, 2]) {
      yield* sink.write({
        events: [itemEvent(threadId, now, itemSpecs[3], revision)],
        commandId: CommandId.make(`command:superseded:${revision}`),
      });
      yield* sink.write({ events: [nodeEvent(threadId, now, revision)] });
    }
    // b2 and b3 borrow prompt B from b1, so b1 stays although a newer update replaces it.
    for (const [revision, suffix] of [
      [0, "a0"],
      [1, "b1"],
      [1, "b2"],
      [1, "b3"],
    ] as const) {
      yield* sink.write({ events: subagentEvents(threadId, now, revision, suffix) });
    }

    assert.equal((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
    assert.equal((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
    yield* TestClock.adjust("1 hour");
    assert.equal((yield* maintenance.pruneEventStore()).deletedEventCount, 4);

    const remaining = yield* remainingEventIds(threadId);
    for (const dropped of [
      "event:turn-item-compaction:command:1",
      "event:turn-item-compaction:command:2",
      "event:superseded:node:1",
      "event:turn-item-compaction:subagent-item:b2",
    ]) {
      assert.notInclude(remaining, dropped);
    }
    for (const kept of [
      "event:turn-item-compaction:command:0",
      "event:turn-item-compaction:command:3",
      "event:turn-item-compaction:commanded:1",
      "event:superseded:node:0",
      "event:superseded:node:2",
      "event:turn-item-compaction:subagent-item:b1",
      "event:turn-item-compaction:subagent-item:b3",
    ]) {
      assert.include(remaining, kept);
    }
  }).pipe(Effect.provide(layerTest)),
);

function commandEvent(
  threadId: ThreadId,
  now: DateTime.Utc,
  key: string,
  status: "running" | "completed",
  output: unknown,
  toolName = "view_image",
): OrchestrationV2DomainEvent {
  const tool =
    typeof output === "string"
      ? { type: "command_execution" as const, input: `run ${key}`, output }
      : { type: "dynamic_tool" as const, toolName, input: {}, output };
  return {
    id: EventId.make(`event:settled:${threadId}:${key}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(`turn-item:settled:${threadId}:${key}`),
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 100,
      status,
      title: key,
      startedAt: now,
      completedAt: status === "completed" ? now : null,
      updatedAt: now,
      ...tool,
    },
  };
}

it.effect(
  "trims tool output and deletes finished reasoning of threads settled for seven days",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const output = "head:" + "x".repeat(40_000) + ":tail";
      const settledId = ThreadId.make("thread:settled");
      const createdAt = yield* DateTime.now;
      const settled = {
        ...makeThread(settledId, createdAt),
        settledOverride: "settled" as const,
        settledAt: createdAt,
      };
      yield* sink.write({
        events: [
          { ...threadCreated(settled, createdAt), id: EventId.make("e:s") },
          commandEvent(settledId, createdAt, "done", "completed", output),
          commandEvent(settledId, createdAt, "stuck", "running", output),
          itemEvent(settledId, createdAt, itemSpecs[1], 69),
          commandEvent(settledId, createdAt, "structured", "completed", [
            { type: "text", text: output },
          ]),
          commandEvent(settledId, createdAt, "structured-small", "completed", [
            { type: "text", text: "short" },
          ]),
        ],
      });
      const smallStructuredBefore = (yield* projections.getThreadProjection(
        settledId,
      )).turnItems.find((item) => item.id.endsWith(":structured-small"));
      const activeId = ThreadId.make("thread:active");
      yield* sink.write({
        events: [
          { ...threadCreated(makeThread(activeId, createdAt), createdAt), id: EventId.make("e:a") },
          commandEvent(activeId, createdAt, "done", "completed", output),
        ],
      });
      const active = yield* projections.getThreadProjection(activeId);
      yield* TestClock.adjust("6 days");
      const recentId = ThreadId.make("thread:recent");
      const recentAt = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            ...threadCreated(
              {
                ...makeThread(recentId, recentAt),
                settledOverride: "settled",
                settledAt: recentAt,
              },
              recentAt,
            ),
            id: EventId.make("e:r"),
          },
          commandEvent(recentId, recentAt, "done", "completed", output),
        ],
      });
      const recent = yield* projections.getThreadProjection(recentId);
      yield* TestClock.adjust("25 hours");

      const pass = yield* maintenance.pruneEventStore();
      assert.equal(pass.compactedTurnItemCount, 2);
      // 1 deleted reasoning item + 1 deleted turn_item_positions row.
      assert.equal(pass.purgedRowCount, 2);
      const items = (yield* projections.getThreadProjection(settledId)).turnItems;
      const outputOf = (key: string) => {
        const item = items.find((entry) => entry.id.endsWith(`:${key}`));
        return item?.type === "command_execution" ? item.output : undefined;
      };
      const trimmed = outputOf("done") ?? "";
      assert.isTrue(trimmed.startsWith("head:" + "x".repeat(8187)));
      assert.isTrue(trimmed.endsWith("x".repeat(8187) + ":tail"));
      assert.include(trimmed, "removed 23626 characters");
      assert.equal(outputOf("stuck"), output);
      assert.isUndefined(items.find((item) => item.type === "reasoning"));
      const remainingPositions = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_v2_turn_item_positions
      WHERE thread_id = ${settledId} AND turn_item_id = 'turn-item:compaction:reasoning'
    `;
      assert.equal(remainingPositions[0]?.count, 0);
      const structuredAfter = items.find((item) => item.id.endsWith(":structured"));
      assert.equal(structuredAfter?.type, "dynamic_tool");
      const structuredBlock =
        structuredAfter?.type === "dynamic_tool" && Array.isArray(structuredAfter.output)
          ? (structuredAfter.output[0] as { type: string; text: string })
          : undefined;
      assert.equal(structuredBlock?.type, "text");
      assert.isTrue(structuredBlock?.text.startsWith("head:" + "x".repeat(4091)));
      assert.isTrue(structuredBlock?.text.endsWith("x".repeat(4091) + ":tail"));
      assert.include(structuredBlock?.text ?? "", "removed 31818 characters");
      assert.deepEqual(
        items.find((item) => item.id.endsWith(":structured-small")),
        smallStructuredBefore,
      );
      assert.deepEqual(yield* projections.getThreadProjection(recentId), recent);
      assert.deepEqual(yield* projections.getThreadProjection(activeId), active);

      const second = yield* maintenance.pruneEventStore();
      assert.equal(second.compactedTurnItemCount, 0);
      assert.equal(second.purgedRowCount, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "compacts structured dynamic_tool object and array outputs while preserving UI metadata",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const threadId = ThreadId.make("thread:structured");
      const createdAt = yield* DateTime.now;
      const settled = {
        ...makeThread(threadId, createdAt),
        settledOverride: "settled" as const,
        settledAt: createdAt,
      };
      const fileContent = "start:" + "f".repeat(30_000) + ":end";
      const imageBase64 = "A".repeat(40_000);
      const wideMessages = Array.from({ length: 120 }, (_, index) => ({
        id: `msg-${index}`,
        role: "assistant",
        text: `message ${index}: ` + "m".repeat(250),
      }));
      const threadReadStructured = {
        thread: { threadId: "thread:referenced" },
        messages: wideMessages,
      };
      const mcpAppRef = {
        attachmentId: "att-app-1",
        server: "demo",
        tool: "chart",
        resourceUri: "ui://demo/chart",
      };
      const htmlRenderRef = {
        attachmentId: "att-html-1",
        title: "Report",
        height: 400,
      };

      yield* sink.write({
        events: [
          { ...threadCreated(settled, createdAt), id: EventId.make("e:structured:thread") },
          commandEvent(
            threadId,
            createdAt,
            "read-file",
            "completed",
            {
              type: "text",
              file: { filePath: "/repo/index.ts", content: fileContent, numLines: 900 },
            },
            "Read",
          ),
          commandEvent(
            threadId,
            createdAt,
            "images",
            "completed",
            [
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: imageBase64 },
              },
              { type: "image", mimeType: "image/jpeg", data: imageBase64 },
              { type: "text", text: "captured screenshot" },
            ],
            "cua_repl.js",
          ),
          commandEvent(
            threadId,
            createdAt,
            "mcp-duplicate",
            "completed",
            {
              content: JSON.stringify(threadReadStructured),
              structuredContent: threadReadStructured,
            },
            "mcp__t3-code__t3_thread_read",
          ),
          commandEvent(
            threadId,
            createdAt,
            "wide-object",
            "completed",
            { pull_request: { number: 42 }, comments: wideMessages },
            "codex_apps.github.fetch_pr",
          ),
          commandEvent(
            threadId,
            createdAt,
            "wide-error",
            "completed",
            { isError: true, comments: wideMessages },
            "codex_apps.github.fetch_pr",
          ),
          commandEvent(
            threadId,
            createdAt,
            "mcp-app",
            "completed",
            {
              [MCP_APP_OUTPUT_KEY]: mcpAppRef,
              result: [{ type: "image", mimeType: "image/png", data: imageBase64 }],
            },
            "demo.chart",
          ),
          commandEvent(
            threadId,
            createdAt,
            "multi-text-blocks",
            "completed",
            [
              { type: "text", text: "block-1\n" + "b".repeat(8000) },
              { type: "text", text: "block-2\n" + "c".repeat(8000) },
              { type: "text", text: "block-3\n" + "d".repeat(8000) },
            ],
            "cua_repl.js",
          ),
          commandEvent(
            threadId,
            createdAt,
            "html-render",
            "completed",
            { htmlRender: htmlRenderRef, logs: "z".repeat(30_000) },
            "t3-code.html_render",
          ),
        ],
      });

      yield* TestClock.adjust("8 days");
      assert.equal((yield* maintenance.pruneEventStore()).compactedTurnItemCount, 8);

      const items = (yield* projections.getThreadProjection(threadId)).turnItems;
      const itemOf = (key: string) => {
        const found = items.find((entry) => entry.id.endsWith(`:${key}`));
        assert.equal(found?.type, "dynamic_tool");
        if (found?.type !== "dynamic_tool") throw new Error(`Missing dynamic_tool ${key}`);
        return found;
      };

      // Read-style nested object keeps metadata and trims file.content.
      const readItem = itemOf("read-file");
      const readOut = readItem.output as {
        type: string;
        file: { filePath: string; content: string; numLines: number };
      };
      assert.equal(readOut.file.filePath, "/repo/index.ts");
      assert.equal(readOut.file.numLines, 900);
      assert.isTrue(readOut.file.content.startsWith("start:" + "f".repeat(4090)));
      assert.isTrue(readOut.file.content.endsWith("f".repeat(4090) + ":end"));
      assert.include(readOut.file.content, "removed 21818 characters");

      // Embedded base64 images become text notices so clients do not request missing assets.
      const imageItem = itemOf("images");
      assert.deepEqual(toolOutputImages(imageItem.output), []);
      assert.isTrue(Array.isArray(imageItem.output));
      const imageBlocks = imageItem.output as Array<{ type: string; text: string }>;
      assert.equal(imageBlocks.length, 3);
      assert.include(imageBlocks[0]?.text ?? "", "removed an image (image/png, 40000 base64");
      assert.include(imageBlocks[1]?.text ?? "", "removed an image (image/jpeg, 40000 base64");
      assert.equal(imageBlocks[2]?.text, "captured screenshot");

      // MCP content + structuredContent drops the huge duplicate and preserves thread metadata.
      const mcpDupItem = itemOf("mcp-duplicate");
      assert.isAtMost(JSON.stringify(mcpDupItem.output).length, 17_408);
      assert.deepEqual(compactDynamicToolOutput(mcpDupItem.output), {
        thread: { threadId: "thread:referenced" },
      });

      // Wide object with no single huge string still compacts under the limit.
      const wideItem = itemOf("wide-object");
      assert.equal(typeof wideItem.output, "string");
      assert.isAtMost((wideItem.output as string).length, 17_408);
      assert.include(wideItem.output as string, "T3 Code removed");

      // Error flag is preserved across wide-object compaction.
      const wideErrorItem = itemOf("wide-error");
      assert.isAtMost(JSON.stringify(wideErrorItem.output).length, 17_408);
      assert.equal(compactDynamicToolOutput(wideErrorItem.output)?.isError, true);

      // MCP app reference stays intact while its bulky result is compacted.
      const mcpAppItem = itemOf("mcp-app");
      assert.deepEqual(mcpAppFromToolItem(mcpAppItem), mcpAppRef);
      assert.isAtMost(JSON.stringify(mcpAppItem.output).length, 17_408);

      // Multi-block text arrays flatten to readable text instead of escaped JSON.
      const multiBlockItem = itemOf("multi-text-blocks");
      assert.equal(typeof multiBlockItem.output, "string");
      assert.isTrue((multiBlockItem.output as string).startsWith("block-1\n"));
      assert.isAtMost((multiBlockItem.output as string).length, 17_408);
      assert.include(multiBlockItem.output as string, "T3 Code removed");

      // HTML render reference stays intact for timeline rendering and attachment retention.
      const htmlRenderItem = itemOf("html-render");
      assert.deepEqual(htmlRenderFromToolItem(htmlRenderItem), htmlRenderRef);
      assert.isAtMost(JSON.stringify(htmlRenderItem.output).length, 17_408);

      // Every compacted item projects cleanly for both wire snapshots and on-demand detail fetches.
      for (const item of items) {
        const wire = WireProjection.projectTurnItemForWire(item);
        const detail = WireProjection.projectTurnItemForDetail(item);
        assert.equal(wire.id, item.id);
        assert.equal(detail.id, item.id);
      }

      // Idempotent on a second pass.
      assert.equal((yield* maintenance.pruneEventStore()).compactedTurnItemCount, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("backfills already-settled threads past the v1 watermark without rescanning", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const sql = yield* SqlClient.SqlClient;
    const createdAt = yield* DateTime.now;
    const oldThreadId = ThreadId.make("thread:backfill-old");
    const oldSettled = {
      ...makeThread(oldThreadId, createdAt),
      settledOverride: "settled" as const,
      settledAt: createdAt,
    };
    yield* sink.write({
      events: [
        { ...threadCreated(oldSettled, createdAt), id: EventId.make("e:bf:old") },
        commandEvent(
          oldThreadId,
          createdAt,
          "img",
          "completed",
          [{ type: "image", mimeType: "image/jpeg", data: "B".repeat(50_000) }],
          "cua_repl.js",
        ),
      ],
    });

    // Simulate a database already compacted past oldThreadId under the v1 text-only watermark.
    yield* TestClock.adjust("1 day");
    const v1WatermarkAt = yield* DateTime.now;
    yield* sql`
      INSERT INTO orchestration_v2_projection_metadata (
        projection_name, schema_version, last_sequence, updated_at
      )
      VALUES (
        'turn-items-compacted-before',
        ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
        0,
        ${DateTime.formatIso(v1WatermarkAt)}
      )
    `;

    const newerThreadId = ThreadId.make("thread:backfill-new");
    const newerSettled = {
      ...makeThread(newerThreadId, v1WatermarkAt),
      settledOverride: "settled" as const,
      settledAt: v1WatermarkAt,
    };
    yield* sink.write({
      events: [
        { ...threadCreated(newerSettled, v1WatermarkAt), id: EventId.make("e:bf:new") },
        commandEvent(
          newerThreadId,
          v1WatermarkAt,
          "img",
          "completed",
          [{ type: "image", mimeType: "image/png", data: "C".repeat(50_000) }],
          "cua_repl.js",
        ),
      ],
    });

    // At +7.5 days, oldThreadId is >=7d old (behind v1 watermark) while newerThreadId is 6.5d old.
    yield* TestClock.adjust("156 hours");
    assert.equal((yield* maintenance.pruneEventStore()).compactedTurnItemCount, 1);

    const oldItem = (yield* projections.getThreadProjection(oldThreadId)).turnItems[0];
    assert.equal(oldItem?.type, "dynamic_tool");
    assert.deepEqual(
      oldItem?.type === "dynamic_tool" ? toolOutputImages(oldItem.output) : null,
      [],
    );
    const v2Watermark = yield* sql<{ readonly updated_at: string }>`
      SELECT updated_at FROM orchestration_v2_projection_metadata
      WHERE projection_name = 'turn-items-compacted-before-v2'
    `;
    assert.equal(v2Watermark.length, 1);

    // A second immediate pass does not rescan turn items of already-backfilled threads.
    let turnItemScans = 0;
    const countTurnItemScans: Statement.Transformer = (statement) => {
      const [query] = statement.compile();
      if (query.includes("FROM orchestration_v2_projection_turn_items")) {
        turnItemScans += 1;
      }
      return Effect.succeed(statement);
    };
    const secondPass = yield* maintenance
      .pruneEventStore()
      .pipe(Effect.provideService(Statement.CurrentTransformer, countTurnItemScans));
    assert.equal(secondPass.compactedTurnItemCount, 0);
    assert.equal(turnItemScans, 0);

    // Once newerThreadId ages past 7 days, only it is compacted.
    yield* TestClock.adjust("1 day");
    assert.equal((yield* maintenance.pruneEventStore()).compactedTurnItemCount, 1);
    const newerItem = (yield* projections.getThreadProjection(newerThreadId)).turnItems[0];
    assert.equal(newerItem?.type, "dynamic_tool");
    assert.deepEqual(
      newerItem?.type === "dynamic_tool" ? toolOutputImages(newerItem.output) : null,
      [],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { offline: false, otherStreams: 0 },
  { offline: true, otherStreams: 0 },
  // Online cleanup reads stream heads a page at a time, newest stream key first.
  { offline: false, otherStreams: 600 },
])(
  "keeps the anchor a retained stream head borrows from (offline=$offline, other streams=$otherStreams)",
  ({ offline, otherStreams }) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:prune-head");
      // Half sort above the thread kind and half above this stream, so the walk crosses both.
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${otherStreams})
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        )
        SELECT
          'event:other-stream:' || i, CASE WHEN i % 2 = 0 THEN 'zz-other' ELSE 'thread' END,
          'thread:zz-other-' || i, 1, 'message.updated', ${DateTime.formatIso(now)}, 'server',
          '{}', '{}', 2
        FROM n
        WHERE ${otherStreams} > 0
      `;
      yield* sink.write({ events: [threadCreated(makeThread(threadId, now), now)] });
      yield* sink.write({ events: subagentEvents(threadId, now, 0) });
      // The stream's newest row borrows prompt A, so it is kept below the boundary.
      yield* sink.write({ events: subagentEvents(threadId, now, 0, "repeat") });
      yield* prune();
      yield* TestClock.adjust("1 day");
      assert.isAbove((yield* prune()).deletedEventCount, 0);

      assert.include(
        yield* remainingEventIds(threadId),
        "event:turn-item-compaction:subagent-item:0",
      );
      const stored = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
      const head = Array.from(stored).at(-1)?.event;
      assert.deepEqual(
        head?.type === "turn-item.updated" && head.payload.type === "subagent"
          ? head.payload.prompt
          : null,
        "Review prompt A. ".repeat(40),
      );
    }).pipe(Effect.provide(layerTest)),
);

function messageUpdated(threadId: ThreadId, now: DateTime.Utc, text: string) {
  return {
    id: EventId.make(`event:purge:${threadId}:message`),
    type: "message.updated",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: MessageId.make(`message:${threadId}`),
      threadId,
      runId: null,
      nodeId: null,
      role: "user",
      text,
      attachments: [],
      streaming: false,
      createdAt: now,
      updatedAt: now,
    },
  } satisfies OrchestrationV2DomainEvent;
}

const writeThread = (thread: OrchestrationV2AppThread, now: DateTime.Utc) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) =>
    Effect.gen(function* () {
      yield* sink.write({
        events: [{ ...threadCreated(thread, now), id: EventId.make(`event:purge:${thread.id}`) }],
      });
      yield* sink.write({ events: [messageUpdated(thread.id, now, `secret in ${thread.id}`)] });
      yield* sink.write({
        events: [itemEvent(thread.id, now, itemSpecs[0], 0, `event:purge:${thread.id}:item`)],
      });
    }),
  );

const deleteThread = (thread: OrchestrationV2AppThread, now: DateTime.Utc) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) =>
    sink.write({
      events: [
        {
          id: EventId.make(`event:purge:${thread.id}:deleted`),
          type: "thread.deleted",
          threadId: thread.id,
          providerInstanceId,
          occurredAt: now,
          payload: { ...thread, deletedAt: now, updatedAt: now },
        },
      ],
    }),
  );

const contentRowCount = (threadId: ThreadId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.forEach(ProjectionMaintenance.DELETED_THREAD_CONTENT_TABLES, (table) =>
      sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM ${sql(table)} WHERE thread_id = ${threadId}
        `.pipe(Effect.map((rows) => rows[0]?.count ?? 0)),
    ),
  ).pipe(Effect.map((counts) => counts.reduce((sum, count) => sum + count, 0)));

const searchMatches = (text: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_v2_message_search
      WHERE orchestration_v2_message_search MATCH ${`"${text}"`}
    `,
  ).pipe(Effect.map((rows) => rows[0]?.count ?? 0));

it.effect("a deleted thread keeps only its tombstone", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const deleted = makeThread(ThreadId.make("thread:purge-deleted"), now);
    const live = makeThread(ThreadId.make("thread:purge-live"), now);
    yield* writeThread(deleted, now);
    yield* writeThread(live, now);
    const liveProjection = yield* projections.getThreadProjection(live.id);
    assert.equal(yield* searchMatches("secret in thread:purge-deleted"), 1);

    yield* deleteThread(deleted, now);
    assert.isAbove(yield* maintenance.purgeDeletedThread(deleted.id), 0);

    assert.equal(yield* contentRowCount(deleted.id), 0);
    assert.equal(yield* searchMatches("secret in thread:purge-deleted"), 0);
    assert.deepEqual(yield* remainingEventIds(deleted.id), [
      "event:purge:thread:purge-deleted",
      "event:purge:thread:purge-deleted:deleted",
    ]);
    const tombstone = yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly deleted_at: string | null; readonly title: string }>`
        SELECT deleted_at, title FROM orchestration_v2_projection_threads
        WHERE thread_id = ${deleted.id}
      `,
    );
    assert.isNotNull(tombstone[0]?.deleted_at ?? null);
    assert.equal(tombstone[0]?.title, ProjectionMaintenance.DELETED_THREAD_TITLE);
    const leaked = yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly count: number }>`
        SELECT
          (SELECT COUNT(*) FROM orchestration_events
            WHERE stream_id = ${deleted.id} AND payload_json LIKE ${`%${deleted.title}%`})
          + (SELECT COUNT(*) FROM orchestration_v2_projection_threads
            WHERE thread_id = ${deleted.id} AND payload_json LIKE ${`%${deleted.title}%`})
          AS count
      `,
    );
    assert.equal(leaked[0]?.count, 0);
    assert.deepEqual(yield* projections.getThreadProjection(live.id), liveProjection);
    assert.equal(yield* maintenance.purgeDeletedThread(deleted.id), 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a deleted run-fork source stays until its last live fork is deleted", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const source = makeThread(ThreadId.make("thread:purge-source"), now);
    const fork: OrchestrationV2AppThread = {
      ...makeThread(ThreadId.make("thread:purge-fork"), now),
      forkedFrom: { type: "run", threadId: source.id, runId: RunId.make("run:purge-source") },
    };
    yield* writeThread(source, now);
    yield* writeThread(fork, now);

    yield* deleteThread(source, now);
    assert.equal(yield* maintenance.purgeDeletedThread(source.id), 0);
    assert.isAbove(yield* contentRowCount(source.id), 0);

    yield* deleteThread(fork, now);
    yield* maintenance.purgeDeletedThread(fork.id);
    assert.equal(yield* contentRowCount(source.id), 0);
    assert.equal(yield* contentRowCount(fork.id), 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a purge finds pending merge-backs without scanning every context transfer", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const deleted = makeThread(ThreadId.make("thread:purge-merge-back-plan"), now);
    yield* writeThread(deleted, now);
    yield* deleteThread(deleted, now);

    const queries: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const capture: Statement.Transformer = (statement) => {
      const [query, params] = statement.compile();
      if (query.includes("WITH RECURSIVE shown")) queries.push([query, params]);
      return Effect.succeed(statement);
    };
    yield* maintenance
      .purgeDeletedThread(deleted.id)
      .pipe(Effect.provideService(Statement.CurrentTransformer, capture));

    const [purgeable] = queries;
    assert.isDefined(purgeable);
    const plan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${purgeable![0]}`,
      purgeable![1],
    )).map((row) => row.detail);
    // Walking a full index still visits every transfer ever made; only a partial index stays small.
    for (const step of plan.filter((detail) => detail.startsWith("SCAN transfer"))) {
      const index = /USING (?:COVERING )?INDEX (\S+)/.exec(step)?.[1];
      const [info] = yield* sql<{ readonly partial: number }>`
        SELECT partial FROM pragma_index_list('orchestration_v2_projection_context_transfers')
        WHERE name = ${index ?? ""}
      `;
      assert.equal(info?.partial, 1, step);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "the maintenance pass purges threads deleted before purging existed (offline=%s)",
  (offline) =>
    Effect.gen(function* () {
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
      const now = yield* DateTime.now;
      const deleted = makeThread(ThreadId.make("thread:purge-backfill"), now);
      // Renamed to the placeholder before deletion; its first title is still on record.
      const renamed = makeThread(ThreadId.make("thread:purge-renamed"), now);
      yield* Effect.flatMap(EventSink.EventSinkV2, (sink) =>
        sink.write({
          events: [{ ...threadCreated(renamed, now), id: EventId.make("event:purge:renamed") }],
        }),
      );
      yield* deleteThread({ ...renamed, title: ProjectionMaintenance.DELETED_THREAD_TITLE }, now);
      yield* writeThread(deleted, now);
      yield* deleteThread(deleted, now);
      // A late transcript import leaves a content event as the stream head.
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [itemEvent(deleted.id, now, itemSpecs[1], 0, "event:purge:late-item")],
      });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status,
          available_at, created_at, updated_at
        ) VALUES (
          'effect:purge-backfill', 'command:purge-backfill', ${deleted.id}, 'terminal.cleanup',
          '{"type":"terminal.cleanup"}', 'pending', '2026-11-01T00:00:00.000Z',
          '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'
        )
      `;

      // An earlier effect still reads the thread, so the pass waits for it.
      yield* prune();
      assert.isAbove(yield* contentRowCount(deleted.id), 0);
      yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;

      assert.isAbove((yield* prune()).purgedRowCount, 0);
      assert.equal(yield* contentRowCount(deleted.id), 0);
      assert.deepEqual(yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox`, []);
      const stream = yield* EventStore.EventStoreV2.pipe(
        Effect.flatMap((store) => store.read({ threadId: deleted.id }).pipe(Stream.runCollect)),
      );
      assert.deepEqual(
        Array.from(stream, (stored) => stored.event.type),
        ["thread.created", "thread.deleted", "thread.deleted"],
      );
      const leaked = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_events
        WHERE stream_id = ${deleted.id}
          AND (payload_json LIKE '%reasoning:0%' OR payload_json LIKE ${`%${deleted.title}%`})
      `;
      assert.equal(leaked[0]?.count, 0);
      const renamedLeaks = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_events
        WHERE stream_id = ${renamed.id} AND payload_json LIKE ${`%${renamed.title}%`}
      `;
      assert.equal(renamedLeaks[0]?.count, 0);
      assert.equal((yield* prune()).purgedRowCount, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("an interrupted purge leaves a stream that still decodes", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread:purge-interrupted"), now);
    yield* sink.write({ events: [{ ...threadCreated(thread, now), id: EventId.make("event:i") }] });
    yield* sink.write({ events: subagentEvents(thread.id, now, 0, "anchor") });
    yield* deleteThread(thread, now);
    // A late update borrows the anchor's prompt and becomes the stream head.
    yield* sink.write({ events: subagentEvents(thread.id, now, 0, "borrower") });

    const failAfterEvents: Statement.Transformer = (statement) =>
      statement.compile()[0].includes("DELETE FROM orchestration_v2_effect_outbox")
        ? Effect.die("interrupted")
        : Effect.succeed(statement);
    const exit = yield* maintenance
      .purgeDeletedThread(thread.id)
      .pipe(Effect.provideService(Statement.CurrentTransformer, failAfterEvents), Effect.exit);
    assert.isTrue(exit._tag === "Failure");

    const stream = yield* eventStore.read({ threadId: thread.id }).pipe(Stream.runCollect);
    assert.equal(Array.from(stream).at(-1)?.event.type, "thread.deleted");
  }).pipe(Effect.provide(layerTest)),
);

function makeNodeEvent(input: {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly rootNodeId: NodeId;
  readonly parentNodeId: NodeId | null;
  readonly kind:
    | "root_turn"
    | "tool_call"
    | "assistant_message"
    | "reasoning"
    | "subagent"
    | "todo_list"
    | "approval_request";
  readonly status: "running" | "completed" | "failed" | "rolled_back";
  readonly now: DateTime.Utc;
}): OrchestrationV2DomainEvent {
  const nodeId = NodeId.make(input.id);
  return {
    id: EventId.make(`event:node:${input.threadId}:${input.id}`),
    type: "node.updated",
    threadId: input.threadId,
    ...(input.runId === null ? {} : { runId: input.runId }),
    nodeId,
    driver: providerDriver,
    occurredAt: input.now,
    payload: {
      id: nodeId,
      threadId: input.threadId,
      runId: input.runId,
      rootNodeId: input.rootNodeId,
      parentNodeId: input.parentNodeId,
      kind: input.kind,
      status: input.status,
      countsForRun: input.kind === "root_turn",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: input.now,
      completedAt: input.status === "running" ? null : input.now,
    },
  };
}

it.effect("prunes settled leaf nodes and cleared reasoning without touching structural nodes", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const sql = yield* SqlClient.SqlClient;
    const createdAt = yield* DateTime.now;
    const threadId = ThreadId.make("thread:leaf-prune");
    const runSingle = RunId.make("run:single");
    const runMulti = RunId.make("run:multi");
    const rootSingle = NodeId.make("node:root-single");
    const rootMulti = NodeId.make("node:root-multi");
    const parentTool = NodeId.make("node:parent-tool");
    const ownerTool = NodeId.make("node:owner-tool");

    const settled: OrchestrationV2AppThread = {
      ...makeThread(threadId, createdAt),
      settledOverride: "settled",
      settledAt: createdAt,
    };

    yield* sink.write({
      events: [
        { ...threadCreated(settled, createdAt), id: EventId.make("e:lp:thread") },
        // Structural nodes: must stay.
        makeNodeEvent({
          id: rootSingle,
          threadId,
          runId: runSingle,
          rootNodeId: rootSingle,
          parentNodeId: null,
          kind: "root_turn",
          status: "completed",
          now: createdAt,
        }),
        makeNodeEvent({
          id: "node:subagent",
          threadId,
          runId: runSingle,
          rootNodeId: rootSingle,
          parentNodeId: rootSingle,
          kind: "subagent",
          status: "completed",
          now: createdAt,
        }),
        makeNodeEvent({
          id: "node:todo",
          threadId,
          runId: runSingle,
          rootNodeId: rootSingle,
          parentNodeId: rootSingle,
          kind: "todo_list",
          status: "running",
          now: createdAt,
        }),
        // Leaf nodes that are safe to delete (including runless provider-native leaf).
        makeNodeEvent({
          id: "node:leaf-tool",
          threadId,
          runId: runSingle,
          rootNodeId: rootSingle,
          parentNodeId: rootSingle,
          kind: "tool_call",
          status: "completed",
          now: createdAt,
        }),
        makeNodeEvent({
          id: "node:leaf-tool-2",
          threadId,
          runId: runSingle,
          rootNodeId: rootSingle,
          parentNodeId: rootSingle,
          kind: "tool_call",
          status: "completed",
          now: createdAt,
        }),
        makeNodeEvent({
          id: "node:leaf-msg",
          threadId,
          runId: runSingle,
          rootNodeId: rootSingle,
          parentNodeId: rootSingle,
          kind: "assistant_message",
          status: "completed",
          now: createdAt,
        }),
        makeNodeEvent({
          id: "node:leaf-reasoning",
          threadId,
          runId: null,
          rootNodeId: rootSingle,
          parentNodeId: null,
          kind: "reasoning",
          status: "completed",
          now: createdAt,
        }),
        // Non-terminal leaf node: must stay.
        makeNodeEvent({
          id: "node:leaf-running",
          threadId,
          runId: runSingle,
          rootNodeId: rootSingle,
          parentNodeId: rootSingle,
          kind: "tool_call",
          status: "running",
          now: createdAt,
        }),
        // Leaf node referenced as parent_node_id of approval_request: must stay.
        makeNodeEvent({
          id: parentTool,
          threadId,
          runId: runSingle,
          rootNodeId: rootSingle,
          parentNodeId: rootSingle,
          kind: "tool_call",
          status: "completed",
          now: createdAt,
        }),
        makeNodeEvent({
          id: "node:approval-child",
          threadId,
          runId: runSingle,
          rootNodeId: rootSingle,
          parentNodeId: parentTool,
          kind: "approval_request",
          status: "completed",
          now: createdAt,
        }),
        // Leaf node referenced as provider_threads.owner_node_id: must stay.
        makeNodeEvent({
          id: ownerTool,
          threadId,
          runId: runSingle,
          rootNodeId: rootSingle,
          parentNodeId: rootSingle,
          kind: "tool_call",
          status: "completed",
          now: createdAt,
        }),
        // Multi-attempt run leaf node: must stay so resolveAttempt preserves superseded grouping.
        makeNodeEvent({
          id: rootMulti,
          threadId,
          runId: runMulti,
          rootNodeId: rootMulti,
          parentNodeId: null,
          kind: "root_turn",
          status: "completed",
          now: createdAt,
        }),
        makeNodeEvent({
          id: "node:multi-attempt-leaf",
          threadId,
          runId: runMulti,
          rootNodeId: rootMulti,
          parentNodeId: rootMulti,
          kind: "tool_call",
          status: "completed",
          now: createdAt,
        }),
        // Reasoning item with a child item via parentItemId: must NOT be deleted (cleared instead).
        {
          id: EventId.make("e:lp:parent-reasoning"),
          type: "turn-item.updated",
          threadId,
          occurredAt: createdAt,
          payload: {
            id: TurnItemId.make("turn-item:parent-reasoning"),
            threadId,
            runId: runSingle,
            nodeId: rootSingle,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: "thought",
            startedAt: createdAt,
            completedAt: createdAt,
            updatedAt: createdAt,
            type: "reasoning",
            text: "secret thought",
            streaming: false,
          },
        },
        {
          id: EventId.make("e:lp:child-of-reasoning"),
          type: "turn-item.updated",
          threadId,
          occurredAt: createdAt,
          payload: {
            id: TurnItemId.make("turn-item:child-of-reasoning"),
            threadId,
            runId: runSingle,
            nodeId: rootSingle,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: TurnItemId.make("turn-item:parent-reasoning"),
            ordinal: 2,
            status: "completed",
            title: "child",
            startedAt: createdAt,
            completedAt: createdAt,
            updatedAt: createdAt,
            type: "command_execution",
            input: "echo hi",
            output: "hi",
          },
        },
        // Already-cleared reasoning items (backfill case; 4 items force batch IN-list PK check).
        ...([3, 4, 5, 6] as const).map((ordinal, index) => ({
          id: EventId.make(`e:lp:cleared-reasoning-${index}`),
          type: "turn-item.updated" as const,
          threadId,
          occurredAt: createdAt,
          payload: {
            id: TurnItemId.make(
              index === 0 ? "turn-item:cleared-reasoning" : `turn-item:cleared-reasoning-${index}`,
            ),
            threadId,
            runId: runSingle,
            nodeId: rootSingle,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed" as const,
            title: "cleared",
            startedAt: createdAt,
            completedAt: createdAt,
            updatedAt: createdAt,
            type: "reasoning" as const,
            text: "",
            streaming: false,
          },
        })),
      ],
    });

    // Wire owner_node_id and two attempts for runMulti via canonical domain events.
    const ownerProviderThreadId = ProviderThreadId.make("pt:owner");
    yield* sink.write({
      events: [
        {
          id: EventId.make("e:lp:provider-thread"),
          type: "provider-thread.updated",
          threadId,
          providerInstanceId,
          occurredAt: createdAt,
          payload: {
            id: ownerProviderThreadId,
            driver: providerDriver,
            providerInstanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: ownerTool,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [],
            contextUsage: null,
            nativeMetadata: null,
            createdAt,
            updatedAt: createdAt,
          },
        },
        {
          id: EventId.make("e:lp:attempt-1"),
          type: "run-attempt.updated",
          threadId,
          runId: runMulti,
          nodeId: rootMulti,
          providerInstanceId,
          occurredAt: createdAt,
          payload: {
            id: RunAttemptId.make("att:1"),
            runId: runMulti,
            attemptOrdinal: 1,
            rootNodeId: rootMulti,
            providerInstanceId,
            providerThreadId: ownerProviderThreadId,
            providerTurnId: null,
            reason: "initial",
            status: "superseded",
            startedAt: createdAt,
            completedAt: createdAt,
          },
        },
        {
          id: EventId.make("e:lp:attempt-2"),
          type: "run-attempt.updated",
          threadId,
          runId: runMulti,
          nodeId: NodeId.make("node:root-multi-2"),
          providerInstanceId,
          occurredAt: createdAt,
          payload: {
            id: RunAttemptId.make("att:2"),
            runId: runMulti,
            attemptOrdinal: 2,
            rootNodeId: NodeId.make("node:root-multi-2"),
            providerInstanceId,
            providerThreadId: ownerProviderThreadId,
            providerTurnId: null,
            reason: "retry",
            status: "completed",
            startedAt: createdAt,
            completedAt: createdAt,
          },
        },
      ],
    });

    // Pretend turn-items-compacted-before-v2 already passed this thread to verify backfill.
    yield* TestClock.adjust("1 day");
    const v2Mark = yield* DateTime.now;
    yield* sql`
      INSERT INTO orchestration_v2_projection_metadata (
        projection_name, schema_version, last_sequence, updated_at
      ) VALUES (
        'turn-items-compacted-before-v2',
        ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
        0,
        ${DateTime.formatIso(v2Mark)}
      )
    `;

    yield* TestClock.adjust("7 days");
    const observedStatements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const observePlans: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      if (
        /^\s*(?:SELECT[\s\S]+?FROM|DELETE FROM)\s+(?:orchestration_v2_projection_nodes|orchestration_v2_projection_turn_items|orchestration_v2_turn_item_positions)\b/.test(
          compiled[0],
        )
      ) {
        observedStatements.push(compiled);
      }
      return Effect.succeed(statement);
    };
    const pass = yield* maintenance
      .pruneEventStore()
      .pipe(Effect.provideService(Statement.CurrentTransformer, observePlans));
    // 4 deleted leaf nodes + 4 deleted cleared reasoning items + 4 deleted position rows = 12.
    assert.equal(pass.purgedRowCount, 12);

    const nodeSelects = observedStatements.filter(([query]) =>
      /^\s*SELECT[\s\S]+?FROM orchestration_v2_projection_nodes\b/.test(query),
    );
    const nodeDeletes = observedStatements.filter(([query]) =>
      /^\s*DELETE FROM orchestration_v2_projection_nodes\b/.test(query),
    );
    const itemDeletes = observedStatements.filter(([query]) =>
      /^\s*DELETE FROM orchestration_v2_projection_turn_items\b/.test(query),
    );
    assert.isAtLeast(nodeSelects.length, 1);
    assert.isAtLeast(nodeDeletes.length, 1);
    assert.isAtLeast(itemDeletes.length, 1);
    for (const [query, params] of observedStatements) {
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${query}`,
        params,
      );
      assert.isFalse(
        plan.some((row) => /^SCAN\b/.test(row.detail)),
        `Unexpected full-table scan for query:\n${query}\nPlan: ${JSON.stringify(plan)}`,
      );
    }
    for (const [query, params] of nodeDeletes) {
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${query}`,
        params,
      );
      assert.isTrue(
        plan.some((row) =>
          row.detail.includes(
            "SEARCH orchestration_v2_projection_nodes USING INDEX sqlite_autoindex_orchestration_v2_projection_nodes_1",
          ),
        ),
        JSON.stringify(plan),
      );
      assert.isFalse(
        plan.some((row) =>
          row.detail.includes("orchestration_v2_projection_nodes_settled_leaf_idx"),
        ),
        JSON.stringify(plan),
      );
    }
    for (const [query, params] of itemDeletes) {
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${query}`,
        params,
      );
      assert.isTrue(
        plan.some((row) =>
          row.detail.includes(
            "SEARCH orchestration_v2_projection_turn_items USING INDEX sqlite_autoindex_orchestration_v2_projection_turn_items_1",
          ),
        ),
        JSON.stringify(plan),
      );
    }

    const remainingNodeIds = (yield* sql<{ readonly node_id: string }>`
        SELECT node_id FROM orchestration_v2_projection_nodes
        WHERE thread_id = ${threadId} ORDER BY node_id ASC
      `).map((row) => row.node_id);
    assert.deepEqual(remainingNodeIds, [
      "node:approval-child",
      "node:leaf-running",
      "node:multi-attempt-leaf",
      ownerTool,
      parentTool,
      rootMulti,
      rootSingle,
      "node:subagent",
      "node:todo",
    ]);

    const items = (yield* projections.getThreadProjection(threadId)).turnItems;
    assert.isUndefined(items.find((item) => item.id === "turn-item:cleared-reasoning"));
    assert.isDefined(items.find((item) => item.id === "turn-item:parent-reasoning"));
    assert.isDefined(items.find((item) => item.id === "turn-item:child-of-reasoning"));
    // Both windowed thread views and runtime recovery stay readable after leaf/reasoning pruning.
    yield* projections.getThreadSnapshotWindow(threadId, { rowLimit: 50, deferWork: true });
    yield* projections.getRuntimeRecoveryProjection(threadId);

    // Item count trigger stayed in sync (2 items remain: parent-reasoning + child-of-reasoning).
    const counts = yield* sql<{ readonly item_count: number }>`
      SELECT item_count FROM orchestration_v2_projection_turn_item_counts
      WHERE thread_id = ${threadId} AND run_key = ${runSingle}
    `;
    assert.equal(counts[0]?.item_count, 2);

    // Second immediate pass does not rescan settled nodes or turn items.
    let rescans = 0;
    const countScans: Statement.Transformer = (statement) => {
      const [query] = statement.compile();
      if (
        query.includes("FROM orchestration_v2_projection_nodes") ||
        query.includes("FROM orchestration_v2_projection_turn_items")
      ) {
        rescans += 1;
      }
      return Effect.succeed(statement);
    };
    const secondPass = yield* maintenance
      .pruneEventStore()
      .pipe(Effect.provideService(Statement.CurrentTransformer, countScans));
    assert.equal(secondPass.purgedRowCount, 0);
    assert.equal(rescans, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "expires and purges settled automated threads after 14 days while keeping interactive and guarded threads",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const createdAt = yield* DateTime.now;

      const settledBase = (id: ThreadId, overrides: Partial<OrchestrationV2AppThread> = {}) =>
        ({
          ...makeThread(id, createdAt),
          settledOverride: "settled",
          settledAt: createdAt,
          ...overrides,
        }) satisfies OrchestrationV2AppThread;

      const parentSettledId = ThreadId.make("thread:parent-settled");
      const parentUnsettledId = ThreadId.make("thread:parent-unsettled");
      const subagentExpiredId = ThreadId.make("thread:subagent:old");
      const subagentActiveParentId = ThreadId.make("thread:subagent:active-parent");
      const mcpExpiredId = ThreadId.make("mcp:old-worker");
      const mcpPinnedId = ThreadId.make("mcp:pinned-worker");
      const mcpForkSourceId = ThreadId.make("mcp:fork-source");
      const liveForkId = ThreadId.make("thread:live-fork");
      const sideChatId = ThreadId.make("mcp:side-chat");
      const interactiveId = ThreadId.make("thread:interactive-old");

      const threads: ReadonlyArray<OrchestrationV2AppThread> = [
        settledBase(parentSettledId),
        makeThread(parentUnsettledId, createdAt),
        settledBase(subagentExpiredId, {
          lineage: {
            rootThreadId: parentSettledId,
            parentThreadId: parentSettledId,
            relationshipToParent: "subagent",
          },
        }),
        settledBase(subagentActiveParentId, {
          lineage: {
            rootThreadId: parentUnsettledId,
            parentThreadId: parentUnsettledId,
            relationshipToParent: "subagent",
          },
        }),
        settledBase(mcpExpiredId),
        settledBase(mcpPinnedId, { pinnedAt: createdAt }),
        settledBase(mcpForkSourceId),
        {
          ...makeThread(liveForkId, createdAt),
          forkedFrom: {
            type: "run",
            threadId: mcpForkSourceId,
            runId: RunId.make("run:fork-source"),
          },
        },
        settledBase(sideChatId, {
          lineage: {
            rootThreadId: parentSettledId,
            parentThreadId: parentSettledId,
            relationshipToParent: "fork",
            sideChat: true,
          },
        }),
        settledBase(interactiveId),
      ];

      for (const thread of threads) {
        yield* writeThread(thread, createdAt);
      }
      // Verify JSON null guestShare does not block expiration (matches real statev2.sqlite payloads).
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.guestShare', json('null'))
      WHERE thread_id IN (${subagentExpiredId}, ${mcpExpiredId})
    `;

      // Record a parent subagent summary card pointing at subagentExpiredId; it must survive.
      yield* sink.write({
        events: [
          {
            id: EventId.make("e:auto:parent-subagent"),
            type: "subagent.updated",
            threadId: parentSettledId,
            occurredAt: createdAt,
            payload: {
              id: NodeId.make("node:delegated:old"),
              threadId: parentSettledId,
              runId: null,
              parentNodeId: NodeId.make("node:parent-root"),
              origin: "app_owned",
              createdBy: "agent",
              driver: providerDriver,
              providerInstanceId,
              providerThreadId: null,
              childThreadId: subagentExpiredId,
              nativeTaskRef: null,
              prompt: "Do work",
              title: "Worker summary",
              model: null,
              status: "completed",
              result: "Finished cleanly",
              startedAt: createdAt,
              completedAt: createdAt,
              updatedAt: createdAt,
            },
          },
        ],
      });

      // At 10 days (<14d): automated threads are NOT expired yet.
      yield* TestClock.adjust("10 days");
      yield* maintenance.pruneEventStore();
      assert.isAbove(yield* contentRowCount(subagentExpiredId), 0);
      assert.isAbove(yield* contentRowCount(mcpExpiredId), 0);

      // At 15 days (>=14d): only eligible automated threads expire and purge into tombstones.
      yield* TestClock.adjust("5 days");
      const pass = yield* maintenance.pruneEventStore();
      assert.isAbove(pass.purgedRowCount, 0);

      for (const purgedId of [subagentExpiredId, mcpExpiredId]) {
        assert.equal(yield* contentRowCount(purgedId), 0);
        assert.equal(yield* searchMatches(`secret in ${purgedId}`), 0);
        const row = yield* sql<{
          readonly deleted_at: string | null;
          readonly updated_at: string;
          readonly payload_updated_at: string | null;
          readonly title: string;
        }>`
        SELECT
          deleted_at,
          updated_at,
          json_extract(payload_json, '$.updatedAt') AS payload_updated_at,
          title
        FROM orchestration_v2_projection_threads
        WHERE thread_id = ${purgedId}
      `;
        assert.isNotNull(row[0]?.deleted_at ?? null);
        assert.equal(row[0]?.updated_at, row[0]?.deleted_at);
        assert.equal(row[0]?.updated_at, row[0]?.payload_updated_at);
        assert.equal(row[0]?.title, ProjectionMaintenance.DELETED_THREAD_TITLE);
      }

      // Protected and interactive threads stay completely intact.
      for (const keptId of [
        parentSettledId,
        parentUnsettledId,
        subagentActiveParentId,
        mcpPinnedId,
        mcpForkSourceId,
        sideChatId,
        interactiveId,
      ]) {
        assert.isAbove(yield* contentRowCount(keptId), 0);
        const row = yield* sql<{ readonly deleted_at: string | null }>`
        SELECT deleted_at FROM orchestration_v2_projection_threads WHERE thread_id = ${keptId}
      `;
        assert.isNull(row[0]?.deleted_at ?? null);
      }

      // Parent's subagent summary record and recovery views stay intact after child thread purge.
      const parentProj = yield* projections.getThreadProjection(parentSettledId);
      assert.equal(parentProj.subagents[0]?.result, "Finished cleanly");
      yield* projections.getRuntimeRecoveryProjection(parentSettledId);
      yield* projections.getRuntimeRecoveryProjection(parentUnsettledId);

      // Second pass is idempotent.
      const second = yield* maintenance.pruneEventStore();
      assert.equal(second.purgedRowCount, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "expires and purges >=14d settled provider_native idle subagents and their settled automated parents while keeping guarded cases",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const createdAt = yield* DateTime.now;

      const settledBase = (id: ThreadId, overrides: Partial<OrchestrationV2AppThread> = {}) =>
        ({
          ...makeThread(id, createdAt),
          settledOverride: "settled",
          settledAt: createdAt,
          ...overrides,
        }) satisfies OrchestrationV2AppThread;

      const interactiveParentId = ThreadId.make("thread:interactive-native-parent");
      const nativeIdleChildId = ThreadId.make("thread:subagent:native-idle-child");
      const mcpParentId = ThreadId.make("mcp:native-idle-parent");
      const mcpNativeIdleChildId = ThreadId.make("thread:subagent:mcp-native-idle-child");
      const unsettledParentId = ThreadId.make("thread:unsettled-native-parent");
      const nativeIdleUnsettledChildId = ThreadId.make("thread:subagent:native-idle-unsettled");
      const appOwnedParentId = ThreadId.make("mcp:app-owned-idle-parent");
      const appOwnedIdleChildId = ThreadId.make("thread:subagent:app-owned-idle-child");
      const runningParentId = ThreadId.make("mcp:native-running-parent");
      const nativeRunningChildId = ThreadId.make("thread:subagent:native-running-child");
      const mcpWithFreshChildId = ThreadId.make("mcp:parent-with-fresh-child");
      const freshNativeChildId = ThreadId.make("thread:subagent:fresh-native-child");
      const parkedParentId = ThreadId.make("mcp:parked-swarm-parent");
      const parkedChildId = ThreadId.make("thread:subagent:parked-swarm-child");
      const deletedParkedChildId = ThreadId.make("thread:subagent:deleted-parked-swarm-child");
      const deletedUnsettledParentChildId = ThreadId.make(
        "thread:subagent:deleted-unsettled-parent-child",
      );

      const threads: ReadonlyArray<OrchestrationV2AppThread> = [
        settledBase(interactiveParentId),
        settledBase(nativeIdleChildId, {
          lineage: {
            rootThreadId: interactiveParentId,
            parentThreadId: interactiveParentId,
            relationshipToParent: "subagent",
          },
        }),
        settledBase(mcpParentId),
        settledBase(mcpNativeIdleChildId, {
          lineage: {
            rootThreadId: mcpParentId,
            parentThreadId: mcpParentId,
            relationshipToParent: "subagent",
          },
        }),
        makeThread(unsettledParentId, createdAt),
        settledBase(nativeIdleUnsettledChildId, {
          lineage: {
            rootThreadId: unsettledParentId,
            parentThreadId: unsettledParentId,
            relationshipToParent: "subagent",
          },
        }),
        settledBase(deletedUnsettledParentChildId, {
          lineage: {
            rootThreadId: unsettledParentId,
            parentThreadId: unsettledParentId,
            relationshipToParent: "subagent",
          },
          deletedAt: createdAt,
        }),
        settledBase(appOwnedParentId),
        settledBase(appOwnedIdleChildId, {
          lineage: {
            rootThreadId: appOwnedParentId,
            parentThreadId: appOwnedParentId,
            relationshipToParent: "subagent",
          },
        }),
        settledBase(runningParentId),
        settledBase(nativeRunningChildId, {
          lineage: {
            rootThreadId: runningParentId,
            parentThreadId: runningParentId,
            relationshipToParent: "subagent",
          },
        }),
        settledBase(mcpWithFreshChildId),
        settledBase(parkedParentId),
        settledBase(parkedChildId, {
          lineage: {
            rootThreadId: parkedParentId,
            parentThreadId: parkedParentId,
            relationshipToParent: "subagent",
          },
        }),
        settledBase(deletedParkedChildId, {
          lineage: {
            rootThreadId: parkedParentId,
            parentThreadId: parkedParentId,
            relationshipToParent: "subagent",
          },
          deletedAt: createdAt,
        }),
      ];

      for (const thread of threads) {
        yield* writeThread(thread, createdAt);
      }

      const writeSubagent = (input: {
        readonly id: string;
        readonly parentThreadId: ThreadId;
        readonly childThreadId: ThreadId;
        readonly origin: "provider_native" | "app_owned";
        readonly status: "idle" | "running";
        readonly at: DateTime.Utc;
      }) =>
        sink.write({
          events: [
            {
              id: EventId.make(`e:subagent:${input.id}`),
              type: "subagent.updated",
              threadId: input.parentThreadId,
              occurredAt: input.at,
              payload: {
                id: NodeId.make(`node:subagent:${input.id}`),
                threadId: input.parentThreadId,
                runId: null,
                parentNodeId: NodeId.make(`node:root:${input.id}`),
                origin: input.origin,
                createdBy: "agent",
                driver: ProviderDriverKind.make("antigravity"),
                providerInstanceId: ProviderInstanceId.make("antigravity"),
                providerThreadId: null,
                childThreadId: input.childThreadId,
                nativeTaskRef: null,
                prompt: "Inspect codebase",
                title: "Subagent",
                model: null,
                status: input.status,
                result: null,
                startedAt: input.at,
                completedAt: null,
                updatedAt: input.at,
              },
            },
          ],
        });

      yield* writeSubagent({
        id: "native-idle-interactive",
        parentThreadId: interactiveParentId,
        childThreadId: nativeIdleChildId,
        origin: "provider_native",
        status: "idle",
        at: createdAt,
      });
      yield* writeSubagent({
        id: "native-idle-mcp",
        parentThreadId: mcpParentId,
        childThreadId: mcpNativeIdleChildId,
        origin: "provider_native",
        status: "idle",
        at: createdAt,
      });
      yield* writeSubagent({
        id: "native-idle-unsettled",
        parentThreadId: unsettledParentId,
        childThreadId: nativeIdleUnsettledChildId,
        origin: "provider_native",
        status: "idle",
        at: createdAt,
      });
      yield* writeSubagent({
        id: "native-idle-deleted-unsettled",
        parentThreadId: unsettledParentId,
        childThreadId: deletedUnsettledParentChildId,
        origin: "provider_native",
        status: "idle",
        at: createdAt,
      });
      yield* writeSubagent({
        id: "app-owned-idle",
        parentThreadId: appOwnedParentId,
        childThreadId: appOwnedIdleChildId,
        origin: "app_owned",
        status: "idle",
        at: createdAt,
      });
      yield* writeSubagent({
        id: "native-running",
        parentThreadId: runningParentId,
        childThreadId: nativeRunningChildId,
        origin: "provider_native",
        status: "running",
        at: createdAt,
      });
      yield* writeSubagent({
        id: "native-parked",
        parentThreadId: parkedParentId,
        childThreadId: parkedChildId,
        origin: "provider_native",
        status: "idle",
        at: createdAt,
      });
      yield* writeSubagent({
        id: "native-deleted-parked",
        parentThreadId: parkedParentId,
        childThreadId: deletedParkedChildId,
        origin: "provider_native",
        status: "idle",
        at: createdAt,
      });
      yield* sql`
        UPDATE orchestration_v2_projection_subagents
        SET payload_json = json_set(payload_json, '$.parked', json('true'))
        WHERE subagent_id IN ('node:subagent:native-parked', 'node:subagent:native-deleted-parked')
      `;

      // Add a fresh (<14d) settled provider_native idle child under mcpWithFreshChildId at day 10.
      yield* TestClock.adjust("10 days");
      const day10 = yield* DateTime.now;
      yield* writeThread(
        {
          ...makeThread(freshNativeChildId, day10),
          settledOverride: "settled",
          settledAt: day10,
          lineage: {
            rootThreadId: mcpWithFreshChildId,
            parentThreadId: mcpWithFreshChildId,
            relationshipToParent: "subagent",
          },
        },
        day10,
      );
      yield* writeSubagent({
        id: "fresh-native-idle",
        parentThreadId: mcpWithFreshChildId,
        childThreadId: freshNativeChildId,
        origin: "provider_native",
        status: "idle",
        at: day10,
      });

      // Advance to day 15: original threads are >=14d old; freshNativeChildId is 5d old.
      yield* TestClock.adjust("5 days");
      const pass = yield* maintenance.pruneEventStore();
      assert.isAbove(pass.purgedRowCount, 0);

      // Settled >=14d provider_native idle children AND their settled automated parent expire & purge in one pass.
      for (const purgedId of [nativeIdleChildId, mcpNativeIdleChildId, mcpParentId]) {
        assert.equal(yield* contentRowCount(purgedId), 0, `expected purged: ${purgedId}`);
        const row = yield* sql<{ readonly deleted_at: string | null }>`
          SELECT deleted_at FROM orchestration_v2_projection_threads WHERE thread_id = ${purgedId}
        `;
        assert.isNotNull(row[0]?.deleted_at ?? null, `expected deleted_at: ${purgedId}`);
      }

      // Guarded threads stay intact: interactive parent, unsettled-parent child, already-deleted child
      // of unsettled parent, app_owned idle child/parent, running native child/parent, and parent of <14d child.
      for (const keptId of [
        interactiveParentId,
        unsettledParentId,
        nativeIdleUnsettledChildId,
        deletedUnsettledParentChildId,
        appOwnedParentId,
        appOwnedIdleChildId,
        runningParentId,
        nativeRunningChildId,
        mcpWithFreshChildId,
        freshNativeChildId,
        parkedParentId,
        parkedChildId,
        deletedParkedChildId,
      ]) {
        assert.isAbove(yield* contentRowCount(keptId), 0, `expected kept: ${keptId}`);
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "expires nested >=14d unsettled legacy subagents under settled or deleted roots while keeping unsettled-root, active-intermediate, idle-grandchild, and top-level mcp threads",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const createdAt = yield* DateTime.now;

      const settledRootId = ThreadId.make("thread:legacy-settled-root");
      const legacyDelegatedId = ThreadId.make("thread:delegated-task:legacy-oct");
      const legacyProviderGrandchildId = ThreadId.make("thread:provider:codex:legacy-oct");
      const deletedRootId = ThreadId.make("thread:legacy-deleted-root");
      const deletedRootChildId = ThreadId.make("thread:delegated-task:under-deleted-root");

      const unsettledRootId = ThreadId.make("thread:legacy-unsettled-root");
      const settledMidUnderUnsettledRootId = ThreadId.make("thread:delegated-task:settled-mid");
      const leafUnderSettledMidId = ThreadId.make("thread:provider:codex:under-settled-mid");
      const deletedMidUnderUnsettledRootId = ThreadId.make("thread:delegated-task:deleted-mid");
      const leafUnderDeletedMidId = ThreadId.make("thread:provider:codex:under-deleted-mid");

      const activeOverrideMidId = ThreadId.make("thread:delegated-task:active-override-mid");
      const leafUnderActiveOverrideMidId = ThreadId.make(
        "thread:provider:codex:under-active-override",
      );
      const pinnedMidId = ThreadId.make("thread:delegated-task:pinned-mid");
      const leafUnderPinnedMidId = ThreadId.make("thread:provider:codex:under-pinned-mid");
      const idleParentMidId = ThreadId.make("thread:delegated-task:legacy-mid-with-idle-child");
      const idleGrandchildId = ThreadId.make("thread:provider:antigravity:idle-grandchild");
      const unsettledTopLevelMcpId = ThreadId.make("mcp:unsettled-top-level");

      for (const thread of [
        {
          ...makeThread(settledRootId, createdAt),
          settledOverride: "settled" as const,
          settledAt: createdAt,
        },
        {
          ...makeThread(legacyDelegatedId, createdAt),
          lineage: {
            rootThreadId: settledRootId,
            parentThreadId: settledRootId,
            relationshipToParent: "subagent" as const,
          },
        },
        {
          ...makeThread(legacyProviderGrandchildId, createdAt),
          lineage: {
            rootThreadId: settledRootId,
            parentThreadId: legacyDelegatedId,
            relationshipToParent: "subagent" as const,
          },
        },
        // Deleted root + unsettled legacy child -> child should expire.
        {
          ...makeThread(deletedRootId, createdAt),
          deletedAt: createdAt,
        },
        {
          ...makeThread(deletedRootChildId, createdAt),
          lineage: {
            rootThreadId: deletedRootId,
            parentThreadId: deletedRootId,
            relationshipToParent: "subagent" as const,
          },
        },
        // Unsettled root -> settled mid -> unsettled leaf: leaf MUST stay protected.
        makeThread(unsettledRootId, createdAt),
        {
          ...makeThread(settledMidUnderUnsettledRootId, createdAt),
          settledOverride: "settled" as const,
          settledAt: createdAt,
          lineage: {
            rootThreadId: unsettledRootId,
            parentThreadId: unsettledRootId,
            relationshipToParent: "subagent" as const,
          },
        },
        {
          ...makeThread(leafUnderSettledMidId, createdAt),
          lineage: {
            rootThreadId: unsettledRootId,
            parentThreadId: settledMidUnderUnsettledRootId,
            relationshipToParent: "subagent" as const,
          },
        },
        // Unsettled root -> soft-deleted mid -> unsettled leaf: leaf MUST stay protected.
        {
          ...makeThread(deletedMidUnderUnsettledRootId, createdAt),
          deletedAt: createdAt,
          lineage: {
            rootThreadId: unsettledRootId,
            parentThreadId: unsettledRootId,
            relationshipToParent: "subagent" as const,
          },
        },
        {
          ...makeThread(leafUnderDeletedMidId, createdAt),
          lineage: {
            rootThreadId: unsettledRootId,
            parentThreadId: deletedMidUnderUnsettledRootId,
            relationshipToParent: "subagent" as const,
          },
        },
        // Settled root -> explicitly active (settledOverride='active') mid -> leaf: both stay protected.
        {
          ...makeThread(activeOverrideMidId, createdAt),
          settledOverride: "active" as const,
          lineage: {
            rootThreadId: settledRootId,
            parentThreadId: settledRootId,
            relationshipToParent: "subagent" as const,
          },
        },
        {
          ...makeThread(leafUnderActiveOverrideMidId, createdAt),
          lineage: {
            rootThreadId: settledRootId,
            parentThreadId: activeOverrideMidId,
            relationshipToParent: "subagent" as const,
          },
        },
        // Settled root -> pinned unsettled mid -> leaf: both stay protected.
        {
          ...makeThread(pinnedMidId, createdAt),
          pinnedAt: createdAt,
          lineage: {
            rootThreadId: settledRootId,
            parentThreadId: settledRootId,
            relationshipToParent: "subagent" as const,
          },
        },
        {
          ...makeThread(leafUnderPinnedMidId, createdAt),
          lineage: {
            rootThreadId: settledRootId,
            parentThreadId: pinnedMidId,
            relationshipToParent: "subagent" as const,
          },
        },
        // Settled root -> unsettled legacy mid -> provider_native idle grandchild: stays protected for purgeableThreads parity.
        {
          ...makeThread(idleParentMidId, createdAt),
          lineage: {
            rootThreadId: settledRootId,
            parentThreadId: settledRootId,
            relationshipToParent: "subagent" as const,
          },
        },
        {
          ...makeThread(idleGrandchildId, createdAt),
          lineage: {
            rootThreadId: settledRootId,
            parentThreadId: idleParentMidId,
            relationshipToParent: "subagent" as const,
          },
        },
        // Top-level unsettled mcp: thread (not a subagent) must stay protected.
        makeThread(unsettledTopLevelMcpId, createdAt),
      ]) {
        yield* writeThread(thread, createdAt);
      }

      const writeLegacySubagent = (input: {
        readonly id: string;
        readonly parentThreadId: ThreadId;
        readonly childThreadId: ThreadId;
        readonly origin: "app_owned" | "provider_native";
        readonly status?: "completed" | "idle";
      }) =>
        sink.write({
          events: [
            {
              id: EventId.make(`e:legacy-sub:${input.id}`),
              type: "subagent.updated",
              threadId: input.parentThreadId,
              occurredAt: createdAt,
              payload: {
                id: NodeId.make(`node:legacy-sub:${input.id}`),
                threadId: input.parentThreadId,
                runId: null,
                parentNodeId: NodeId.make(`node:legacy-root:${input.id}`),
                origin: input.origin,
                createdBy: "agent",
                driver: providerDriver,
                providerInstanceId,
                providerThreadId: null,
                childThreadId: input.childThreadId,
                nativeTaskRef: null,
                prompt: "Legacy task",
                title: "Legacy subagent",
                model: null,
                status: input.status ?? "completed",
                result: input.status === "idle" ? null : "Done",
                startedAt: createdAt,
                completedAt: input.status === "idle" ? null : createdAt,
                updatedAt: createdAt,
              },
            },
          ],
        });

      yield* writeLegacySubagent({
        id: "delegated",
        parentThreadId: settledRootId,
        childThreadId: legacyDelegatedId,
        origin: "app_owned",
      });
      yield* writeLegacySubagent({
        id: "provider-grandchild",
        parentThreadId: legacyDelegatedId,
        childThreadId: legacyProviderGrandchildId,
        origin: "provider_native",
      });
      yield* writeLegacySubagent({
        id: "deleted-root-child",
        parentThreadId: deletedRootId,
        childThreadId: deletedRootChildId,
        origin: "app_owned",
      });
      yield* writeLegacySubagent({
        id: "settled-mid",
        parentThreadId: unsettledRootId,
        childThreadId: settledMidUnderUnsettledRootId,
        origin: "app_owned",
      });
      yield* writeLegacySubagent({
        id: "leaf-settled-mid",
        parentThreadId: settledMidUnderUnsettledRootId,
        childThreadId: leafUnderSettledMidId,
        origin: "provider_native",
      });
      yield* writeLegacySubagent({
        id: "deleted-mid",
        parentThreadId: unsettledRootId,
        childThreadId: deletedMidUnderUnsettledRootId,
        origin: "app_owned",
      });
      yield* writeLegacySubagent({
        id: "leaf-deleted-mid",
        parentThreadId: deletedMidUnderUnsettledRootId,
        childThreadId: leafUnderDeletedMidId,
        origin: "provider_native",
      });
      yield* writeLegacySubagent({
        id: "active-override-mid",
        parentThreadId: settledRootId,
        childThreadId: activeOverrideMidId,
        origin: "app_owned",
      });
      yield* writeLegacySubagent({
        id: "leaf-active-override",
        parentThreadId: activeOverrideMidId,
        childThreadId: leafUnderActiveOverrideMidId,
        origin: "provider_native",
      });
      yield* writeLegacySubagent({
        id: "pinned-mid",
        parentThreadId: settledRootId,
        childThreadId: pinnedMidId,
        origin: "app_owned",
      });
      yield* writeLegacySubagent({
        id: "leaf-pinned-mid",
        parentThreadId: pinnedMidId,
        childThreadId: leafUnderPinnedMidId,
        origin: "provider_native",
      });
      yield* writeLegacySubagent({
        id: "idle-parent-mid",
        parentThreadId: settledRootId,
        childThreadId: idleParentMidId,
        origin: "app_owned",
      });
      yield* writeLegacySubagent({
        id: "idle-grandchild",
        parentThreadId: idleParentMidId,
        childThreadId: idleGrandchildId,
        origin: "provider_native",
        status: "idle",
      });

      yield* TestClock.adjust("15 days");
      const pass = yield* maintenance.pruneEventStore();
      assert.isAbove(pass.purgedRowCount, 0);

      for (const purgedId of [legacyProviderGrandchildId, legacyDelegatedId, deletedRootChildId]) {
        assert.equal(yield* contentRowCount(purgedId), 0, `expected purged: ${purgedId}`);
        const row = yield* sql<{ readonly deleted_at: string | null }>`
          SELECT deleted_at FROM orchestration_v2_projection_threads WHERE thread_id = ${purgedId}
        `;
        assert.isNotNull(row[0]?.deleted_at ?? null);
      }

      for (const keptId of [
        settledRootId,
        unsettledRootId,
        settledMidUnderUnsettledRootId,
        leafUnderSettledMidId,
        leafUnderDeletedMidId,
        activeOverrideMidId,
        leafUnderActiveOverrideMidId,
        pinnedMidId,
        leafUnderPinnedMidId,
        idleParentMidId,
        idleGrandchildId,
        unsettledTopLevelMcpId,
      ]) {
        assert.isAbove(yield* contentRowCount(keptId), 0, `expected kept: ${keptId}`);
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "rechecks referenced_sources inside expireAgedAutomatedThreads so a concurrent run-fork blocks expiration",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const createdAt = yield* DateTime.now;

      const sourceId = ThreadId.make("mcp:race-fork-source");
      const forkId = ThreadId.make("thread:race-fork-child");
      const sourceThread: OrchestrationV2AppThread = {
        ...makeThread(sourceId, createdAt),
        settledOverride: "settled",
        settledAt: createdAt,
      };
      yield* writeThread(sourceThread, createdAt);
      yield* TestClock.adjust("15 days");

      let candidateScanSeen = false;
      let forkCreated = false;
      const observeCandidateScan: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        if (
          query.includes("WITH RECURSIVE referenced_sources") &&
          query.includes("SELECT thread.thread_id")
        ) {
          candidateScanSeen = true;
        }
        return Effect.succeed(statement);
      };

      const insertForkBetweenScanAndUpdate = Effect.gen(function* () {
        if (!candidateScanSeen || forkCreated) return;
        forkCreated = true;
        const forkNow = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              ...threadCreated(
                {
                  ...makeThread(forkId, forkNow),
                  forkedFrom: {
                    type: "run",
                    threadId: sourceId,
                    runId: RunId.make("run:race-fork"),
                  },
                },
                forkNow,
              ),
              id: EventId.make("e:race-fork:create"),
            },
          ],
        });
      });

      yield* maintenance
        .pruneEventStore(insertForkBetweenScanAndUpdate.pipe(Effect.orDie))
        .pipe(Effect.provideService(Statement.CurrentTransformer, observeCandidateScan));

      assert.isTrue(candidateScanSeen);
      assert.isTrue(forkCreated);
      const row = yield* sql<{ readonly deleted_at: string | null }>`
        SELECT deleted_at FROM orchestration_v2_projection_threads
        WHERE thread_id = ${sourceId}
      `;
      assert.isNull(row[0]?.deleted_at ?? null);
      assert.isAbove(yield* contentRowCount(sourceId), 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "invalidates cached timeline indexes for getTimelinePage and getThreadHistoryPage across pruneEventStore()",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const createdAt = yield* DateTime.now;

      const sourceId = ThreadId.make("thread:cache-source");
      const forkId = ThreadId.make("thread:cache-fork");
      const expiredId = ThreadId.make("mcp:cache-expired");
      const sourceRunId = RunId.make("run:cache-source");
      const forkRunId = RunId.make("run:cache-fork");
      const expiredRunId = RunId.make("run:cache-expired");

      const makeRunEvent = (threadId: ThreadId, runId: RunId, eventId: string) =>
        ({
          id: EventId.make(eventId),
          type: "run.updated",
          threadId,
          runId,
          driver: providerDriver,
          occurredAt: createdAt,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make(`msg:${runId}:user`),
            rootNodeId: null,
            activeAttemptId: null,
            status: "completed",
            requestedAt: createdAt,
            startedAt: createdAt,
            completedAt: createdAt,
            checkpointId: null,
            contextHandoffId: null,
          },
        }) satisfies OrchestrationV2DomainEvent;

      const makeUserItem = (
        threadId: ThreadId,
        runId: RunId,
        id: string,
        ordinal: number,
        text: string,
      ) =>
        ({
          id: EventId.make(`e:cache:${id}`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: createdAt,
          payload: {
            id: TurnItemId.make(id),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: "user",
            startedAt: createdAt,
            completedAt: createdAt,
            updatedAt: createdAt,
            type: "user_message",
            messageId: MessageId.make(`msg:${id}`),
            text,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
          },
        }) satisfies OrchestrationV2DomainEvent;

      const makeAssistantItem = (
        threadId: ThreadId,
        runId: RunId,
        id: string,
        ordinal: number,
        text: string,
      ) =>
        ({
          id: EventId.make(`e:cache:${id}`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: createdAt,
          payload: {
            id: TurnItemId.make(id),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: "assistant",
            startedAt: createdAt,
            completedAt: createdAt,
            updatedAt: createdAt,
            type: "assistant_message",
            messageId: MessageId.make(`msg:${id}`),
            text,
            streaming: false,
          },
        }) satisfies OrchestrationV2DomainEvent;

      const sourceThread: OrchestrationV2AppThread = {
        ...makeThread(sourceId, createdAt),
        settledOverride: "settled",
        settledAt: createdAt,
      };
      const forkThread: OrchestrationV2AppThread = {
        ...makeThread(forkId, createdAt),
        lineage: {
          rootThreadId: sourceId,
          parentThreadId: sourceId,
          relationshipToParent: "fork",
        },
        forkedFrom: {
          type: "run",
          threadId: sourceId,
          runId: sourceRunId,
        },
      };
      const expiredThread: OrchestrationV2AppThread = {
        ...makeThread(expiredId, createdAt),
        settledOverride: "settled",
        settledAt: createdAt,
      };

      yield* sink.write({
        events: [
          { ...threadCreated(sourceThread, createdAt), id: EventId.make("e:cache:source") },
          makeRunEvent(sourceId, sourceRunId, "e:cache:source:run"),
          makeUserItem(sourceId, sourceRunId, "turn-item:cache-source-user", 1, "hello source"),
          {
            id: EventId.make("e:cache:source:reasoning"),
            type: "turn-item.updated",
            threadId: sourceId,
            runId: sourceRunId,
            occurredAt: createdAt,
            payload: {
              id: TurnItemId.make("turn-item:cache-source-reasoning"),
              threadId: sourceId,
              runId: sourceRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "completed",
              title: "thinking",
              startedAt: createdAt,
              completedAt: createdAt,
              updatedAt: createdAt,
              type: "reasoning",
              text: "internal reasoning",
              streaming: false,
            },
          },
          makeAssistantItem(
            sourceId,
            sourceRunId,
            "turn-item:cache-source-assistant",
            3,
            "done source",
          ),
          { ...threadCreated(forkThread, createdAt), id: EventId.make("e:cache:fork") },
          makeRunEvent(forkId, forkRunId, "e:cache:fork:run"),
          makeUserItem(forkId, forkRunId, "turn-item:cache-fork-user", 1, "hello fork"),
          makeAssistantItem(forkId, forkRunId, "turn-item:cache-fork-assistant", 2, "done fork"),
          { ...threadCreated(expiredThread, createdAt), id: EventId.make("e:cache:expired") },
          makeRunEvent(expiredId, expiredRunId, "e:cache:expired:run"),
          makeUserItem(expiredId, expiredRunId, "turn-item:cache-expired-user", 1, "hello worker"),
          makeAssistantItem(
            expiredId,
            expiredRunId,
            "turn-item:cache-expired-assistant",
            2,
            "done worker",
          ),
        ],
      });

      yield* TestClock.adjust("15 days");

      const cursorAfter = (threadId: ThreadId, position: number) =>
        encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: "absent",
          position,
        });

      // Warm both plain and work timelineIndexes caches across source, live run-fork, and aged automated thread.
      const forkTimelineBefore = yield* projections.getTimelinePage(forkId, {
        view: "activity",
        limit: 20,
      });
      assert.isTrue(
        forkTimelineBefore.items.some(
          (row) => row.sourceItemId === "turn-item:cache-source-reasoning",
        ),
      );
      yield* projections.getThreadHistoryPage(
        forkId,
        cursorAfter(forkId, 20),
        undefined,
        false,
        "deferred",
      );
      const sourceJumpBefore = yield* projections.getThreadHistoryPage(
        sourceId,
        cursorAfter(sourceId, 10),
        "turn-item:cache-source-user",
      );
      assert.isTrue(
        sourceJumpBefore.items.some(
          (row) => row.sourceItemId === "turn-item:cache-source-reasoning",
        ),
      );
      yield* projections.getThreadHistoryPage(
        sourceId,
        cursorAfter(sourceId, 10),
        "turn-item:cache-source-user",
        false,
        "deferred",
      );
      yield* projections.getThreadHistoryPage(
        expiredId,
        cursorAfter(expiredId, 10),
        "turn-item:cache-expired-user",
      );
      yield* projections.getThreadHistoryPage(
        expiredId,
        cursorAfter(expiredId, 10),
        "turn-item:cache-expired-user",
        false,
        "deferred",
      );
      const expiredTimelineBefore = yield* projections.getTimelinePage(expiredId, {
        view: "activity",
        limit: 20,
      });
      assert.equal(expiredTimelineBefore.totalItems, 2);

      // Prune deletes source reasoning items and expires/purges expiredId without advancing MAX(sequence).
      const pass = yield* maintenance.pruneEventStore();
      assert.isAbove(pass.purgedRowCount, 0);

      // Cached fork reads rebuild cleanly without the pruned reasoning row.
      const forkTimelineAfter = yield* projections.getTimelinePage(forkId, {
        view: "activity",
        limit: 20,
      });
      assert.isFalse(
        forkTimelineAfter.items.some(
          (row) => row.sourceItemId === "turn-item:cache-source-reasoning",
        ),
      );
      assert.isTrue(
        forkTimelineAfter.items.some((row) => row.sourceItemId === "turn-item:cache-source-user"),
      );
      assert.isTrue(
        forkTimelineAfter.items.some(
          (row) => row.sourceItemId === "turn-item:cache-fork-assistant",
        ),
      );
      const forkHistoryAfter = yield* projections.getThreadHistoryPage(
        forkId,
        cursorAfter(forkId, 20),
        undefined,
        false,
        "deferred",
      );
      assert.isFalse(
        forkHistoryAfter.items.some(
          (row) => row.sourceItemId === "turn-item:cache-source-reasoning",
        ),
      );

      // Cached source reads rebuild cleanly in both plain and deferred modes.
      const sourceTimelineAfter = yield* projections.getTimelinePage(sourceId, {
        view: "activity",
        limit: 20,
      });
      assert.equal(sourceTimelineAfter.totalItems, 2);
      assert.isFalse(
        sourceTimelineAfter.items.some(
          (row) => row.sourceItemId === "turn-item:cache-source-reasoning",
        ),
      );
      const sourceHistoryAfter = yield* projections.getThreadHistoryPage(
        sourceId,
        cursorAfter(sourceId, 10),
        "turn-item:cache-source-user",
        false,
        "deferred",
      );
      assert.isFalse(
        sourceHistoryAfter.items.some(
          (row) => row.sourceItemId === "turn-item:cache-source-reasoning",
        ),
      );

      // Cached expired automated thread reports empty timeline and ThreadNotFound for history pages (never ProjectionStoreReadError).
      const expiredAttachmentTimelineAfter = yield* projections.getTimelinePage(expiredId, {
        view: "activity",
        limit: 20,
        attachmentId: "absent",
      });
      assert.equal(expiredAttachmentTimelineAfter.totalItems, 0);
      assert.deepEqual(expiredAttachmentTimelineAfter.items, []);
      const expiredTimelineAfter = yield* projections.getTimelinePage(expiredId, {
        view: "activity",
        limit: 20,
      });
      assert.equal(expiredTimelineAfter.totalItems, 0);
      assert.deepEqual(expiredTimelineAfter.items, []);
      const expiredDeferredError = yield* projections
        .getThreadHistoryPage(
          expiredId,
          cursorAfter(expiredId, 10),
          "turn-item:cache-expired-user",
          false,
          "deferred",
        )
        .pipe(Effect.flip);
      assert.equal(expiredDeferredError._tag, "ProjectionStoreThreadNotFoundError");
      const expiredHistoryError = yield* projections
        .getThreadHistoryPage(expiredId, cursorAfter(expiredId, 10))
        .pipe(Effect.flip);
      assert.equal(expiredHistoryError._tag, "ProjectionStoreThreadNotFoundError");
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "preserves unified deferred work grouping after pruning settled leaf nodes on a single-attempt run",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const createdAt = yield* DateTime.now;

      const threadId = ThreadId.make("thread:deferred-work-leaf-prune");
      const runId = RunId.make("run:deferred-work");
      const rootNodeId = NodeId.make("node:deferred-work-root");
      const keptToolNodeId = NodeId.make("node:deferred-work-kept-tool");
      const attemptId = RunAttemptId.make("att:deferred-work-1");
      const totalWorkItems = 152;
      const keptIndex = 75;

      const settledThread: OrchestrationV2AppThread = {
        ...makeThread(threadId, createdAt),
        settledOverride: "settled",
        settledAt: createdAt,
      };

      const events: Array<OrchestrationV2DomainEvent> = [
        { ...threadCreated(settledThread, createdAt), id: EventId.make("e:dw:thread") },
        {
          id: EventId.make("e:dw:run"),
          type: "run.updated",
          threadId,
          runId,
          driver: providerDriver,
          occurredAt: createdAt,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make("msg:dw:user"),
            rootNodeId,
            activeAttemptId: attemptId,
            status: "completed",
            requestedAt: createdAt,
            startedAt: createdAt,
            completedAt: createdAt,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        makeNodeEvent({
          id: rootNodeId,
          threadId,
          runId,
          rootNodeId,
          parentNodeId: null,
          kind: "root_turn",
          status: "completed",
          now: createdAt,
        }),
        {
          id: EventId.make("e:dw:attempt"),
          type: "run-attempt.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId,
          occurredAt: createdAt,
          payload: {
            id: attemptId,
            runId,
            attemptOrdinal: 1,
            rootNodeId,
            providerInstanceId,
            providerThreadId: ProviderThreadId.make("pt:deferred-work"),
            providerTurnId: null,
            reason: "initial",
            status: "completed",
            startedAt: createdAt,
            completedAt: createdAt,
          },
        },
        {
          id: EventId.make("e:dw:user"),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: createdAt,
          payload: {
            id: TurnItemId.make("turn-item:dw:user"),
            threadId,
            runId,
            nodeId: rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "completed",
            title: "user",
            startedAt: createdAt,
            completedAt: createdAt,
            updatedAt: createdAt,
            type: "user_message",
            messageId: MessageId.make("msg:dw:user"),
            text: "run commands",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
          },
        },
      ];

      for (let i = 0; i < totalWorkItems; i += 1) {
        const nodeId = i === keptIndex ? keptToolNodeId : NodeId.make(`node:dw:leaf:${i}`);
        events.push(
          makeNodeEvent({
            id: nodeId,
            threadId,
            runId,
            rootNodeId,
            parentNodeId: rootNodeId,
            kind: "tool_call",
            status: "completed",
            now: createdAt,
          }),
          {
            id: EventId.make(`e:dw:item:${i}`),
            type: "turn-item.updated",
            threadId,
            runId,
            occurredAt: createdAt,
            payload: {
              id: TurnItemId.make(`turn-item:dw:cmd:${i}`),
              threadId,
              runId,
              nodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: i + 1,
              status: "completed",
              title: `cmd ${i}`,
              startedAt: createdAt,
              completedAt: createdAt,
              updatedAt: createdAt,
              type: "command_execution",
              input: `echo ${i}`,
              output: `${i}`,
            },
          },
        );
      }
      // Retain keptToolNodeId via an approval_request child node so this single-attempt run mixes
      // pruned leaf tool_call nodes with a retained tool_call node.
      events.push(
        makeNodeEvent({
          id: "node:dw:approval",
          threadId,
          runId,
          rootNodeId,
          parentNodeId: keptToolNodeId,
          kind: "approval_request",
          status: "completed",
          now: createdAt,
        }),
        {
          id: EventId.make("e:dw:assistant"),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: createdAt,
          payload: {
            id: TurnItemId.make("turn-item:dw:assistant"),
            threadId,
            runId,
            nodeId: rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: totalWorkItems + 1,
            status: "completed",
            title: "assistant",
            startedAt: createdAt,
            completedAt: createdAt,
            updatedAt: createdAt,
            type: "assistant_message",
            messageId: MessageId.make("msg:dw:assistant"),
            text: "all done",
            streaming: false,
          },
        },
      );

      yield* sink.write({ events });
      yield* TestClock.adjust("8 days");

      const pass = yield* maintenance.pruneEventStore();
      assert.equal(pass.purgedRowCount, totalWorkItems - 1);

      const remainingNodes = yield* sql<{ readonly node_id: string }>`
        SELECT node_id FROM orchestration_v2_projection_nodes
        WHERE thread_id = ${threadId} ORDER BY node_id ASC
      `;
      assert.deepEqual(
        remainingNodes.map((row) => row.node_id),
        [keptToolNodeId, rootNodeId, "node:dw:approval"],
      );

      const window = yield* projections.getThreadSnapshotWindow(threadId, {
        rowLimit: 50,
        userTurnLimit: 10,
        deferWork: true,
      });
      const deferredItems = window.projection.turnItems.filter(
        (item) => item.deferredWork !== undefined,
      );
      assert.equal(deferredItems.length, 1);
      assert.equal(deferredItems[0]?.deferredWork?.itemCount, totalWorkItems);
      assert.isUndefined(
        window.projection.turnItems.find((item) => item.id === `turn-item:dw:cmd:${keptIndex}`),
      );

      const anchor = deferredItems[0]!;
      const expandedIds: Array<string> = [];
      let workCursor: string | null = encodeThreadHistoryCursor({
        snapshotSequence: window.snapshotSequence,
        sourceThreadId: threadId,
        sourceItemId: "turn-item:dw:assistant",
        position: totalWorkItems + 1,
        ordinal: totalWorkItems + 1,
      });
      while (workCursor !== null) {
        const page: OrchestrationV2ThreadHistoryPage = yield* projections.getThreadHistoryPage(
          threadId,
          workCursor,
          anchor.id,
          false,
          "work",
        );
        expandedIds.push(...page.items.map((row) => String(row.sourceItemId)));
        workCursor = page.hasMoreHistory ? page.nextCursor : null;
      }
      assert.equal(new Set(expandedIds).size, totalWorkItems);
      assert.isTrue(expandedIds.includes(`turn-item:dw:cmd:${keptIndex}`));
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "protects aged automated threads with live children, active owned subagents, scheduled tasks, non-stopped sessions, or disk attachments",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const createdAt = yield* DateTime.now;
      const createdIso = DateTime.formatIso(createdAt);

      const settledAuto = (id: ThreadId) =>
        ({
          ...makeThread(id, createdAt),
          settledOverride: "settled",
          settledAt: createdAt,
        }) satisfies OrchestrationV2AppThread;

      const withLiveChildId = ThreadId.make("mcp:with-live-child");
      const liveChildSideChatId = ThreadId.make("thread:child-side-chat");
      const withActiveSubagentId = ThreadId.make("mcp:with-active-subagent");
      const withScheduledTaskId = ThreadId.make("mcp:with-scheduled-task");
      const withLiveSessionId = ThreadId.make("mcp:with-live-session");
      const withAttachmentId = ThreadId.make("mcp:with-attachment");
      const eligibleId = ThreadId.make("mcp:eligible-for-guard-test");

      for (const id of [
        withLiveChildId,
        withActiveSubagentId,
        withScheduledTaskId,
        withLiveSessionId,
        withAttachmentId,
        eligibleId,
      ]) {
        yield* writeThread(settledAuto(id), createdAt);
      }

      // Live side chat owned by withLiveChildId.
      yield* writeThread(
        {
          ...settledAuto(liveChildSideChatId),
          lineage: {
            rootThreadId: withLiveChildId,
            parentThreadId: withLiveChildId,
            relationshipToParent: "fork",
            sideChat: true,
          },
        },
        createdAt,
      );

      // Non-terminal owned subagent task on withActiveSubagentId.
      yield* sink.write({
        events: [
          {
            id: EventId.make("e:guard:owned-subagent"),
            type: "subagent.updated",
            threadId: withActiveSubagentId,
            occurredAt: createdAt,
            payload: {
              id: NodeId.make("node:guard:owned-subagent"),
              threadId: withActiveSubagentId,
              runId: null,
              parentNodeId: NodeId.make("node:guard:root"),
              origin: "app_owned",
              createdBy: "agent",
              driver: providerDriver,
              providerInstanceId,
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: null,
              prompt: "still running",
              title: "Active child",
              model: null,
              status: "running",
              result: null,
              startedAt: createdAt,
              completedAt: null,
              updatedAt: createdAt,
            },
          },
        ],
      });

      // Scheduled task bound to withScheduledTaskId.
      yield* sql`
        INSERT INTO scheduled_tasks (
          task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
          workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
          created_by, creation_source, created_at, updated_at, last_run_status, run_count, thread_mode
        ) VALUES (
          'sched:guard-1', 'Reuse automated thread', 'ping', 1, '{}', 'project:sched',
          ${withScheduledTaskId}, '{}', '{}', 'full-access', 'default', 'user', 'web',
          ${createdIso}, ${createdIso}, 'idle', 0, 'continue'
        )
      `;

      // Non-stopped provider session bound to withLiveSessionId.
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_sessions (
          provider_session_id, thread_id, provider, status, model, updated_at, payload_json
        ) VALUES (
          'ps:guard-1', ${withLiveSessionId}, 'codex', 'error', 'gpt-5.4', ${createdIso}, '{}'
        )
      `;

      // Message attachment on withAttachmentId.
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET payload_json = json_set(payload_json, '$.attachments', json('[{"id":"att-1"}]'))
        WHERE thread_id = ${withAttachmentId}
      `;

      yield* TestClock.adjust("15 days");
      yield* maintenance.pruneEventStore();

      for (const guardedId of [
        withLiveChildId,
        withActiveSubagentId,
        withScheduledTaskId,
        withLiveSessionId,
        withAttachmentId,
      ]) {
        assert.isAbove(yield* contentRowCount(guardedId), 0, guardedId);
        const row = yield* sql<{ readonly deleted_at: string | null }>`
          SELECT deleted_at FROM orchestration_v2_projection_threads WHERE thread_id = ${guardedId}
        `;
        assert.isNull(row[0]?.deleted_at ?? null, guardedId);
      }

      // Control thread without guards still expires and purges.
      assert.equal(yield* contentRowCount(eligibleId), 0);
      const expired = yield* sql<{ readonly deleted_at: string | null }>`
        SELECT deleted_at FROM orchestration_v2_projection_threads WHERE thread_id = ${eligibleId}
      `;
      assert.isNotNull(expired[0]?.deleted_at ?? null);
    }).pipe(Effect.provide(layerTest)),
);

const { layerAll: compactionReplayLayer } = makePersistenceLayers();

it.layer(compactionReplayLayer)("ProjectionMaintenanceV2 and ProjectionReplay", (it) => {
  it.effect("prunes covered history, imported v1 events, and legacy receipts", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:maintenance-compact");
      const thread = makeFixtureThread(threadId, now);
      const messageId = MessageId.make("message:maintenance-compact");
      const nodeId = NodeId.make("node:maintenance-compact");

      const threadStateEvent = (
        suffix: string,
        type: "thread.visited" | "thread.metadata-updated" | "thread.tags-updated",
      ): OrchestrationV2DomainEvent => ({
        id: EventId.make(`event:maintenance-compact:${suffix}`),
        type,
        threadId,
        providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
        occurredAt: now,
        payload: { ...thread, lastVisitedAt: now },
      });
      const userMessageEvent = (suffix: string, text: string) =>
        messageUpdatedEvent(
          `event:maintenance-compact:${suffix}`,
          makeMessage(threadId, messageId, now, { role: "user", text }),
        );
      const nodeStateEvent = (suffix: string, status: "running" | "completed") =>
        nodeUpdatedEvent(
          `event:maintenance-compact:${suffix}`,
          makeNode(threadId, nodeId, now, { status }),
        );
      const itemStateEvent = (suffix: string, text: string) =>
        turnItemUpdatedEvent(`event:maintenance-compact:${suffix}`, {
          id: TurnItemId.make("turn-item:maintenance-compact"),
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "assistant_message",
          messageId,
          text,
          streaming: false,
        });

      yield* eventSink.write({
        events: [
          threadCreatedEvent("event:maintenance-compact:create", thread),
          threadStateEvent("meta", "thread.metadata-updated"),
          threadStateEvent("visit-1", "thread.visited"),
          userMessageEvent("message-1", "streaming"),
          nodeStateEvent("node-1", "running"),
          itemStateEvent("item-1", "streaming"),
          itemStateEvent("item-middle", "still streaming"),
          ...Array.from({ length: 501 }, (_, index) =>
            threadStateEvent(`history-${index}`, "thread.visited"),
          ),
          threadStateEvent("tags-1", "thread.tags-updated"),
          threadStateEvent("visit-2", "thread.visited"),
          userMessageEvent("message-2", "final"),
          nodeStateEvent("node-2", "completed"),
          itemStateEvent("item-2", "final"),
          // Older clients skip tag events, so these must not remove the rename above.
          threadStateEvent("tags-2", "thread.tags-updated"),
        ],
      });
      const beforeCompaction = yield* projections.getThreadProjection(threadId);

      const importedV1ThreadId = "thread:maintenance-compact-v1-imported";
      const pendingV1ThreadId = "thread:maintenance-compact-v1-pending";
      const insertV1Event = (streamId: string, version: number) => sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        )
        VALUES (
          ${`event:v1:${streamId}:${version}`}, 'thread', ${streamId}, ${version},
          'thread.message-appended', ${nowIso}, 'user', '{}', '{}', 1
        )
      `;
      yield* insertV1Event(importedV1ThreadId, 1);
      yield* insertV1Event(importedV1ThreadId, 2);
      yield* insertV1Event(pendingV1ThreadId, 1);
      yield* sql`
        INSERT INTO orchestration_v2_legacy_imports (
          thread_id, source_updated_at, shell_imported_at, transcript_imported_at,
          imported_message_count, last_error
        )
        VALUES
          (${importedV1ThreadId}, ${nowIso}, ${nowIso}, ${nowIso}, 2, NULL),
          (${pendingV1ThreadId}, ${nowIso}, ${nowIso}, NULL, 0, NULL)
        ON CONFLICT(thread_id) DO NOTHING
      `;
      yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
        )
        VALUES
          ('command:maintenance-compact:legacy', 'thread', ${importedV1ThreadId}, ${nowIso}, 1, 'accepted', 'legacy'),
          ('command:maintenance-compact:pending', 'thread', ${pendingV1ThreadId}, ${nowIso}, 1, 'accepted', 'legacy')
        ON CONFLICT(command_id) DO NOTHING
      `;

      const marked = yield* maintenance.pruneEventStore();
      yield* TestClock.adjust("1 day");
      const summary = yield* maintenance.pruneEventStore();
      assert.isAtLeast(summary.deletedEventCount, 504);
      assert.equal(marked.deletedReceiptCount + summary.deletedReceiptCount, 1);

      const remaining = yield* sql<{ readonly event_id: string }>`
        SELECT event_id FROM orchestration_events
        WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
        ORDER BY sequence ASC
      `;
      assert.deepEqual(
        remaining.map((row) => row.event_id),
        ["event:maintenance-compact:create", "event:maintenance-compact:tags-2"],
      );

      const remainingV1 = yield* sql<{ readonly stream_id: string }>`
        SELECT stream_id FROM orchestration_events
        WHERE application_event_version = 1
          AND stream_id IN (${importedV1ThreadId}, ${pendingV1ThreadId})
      `;
      assert.deepEqual(
        remainingV1.map((row) => row.stream_id),
        [pendingV1ThreadId],
      );

      const remainingReceipts = yield* sql<{ readonly command_id: string }>`
        SELECT command_id FROM orchestration_command_receipts
        WHERE command_id IN ('command:maintenance-compact:legacy', 'command:maintenance-compact:pending')
      `;
      assert.deepEqual(
        remainingReceipts.map((row) => row.command_id),
        ["command:maintenance-compact:pending"],
      );

      yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
        )
        VALUES ('command:maintenance-compact:ordinary', 'thread', ${threadId}, ${nowIso}, 1, 'accepted', 'thread.turn.start')
      `;
      yield* sql`
        UPDATE orchestration_v2_legacy_imports SET transcript_imported_at = ${nowIso}
        WHERE thread_id = ${pendingV1ThreadId}
      `;
      const afterImport = yield* maintenance.pruneEventStore();
      assert.equal(afterImport.deletedReceiptCount, 1);
      assert.deepEqual(yield* projections.getThreadProjection(threadId), beforeCompaction);
    }),
  );

  it.effect("verifies and rebuilds projections with cross-thread subagent relations", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const replay = yield* ProjectionReplay.ProjectionReplay;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const parentThreadId = ThreadId.make("thread:maintenance-cross-thread:parent");
      const childThreadId = ThreadId.make("thread:maintenance-cross-thread:child");
      const childProviderThreadId = ProviderThreadId.make(
        "provider-thread:maintenance-cross-thread:child",
      );
      const subagentId = NodeId.make("subagent:maintenance-cross-thread");
      const spawnTransferId = ContextTransferId.make("transfer:maintenance-cross-thread:spawn");
      const resultTransferId = ContextTransferId.make("transfer:maintenance-cross-thread:result");

      yield* eventSink.write({
        events: [
          threadCreatedEvent(
            "event:maintenance-cross:parent",
            makeFixtureThread(parentThreadId, now),
          ),
          threadCreatedEvent(
            "event:maintenance-cross:child",
            makeFixtureThread(childThreadId, now, {
              createdBy: "agent",
              creationSource: "provider",
              lineage: {
                parentThreadId,
                relationshipToParent: "subagent",
                rootThreadId: parentThreadId,
              },
            }),
          ),
          {
            id: EventId.make("event:maintenance-cross:subagent"),
            type: "subagent.updated",
            threadId: parentThreadId,
            nodeId: subagentId,
            providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
            occurredAt: now,
            payload: {
              id: subagentId,
              threadId: parentThreadId,
              runId: null,
              parentNodeId: NodeId.make("node:maintenance-cross:parent"),
              origin: "app_owned",
              createdBy: "agent",
              driver: TEST_PROVIDER_DRIVER,
              providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
              providerThreadId: childProviderThreadId,
              childThreadId,
              nativeTaskRef: null,
              prompt: "Inspect the child flow",
              title: "Cross-thread child",
              model: TEST_MODEL_SELECTION.model,
              status: "completed",
              result: "done",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:maintenance-cross:spawn-transfer"),
            type: "context-transfer.created",
            threadId: childThreadId,
            providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
            occurredAt: now,
            payload: {
              id: spawnTransferId,
              type: "subagent_spawn",
              sourceThreadId: parentThreadId,
              targetThreadId: childThreadId,
              sourcePoint: { threadId: parentThreadId },
              basePoint: null,
              sourceProviderInstanceId: TEST_PROVIDER_INSTANCE_ID,
              targetProviderInstanceId: TEST_PROVIDER_INSTANCE_ID,
              targetRunId: null,
              status: "consumed",
              resolution: null,
              createdBy: "agent",
              error: null,
              createdAt: now,
              updatedAt: now,
              consumedAt: now,
            },
          },
          providerThreadUpdatedEvent(
            "event:maintenance-cross:provider-thread",
            makeProviderThread(childThreadId, childProviderThreadId, now),
            now,
            parentThreadId,
          ),
          {
            id: EventId.make("event:maintenance-cross:result-transfer"),
            type: "context-transfer.created",
            threadId: parentThreadId,
            providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
            occurredAt: now,
            payload: {
              id: resultTransferId,
              type: "subagent_result",
              sourceThreadId: childThreadId,
              targetThreadId: parentThreadId,
              sourcePoint: { threadId: childThreadId },
              basePoint: null,
              sourceProviderInstanceId: TEST_PROVIDER_INSTANCE_ID,
              targetProviderInstanceId: TEST_PROVIDER_INSTANCE_ID,
              targetRunId: null,
              status: "consumed",
              resolution: null,
              createdBy: "system",
              error: null,
              createdAt: now,
              updatedAt: now,
              consumedAt: now,
            },
          },
        ],
      });

      const assertCrossThreadProjection = Effect.gen(function* () {
        const parent = yield* projectionStore.getThreadProjection(parentThreadId);
        const child = yield* projectionStore.getThreadProjection(childThreadId);
        const expectedTransferIds = [spawnTransferId, resultTransferId].toSorted();
        assert.deepEqual(
          parent.contextTransfers.map((transfer) => transfer.id).toSorted(),
          expectedTransferIds,
        );
        assert.deepEqual(
          child.contextTransfers.map((transfer) => transfer.id).toSorted(),
          expectedTransferIds,
        );
        assert.deepEqual(
          parent.providerThreads.map((providerThread) => providerThread.id),
          [childProviderThreadId],
        );
        assert.equal(child.thread.activeProviderThreadId, childProviderThreadId);
      });

      yield* assertCrossThreadProjection;
      assert.isTrue((yield* replay.verify).valid);
      yield* sql`
        UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{}'
        WHERE provider_thread_id = ${childProviderThreadId}
      `;
      assert.deepEqual(
        new Set((yield* replay.verify).unreadableThreadIds),
        new Set([parentThreadId, childThreadId]),
      );
      assert.isTrue((yield* replay.rebuild).valid);
      yield* assertCrossThreadProjection;
    }),
  );

  it.effect(
    "allocates collision-free item positions beyond 100 items and rebuilds equivalently",
    () =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const replay = yield* ProjectionReplay.ProjectionReplay;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:maintenance-many-items");
        const runId = RunId.make("run:maintenance-many-items");
        const providerThreadId = ProviderThreadId.make("provider-thread:maintenance-many-items");

        const items = Array.from({ length: 151 }, (_, index) =>
          makeDynamicToolItem(threadId, TurnItemId.make(`turn-item:many:${index}`), now, {
            runId,
            ordinal: index % 3,
            toolName: `tool-${index}`,
            input: { index },
            output: { completed: true },
          }),
        );

        yield* eventSink.write({
          events: [
            threadCreatedEvent("event:maintenance-many:thread", makeFixtureThread(threadId, now)),
            providerThreadUpdatedEvent(
              "event:maintenance-many:provider-thread",
              makeProviderThread(threadId, providerThreadId, now, { status: "active" }),
            ),
            runEvent("event:maintenance-many:run", "run.created", makeRun(threadId, runId, now)),
            ...items.map((item, index) =>
              turnItemUpdatedEvent(`event:maintenance-many:item:${index}`, item),
            ),
          ],
        });

        const beforeUpdate = yield* projectionStore.getThreadProjection(threadId);
        assert.equal(beforeUpdate.thread.activeProviderThreadId, providerThreadId);
        const ordinals = beforeUpdate.turnItems.map((item) => item.ordinal);
        assert.lengthOf(ordinals, 151);
        assert.equal(new Set(ordinals).size, 151);
        assert.isTrue(ordinals.every((ordinal) => ordinal > 1_000_000));
        assert.isTrue(
          ordinals.every((ordinal, index) => index === 0 || ordinal > ordinals[index - 1]!),
        );

        yield* eventSink.write({
          events: [
            turnItemUpdatedEvent("event:maintenance-many:update", {
              ...items[0]!,
              ordinal: 99_999_999,
              title: "Updated",
            }),
          ],
        });
        const afterUpdate = yield* projectionStore.getThreadProjection(threadId);
        assert.equal(afterUpdate.turnItems[0]?.ordinal, ordinals[0]);
        assert.equal((yield* projectionStore.getThreadShell(threadId))?.itemCount, 151);
        assert.isTrue((yield* replay.verify).valid);

        yield* sql`
          UPDATE orchestration_v2_projection_turn_items SET payload_json = '{}'
          WHERE turn_item_id = ${items[75]!.id}
        `;
        const broken = yield* replay.verify;
        assert.isFalse(broken.valid);
        assert.deepEqual(broken.unreadableThreadIds, [threadId]);

        const rebuilt = yield* replay.rebuild;
        assert.isTrue(rebuilt.valid);
        assert.lengthOf((yield* projectionStore.getThreadProjection(threadId)).turnItems, 151);
        assert.equal((yield* projectionStore.getThreadShell(threadId))?.itemCount, 151);
      }),
  );
});

it.effect.each(["events", "receipts"] as const)(
  "allows writes while compaction waits for the reader to discover obsolete %s",
  (kind) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "compaction-reader-" });
      const database = SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"));
      const maintenanceLayer = ProjectionMaintenance.layer.pipe(Layer.provideMerge(database));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO orchestration_v2_legacy_imports (
            thread_id, source_updated_at, shell_imported_at, transcript_imported_at,
            imported_message_count, last_error
          ) VALUES ('imported', ${now}, ${now}, ${now}, 1, NULL)
        `;
        for (const streamId of ["imported", "pending"]) {
          if (kind === "events") {
            yield* sql`
              INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (
                ${streamId}, 'thread', ${streamId}, 1, 'thread.message-appended',
                ${now}, 'user', '{}', '{}', 1
              )
            `;
          } else {
            yield* sql`
              INSERT INTO orchestration_command_receipts (
                command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence,
                status, command_type
              ) VALUES (${streamId}, 'thread', ${streamId}, ${now}, 1, 'accepted', 'legacy')
            `;
          }
        }
        yield* sql`CREATE TABLE concurrent_writes (value TEXT)`;

        const readerHeld = yield* Deferred.make<void>();
        const releaseReader = yield* Deferred.make<void>();
        const discoveryStarted = yield* Deferred.make<Tracer.Span>();
        const observeDiscovery: Statement.Transformer = (statement, _sql, _fiber, span) => {
          const [query] = statement.compile();
          const pageQuery =
            kind === "events" ? /^\s*SELECT\s+event\.sequence/ : /^\s*SELECT\s+receipt\.rowid/;
          return pageQuery.test(query)
            ? Deferred.succeed(discoveryStarted, span).pipe(
                Effect.andThen(Deferred.await(readerHeld)),
                Effect.as(statement),
              )
            : Effect.succeed(statement);
        };

        const compacted = yield* Deferred.make<void>();
        const compaction = yield* maintenance.pruneEventStore().pipe(
          Effect.provideService(Statement.CurrentTransformer, observeDiscovery),
          Effect.provideService(Statement.SpanPropagationEnabled, true),
          Effect.tap(() => Deferred.succeed(compacted, undefined)),
          Effect.forkChild,
        );
        const discoverySpan = yield* Deferred.await(discoveryStarted);

        const reader = yield* sql
          .withTransaction(
            Deferred.succeed(readerHeld, undefined).pipe(
              Effect.andThen(Deferred.await(releaseReader)),
            ),
          )
          .pipe(NodeSqliteClient.readOnly, Effect.forkChild);
        yield* Deferred.await(readerHeld);

        yield* sql`INSERT INTO concurrent_writes VALUES ('committed')`;
        assert.isFalse(yield* Deferred.isDone(compacted));
        assert.deepEqual(yield* sql`SELECT value FROM concurrent_writes`, [{ value: "committed" }]);

        if (kind === "events") {
          yield* sql`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type,
              occurred_at, actor_kind, payload_json, metadata_json, application_event_version
            ) VALUES (
              'after-bound', 'thread', 'imported', 2, 'thread.message-appended',
              ${now}, 'user', '{}', '{}', 1
            )
          `;
        } else {
          yield* sql`
            INSERT INTO orchestration_command_receipts (
              command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence,
              status, command_type
            ) VALUES ('after-bound', 'thread', 'imported', ${now}, 1, 'accepted', 'legacy')
          `;
        }

        yield* Deferred.succeed(releaseReader, undefined);
        yield* Fiber.join(reader);
        const result = yield* Fiber.join(compaction);
        assert.equal(discoverySpan.attributes.get("db.connection"), "reader");
        assert.equal(result.deletedEventCount, kind === "events" ? 1 : 0);
        assert.equal(result.deletedReceiptCount, kind === "receipts" ? 1 : 0);
        const retained =
          kind === "events"
            ? yield* sql`SELECT event_id AS id FROM orchestration_events ORDER BY sequence`
            : yield* sql`SELECT command_id AS id FROM orchestration_command_receipts ORDER BY rowid`;
        assert.deepEqual(retained, [{ id: "pending" }, { id: "after-bound" }]);
      }).pipe(Effect.provide(maintenanceLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
