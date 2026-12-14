import { assert, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { rateLimitRetryDelayMs } from "./RestartBackgroundNote.ts";

const now = DateTime.makeUnsafe("2026-10-03T12:00:00.000Z");
const threadId = ThreadId.make("thread:restart-rate-limit");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

const failedRun = (id: string, continuationOf?: RunId) => ({
  id: RunId.make(id),
  threadId,
  ordinal: 1,
  providerInstanceId: modelSelection.instanceId,
  modelSelection,
  providerThreadId: ProviderThreadId.make("provider-thread:restart-rate-limit"),
  userMessageId: MessageId.make(`message:${id}`),
  rootNodeId: NodeId.make(`node:${id}`),
  activeAttemptId: RunAttemptId.make(`attempt:${id}`),
  status: "failed" as const,
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
  ...(continuationOf === undefined ? {} : { restartContinuationOfRunId: continuationOf }),
});

const rateLimitError = (
  run: { readonly id: RunId; readonly rootNodeId: NodeId },
  failure: Record<string, unknown> = {},
) => ({
  id: `error:${run.id}`,
  type: "error",
  status: "failed",
  runId: run.id,
  nodeId: run.rootNodeId,
  ordinal: 1,
  updatedAt: now,
  failure: {
    class: "usage_limit",
    message: "Claude API rate limit reached. Try again later.",
    code: "api_error_429",
    retryable: true,
    resetAt: null,
    ...failure,
  },
});

it("backs off three times from a rate limit, waits for its reset, and leaves usage caps alone", () => {
  const first = failedRun("run:limited");
  const second = failedRun("run:limited-1", first.id);
  const third = failedRun("run:limited-2", second.id);
  const runs = [first, second, third, failedRun("run:limited-3", third.id)];
  const nowMs = DateTime.toEpochMillis(now);
  const delay = (failure?: Record<string, unknown>) =>
    rateLimitRetryDelayMs(
      first,
      {
        runs,
        turnItems: [rateLimitError(first, failure)],
      } as unknown as Parameters<typeof rateLimitRetryDelayMs>[1],
      nowMs,
    );
  assert.deepEqual(
    runs.map((run) =>
      rateLimitRetryDelayMs(
        run,
        {
          runs,
          turnItems: runs.map((candidate) => rateLimitError(candidate)),
        } as unknown as Parameters<typeof rateLimitRetryDelayMs>[1],
        nowMs,
      ),
    ),
    [30_000, 120_000, 300_000, undefined],
  );
  assert.equal(delay({ resetAt: "2026-10-03T12:01:30.000Z" }), 90_000);
  assert.equal(delay({ resetAt: "2026-10-03T12:00:10.000Z" }), 30_000);
  for (const failure of [
    { resetAt: "2026-10-03T13:00:00.000Z" },
    { retryable: null },
    { class: "provider_error" },
  ])
    assert.isUndefined(delay(failure));
});
