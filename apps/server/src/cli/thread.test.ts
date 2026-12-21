// oxlint-disable effecttsgo/node-builtin-import -- Junction fixtures work without symlink privileges on Windows.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { CliError, Command } from "effect/cli";
import { vi } from "vite-plus/test";

import { AcpMcpBridgeError, type McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import {
  launchModelSelection,
  readLatestMessages,
  resolveProject,
  threadCommand,
  ThreadToolSessionConnector,
  type ThreadTools,
  waitForRun,
} from "./thread.ts";

const provideToolSession = (call: McpToolSession["call"]) =>
  Effect.provideService(ThreadToolSessionConnector, () => Effect.succeed({ call }));

const threadId = ThreadId.make("thread-1");
const runId = RunId.make("run-1");

it.effect("list includes delegated threads across pages and still leaves out subagents", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const item = (id: string) => ({
      threadId: id,
      projectId,
      title: id,
      createdBy: "user",
      creationSource: "web",
      status: "idle",
      latestRunId: null,
      providerInstanceId: "codex",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const root = item("root");
    const delegated = {
      ...item("delegated"),
      delegatedFrom: { environmentId: "env-1", threadId: "remote", title: "Remote" },
    };
    const subagent = { ...item("child"), parentThreadId: "root", relationshipToParent: "subagent" };
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--json",
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool, args) => {
        if (tool === "t3_project_list")
          return Effect.succeed({
            structuredContent: {
              projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
              nextCursor: null,
            },
          });
        if (tool === "t3_thread_list") {
          const all = args.includeSubagents ? [root, subagent, delegated] : [root];
          const cursor = Number(args.cursor);
          return Effect.succeed({
            structuredContent: {
              projectId,
              currentThreadId: null,
              threads: all.slice(cursor, cursor + 2),
              nextCursor: cursor + 2 < all.length ? cursor + 2 : null,
              total: all.length,
            },
          });
        }
        return Effect.die(`unexpected ${tool} call`);
      }),
    );
    const listed = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as Array<{
      threadId: string;
    }>;
    assert.deepStrictEqual(
      listed.map((entry) => entry.threadId),
      ["root", "delegated"],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("list --json lists every pull request linked to a thread, not the 5-entry preview", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-prs-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const numbers = [1, 2, 3, 4, 5, 6, 7, 8];
    const entry = (number: number) => ({
      host: "github.com",
      repository: "acme/app",
      number,
      url: `https://github.com/acme/app/pull/${number}`,
      source: "agent",
      state: "open",
      watching: false,
      watchStartedAt: null,
    });
    // The server previews at most 5 open pull requests in thread results.
    const thread = {
      threadId: "thread-1",
      projectId,
      title: "Stack",
      createdBy: "user",
      creationSource: "web",
      status: "idle",
      latestRunId: null,
      providerInstanceId: "codex",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      pullRequests: numbers.slice(0, 5).map(entry),
      pullRequestCount: numbers.length,
      openPullRequestCount: numbers.length,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--json",
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool) => {
        if (tool === "t3_project_list")
          return Effect.succeed({
            structuredContent: {
              projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
              nextCursor: null,
            },
          });
        if (tool === "t3_thread_list")
          return Effect.succeed({
            structuredContent: {
              projectId,
              currentThreadId: null,
              threads: [thread],
              nextCursor: null,
              total: 1,
            },
          });
        if (tool === "list_thread_pull_requests")
          return Effect.succeed({
            structuredContent: {
              pullRequests: numbers.map(entry),
              chains: [],
              nextCursor: null,
              total: numbers.length,
            },
          });
        return Effect.die(`unexpected ${tool} call`);
      }),
    );
    const listed = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as Array<{
      pullRequests?: Array<{ number: number }>;
    }>;
    assert.deepStrictEqual(
      (listed[0]?.pullRequests ?? []).map((pr) => pr.number).toSorted((a, b) => a - b),
      numbers,
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("list shows that a thread is waiting for an answer, not only that it is running", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const asking = {
      threadId: "asking",
      projectId,
      title: "Free disk space",
      createdBy: "user",
      creationSource: "mcp",
      status: "running",
      latestRunId: "run-1",
      providerInstanceId: "claudeAgent",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 1,
      waitingForInput: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool) => {
        if (tool === "t3_project_list")
          return Effect.succeed({
            structuredContent: {
              projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
              nextCursor: null,
            },
          });
        if (tool === "t3_thread_list")
          return Effect.succeed({
            structuredContent: {
              projectId,
              currentThreadId: null,
              threads: [asking],
              nextCursor: null,
              total: 1,
            },
          });
        return Effect.die(`unexpected ${tool} call`);
      }),
    );
    const line = String(
      (yield* TestConsole.logLines).find((entry) => String(entry).startsWith("asking")),
    );
    assert.match(line, /input|answer|question/i);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("send answers the question a thread waits on instead of queuing behind it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-send-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<{ readonly tool: string; readonly args: unknown }> = [];
    let questions: ReadonlyArray<Record<string, unknown>> = [];
    const withSession = provideToolSession((tool, args) => {
      calls.push({ tool, args });
      if (tool !== "t3_pending_request") return Effect.die(`unexpected ${tool} call`);
      const action = (args as { readonly action: string }).action;
      return Effect.succeed({
        structuredContent:
          action === "list"
            ? { requestIds: ["request-1"] }
            : action === "read"
              ? { requestId: "request-1", questions }
              : { sequence: 7 },
      });
    });
    const send = (message: string) =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "send",
        threadId,
        message,
        "--base-dir",
        baseDir,
      ]).pipe(withSession);
    const fixed = {
      id: "color",
      allowCustomAnswer: false,
      options: [
        { label: "Blue", value: "blue" },
        { label: '" blue "', value: " blue " },
      ],
    };
    for (const { question, message, answer } of [
      { question: { id: "color", options: [] }, message: " blue ", answer: " blue " },
      { question: fixed, message: "Blue", answer: "blue" },
      // Provider values that differ only in whitespace stay distinct.
      { question: fixed, message: " blue ", answer: " blue " },
      { question: { ...fixed, multiSelect: true }, message: "blue", answer: ["blue"] },
      {
        question: { ...fixed, multiSelect: true, allowCustomAnswer: true },
        message: "Blue",
        answer: ["blue"],
      },
    ]) {
      questions = [question];
      yield* send(message);
      assert.deepStrictEqual(calls.at(-1)?.args, {
        action: "respond",
        threadId,
        requestId: "request-1",
        answers: { color: answer },
      });
    }
    assert.strictEqual((yield* TestConsole.logLines).at(-1), "Answered.");

    const unanswered = `Thread ${threadId} is waiting on a question this message does not answer. Answer it in T3 Code.`;
    for (const { pending, message, detail } of [
      {
        pending: [
          { id: "color", options: [] },
          { id: "size", options: [] },
        ],
        message: "blue",
        detail: `Thread ${threadId} is waiting on 2 questions. Answer them in T3 Code.`,
      },
      { pending: [fixed], message: "red", detail: unanswered },
      { pending: [fixed], message: "blue ", detail: unanswered },
      {
        pending: [{ ...fixed, multiSelect: true, minSelections: 2 }],
        message: "blue",
        detail: unanswered,
      },
      {
        pending: [{ ...fixed, multiSelect: true, minSelections: 2, allowCustomAnswer: true }],
        message: "blue",
        detail: unanswered,
      },
    ]) {
      questions = pending;
      const error = yield* Effect.flip(send(message));
      assert.strictEqual(error.message, detail);
      assert.deepStrictEqual(calls.at(-1)?.args, {
        action: "read",
        threadId,
        requestId: "request-1",
      });
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("list resolves external tracked folders without overriding registered projects", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-tracked-path-" });
    const baseDir = path.join(root, "state");
    const primary = path.join(root, "primary");
    const external = path.join(root, "shared");
    const cwd = path.join(external, "src");
    const unrelated = path.join(root, "shared-copy");
    yield* fs.makeDirectory(primary);
    yield* fs.makeDirectory(cwd, { recursive: true });
    yield* fs.makeDirectory(unrelated);
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });

    const first = {
      id: ProjectId.make("primary-project"),
      title: "Primary project",
      workspaceRoot: primary,
      trackedFolders: [{ path: external, name: "Shared" }],
    };
    const other = {
      ...first,
      id: ProjectId.make("other-project"),
      title: "Other project",
      workspaceRoot: unrelated,
    };
    const registered = {
      id: ProjectId.make("shared-project"),
      title: "Shared project",
      workspaceRoot: external,
    };
    let projects: ReadonlyArray<typeof first | typeof registered> = [first];
    const calls: unknown[] = [];
    const list = (project?: string) =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "list",
        "--json",
        "--base-dir",
        baseDir,
        ...(project === undefined ? [] : ["--project", project]),
      ]).pipe(
        provideToolSession((tool, args) => {
          if (tool === "t3_project_list")
            return Effect.succeed({ structuredContent: { projects, nextCursor: null } });
          if (tool === "t3_thread_list") {
            calls.push(args.projectId);
            return Effect.succeed({
              structuredContent: {
                projectId: args.projectId,
                currentThreadId: null,
                threads: [],
                nextCursor: null,
                total: 0,
              },
            });
          }
          return Effect.die(`unexpected ${tool} call`);
        }),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
      );

    yield* list();
    yield* list(path.join(external, "src", "not-created.ts"));
    assert.deepStrictEqual(calls, [first.id, first.id]);
    const notFound = yield* Effect.flip(list(unrelated));
    assert.include(notFound.message, "No T3 Code project matches");

    projects = [first, other];
    const ambiguous = yield* Effect.flip(list());
    assert.include(ambiguous.message, "Primary project (primary-project)");
    assert.include(ambiguous.message, "Other project (other-project)");
    assert.include(ambiguous.message, "Pass a project id instead.");

    projects = [first, { ...other, trackedFolders: [{ path: cwd, name: "Nested" }] }];
    yield* list();
    projects = [first, other, registered];
    yield* list();
    assert.deepStrictEqual(calls, [first.id, first.id, other.id, registered.id]);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
  ),
);

