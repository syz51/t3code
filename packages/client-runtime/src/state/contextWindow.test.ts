import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
  formatClaudeResumeCompactionQuestion,
} from "@t3tools/shared/claudeCompaction";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  compactBeforeSendTokens,
  defaultKeepFullHistoryForProvider,
  resolveKeepFullHistory,
} from "./contextWindow.ts";
import type { ThreadStructure } from "./models.ts";
import { v2Projection } from "./orchestrationV2TestFixtures.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const claudeWork = ProviderInstanceId.make("claude_work");
const claudeOtherHome = ProviderInstanceId.make("claude_other_home");
const antigravity = ProviderInstanceId.make("antigravity");
const codex = ProviderInstanceId.make("codex");
const lastTurnAt = "2026-10-30T14:23:02.000Z";
const returnedAt = "2026-10-30T23:03:21.000Z";

function sendInput(
  overrides: {
    readonly usedTokens?: number;
    readonly promptCacheTtlMs?: number;
    readonly now?: string;
    readonly settings?: Partial<ServerSettings>;
    readonly source?: ProviderInstanceId;
    readonly selected?: ProviderInstanceId;
    readonly onlyEarlierConversationUsage?: boolean;
    readonly unstartedFork?: boolean;
    readonly slashCommands?: ReadonlyArray<string>;
    readonly dismissed?: boolean;
    readonly heldQueue?: boolean;
    readonly pendingRequest?: boolean;
    readonly onlyCompactMessages?: boolean;
    readonly promptOutsideWindow?: boolean;
    readonly text?: string;
    readonly threadIdle?: boolean;
    readonly rewound?: boolean;
    readonly compactedAfterTokens?: number;
  } = {},
) {
  const source = overrides.source ?? claude;
  const sourceSelection = {
    instanceId: source,
    model:
      source === codex ? "gpt-5.4" : source === antigravity ? "gemini-4-neon" : "claude-opus-4-6",
  };
  const providers = [
    { instanceId: claude, driver: "claudeAgent", groupKey: "claude:~/.claude" },
    { instanceId: claudeWork, driver: "claudeAgent", groupKey: "claude:~/.claude" },
    { instanceId: claudeOtherHome, driver: "claudeAgent", groupKey: "claude:~/.claude-other" },
    { instanceId: antigravity, driver: "antigravity", groupKey: "antigravity:~/.gemini" },
    { instanceId: codex, driver: "codex", groupKey: "codex:~/.codex" },
  ].map(({ instanceId, driver, groupKey }) => ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    continuation: { groupKey },
    slashCommands: (overrides.slashCommands ?? ["compact"]).map((name) => ({ name })),
  })) as unknown as ReadonlyArray<ServerProvider>;
  const providerThread = (id: string) => ({
    id: ProviderThreadId.make(id),
    driver: providers.find((provider) => provider.instanceId === source)!.driver,
    providerInstanceId: source,
    contextUsage: null,
    updatedAt: DateTime.makeUnsafe(lastTurnAt),
  });
  const visibleTurnItems: Array<Record<string, unknown>> =
    overrides.promptOutsideWindow === true
      ? [{ item: { type: "assistant_message", text: "Build fixed" } }]
      : [
          {
            item: {
              type: "user_message",
              runId: RunId.make("run-1"),
              text: overrides.onlyCompactMessages === true ? "/compact" : "Fix the build",
              attachments: [],
            },
          },
        ];
  if (overrides.compactedAfterTokens !== undefined) {
    visibleTurnItems.push({
      item: {
        type: "compaction",
        status: "completed",
        providerThreadId: ProviderThreadId.make("provider-thread-current"),
        beforeTokenCount: overrides.usedTokens ?? 293_611,
        afterTokenCount: overrides.compactedAfterTokens,
        completedAt: DateTime.makeUnsafe("2026-10-30T14:23:10.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-10-30T14:23:10.000Z"),
      },
    });
  }
  const projection = {
    ...v2Projection,
    thread: {
      ...v2Projection.thread,
      providerInstanceId: source,
      modelSelection: sourceSelection,
      activeProviderThreadId: ProviderThreadId.make("provider-thread-current"),
    },
    providerThreads: [
      providerThread("provider-thread-earlier"),
      providerThread("provider-thread-current"),
    ],
    providerTurns: [
      {
        providerThreadId: ProviderThreadId.make(
          overrides.onlyEarlierConversationUsage === true
            ? "provider-thread-earlier"
            : "provider-thread-current",
        ),
        runAttemptId: "attempt-1",
        tokenUsage: {
          usedTokens: overrides.usedTokens ?? 293_611,
          updatedAt: lastTurnAt,
          ...(overrides.promptCacheTtlMs === undefined
            ? {}
            : { promptCacheTtlMs: overrides.promptCacheTtlMs }),
        },
      },
    ],
    runs: [
      {
        id: RunId.make("run-1"),
        ordinal: 1,
        providerInstanceId: source,
        modelSelection: sourceSelection,
        status: overrides.rewound === true ? "rolled_back" : "completed",
        startedAt: "2026-10-30T14:20:00.000Z",
        contextHandoffId: null,
      },
      ...(overrides.heldQueue === true
        ? [{ id: RunId.make("queued-run"), status: "queued", queueHeld: true, startedAt: null }]
        : []),
    ],
    attempts: [{ id: "attempt-1", runId: RunId.make("run-1") }],
    runtimeRequests: [
      ...(overrides.dismissed === true
        ? [
            {
              kind: "user_input",
              status: "resolved",
              answers: {
                [formatClaudeResumeCompactionQuestion({
                  ageMinutes: 90,
                  estimatedTokens: 250_000,
                })]: CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
              },
            },
          ]
        : []),
      ...(overrides.pendingRequest === true ? [{ kind: "approval", status: "pending" }] : []),
    ],
    visibleTurnItems,
  } as unknown as ThreadStructure;
  if (overrides.unstartedFork === true) {
    Object.assign(projection, {
      thread: {
        ...projection.thread,
        activeProviderThreadId: null,
        forkedFrom: { type: "run", threadId: "source-thread", runId: "source-run" },
      },
      runs: [],
      providerThreads: [],
      providerTurns: [],
      contextTransfers: [
        {
          type: "fork",
          targetThreadId: projection.thread.id,
          sourceThreadId: "source-thread",
          sourcePoint: { runId: "source-run" },
          sourceProviderInstanceId: source,
          status: "pending",
          sourceTokenUsage: { usedTokens: 293_611, updatedAt: lastTurnAt },
        },
      ],
    });
  }
  const selected = overrides.selected ?? claude;
  return {
    projection,
    visibleTurnItems: visibleTurnItems as never,
    selection: {
      instanceId: selected,
      model:
        selected === codex
          ? "gpt-5.4"
          : selected === antigravity
            ? "gemini-4-neon"
            : "claude-opus-4-6",
    },
    providers,
    settings: { ...DEFAULT_SERVER_SETTINGS, ...overrides.settings },
    text: overrides.text ?? "back again",
    threadIdle: overrides.threadIdle ?? true,
    now: overrides.now ?? returnedAt,
  };
}

