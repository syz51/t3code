import {
  ProviderDriverKind,
  type AntigravitySettings,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { sortUsageWindows } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  clampPercent,
  makeUnavailableUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

import {
  antigravityUsageEnvironment,
  resolveAntigravityCaBundle,
} from "./antigravityAuthSupport.ts";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

/** The first release with `agy usage`. */
const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";

const PROBE_TIMEOUT_MS = 30_000;
const STATUS_TIMEOUT_MS = 5_000;

const UPDATE_MESSAGE = `Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to see limits.`;
const SIGN_IN_MESSAGE = "Sign in with Google to see Antigravity limits.";
const FAILED_MESSAGE = "Could not read Antigravity limits. Refresh provider status to retry.";

const UsageBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
});

const UsageOutput = Schema.Struct({
  status: Schema.String,
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          buckets: Schema.optional(Schema.Array(UsageBucket)),
        }),
      ),
    }),
  }),
});
const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));

const WINDOWS: Record<
  string,
  { kind: ServerProviderUsageWindow["kind"]; label: string; mins: number }
> = {
  "5h": { kind: "session", label: "Session", mins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

/** Maps `agy usage --json` output; groups such as Gemini and Claude/GPT are metered apart. */
function antigravityUsageOutputToLimits(
  stdout: string,
  checkedAt: string,
  credentialFingerprint?: string,
): ServerProviderUsageLimits {
  const decoded = decodeUsageOutput(stdout.trim());
  if (Option.isNone(decoded) || decoded.value.status !== "SUCCESS") {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: FAILED_MESSAGE,
    });
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const group of decoded.value.command.data.groups) {
    const name = group.name?.trim().replace(/^(gemini|claude and gpt)\s+models$/i, "$1");
    for (const bucket of group.buckets ?? []) {
      const fraction = bucket.remaining_fraction;
      if (fraction === undefined || !Number.isFinite(fraction)) continue;
      const window = WINDOWS[bucket.window ?? ""];
      const family =
        name ||
        (bucket.id.startsWith("gemini-")
          ? "Gemini"
          : bucket.id.startsWith("3p-")
            ? "Claude and GPT"
            : "Antigravity");
      const reset = DateTime.make(bucket.reset_time ?? "");
      // An untouched bucket reports the Unix epoch: its window has not started.
      const resetsAt =
        Option.isSome(reset) && DateTime.toEpochMillis(reset.value) > 0
          ? DateTime.formatIso(reset.value)
          : undefined;
      windows.push({
        id: bucket.id,
        kind: window?.kind ?? "other",
        label:
          window && family.toLowerCase() === "gemini"
            ? window.label
            : `${family} ${window?.kind ?? (bucket.name?.trim() || "quota")}`,
        usedPercent: clampPercent((1 - fraction) * 100),
        ...(resetsAt ? { resetsAt } : {}),
        ...(window ? { windowDurationMins: window.mins } : {}),
      });
    }
  }
  return windows.length > 0
    ? {
        checkedAt,
        windows: sortUsageWindows(ProviderDriverKind.make("antigravity"), windows),
        ...(credentialFingerprint !== undefined ? { credentialFingerprint } : {}),
      }
    : makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Antigravity did not return usable quota information.",
      });
}

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly runtimeTempDirectory?: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly environment: NodeJS.ProcessEnv;
  /** The executable sessions use, held for the duration of the read. */
  readonly executable: Effect.Effect<
    { readonly executablePath: string; readonly version: string | null },
    AntigravityInstallationError,
    Scope.Scope
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.environment);
  const credentialFingerprint =
    input.authMethod === "oauth-personal" ? "keyring:oauth-personal" : undefined;

  let cliEmail: string | undefined;
  const run = Effect.fn("AntigravityUsage.run")(function* (
    executablePath: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    args: readonly string[],
  ) {
    const resolved = yield* resolveSpawnCommand(executablePath, args, { env });
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        cwd,
        env,
        extendEnv: false,
        shell: resolved.shell,
        stdin: "ignore",
      }),
    );
    return yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 256 * 1024 }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: 16 * 1024 }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
  });

  const read = Effect.gen(function* () {
    const started = yield* DateTime.now;
    const checkedAt = DateTime.formatIso(started);
    // API-key and Agent Platform sign-ins have no account quota; personal keyring sign-ins only.
    if (input.authMethod !== "oauth-personal") {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        ...(input.authMethod === "oauth-business" ? { message: SIGN_IN_MESSAGE } : {}),
      });
    }
    const executable = yield* input.executable;
    if (
      executable.version !== null &&
      compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-usage-" });
    let runTempDir: string | undefined;
    if (input.runtimeTempDirectory !== undefined) {
      yield* fs.makeDirectory(input.runtimeTempDirectory, { recursive: true, mode: 0o700 });
      runTempDir = yield* fs.makeTempDirectoryScoped({
        directory: input.runtimeTempDirectory,
        prefix: "run-",
      });
    }
    const env = antigravityUsageEnvironment(input.environment, caBundlePath, platform, runTempDir);
    // Status verifies the login online. Keep it off the session and health check paths.
    const statusEmail = run(executable.executablePath, cwd, env, ["login", "--status"]).pipe(
      Effect.scoped,
      Effect.timeout(STATUS_TIMEOUT_MS),
      Effect.map(([status, , code]) =>
        Number(code) === 0
          ? /^Signed in as ([^\s@]+@[^\s@]+) \(Google OAuth\)\.$/u.exec(status.text.trim())?.[1]
          : undefined,
      ),
      Effect.orElseSucceed(() => undefined),
    );
    const before = yield* statusEmail;
    const [stdout, stderr, exitCode] = yield* run(executable.executablePath, cwd, env, [
      "usage",
      "--json",
    ]);
    if (Number(exitCode) === 0) {
      const limits = antigravityUsageOutputToLimits(stdout.text, checkedAt, credentialFingerprint);
      if (!limits.windows.length) return limits;

      // A shared keyring login can change outside T3 during the quota read. Only merge
      // windows when both checks agree, and never let the last check time out the quota.
      const elapsed = DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(started);
      cliEmail =
        before && elapsed + STATUS_TIMEOUT_MS < PROBE_TIMEOUT_MS && (yield* statusEmail) === before
          ? before
          : undefined;
      return { ...limits, cliEmail };
    }
    if (/please sign in/i.test(stderr.text)) {
      cliEmail = undefined;
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    // An unversioned custom or PATH executable has no known version until it rejects the subcommand.
    if (/unexpected argument "usage"/.test(stderr.text)) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    return yield* Effect.logWarning("Antigravity usage read failed.", {
      exitCode: Number(exitCode),
    }).pipe(
      Effect.as(
        makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message: FAILED_MESSAGE }),
      ),
    );
  });

  return {
    probe: read.pipe(
      Effect.scoped,
      Effect.timeout(PROBE_TIMEOUT_MS),
      Effect.catch(() =>
        Effect.map(DateTime.now, (now) =>
          makeUnavailableUsageLimits({
            checkedAt: DateTime.formatIso(now),
            reason: "probeFailed",
            message: FAILED_MESSAGE,
          }),
        ),
      ),
    ),
    accountEmail: Effect.sync(() =>
      input.authMethod === "oauth-personal" || input.authMethod === "oauth-business"
        ? cliEmail
        : undefined,
    ),
    clear: Effect.sync(() => {
      cliEmail = undefined;
    }),
  };
});