it.effect(
  "start resolves project ids and registered aliases through absolute, relative, and home-relative paths",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-thread-project-path-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const home = path.join(root, "home");
      const cwd = path.join(root, "current");
      const workspaceRoot = path.join(home, "My Project");
      const aliasRoot = path.join(home, "My Project Alias");
      const nestedRoot = path.join(workspaceRoot, "nested");
      const linkedModels = path.join(workspaceRoot, "src", "models");
      const outsideDir = path.join(root, "outside");
      const baseDir = path.join(root, "state");
      yield* fs.makeDirectory(nestedRoot, { recursive: true });
      yield* fs.makeDirectory(linkedModels, { recursive: true });
      yield* fs.makeDirectory(outsideDir);
      yield* fs.makeDirectory(cwd);
      yield* Effect.promise(() => NodeFSP.symlink(workspaceRoot, aliasRoot, "junction"));
      yield* Effect.promise(() =>
        NodeFSP.symlink(linkedModels, path.join(cwd, "models"), "junction"),
      );
      yield* Effect.promise(() =>
        NodeFSP.symlink(outsideDir, path.join(cwd, "outside"), "junction"),
      );
      const projects = [
        { id: ProjectId.make("current-project"), title: "Current", workspaceRoot: cwd },
        { id: ProjectId.make("home-project"), title: "Home", workspaceRoot: home },
        { id: ProjectId.make("intended-project"), title: "Intended", workspaceRoot },
        { id: ProjectId.make("alias-project"), title: "Alias", workspaceRoot: aliasRoot },
        { id: ProjectId.make("nested-project"), title: "Nested", workspaceRoot: nestedRoot },
        {
          id: ProjectId.make("absent-project"),
          title: "Absent",
          workspaceRoot: path.join(aliasRoot, "absent"),
        },
        {
          id: ProjectId.make("physical-absent-project"),
          title: "Physical absent",
          workspaceRoot: path.join(workspaceRoot, "absent"),
        },
        {
          id: ProjectId.make("outside-absent-project"),
          title: "Outside absent",
          workspaceRoot: path.join(cwd, "outside", "absent"),
        },
        { id: ProjectId.make("~/literal-id"), title: "Exact id", workspaceRoot: cwd },
      ];
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      const withSession = provideToolSession((tool, args) => {
        switch (tool) {
          case "t3_project_list":
            return Effect.succeed({ structuredContent: { projects, nextCursor: null } });
          case "t3_thread_launch":
            return Effect.succeed({
              structuredContent: { threadId, projectId: args.projectId, runId: null },
            });
          default:
            return Effect.die(`unexpected ${tool} call`);
        }
      });

      for (const [identifier, expectedProjectId] of [
        ["intended-project", "intended-project"],
        ["~/literal-id", "~/literal-id"],
        [workspaceRoot, "intended-project"],
        [path.relative(cwd, workspaceRoot), "intended-project"],
        [aliasRoot, "alias-project"],
        [path.join(aliasRoot, "nested"), "nested-project"],
        [path.join(aliasRoot, "nested", "not-created", "plan.ts"), "nested-project"],
        [path.join(aliasRoot, "not-created", "plan.ts"), "alias-project"],
        [path.join(aliasRoot, "absent", "plan.ts"), "absent-project"],
        [path.join(aliasRoot, "absent"), "absent-project"],
        [path.join(workspaceRoot, "absent", "plan.ts"), "physical-absent-project"],
        [path.join(cwd, "outside", "absent", "new.ts"), "outside-absent-project"],
        [path.join(cwd, "models", "new.ts"), "intended-project"],
        [".", "current-project"],
        ["~/My Project", "intended-project"],
        ["~", "home-project"],
        ["~/My Project/nested", "nested-project"],
        ["~/My Project/missing", "intended-project"],
      ] as const) {
        yield* Command.runWith(threadCommand, { version: "0.0.0" })([
          "start",
          identifier,
          "Inspect this project",
          "--json",
          "--base-dir",
          baseDir,
        ]).pipe(
          withSession,
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.WorkingDirectory, cwd),
        );
        assert.strictEqual(
          (yield* TestConsole.logLines).at(-1),
          JSON.stringify({ threadId, projectId: expectedProjectId, runId: null }),
          identifier,
        );
      }

      const outsideError = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "start",
        path.join(cwd, "outside", "new.ts"),
        "Inspect this project",
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(
        withSession,
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
        Effect.flip,
      );
      assert.strictEqual(outsideError._tag, "ThreadProjectNotFoundError");

      const unknownIdError = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "start",
        "00000000-0000-4000-8000-000000000000",
        "Inspect this project",
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(
        withSession,
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
        Effect.flip,
      );
      assert.strictEqual(unknownIdError._tag, "ThreadProjectNotFoundError");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
        ),
      ),
    ),
);

