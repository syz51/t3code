// oxlint-disable-next-line effecttsgo/node-builtin-import -- a sync probe decides which real-shell suites run.
import * as NodeChildProcess from "node:child_process";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  type ProjectScript,
  type ServerSettings as ServerSettingsType,
  type T3ProjectFile,
  TerminalNotRunningError,
  type TerminalEvent,
  type TerminalOpenInput,
  type TerminalSessionSnapshot,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";

import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "./ProjectService.ts";
import * as ProjectSetupScriptRunner from "./ProjectSetupScriptRunner.ts";
import * as T3ProjectFileLoader from "./T3ProjectFileLoader.ts";

const threadId = "thread-1";
const terminalId = "setup-setup";
const event = { threadId, terminalId, sequence: 1, createdAt: "2026-01-01T00:00:00.000Z" };

const openSnapshot = (history: string): TerminalSessionSnapshot => ({
  threadId,
  terminalId,
  cwd: "/repo/.t3/worktrees/feature",
  worktreePath: null,
  status: "running",
  pid: 123,
  history,
  exitCode: null,
  exitSignal: null,
  label: "zsh",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

const makeHarness = Effect.fn(function* (options: {
  readonly canWriteCommand?: Effect.Effect<boolean>;
  readonly command?: string;
  readonly history?: string;
  readonly opening?: Deferred.Deferred<void>;
  readonly previousSession?: TerminalSessionSnapshot;
  readonly shell?: string | null;
  readonly scripts?: ReadonlyArray<ProjectScript>;
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly rawServerSettings?: ServerSettingsType;
  readonly projectFile?: T3ProjectFile | null;
  readonly trigger?: "setup" | "settle";
  readonly runtimeMode?: "full-access" | "auto" | "auto-accept-edits" | "approval-required" | null;
  readonly linkOrigin?: {
    readonly linkId: string;
    readonly label: string;
    readonly access?: "full-access" | "restricted";
  };
}) {
  const listeners = new Set<(event: TerminalEvent) => Effect.Effect<void>>();
  const opens: TerminalOpenInput[] = [];
  const closed: Array<string | undefined> = [];
  const openedSessions: TerminalSessionSnapshot[] = [];
  const loadedProjectFileRoots: string[] = [];
  let session = options.previousSession;
  const writes = yield* Queue.unbounded<string>();
  const outputLines = yield* Queue.unbounded<string>();
  const terminals = Layer.mock(TerminalManager.TerminalManager)({
    open: (input) =>
      Effect.sync(() => opens.push(input)).pipe(
        Effect.andThen(
          options.opening
            ? Deferred.succeed(options.opening, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
        ),
        Effect.map(() => {
          session ??= openSnapshot(options.history ?? "");
          openedSessions.push(session);
          return session;
        }),
      ),
    getShell: () =>
      options.shell === null
        ? Effect.fail(new TerminalNotRunningError({ threadId, terminalId }))
        : Effect.succeed(options.shell ?? "/bin/zsh"),
    subscribe: (listener) =>
      Effect.sync(() => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
    write: (input) => Queue.offer(writes, input.data).pipe(Effect.asVoid),
    writeAuthorized: (input, canWrite) =>
      canWrite.pipe(
        Effect.flatMap((permitted) =>
          permitted ? Queue.offer(writes, input.data) : Effect.succeed(false),
        ),
      ),
    close: (input) =>
      Effect.sync(() => {
        closed.push(input.terminalId);
        session = undefined;
      }).pipe(
        Effect.andThen(
          Effect.forEach([...listeners], (listener) => listener({ ...event, type: "closed" }), {
            discard: true,
          }),
        ),
      ),
    // As if a prompt hook were still running: the idle check keeps the shell.
    closeIdle: () => Effect.void,
    closeOnSettle: () => Effect.void,
  });
  const runner = yield* ProjectSetupScriptRunner.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        terminals,
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(T3ProjectFileLoader.T3ProjectFileLoader)({
          load: (workspaceRoot) =>
            Effect.sync(() => {
              loadedProjectFileRoots.push(workspaceRoot);
              return Option.fromNullishOr(options.projectFile);
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () =>
            Effect.succeed(
              options.linkOrigin === undefined && options.runtimeMode === undefined
                ? null
                : options.runtimeMode === null
                  ? null
                  : ({
                      ...(options.runtimeMode === undefined
                        ? {}
                        : { runtimeMode: options.runtimeMode }),
                      ...(options.linkOrigin === undefined
                        ? {}
                        : { linkOrigin: options.linkOrigin }),
                    } as never),
            ),
        }),
        options.rawServerSettings === undefined
          ? ServerSettings.layerTest(options.serverSettings)
          : Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed(options.rawServerSettings),
            }),
        NodeCrypto.layer,
      ),
    ),
  );
  const start = runner.runForThread({
    threadId,
    worktreePath: "/repo/.t3/worktrees/feature",
    ...(options.canWriteCommand ? { canWriteCommand: options.canWriteCommand } : {}),
    ...(options.trigger === undefined ? {} : { trigger: options.trigger }),
    observeCompletion: { onOutputLine: (line) => Queue.offer(outputLines, line) },
    project: {
      id: ProjectId.make("project-1"),
      workspaceRoot: "/repo",
      scripts: options.scripts ?? [
        {
          id: "setup",
          name: "Setup",
          command: options.command ?? "vp i",
          icon: "configure",
          runOnWorktreeCreate: true,
          ...(options.trigger === "settle" ? { runOnSettle: true } : {}),
        },
      ],
    },
  });
  const emit = (terminalEvent: TerminalEvent) =>
    Effect.forEach([...listeners], (listener) => listener(terminalEvent), { discard: true });
  return {
    start,
    listeners,
    writes,
    outputLines,
    emit,
    openedSessions,
    opens,
    closed,
    loadedProjectFileRoots,
  };
});

const setup = Effect.fn(function* (
  options: {
    readonly canWriteCommand?: Effect.Effect<boolean>;
    readonly command?: string;
    readonly history?: string;
    readonly previousSession?: TerminalSessionSnapshot;
    readonly shell?: string | null;
    readonly trigger?: "setup" | "settle";
  } = {},
) {
  const harness = yield* makeHarness(options);
  const result = yield* harness.start;
  const completion = result.status === "started" ? result.completion : undefined;
  if (!completion) return yield* Effect.die("setup did not start an observed run");
  return { ...harness, result, completion };
});

describe("ProjectSetupScriptRunner", () => {
  it.effect("writes immediately when the spawned fallback is PowerShell", () =>
    Effect.gen(function* () {
      const { writes } = yield* setup({
        shell: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      });
      const submitted = yield* Queue.take(writes);
      expect(submitted).toContain("$global:LASTEXITCODE");
      expect(submitted).not.toContain("\x1b[200~");
    }),
  );

  it.effect("replaces a surviving setup shell and types only once the line editor starts", () =>
    Effect.gen(function* () {
      const { result, completion, openedSessions, writes, outputLines, emit } = yield* setup({
        previousSession: openSnapshot("previous setup in the deleted checkout"),
      });
      expect(result).toMatchObject({ status: "started", terminalId });
      expect(openedSessions).toEqual([openSnapshot("")]);
      if (result.status !== "started" || result.commandWritten === undefined) {
        return yield* Effect.die("the run reports no command write");
      }
      const written = yield* Effect.forkChild(result.commandWritten);

      yield* emit({ ...event, type: "output", data: "Missing Node.\r\nInstall it? [y/N]: " });
      yield* emit({ ...event, type: "activity", hasRunningSubprocess: true, label: "fnm" });
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(writes)).toBe(0);
      expect(written.pollUnsafe()).toBeUndefined();
      expect(yield* Queue.takeAll(outputLines)).toEqual(["Missing Node.", "Install it? [y/N]:"]);

      yield* emit({ ...event, type: "activity", hasRunningSubprocess: false, label: "zsh" });
      yield* emit({ ...event, type: "output", data: "\r\n% \x1b[?2004h" });
      const command = yield* Queue.take(writes);
      expect(command).toContain("vp i");
      expect(yield* Fiber.join(written)).toBe(true);
      const sentinel = command.match(/__T3_SETUP_DONE___[a-f0-9]+:/)?.[0];
      expect(sentinel).toBeDefined();
      yield* emit({ ...event, type: "output", data: `${sentinel}0\r\n% ` });
      expect(yield* completion).toMatchObject({ exitCode: 0 });
    }),
  );

  it.effect("pastes a one-line command so line-editor plugins cannot edit it", () =>
    Effect.gen(function* () {
      const { writes, emit } = yield* setup({ command: "skillshare sync -p" });
      yield* emit({ ...event, type: "output", data: "% \x1b[?2004h" });
      const submitted = yield* Queue.take(writes);
      expect(submitted).toContain("skillshare sync -p");
      expect(submitted.startsWith("\x1b[200~")).toBe(true);
    }),
  );

  it.effect("skips the setup command if permission changes while the shell starts", () =>
    Effect.gen(function* () {
      let permitted = true;
      const { result, completion, writes, emit } = yield* setup({
        canWriteCommand: Effect.sync(() => permitted),
      });
      if (result.status !== "started" || result.commandWritten === undefined) {
        return yield* Effect.die("the run reports no command write");
      }

      permitted = false;
      yield* emit({ ...event, type: "output", data: "% \x1b[?2004h" });

      expect(yield* result.commandWritten).toBe(false);
      expect(yield* completion).toMatchObject({ exitCode: null, skipped: true });
      expect(yield* Queue.size(writes)).toBe(0);
    }),
  );

  it.effect("types into a quiet shell that has no line editor and completes at its prompt", () =>
    Effect.gen(function* () {
      const { writes, emit, completion } = yield* setup({
        command: "printf '%s\\n' 'setup-ready'\n".repeat(120),
      });
      yield* TestClock.adjust("3 seconds");
      const submitted = yield* Queue.take(writes);
      expect(submitted).toContain("setup-ready");
      expect(submitted).not.toContain("\x1b[200~");

      // A program the script ran left bracketed paste off; this shell's prompt never turns it on.
      const sentinel = submitted.match(/__T3_SETUP_DONE___[a-f0-9]+:/)?.[0];
      yield* emit({
        ...event,
        type: "output",
        data: `\x1b[?2004h\x1b[?2004l\r\n${sentinel}0\r\n$ `,
      });
      const done = yield* completion.pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("999 millis");
      expect(done.pollUnsafe()).toBeDefined();
    }),
  );

  it.effect.each(["opening", "completion"] as const)(
    "stops pending setup when cancelled during %s",
    (phase) =>
      Effect.gen(function* () {
        const opening = yield* Deferred.make<void>();
        const { start, listeners, writes, emit } = yield* makeHarness(
          phase === "opening" ? { opening } : {},
        );
        const pending =
          phase === "opening"
            ? start.pipe(Effect.asVoid)
            : yield* start.pipe(
                Effect.map((result) =>
                  result.status === "started" && result.completion
                    ? result.completion.pipe(Effect.asVoid)
                    : Effect.die("setup did not start"),
                ),
              );
        const fiber = yield* pending.pipe(Effect.forkChild({ startImmediately: true }));
        if (phase === "opening") yield* Deferred.await(opening);
        expect(listeners.size).toBe(2);
        yield* Fiber.interrupt(fiber);
        expect(listeners.size).toBe(0);
        yield* emit({ ...event, type: "output", data: "\r\n% \x1b[?2004h" });
        expect(yield* Queue.size(writes)).toBe(0);
      }),
  );

  it.effect.each([false])(
    "does not type into a shell that exits during startup (before shell lookup: %s)",
    (beforeShellLookup) =>
      Effect.gen(function* () {
        const { result, completion, writes, emit, listeners } = yield* setup(
          beforeShellLookup ? { shell: null } : {},
        );
        if (!beforeShellLookup) {
          yield* emit({ ...event, type: "exited", exitCode: 1, exitSignal: null });
        }
        expect(yield* completion).toMatchObject({ exitCode: null });
        expect(result.status === "started" && (yield* result.commandWritten!)).toBe(false);
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.size(writes)).toBe(0);
        expect(listeners.size).toBe(0);
      }),
  );

  it.effect(
    "falls back to the project checkout's t3.json setup script for full-access threads when none is imported",
    () =>
      Effect.gen(function* () {
        const { start, opens, loadedProjectFileRoots } = yield* makeHarness({
          scripts: [],
          runtimeMode: "full-access",
          serverSettings: { projectSettingsFolded: true },
          projectFile: {
            scripts: [
              { name: "Dev", command: "vp run dev", icon: "play" },
              {
                name: "Setup Worktree",
                command: "bun scripts/setup-worktree.ts",
                icon: "configure",
                runOnWorktreeCreate: true,
                async: false,
              },
            ],
          },
        });
        const result = yield* start;
        expect(loadedProjectFileRoots).toEqual(["/repo"]);
        expect(result).toMatchObject({
          status: "started",
          scriptId: "setup-worktree",
          scriptName: "Setup Worktree",
          scriptCommand: "bun scripts/setup-worktree.ts",
          terminalId: "setup-setup-worktree",
          async: false,
        });
        expect(opens[0]?.env).toMatchObject({
          T3CODE_PROJECT_ROOT: "/repo",
          T3CODE_WORKTREE_PATH: "/repo/.t3/worktrees/feature",
        });
      }),
  );

  it.effect("falls back to t3.json when a legacy project script override was reset to null", () =>
    Effect.gen(function* () {
      const { start, loadedProjectFileRoots } = yield* makeHarness({
        runtimeMode: "full-access",
        scripts: [
          {
            id: "legacy-dev",
            name: "Legacy Dev",
            command: "vp run dev",
            icon: "play",
            runOnWorktreeCreate: false,
          },
        ],
        rawServerSettings: {
          ...DEFAULT_SERVER_SETTINGS,
          projectSettingsFolded: false,
          projectScriptOverrides: {
            [ProjectId.make("project-1")]: null,
          },
        },
        projectFile: {
          scripts: [
            {
              name: "Setup Worktree",
              command: "bun scripts/setup-worktree.ts",
              runOnWorktreeCreate: true,
            },
          ],
        },
      });
      const result = yield* start;
      expect(loadedProjectFileRoots).toEqual(["/repo"]);
      expect(result).toMatchObject({
        status: "started",
        scriptId: "setup-worktree",
        scriptCommand: "bun scripts/setup-worktree.ts",
      });
    }),
  );

  it.effect("skips unimported t3.json setup scripts for non-full-access or missing threads", () =>
    Effect.gen(function* () {
      const projectFile: T3ProjectFile = {
        scripts: [
          {
            name: "Setup Worktree",
            command: "bun scripts/setup-worktree.ts",
            runOnWorktreeCreate: true,
          },
        ],
      };
      for (const runtimeMode of ["approval-required", "auto-accept-edits", "auto", null] as const) {
        const { start, opens, loadedProjectFileRoots } = yield* makeHarness({
          scripts: [],
          runtimeMode,
          serverSettings: { projectSettingsFolded: true },
          projectFile,
        });
        expect(yield* start).toEqual({ status: "no-script" });
        expect(loadedProjectFileRoots).toEqual([]);
        expect(opens).toEqual([]);
      }
    }),
  );

  it.effect(
    "respects an explicit empty project script override instead of falling back to t3.json",
    () =>
      Effect.gen(function* () {
        const { start, opens, loadedProjectFileRoots } = yield* makeHarness({
          scripts: [],
          runtimeMode: "full-access",
          serverSettings: {
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              [ProjectId.make("project-1")]: { defaultProjectScripts: [] },
            },
          },
          projectFile: {
            scripts: [
              {
                name: "Setup Worktree",
                command: "bun scripts/setup-worktree.ts",
                runOnWorktreeCreate: true,
              },
            ],
          },
        });
        const result = yield* start;
        expect(result).toEqual({ status: "no-script" });
        expect(loadedProjectFileRoots).toEqual([]);
        expect(opens).toEqual([]);
      }),
  );

  it.effect("prefers a configured environment setup script over t3.json", () =>
    Effect.gen(function* () {
      const { start, loadedProjectFileRoots } = yield* makeHarness({
        scripts: [],
        runtimeMode: "full-access",
        serverSettings: {
          projectSettingsFolded: true,
          defaultProjectScripts: [
            {
              id: "env-setup",
              name: "Env Setup",
              command: "echo env-setup",
              icon: "configure",
              runOnWorktreeCreate: true,
            },
          ],
        },
        projectFile: {
          scripts: [
            {
              name: "Setup Worktree",
              command: "bun scripts/setup-worktree.ts",
              runOnWorktreeCreate: true,
            },
          ],
        },
      });
      const result = yield* start;
      expect(result).toMatchObject({
        status: "started",
        scriptId: "env-setup",
        scriptCommand: "echo env-setup",
      });
      expect(loadedProjectFileRoots).toEqual([]);
    }),
  );

  it.effect("does not fall back to t3.json for settle triggers or fenced links", () =>
    Effect.gen(function* () {
      const projectFile: T3ProjectFile = {
        scripts: [
          {
            name: "Setup Worktree",
            command: "bun scripts/setup-worktree.ts",
            runOnWorktreeCreate: true,
            runOnSettle: true,
          },
        ],
      };
      const settleHarness = yield* makeHarness({
        scripts: [],
        runtimeMode: "full-access",
        serverSettings: { projectSettingsFolded: true },
        projectFile,
        trigger: "settle",
      });
      expect(yield* settleHarness.start).toEqual({ status: "no-script" });
      expect(settleHarness.loadedProjectFileRoots).toEqual([]);

      const fencedHarness = yield* makeHarness({
        scripts: [],
        runtimeMode: "full-access",
        serverSettings: { projectSettingsFolded: true },
        projectFile,
        linkOrigin: { linkId: "link-1", label: "Peer", access: "restricted" },
      });
      expect(yield* fencedHarness.start).toEqual({ status: "skipped-for-link" });
      expect(fencedHarness.loadedProjectFileRoots).toEqual([]);
    }),
  );

  it.effect(
    "reads t3.json from project.workspaceRoot rather than worktreePath via T3ProjectFileLoader",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-setup-t3json-" });
        const projectRoot = path.join(root, "project");
        const worktreeRoot = path.join(root, "worktree");
        yield* fs.makeDirectory(projectRoot, { recursive: true });
        yield* fs.makeDirectory(worktreeRoot, { recursive: true });
        yield* fs.writeFileString(
          path.join(projectRoot, "t3.json"),
          JSON.stringify({
            scripts: [
              {
                name: "Setup Worktree",
                command: "bun scripts/setup-worktree.ts",
                icon: "configure",
                runOnWorktreeCreate: true,
              },
            ],
          }),
        );
        yield* fs.writeFileString(
          path.join(worktreeRoot, "t3.json"),
          JSON.stringify({
            scripts: [
              {
                name: "Untrusted Worktree Script",
                command: "echo untrusted",
                runOnWorktreeCreate: true,
              },
            ],
          }),
        );
        const opens: TerminalOpenInput[] = [];
        const runner = yield* ProjectSetupScriptRunner.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(TerminalManager.TerminalManager)({
                open: (input) =>
                  Effect.sync(() => opens.push(input)).pipe(Effect.as(openSnapshot(""))),
                getShell: () => Effect.succeed("/bin/zsh"),
                subscribe: () => Effect.succeed(() => {}),
                write: () => Effect.void,
                close: () => Effect.void,
                closeIdle: () => Effect.void,
                closeOnSettle: () => Effect.void,
              }),
              Layer.mock(ProjectService.ProjectService)({}),
              T3ProjectFileLoader.layer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: () => Effect.succeed({ runtimeMode: "full-access" } as never),
              }),
              ServerSettings.layerTest({ projectSettingsFolded: true }),
              NodeCrypto.layer,
            ),
          ),
        );
        const result = yield* runner.runForThread({
          threadId,
          worktreePath: worktreeRoot,
          project: {
            id: ProjectId.make("project-real-t3json"),
            workspaceRoot: projectRoot,
            scripts: [],
          },
        });
        expect(result).toMatchObject({
          status: "started",
          scriptId: "setup-worktree",
          scriptName: "Setup Worktree",
          scriptCommand: "bun scripts/setup-worktree.ts",
          terminalId: "setup-setup-worktree",
          async: true,
        });
        expect(opens[0]?.cwd).toBe(worktreeRoot);
        expect(opens[0]?.env).toMatchObject({
          T3CODE_PROJECT_ROOT: projectRoot,
          T3CODE_WORKTREE_PATH: worktreeRoot,
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

const runObservedSetup = Effect.fnUntraced(function* (
  command: string,
  shell: "bash" | "pwsh" = "bash",
) {
  const { writes, outputLines, emit, completion } = yield* setup({
    command,
    ...(shell === "pwsh" ? { shell: "pwsh" } : {}),
  });
  yield* emit({ ...event, type: "output", data: "\x1b[?2004h" });
  const submitted = yield* Queue.take(writes);
  const shellInput = submitted.replace("\x1b[200~", "").replace("\x1b[201~", "");
  const cwd = yield* HostProcess.WorkingDirectory;
  const env = yield* HostProcess.Environment;

  // Enter becomes a newline at the terminal boundary; transport assertions below
  // cover line-editor submissions and canonical TTY limits that bash -c bypasses.
  const child = yield* Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make(
        shell === "pwsh" ? "pwsh" : "/bin/bash",
        shell === "pwsh"
          ? [
              "-NoLogo",
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              shellInput.replaceAll("\r", "\n"),
            ]
          : ["--noprofile", "--norc", "-c", shellInput.replaceAll("\r", "\n")],
        {
          cwd,
          env: { PATH: env.PATH },
        },
      ),
    );
    return yield* Effect.all(
      {
        stdout: handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
        stderr: handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
        exitCode: handle.exitCode,
      },
      { concurrency: "unbounded" },
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
  yield* emit({ ...event, type: "output", data: submitted + "\n" });
  yield* emit({ ...event, type: "output", data: child.stdout + child.stderr });
  yield* emit({ ...event, type: "closed" });
  return {
    submitted,
    shellInput,
    lines: yield* Queue.clear(outputLines),
    exitCode: (yield* completion).exitCode,
  };
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("POSIX setup completion", () => {
  it.live("submits one line while preserving multiline shell syntax and literal text", () =>
    Effect.gen(function* () {
      const result = yield* runObservedSetup(
        [
          "printf '%s\\n' \"it's ready\" 'literal \\n $(printf wrong) `printf wrong` café'",
          "cat <<'END'",
          "$literal \\path 雪",
          "END",
          "printf '%s\\n' done # trailing comment",
        ].join("\r\n"),
      );
      assert.equal(result.submitted.at(-1), "\r");
      assert.notMatch(result.submitted.slice(0, -1), /[\r\n]/);
      assert.deepEqual(result.lines, [
        "it's ready",
        "literal \\n $(printf wrong) `printf wrong` café",
        "$literal \\path 雪",
        "done",
      ]);
      assert.equal(result.exitCode, 0);
    }),
  );

  it.live.each([{ name: "an explicit exit", command: "exit 7", exitCode: 7 }])(
    "reports a nonzero completion for $name",
    ({ command, exitCode }) =>
      Effect.gen(function* () {
        const result = yield* runObservedSetup(command);
        assert.equal(result.exitCode, exitCode);
      }),
  );
});

const pwshAvailable =
  NodeChildProcess.spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status === 0;

describe.skipIf(!pwshAvailable)("PowerShell setup completion", () => {
  it.live.each([
    { name: "a failed cmdlet", command: "Get-Item ./.t3-missing-path", exitCode: 1 },
    { name: "a missing command", command: "t3-missing-command", exitCode: 1 },
    { name: "a throw", command: "Write-Output started\r\nthrow 'boom'", exitCode: 1 },
    { name: "a syntax error", command: "if (", exitCode: 1 },
    { name: "a native exit code", command: "pwsh -NoProfile -Command 'exit 7'", exitCode: 7 },
    {
      name: "a failed cmdlet after a native success",
      command: "pwsh -NoProfile -Command 'exit 0'\r\nGet-Item ./.t3-missing-path",
      exitCode: 1,
    },
    {
      name: "a successful statement after a native failure",
      command: "pwsh -NoProfile -Command 'exit 3'\r\nWrite-Output ok",
      exitCode: 3,
    },
    {
      name: "a failed cmdlet in a named block",
      command: "end {\r\n  Get-Item ./.t3-missing-path\r\n}",
      exitCode: 1,
    },
    { name: "a script of named blocks", command: "end {\r\n  Write-Output ok\r\n}", exitCode: 0 },
  ])("reports $exitCode for $name", ({ command, exitCode }) =>
    Effect.gen(function* () {
      const result = yield* runObservedSetup(command, "pwsh");
      assert.equal(result.exitCode, exitCode);
    }),
  );

  it.live("runs a multiline script with literal apostrophes", () =>
    Effect.gen(function* () {
      const result = yield* runObservedSetup(
        ['Write-Output "it\'s ready"', "Write-Output 'it\u2019\u2019s $literal'"].join("\r\n"),
        "pwsh",
      );
      assert.deepEqual(result.lines, ["it's ready", "it\u2019s $literal"]);
      assert.equal(result.exitCode, 0);
    }),
  );
});