describe("compactBeforeSendTokens", () => {
  it.each([
    { name: "a stale Claude thread over 200K", expected: true },
    { name: "within the fallback TTL", now: "2026-10-30T15:23:02.000Z", expected: false },
    { name: "under 200K", usedTokens: 150_000, expected: false },
    { name: "with idle compaction off", settings: { idleCompaction: "off" }, expected: false },
    { name: "on a Codex thread", source: codex, selected: codex, expected: false },
    {
      name: "after Claude's resume dialog was answered Don't ask again",
      dismissed: true,
      expected: false,
    },
    { name: "while the thread is working", threadIdle: false, expected: false },
    { name: "after the turn that filled it was rewound", rewound: true, expected: false },
    {
      name: "not on an active Antigravity thread within the 3m idle window",
      source: antigravity,
      selected: antigravity,
      usedTokens: 215_000,
      now: "2026-10-30T14:25:00.000Z",
      expected: false,
    },
    {
      name: "on an idle Antigravity thread at or above 200K after 3m",
      source: antigravity,
      selected: antigravity,
      usedTokens: 215_000,
      now: "2026-10-30T14:26:05.000Z",
      expected: 215_000,
    },
    {
      name: "not on an Antigravity thread below 200K",
      source: antigravity,
      selected: antigravity,
      usedTokens: 199_999,
      now: "2026-10-30T14:26:05.000Z",
      expected: false,
    },
    {
      name: "on an idle Antigravity thread using a configurable custom threshold",
      source: antigravity,
      selected: antigravity,
      usedTokens: 185_000,
      now: "2026-10-30T14:26:05.000Z",
      settings: {
        providerInstances: {
          [antigravity]: {
            driver: ProviderDriverKind.make("antigravity"),
            config: { compactSuggestionTokens: "180000" },
          },
        },
      },
      expected: 185_000,
    },
    {
      name: "clears on an Antigravity thread after compaction drops context below threshold",
      source: antigravity,
      selected: antigravity,
      usedTokens: 240_000,
      compactedAfterTokens: 32_000,
      now: "2026-10-30T14:30:00.000Z",
      expected: false,
    },
    {
      name: "respects idleCompaction off on an Antigravity instance",
      source: antigravity,
      selected: antigravity,
      usedTokens: 240_000,
      now: "2026-10-30T14:26:05.000Z",
      settings: {
        providerInstances: {
          [antigravity]: {
            driver: ProviderDriverKind.make("antigravity"),
            config: { idleCompaction: "off" },
          },
        },
      },
      expected: false,
    },
  ] as const)("$name", ({ name: _name, expected, ...overrides }) => {
    expect(compactBeforeSendTokens(sendInput(overrides as Parameters<typeof sendInput>[0]))).toBe(
      expected === true ? 293_611 : expected === false ? null : expected,
    );
  });
});

describe("resolveKeepFullHistory", () => {
  it("defaults Antigravity to opt-in (keep full history) and Claude to opt-out", () => {
    expect(defaultKeepFullHistoryForProvider("antigravity")).toBe(true);
    expect(defaultKeepFullHistoryForProvider("claudeAgent")).toBe(false);
    expect(defaultKeepFullHistoryForProvider(null)).toBe(false);

    expect(resolveKeepFullHistory("antigravity", undefined)).toBe(true);
    expect(resolveKeepFullHistory("antigravity", false)).toBe(false);
    expect(resolveKeepFullHistory("antigravity", true)).toBe(true);

    expect(resolveKeepFullHistory("claudeAgent", undefined)).toBe(false);
    expect(resolveKeepFullHistory("claudeAgent", true)).toBe(true);
    expect(resolveKeepFullHistory("claudeAgent", false)).toBe(false);
  });
});