it.effect("start leaves the workspace to the project's default unless a flag chooses it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-thread-workspace-" })
      .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
    const baseDir = path.join(root, "state");
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const launches: Array<Record<string, unknown>> = [];
    const withSession = provideToolSession((tool, args) => {
      if (tool === "t3_project_list") {
        return Effect.succeed({
          structuredContent: {
            projects: [{ id: ProjectId.make("project-1"), title: "Project", workspaceRoot: root }],
            nextCursor: null,
          },
        });
      }
      if (tool !== "t3_thread_launch") return Effect.die(`unexpected ${tool} call`);
      launches.push(args);
      return Effect.succeed({
        structuredContent: { threadId, projectId: args.projectId, runId: null },
      });
    });
    const start = (...flags: ReadonlyArray<string>) =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "start",
        "project-1",
        "Inspect this project",
        "--base-dir",
        baseDir,
        ...flags,
      ]).pipe(withSession);

    yield* start();
    yield* start("--local");
    yield* start("--worktree", "origin/main", "--branch", "fix");
    assert.deepStrictEqual(
      launches.map((launch) => launch.workspaceStrategy),
      [undefined, { type: "root" }, { type: "worktree", baseRef: "origin/main", branch: "fix" }],
    );

    yield* start("--local", "--worktree", "origin/main").pipe(Effect.exit);
    assert.strictEqual(launches.length, 3);
    assert.include(
      (yield* TestConsole.errorLines).join("\n"),
      "--local and --worktree choose different workspaces.",
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);
/** Answers each tool call with the next scripted response for that tool. */
const scriptedTools = (script: Record<string, Array<unknown>>) => {
  const calls: Array<{ readonly tool: string; readonly args: unknown }> = [];
  const call = ((tool: string, args: unknown) => {
    calls.push({ tool, args });
    const next = script[tool]?.shift();
    return next === undefined ? Effect.die(`unscripted ${tool} call`) : Effect.succeed(next);
  }) as ThreadTools["call"];
  return { tools: { call } satisfies ThreadTools, calls };
};

it.effect("--wait follows the sent run to its continuation's terminal status", () =>
  Effect.gen(function* () {
    const continuation = RunId.make("run-2");
    const { tools, calls } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "running", timedOut: true },
        { threadId, runId: continuation, status: "failed", timedOut: false },
      ],
      t3_thread_read: [{ thread: { pendingRequestCount: 0 } }],
    });

    const outcome = yield* waitForRun(tools, threadId, runId);

    assert.deepStrictEqual(outcome, { type: "ended", runId: continuation, status: "failed" });
    assert.deepStrictEqual(
      calls.filter((entry) => entry.tool === "t3_thread_wait").map((entry) => entry.args),
      [
        { threadId, runId, timeoutMs: 15_000 },
        { threadId, runId, timeoutMs: 15_000 },
      ],
    );
  }),
);

/** The reads that ask whether a run after `runId` holds a message someone sent. */
const laterRunReads = (
  laterRun: RunId,
  items: ReadonlyArray<{ readonly runId: RunId; readonly type: string }>,
) => [
  {
    recentRuns: [
      { runId, ordinal: 1 },
      { runId: laterRun, ordinal: 2 },
    ],
  },
  { thread: {}, items, nextPosition: null, hasMore: false },
];

it.effect("--wait lasts until background work the agent waits on wakes it and that run ends", () =>
  Effect.gen(function* () {
    const wakeRun = RunId.make("run-2");
    const { tools, calls } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "completed", timedOut: false },
        {
          threadId,
          runId,
          status: "completed",
          timedOut: false,
          resultRun: { runId: wakeRun, status: "completed" },
          // The wake run submits the result the first run owes, which the server stores there.
          output: { head: "abc" },
        },
      ],
      // The wake run starts from a notification, which the messages view leaves out.
      t3_thread_read: laterRunReads(wakeRun, []),
    });

    const outcome = yield* waitForRun(tools, threadId, runId, true);

    assert.deepStrictEqual(
      calls.filter((entry) => entry.tool === "t3_thread_wait").map((entry) => entry.args),
      [
        { threadId, runId, timeoutMs: 15_000 },
        { threadId, runId, timeoutMs: 15_000, untilDelegatedWorkSettled: true },
      ],
    );
    assert.deepStrictEqual(outcome, {
      type: "ended",
      runId: wakeRun,
      status: "completed",
      output: { head: "abc" },
    });
  }),
);

it.effect(
  "--wait waits out the moment between background work ending and its wake run starting",
  () =>
    Effect.gen(function* () {
      const wakeRun = RunId.make("run-2");
      const ownOnly = { recentRuns: [{ runId, ordinal: 1, status: "completed" }] };
      const withWake = (status: string) => [
        {
          recentRuns: [
            { runId, ordinal: 1, status: "completed" },
            { runId: wakeRun, ordinal: 2, status },
          ],
        },
        { thread: {}, items: [], nextPosition: null, hasMore: false },
      ];
      const { tools } = scriptedTools({
        t3_thread_wait: [
          { threadId, runId, status: "completed", timedOut: false },
          { threadId, runId, status: "completed", timedOut: true },
          // The work ended, and the run it wakes is not recorded yet.
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId, status: "completed" },
          },
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId: wakeRun, status: "completed" },
          },
        ],
        t3_thread_read: [
          ownOnly,
          { thread: { pendingRequestCount: 0 } },
          ownOnly,
          ...withWake("running"),
          ...withWake("completed"),
        ],
      });

      const fiber = yield* Effect.forkChild(waitForRun(tools, threadId, runId, true));
      yield* TestClock.adjust("500 millis");

      assert.deepStrictEqual(yield* Fiber.join(fiber), {
        type: "ended",
        runId: wakeRun,
        status: "completed",
      });
    }),
);

it.effect("--wait stops when the thread waits for an answer instead of polling forever", () =>
  Effect.gen(function* () {
    const { tools } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "queued", timedOut: true },
        { threadId, runId, status: "queued", timedOut: true },
      ],
      t3_thread_read: [{ thread: { pendingRequestCount: 1 } }],
    });

    assert.deepStrictEqual(yield* waitForRun(tools, threadId, runId), { type: "needs_input" });
  }),
);

it.effect("start sends each --option as a typed model option", () =>
  Effect.gen(function* () {
    const selection = yield* launchModelSelection({
      provider: Option.some("codex"),
      model: Option.some("gpt-6.1-sol"),
      option: ["reasoningEffort=high", " fastMode = false ", "note=a=b"],
    });

    assert.deepStrictEqual(selection, {
      instanceId: "codex",
      model: "gpt-6.1-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: false },
        { id: "note", value: "a=b" },
      ],
    });
  }),
);

it.effect("configure sets the model, then prints what the thread now uses", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-configure-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<unknown> = [];
    let modelSelection: unknown = { instanceId: "codex", model: "gpt-5.4" };
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "configure",
      threadId,
      "--provider",
      "codex",
      "--model",
      "gpt-5.5",
      "--option",
      "reasoningEffort=high",
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool, args) => {
        if (tool !== "t3_thread_configure") return Effect.die(`unexpected ${tool} call`);
        calls.push(args);
        const input = args as { readonly modelSelection?: unknown };
        if (input.modelSelection !== undefined) {
          modelSelection = input.modelSelection;
          return Effect.succeed({ structuredContent: { sequence: 3 } });
        }
        return Effect.succeed({
          structuredContent: {
            threadId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
      }),
    );
    assert.deepStrictEqual(calls, [
      {
        threadId,
        modelSelection: {
          instanceId: "codex",
          model: "gpt-5.5",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      },
      { threadId },
    ]);
    assert.strictEqual((yield* TestConsole.logLines).at(-1), "codex/gpt-5.5  reasoningEffort=high");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("show counts the replacement reply even when a withdrawn draft sorts last", () =>
  Effect.gen(function* () {
    const message = { type: "assistant_message", status: "completed", text: "" };
    const items = [
      { ...message, position: 0 },
      { ...message, position: 1, status: "cancelled", text: "Partial" },
      { ...message, position: 2, text: "Recovered" },
      { ...message, position: 3, status: "cancelled" },
    ];
    const { tools } = scriptedTools({
      t3_thread_read: [{ thread: { itemCount: items.length } }, { items, hasMore: false }],
    });
    const { messages } = yield* readLatestMessages(tools, threadId, 3);
    assert.deepStrictEqual(
      messages.map((item) => item.text),
      ["", "Partial", "Recovered"],
    );
  }),
);

/** Serves t3_thread_read pages the way the server does: positions count every item, and a cursorless read is the newest page. */
const timelineTools = (types: ReadonlyArray<string>) => {
  const items = types.map((type, position) => ({ position, itemId: `item-${position}`, type }));
  const served: Array<number> = [];
  const call = ((_tool: string, input: unknown) => {
    const args = input as { readonly afterPosition?: number; readonly limit: number };
    const isMessage = (item: (typeof items)[number]) =>
      ["user_message", "assistant_message", "proposed_plan"].includes(item.type);
    if (args.afterPosition === undefined) {
      const page = items.filter(isMessage).slice(-args.limit);
      served.push(page.length);
      return Effect.succeed({
        thread: { itemCount: items.length },
        items: page,
        nextPosition: null,
        hasMore: false,
      });
    }
    // Scanning one match past the page keeps reads of huge fixtures linear.
    const matching: typeof items = [];
    for (let position = args.afterPosition + 1; position < items.length; position++) {
      const item = items[position]!;
      if (isMessage(item)) {
        matching.push(item);
        if (matching.length > args.limit) break;
      }
    }
    const page = matching.slice(0, args.limit);
    served.push(page.length);
    return Effect.succeed({
      thread: { itemCount: items.length },
      items: page,
      nextPosition: page.at(-1)?.position ?? null,
      hasMore: matching.length > page.length,
    });
  }) as ThreadTools["call"];
  const latest = (count: number) =>
    items
      .filter((item) => item.type === "user_message" || item.type === "assistant_message")
      .slice(-count)
      .map((item) => item.itemId);
  return { tools: { call } satisfies ThreadTools, served, latest };
};

const tail = (tools: number) => [...Array<string>(tools).fill("tool_call"), "assistant_message"];

it.effect("show reads the end of a long thread, not its whole history", () =>
  Effect.gen(function* () {
    const { tools, served, latest } = timelineTools([
      ...Array.from({ length: 1000 }, (_, index) =>
        index % 2 === 0 ? "user_message" : "assistant_message",
      ),
      ...Array.from({ length: 10 }, () => tail(30)).flat(),
      "proposed_plan",
    ]);

    const { messages } = yield* readLatestMessages(tools, threadId, 10);

    assert.deepStrictEqual(
      messages.map((item): string | undefined => item.itemId),
      latest(10),
    );
    assert.isBelow(
      served.reduce((sum, count) => sum + count, 0),
      100,
    );
  }),
);

it.effect("show widens back to the first item when the thread has fewer messages", () =>
  Effect.gen(function* () {
    const { tools, latest } = timelineTools([
      "user_message",
      ...Array.from({ length: 4 }, () => tail(150)).flat(),
    ]);

    const { messages } = yield* readLatestMessages(tools, threadId, 10);

    assert.deepStrictEqual(
      messages.map((item): string | undefined => item.itemId),
      latest(10),
    );
    assert.lengthOf(messages, 5);
  }),
);

const git = Effect.fn("test.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }));
  assert.strictEqual(Number(exitCode), 0, `git ${args.join(" ")}`);
});

const commitAll = (cwd: string) =>
  Effect.andThen(
    git(cwd, ["add", "."]),
    git(cwd, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "--quiet",
      "-m",
      "initial",
    ]),
  );

it.live("resolves a path inside a git worktree of the project's repository to that project", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-worktree-" });
    const repo = path.join(root, "sample");
    const worktree = path.join(root, "worktrees", "sample", "t3-8ff64c24");
    const feature = path.join(root, "wt", "feature");
    const featureWorktree = path.join(root, "worktrees", "feature", "t3-1a2b3c4d");
    yield* fileSystem.makeDirectory(path.join(repo, "pkg"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(repo, "pkg", "index.ts"), "export {};\n");
    yield* git(repo, ["init", "--quiet", "-b", "main"]);
    yield* commitAll(repo);
    yield* git(repo, ["worktree", "add", "--quiet", "-b", "t3/8ff64c24", worktree]);
    yield* git(repo, ["worktree", "add", "--quiet", "-b", "feature", feature]);
    yield* git(feature, ["worktree", "add", "--quiet", "-b", "t3/1a2b3c4d", featureWorktree]);

    const project = (id: string, workspaceRoot: string) => ({
      id: ProjectId.make(id),
      title: path.basename(workspaceRoot),
      workspaceRoot,
    });
    const sample = project("project-sample", repo);
    const featureProject = project("project-feature", feature);
    const resolveFrom = (
      projects: ReadonlyArray<ReturnType<typeof project>>,
      workingDirectory: string,
      identifier = ".",
    ) =>
      resolveProject(
        scriptedTools({ t3_project_list: [{ projects, nextCursor: null }] }).tools,
        identifier,
      ).pipe(Effect.provideService(HostProcess.WorkingDirectory, workingDirectory));

    assert.deepStrictEqual(yield* resolveFrom([sample], worktree), sample);
    assert.deepStrictEqual(yield* resolveFrom([sample], path.join(worktree, "pkg")), sample);
    assert.deepStrictEqual(yield* resolveFrom([sample], worktree, "pkg/index.ts"), sample);
    const worktreeAlias = path.join(root, "worktree-alias");
    yield* Effect.promise(() => NodeFSP.symlink(worktree, worktreeAlias, "junction"));
    assert.deepStrictEqual(
      yield* resolveFrom([sample], worktreeAlias, "pkg/not-created/yet.ts"),
      sample,
    );
    assert.deepStrictEqual(yield* resolveFrom([featureProject], featureWorktree), featureProject);
    const ambiguous = yield* Effect.flip(resolveFrom([sample, featureProject], featureWorktree));
    assert.strictEqual(ambiguous._tag, "ThreadUsageError");
    assert.include(ambiguous.message, "sample (project-sample)");
    assert.include(ambiguous.message, "feature (project-feature)");

    const aliasRoot = path.join(root, "sample-alias");
    yield* Effect.promise(() => NodeFSP.symlink(repo, aliasRoot, "junction"));
    const alias = project("project-alias", aliasRoot);
    const nested = project("project-nested", path.join(repo, "pkg"));
    assert.deepStrictEqual(
      yield* resolveFrom([sample, alias, nested], path.join(worktree, "pkg")),
      nested,
    );
    const aliased = yield* Effect.flip(resolveFrom([sample, alias], worktree));
    assert.strictEqual(aliased._tag, "ThreadUsageError");
    assert.include(aliased.message, "sample (project-sample)");
    assert.include(aliased.message, "sample-alias (project-alias)");

    // A moved checkout stays listed as prunable, even once its old path exists again.
    yield* fileSystem.rename(feature, path.join(root, "moved-feature"));
    yield* fileSystem.makeDirectory(feature);
    assert.deepStrictEqual(yield* resolveFrom([sample, featureProject], featureWorktree), sample);

    // An inherited relative GIT_DIR resolves against Git's cwd, where no repository is.
    vi.stubEnv("GIT_DIR", ".git");
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    assert.deepStrictEqual(yield* resolveFrom([sample], path.join(worktree, "pkg")), sample);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const cliTestLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
);

const makeRunningBaseDir = Effect.fn("test.makeRunningBaseDir")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix });
  yield* persistServerRuntimeState({
    path: path.join(baseDir, "userdata", "server-runtime.json"),
    state: yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: 3_773,
    }),
  });
  return baseDir;
});

it.effect("interrupt prints a concise status line for each interrupt result status", () =>
  Effect.gen(function* () {
    const baseDir = yield* makeRunningBaseDir("t3-thread-interrupt-");
    const calls: Array<{ readonly tool: string; readonly args: Record<string, unknown> }> = [];
    const cases = [
      {
        result: { threadId, runId, status: "interrupt_requested" },
        expected: "Interrupt requested.",
      },
      {
        result: { threadId, runId: null, status: "no_active_run" },
        expected: "No active run.",
      },
      {
        result: { threadId, runId, status: "completed" },
        expected: "Already completed.",
      },
      {
        result: { threadId, runId, status: "failed" },
        expected: "Already failed.",
      },
      {
        result: { threadId, runId, status: "cancelled" },
        expected: "Already cancelled.",
      },
      {
        result: { threadId, runId, status: "interrupted" },
        expected: "Already interrupted.",
      },
      {
        result: { threadId, runId, status: "rolled_back" },
        expected: "Already rolled_back.",
      },
    ] as const;

    let index = 0;
    const withSession = provideToolSession((tool, args) => {
      if (tool === "t3_pending_request") {
        return Effect.succeed({ structuredContent: { requestIds: [] } });
      }
      calls.push({ tool, args });
      const next = cases[index++];
      return next === undefined
        ? Effect.die(`unexpected ${tool} call`)
        : Effect.succeed({ structuredContent: next.result });
    });

    for (const testCase of cases) {
      yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "interrupt",
        threadId,
        "--base-dir",
        baseDir,
      ]).pipe(withSession);
      assert.strictEqual(
        (yield* TestConsole.logLines).at(-1),
        testCase.expected,
        testCase.result.status,
      );
    }

    assert.deepStrictEqual(
      calls,
      cases.map(() => ({ tool: "t3_thread_interrupt", args: { threadId } })),
    );
  }).pipe(Effect.scoped, Effect.provide(cliTestLayer)),
);

it.effect("interrupt --json prints the decoded OrchestratorMcpThreadInterruptResult JSON", () =>
  Effect.gen(function* () {
    const baseDir = yield* makeRunningBaseDir("t3-thread-interrupt-json-");
    const responses = [
      { threadId, runId, status: "interrupt_requested" },
      { threadId, runId: null, status: "no_active_run" },
    ] as const;
    let index = 0;
    const withSession = provideToolSession((tool) => {
      if (tool !== "t3_thread_interrupt") return Effect.die(`unexpected ${tool} call`);
      const next = responses[index++];
      return next === undefined
        ? Effect.die("extra t3_thread_interrupt call")
        : Effect.succeed({ structuredContent: next });
    });

    for (const expected of responses) {
      yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "interrupt",
        threadId,
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(withSession);
      assert.deepStrictEqual(JSON.parse(String((yield* TestConsole.logLines).at(-1))), expected);
    }
  }).pipe(Effect.scoped, Effect.provide(cliTestLayer)),
);

it.effect("interrupt rejects an invalid thread id before opening a session", () =>
  Effect.gen(function* () {
    const baseDir = yield* makeRunningBaseDir("t3-thread-interrupt-invalid-");
    let sessionOpens = 0;

    const before = (yield* TestConsole.errorLines).length;
    const error = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "interrupt",
      "   ",
      "--base-dir",
      baseDir,
    ]).pipe(
      Effect.provideService(ThreadToolSessionConnector, () => {
        sessionOpens += 1;
        return Effect.die("no session should open");
      }),
      Effect.flip,
    );

    assert.strictEqual(error._tag, "ThreadUsageError");
    assert.strictEqual(error.message, "'   ' is not a thread id.");
    assert.strictEqual(
      (error as { readonly [Runtime.errorReported]?: boolean })[Runtime.errorReported],
      false,
    );
    assert.deepStrictEqual((yield* TestConsole.errorLines).slice(before), [
      "'   ' is not a thread id.",
    ]);
    assert.strictEqual(sessionOpens, 0);
  }).pipe(Effect.scoped, Effect.provide(cliTestLayer)),
);

it.effect("interrupt routes server and tool errors through reportThreadErrors", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const missingBaseDir = yield* fs.makeTempDirectoryScoped({
      prefix: "t3-thread-interrupt-missing-",
    });
    const beforeMissing = (yield* TestConsole.errorLines).length;
    const notRunning = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "interrupt",
      threadId,
      "--base-dir",
      missingBaseDir,
    ]).pipe(Effect.flip);
    assert.strictEqual(notRunning._tag, "ThreadServerNotRunningError");
    assert.deepStrictEqual((yield* TestConsole.errorLines).slice(beforeMissing), [
      notRunning.message,
    ]);

    const baseDir = yield* makeRunningBaseDir("t3-thread-interrupt-errors-");
    const cases: ReadonlyArray<{
      readonly call: McpToolSession["call"];
      readonly tag: string;
      readonly message: string;
    }> = [
      {
        call: () =>
          Effect.succeed({
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  _tag: "OrchestratorMcpFailure",
                  code: "thread_not_found",
                  message: `Thread ${threadId} was not found.`,
                }),
              },
            ],
          }),
        tag: "ThreadToolFailedError",
        message: `Thread ${threadId} was not found.`,
      },
      {
        call: () =>
          Effect.fail(
            new AcpMcpBridgeError({
              message: "T3 Code MCP tools/call failed.",
              rpcError: { code: -32602, message: "Tool 't3_thread_interrupt' not found" },
            }),
          ),
        tag: "ThreadToolMissingError",
        message: "This T3 Code server has no t3_thread_interrupt tool. Update T3 Code, then retry.",
      },
      {
        call: () =>
          Effect.succeed({ structuredContent: { threadId, runId: null, status: "bogus" } }),
        tag: "ThreadToolFailedError",
        message:
          "The server sent an unexpected t3_thread_interrupt result. Update the t3 CLI to match the server.",
      },
    ];

    for (const testCase of cases) {
      const before = (yield* TestConsole.errorLines).length;
      const error = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "interrupt",
        threadId,
        "--base-dir",
        baseDir,
      ]).pipe(provideToolSession(testCase.call), Effect.flip);

      assert.strictEqual(error._tag, testCase.tag);
      assert.strictEqual(error.message, testCase.message);
      assert.strictEqual(
        (error as { readonly [Runtime.errorReported]?: boolean })[Runtime.errorReported],
        false,
      );
      assert.deepStrictEqual((yield* TestConsole.errorLines).slice(before), [testCase.message]);
    }
  }).pipe(Effect.scoped, Effect.provide(cliTestLayer)),
);

const messageId = MessageId.make("message-1");

it.effect("send passes --mode (defaulting to queue) and formats each delivery outcome", () =>
  Effect.gen(function* () {
    const baseDir = yield* makeRunningBaseDir("t3-thread-send-mode-");
    const calls: Array<{ readonly tool: string; readonly args: Record<string, unknown> }> = [];
    const cases = [
      {
        label: "default mode on idle thread",
        flags: [] as ReadonlyArray<string>,
        expectedMode: "queue",
        result: { threadId, messageId, runId, status: "running", delivery: "started" },
        expectedLine: "Sent.",
      },
      {
        label: "default mode on running thread",
        flags: [] as ReadonlyArray<string>,
        expectedMode: "queue",
        result: { threadId, messageId, runId, status: "queued", delivery: "queued" },
        expectedLine: "Queued.",
      },
      {
        label: "explicit --mode queue on running thread",
        flags: ["--mode", "queue"],
        expectedMode: "queue",
        result: { threadId, messageId, runId, status: "queued", delivery: "queued" },
        expectedLine: "Queued.",
      },
      {
        label: "--mode auto on idle thread",
        flags: ["--mode", "auto"],
        expectedMode: "auto",
        result: { threadId, messageId, runId, status: "running", delivery: "started" },
        expectedLine: "Sent.",
      },
      {
        label: "--mode auto on running thread (steers)",
        flags: ["--mode", "auto"],
        expectedMode: "auto",
        result: { threadId, messageId, runId, status: "running", delivery: "steered" },
        expectedLine: "Steered.",
      },
      {
        label: "--mode auto on unsteerable running thread (queues)",
        flags: ["--mode", "auto"],
        expectedMode: "auto",
        result: { threadId, messageId, runId, status: "queued", delivery: "queued" },
        expectedLine: "Queued.",
      },
      {
        label: "--mode steer on running thread",
        flags: ["--mode", "steer"],
        expectedMode: "steer",
        result: { threadId, messageId, runId, status: "running", delivery: "steered" },
        expectedLine: "Steered.",
      },
      {
        label: "--mode restart on running thread",
        flags: ["--mode", "restart"],
        expectedMode: "restart",
        result: { threadId, messageId, runId, status: "running", delivery: "restarted" },
        expectedLine: "Restarted.",
      },
    ] as const;

    let index = 0;
    const withSession = provideToolSession((tool, args) => {
      if (tool === "t3_pending_request") {
        return Effect.succeed({ structuredContent: { requestIds: [] } });
      }
      calls.push({ tool, args });
      const next = cases[index++];
      return next === undefined
        ? Effect.die(`unexpected ${tool} call`)
        : Effect.succeed({ structuredContent: next.result });
    });

    for (const testCase of cases) {
      yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "send",
        threadId,
        "Hello",
        ...testCase.flags,
        "--base-dir",
        baseDir,
      ]).pipe(withSession);
      assert.strictEqual(
        (yield* TestConsole.logLines).at(-1),
        testCase.expectedLine,
        testCase.label,
      );
    }

    assert.deepStrictEqual(
      calls,
      cases.map((testCase) => ({
        tool: "t3_thread_send",
        args: { threadId, message: "Hello", mode: testCase.expectedMode },
      })),
    );
  }).pipe(Effect.scoped, Effect.provide(cliTestLayer)),
);

it.effect("send --json prints the decoded result for each mode", () =>
  Effect.gen(function* () {
    const baseDir = yield* makeRunningBaseDir("t3-thread-send-json-");
    const cases = [
      {
        mode: "queue",
        result: { threadId, messageId, runId, status: "queued", delivery: "queued" },
      },
      {
        mode: "auto",
        result: { threadId, messageId, runId, status: "running", delivery: "steered" },
      },
      {
        mode: "steer",
        result: { threadId, messageId, runId, status: "running", delivery: "steered" },
      },
      {
        mode: "restart",
        result: { threadId, messageId, runId, status: "running", delivery: "restarted" },
      },
    ] as const;

    let index = 0;
    const withSession = provideToolSession((tool, args) => {
      if (tool === "t3_pending_request") {
        return Effect.succeed({ structuredContent: { requestIds: [] } });
      }
      if (tool !== "t3_thread_send") return Effect.die(`unexpected ${tool} call`);
      const next = cases[index++];
      if (next === undefined) return Effect.die("extra t3_thread_send call");
      assert.strictEqual(args.mode, next.mode);
      return Effect.succeed({ structuredContent: next.result });
    });

    for (const testCase of cases) {
      yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "send",
        threadId,
        "Hello",
        "--mode",
        testCase.mode,
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(withSession);
      assert.deepStrictEqual(
        JSON.parse(String((yield* TestConsole.logLines).at(-1))),
        testCase.result,
        testCase.mode,
      );
    }
  }).pipe(Effect.scoped, Effect.provide(cliTestLayer)),
);

it.effect("send --mode steer on an idle thread reports the server error cleanly", () =>
  Effect.gen(function* () {
    const baseDir = yield* makeRunningBaseDir("t3-thread-send-steer-idle-");
    const serverMessage =
      'Thread thread-1 has no active turn to steer. Use mode: "auto" or "queue" to start a new turn.';
    const calls: Array<{ readonly tool: string; readonly args: Record<string, unknown> }> = [];
    const withSession = provideToolSession((tool, args) => {
      if (tool === "t3_pending_request") {
        return Effect.succeed({ structuredContent: { requestIds: [] } });
      }
      calls.push({ tool, args });
      return Effect.succeed({
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              _tag: "OrchestratorMcpFailure",
              code: "thread_not_sendable",
              message: serverMessage,
            }),
          },
        ],
      });
    });

    const before = (yield* TestConsole.errorLines).length;
    const error = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "send",
      threadId,
      "Redirect now",
      "--mode",
      "steer",
      "--base-dir",
      baseDir,
    ]).pipe(withSession, Effect.flip);

    assert.strictEqual(error._tag, "ThreadToolFailedError");
    assert.strictEqual(error.message, serverMessage);
    assert.deepStrictEqual((yield* TestConsole.errorLines).slice(before), [serverMessage]);
    assert.deepStrictEqual(calls, [
      { tool: "t3_thread_send", args: { threadId, message: "Redirect now", mode: "steer" } },
    ]);
  }).pipe(Effect.scoped, Effect.provide(cliTestLayer)),
);

it.effect(
  "send --mode auto --wait follows wakes on an idle thread and skips them when steering",
  () =>
    Effect.gen(function* () {
      const baseDir = yield* makeRunningBaseDir("t3-thread-send-wait-");
      const runScenario = (idle: boolean) =>
        Effect.gen(function* () {
          const calls: Array<{ readonly tool: string; readonly args: Record<string, unknown> }> =
            [];
          let waitCalls = 0;
          const withSession = provideToolSession((tool, args) => {
            calls.push({ tool, args });
            if (tool === "t3_pending_request") {
              return Effect.succeed({ structuredContent: { requestIds: [] } });
            }
            if (tool === "t3_thread_wait") {
              waitCalls += 1;
              if (waitCalls === 1) {
                return Effect.succeed({
                  structuredContent: {
                    threadId,
                    runId: idle ? null : runId,
                    status: idle ? "idle" : "running",
                    timedOut: !idle,
                  },
                });
              }
              return Effect.succeed({
                structuredContent: {
                  threadId,
                  runId,
                  status: "completed",
                  timedOut: false,
                  ...(args.untilDelegatedWorkSettled
                    ? { resultRun: { runId, status: "completed" } }
                    : {}),
                },
              });
            }
            if (tool === "t3_thread_send") {
              return Effect.succeed({
                structuredContent: {
                  threadId,
                  messageId,
                  runId,
                  status: "running",
                  delivery: idle ? "started" : "steered",
                },
              });
            }
            if (tool === "t3_thread_read") {
              if (args.view === "messages") {
                return Effect.succeed({
                  structuredContent: {
                    items: [
                      {
                        position: 0,
                        itemId: "item-1",
                        runId,
                        messageId: null,
                        type: "assistant_message",
                        status: "completed",
                        text: idle ? "Idle reply" : "Steered reply",
                        updatedAt: "2026-01-01T00:00:00.000Z",
                      },
                    ],
                    nextPosition: 0,
                    hasMore: false,
                  },
                });
              }
              return Effect.succeed({
                structuredContent: {
                  recentRuns: [
                    {
                      runId,
                      ordinal: 1,
                      status: "completed",
                      providerInstanceId: "codex",
                      model: "test",
                      requestedAt: "2026-01-01T00:00:00.000Z",
                      startedAt: "2026-01-01T00:00:00.000Z",
                      completedAt: "2026-01-01T00:00:01.000Z",
                    },
                  ],
                  items: [],
                  nextPosition: null,
                  hasMore: false,
                },
              });
            }
            return Effect.die(`unexpected ${tool} call`);
          });

          yield* Command.runWith(threadCommand, { version: "0.0.0" })([
            "send",
            threadId,
            "Follow up",
            "--mode",
            "auto",
            "--wait",
            "--base-dir",
            baseDir,
          ]).pipe(withSession);

          assert.strictEqual(
            (yield* TestConsole.logLines).at(-1),
            idle ? "Idle reply" : "Steered reply",
          );
          const sendCall = calls.find((entry) => entry.tool === "t3_thread_send");
          assert.deepStrictEqual(sendCall?.args, {
            threadId,
            message: "Follow up",
            mode: "auto",
          });
          const settledWait = calls.some(
            (entry) =>
              entry.tool === "t3_thread_wait" &&
              entry.args.runId === runId &&
              entry.args.untilDelegatedWorkSettled === true,
          );
          assert.strictEqual(settledWait, idle);
        });

      yield* runScenario(true);
      yield* runScenario(false);
    }).pipe(Effect.scoped, Effect.provide(cliTestLayer)),
);

it.effect("send rejects an invalid --mode before opening a session", () =>
  Effect.gen(function* () {
    const baseDir = yield* makeRunningBaseDir("t3-thread-send-invalid-mode-");
    let sessionOpens = 0;

    const error = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "send",
      threadId,
      "Hello",
      "--mode",
      "bogus",
      "--base-dir",
      baseDir,
    ]).pipe(
      Effect.provideService(ThreadToolSessionConnector, () => {
        sessionOpens += 1;
        return Effect.die("no session should open");
      }),
      Effect.flip,
    );

    if (!CliError.isCliError(error) || error._tag !== "ShowHelp") {
      assert.fail(`Expected ShowHelp, got ${String(error)}`);
    }
    const flagError = error.errors[0];
    if (flagError?._tag !== "InvalidValue") {
      assert.fail(`Expected InvalidValue, got ${String(flagError?._tag)}`);
    }
    assert.strictEqual(flagError.option, "mode");
    assert.strictEqual(flagError.value, "bogus");
    assert.strictEqual(sessionOpens, 0);
  }).pipe(Effect.scoped, Effect.provide(cliTestLayer)),
);

it.effect("send --help documents --mode choices and default behavior", () =>
  Effect.gen(function* () {
    yield* Command.runWith(threadCommand, { version: "0.0.0" })(["send", "--help"]);
    const help = (yield* TestConsole.logLines).join("\n");
    assert.include(help, "--mode");
    assert.include(help, "queue");
    assert.include(help, "auto");
    assert.include(help, "steer");
    assert.include(help, "restart");
    assert.include(help, "idle");
    assert.include(help, "running");
  }).pipe(Effect.provide(Layer.mergeAll(cliTestLayer, Layer.fresh(TestConsole.layer)))),
);

it.effect("archive and unarchive call t3_thread_organize and format text and json output", () =>
  Effect.gen(function* () {
    const baseDir = yield* makeRunningBaseDir("t3-thread-archive-");
    const calls: Array<{ readonly tool: string; readonly args: Record<string, unknown> }> = [];
    let sequence = 10;
    const withSession = provideToolSession((tool, args) => {
      calls.push({ tool, args });
      sequence += 1;
      return Effect.succeed({ structuredContent: { sequence } });
    });

    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "archive",
      threadId,
      "--base-dir",
      baseDir,
    ]).pipe(withSession);
    assert.strictEqual((yield* TestConsole.logLines).at(-1), "Archived.");

    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "archive",
      threadId,
      "--json",
      "--base-dir",
      baseDir,
    ]).pipe(withSession);
    assert.deepStrictEqual(JSON.parse(String((yield* TestConsole.logLines).at(-1))), {
      threadId,
      archived: true,
      sequence: 12,
    });

    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "unarchive",
      threadId,
      "--base-dir",
      baseDir,
    ]).pipe(withSession);
    assert.strictEqual((yield* TestConsole.logLines).at(-1), "Unarchived.");

    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "unarchive",
      threadId,
      "--json",
      "--base-dir",
      baseDir,
    ]).pipe(withSession);
    assert.deepStrictEqual(JSON.parse(String((yield* TestConsole.logLines).at(-1))), {
      threadId,
      archived: false,
      sequence: 14,
    });

    assert.deepStrictEqual(calls, [
      { tool: "t3_thread_organize", args: { threadId, action: "archive" } },
      { tool: "t3_thread_organize", args: { threadId, action: "archive" } },
      { tool: "t3_thread_organize", args: { threadId, action: "unarchive" } },
      { tool: "t3_thread_organize", args: { threadId, action: "unarchive" } },
    ]);
  }).pipe(Effect.scoped, Effect.provide(cliTestLayer)),
);

it.effect("delete calls t3_thread_delete and formats text and json output", () =>
  Effect.gen(function* () {
    const baseDir = yield* makeRunningBaseDir("t3-thread-delete-");
    const calls: Array<{ readonly tool: string; readonly args: Record<string, unknown> }> = [];
    let sequence = 20;
    const withSession = provideToolSession((tool, args) => {
      calls.push({ tool, args });
      sequence += 1;
      return Effect.succeed({ structuredContent: { sequence } });
    });

    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "delete",
      threadId,
      "--base-dir",
      baseDir,
    ]).pipe(withSession);
    assert.strictEqual((yield* TestConsole.logLines).at(-1), "Deleted.");

    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "delete",
      threadId,
      "--json",
      "--base-dir",
      baseDir,
    ]).pipe(withSession);
    assert.deepStrictEqual(JSON.parse(String((yield* TestConsole.logLines).at(-1))), {
      threadId,
      deleted: true,
      sequence: 22,
    });

    assert.deepStrictEqual(calls, [
      { tool: "t3_thread_delete", args: { threadId } },
      { tool: "t3_thread_delete", args: { threadId } },
    ]);
  }).pipe(Effect.scoped, Effect.provide(cliTestLayer)),
);

it.effect("archive, unarchive, and delete report server refusals cleanly", () =>
  Effect.gen(function* () {
    const baseDir = yield* makeRunningBaseDir("t3-thread-lifecycle-errors-");
    for (const testCase of [
      {
        subcommand: "archive",
        tool: "t3_thread_organize",
        code: "orchestration_error",
        message: "Thread thread-1 is already archived.",
      },
      {
        subcommand: "unarchive",
        tool: "t3_thread_organize",
        code: "orchestration_error",
        message: "Thread thread-1 is not archived.",
      },
      {
        subcommand: "delete",
        tool: "t3_thread_delete",
        code: "invalid_request",
        message: "Thread thread-1 is not archived. Archive it before deleting.",
      },
    ]) {
      const withSession = provideToolSession((tool) => {
        assert.strictEqual(tool, testCase.tool);
        return Effect.succeed({
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                _tag: "OrchestratorMcpFailure",
                code: testCase.code,
                message: testCase.message,
              }),
            },
          ],
        });
      });
      const before = (yield* TestConsole.errorLines).length;
      const error = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        testCase.subcommand,
        threadId,
        "--base-dir",
        baseDir,
      ]).pipe(withSession, Effect.flip);
      assert.strictEqual(error._tag, "ThreadToolFailedError");
      assert.strictEqual(error.message, testCase.message);
      assert.deepStrictEqual((yield* TestConsole.errorLines).slice(before), [testCase.message]);
    }
  }).pipe(Effect.scoped, Effect.provide(cliTestLayer)),
);

it.effect("archive, unarchive, and delete reject blank thread ids before opening a session", () =>
  Effect.gen(function* () {
    const baseDir = yield* makeRunningBaseDir("t3-thread-lifecycle-blank-");
    let sessionOpens = 0;

    for (const subcommand of ["archive", "unarchive", "delete"] as const) {
      const error = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        subcommand,
        "   ",
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.provideService(ThreadToolSessionConnector, () => {
          sessionOpens += 1;
          return Effect.die("no session should open");
        }),
        Effect.flip,
      );
      assert.strictEqual(error._tag, "ThreadUsageError");
    }
    assert.strictEqual(sessionOpens, 0);
  }).pipe(Effect.scoped, Effect.provide(cliTestLayer)),
);

it.effect("thread --help and delete --help name archive, unarchive, delete, and guard rules", () =>
  Effect.gen(function* () {
    yield* Command.runWith(threadCommand, { version: "0.0.0" })(["--help"]);
    const rootHelp = (yield* TestConsole.logLines).join("\n");
    assert.include(rootHelp, "archive");
    assert.include(rootHelp, "unarchive");
    assert.include(rootHelp, "delete");

    yield* Command.runWith(threadCommand, { version: "0.0.0" })(["delete", "--help"]);
    const deleteHelp = (yield* TestConsole.logLines).join("\n");
    assert.include(deleteHelp, "archived");
    assert.include(deleteHelp, "active run");
    assert.include(deleteHelp, "open pull request");
    assert.include(deleteHelp, "worktree");
  }).pipe(Effect.provide(Layer.mergeAll(cliTestLayer, Layer.fresh(TestConsole.layer)))),
);
