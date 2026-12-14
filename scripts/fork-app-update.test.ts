// oxlint-disable effecttsgo/node-builtin-import -- Drives the real shell update script against a local SQLite fixture.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterAll, assert, beforeAll, describe, it } from "vite-plus/test";

const repoRoot = NodePath.resolve(import.meta.dirname, "..");
const updateScript = NodePath.join(repoRoot, "scripts", "fork-app-update.sh");
const swapScript = NodePath.join(repoRoot, "scripts", "fork-app-swap.sh");
const rollbackScript = NodePath.join(repoRoot, "scripts", "fork-app-rollback.sh");
const signScript = NodePath.join(repoRoot, "scripts", "fork-app-sign.sh");

const runChecked = (command: string, args: ReadonlyArray<string>) => {
  const result = NodeChildProcess.spawnSync(command, args, { encoding: "utf8" });
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")} failed:\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  return result;
};

const createTempSigningKeychain = (dir: string) => {
  const keychainPath = NodePath.join(dir, "update-test.keychain-db");
  const password = "test-keychain-password";
  const extPath = NodePath.join(dir, "ext.cnf");
  const keyPath = NodePath.join(dir, "key.pem");
  const certPath = NodePath.join(dir, "cert.pem");
  const p12Path = NodePath.join(dir, "id.p12");
  NodeFS.writeFileSync(
    extPath,
    `[req]
distinguished_name = dn
x509_extensions = codesign
prompt = no
[dn]
CN = T3 Code Fork Test
[codesign]
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
basicConstraints = critical, CA:FALSE
`,
  );
  runChecked("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "30",
    "-config",
    extPath,
  ]);
  const legacyExport = NodeChildProcess.spawnSync(
    "openssl",
    [
      "pkcs12",
      "-export",
      "-legacy",
      "-inkey",
      keyPath,
      "-in",
      certPath,
      "-out",
      p12Path,
      "-passout",
      `pass:${password}`,
    ],
    { encoding: "utf8" },
  );
  if (legacyExport.status !== 0) {
    runChecked("openssl", [
      "pkcs12",
      "-export",
      "-inkey",
      keyPath,
      "-in",
      certPath,
      "-out",
      p12Path,
      "-passout",
      `pass:${password}`,
    ]);
  }
  runChecked("security", ["create-keychain", "-p", password, keychainPath]);
  runChecked("security", ["unlock-keychain", "-p", password, keychainPath]);
  runChecked("security", [
    "import",
    p12Path,
    "-k",
    keychainPath,
    "-P",
    password,
    "-T",
    "/usr/bin/codesign",
  ]);
  runChecked("security", [
    "set-key-partition-list",
    "-S",
    "apple-tool:,apple:,codesign:",
    "-s",
    "-k",
    password,
    keychainPath,
  ]);
  return {
    keychainPath,
    identity: "T3 Code Fork Test",
    cleanup: () => {
      NodeChildProcess.spawnSync("security", ["delete-keychain", keychainPath], {
        encoding: "utf8",
      });
    },
  };
};

const makeFakeApp = (dir: string, version: string) => {
  const contents = NodePath.join(dir, "Contents");
  const macos = NodePath.join(contents, "MacOS");
  const resources = NodePath.join(contents, "Resources");
  NodeFS.mkdirSync(macos, { recursive: true });
  NodeFS.mkdirSync(resources, { recursive: true });
  NodeFS.copyFileSync("/usr/bin/true", NodePath.join(macos, "T3 Code (Beta)"));
  NodeFS.chmodSync(NodePath.join(macos, "T3 Code (Beta)"), 0o755);
  NodeFS.writeFileSync(NodePath.join(resources, "version.txt"), `${version}\n`);
  NodeFS.writeFileSync(
    NodePath.join(contents, "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>T3 Code (Beta)</string>
  <key>CFBundleIdentifier</key>
  <string>com.t3tools.t3code</string>
  <key>CFBundleName</key>
  <string>T3 Code (Beta)</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${version}</string>
</dict>
</plist>
`,
  );
};

const signFakeApp = (appDir: string, keychainPath: string, identity: string) => {
  runChecked("bash", [signScript, "--identity", identity, "--keychain", keychainPath, appDir]);
};

const makeStubBin = (dir: string) => {
  const binDir = NodePath.join(dir, "bin");
  const openLog = NodePath.join(dir, "open.log");
  NodeFS.mkdirSync(binDir, { recursive: true });
  const writeExe = (name: string, body: string) => {
    const file = NodePath.join(binDir, name);
    NodeFS.writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  };
  writeExe("sleep", "exit 0");
  writeExe("open", `printf '%s\\n' "$*" >> ${JSON.stringify(openLog)}`);
  return { binDir, openLog };
};

/**
 * Snapshot a WAL database while an active connection still holds uncheckpointed
 * frames in `-wal`, optionally after a partial PASSIVE checkpoint so the base
 * file alone has pages that require `-wal` to form a consistent B-tree.
 */
const seedUncheckpointedWalDb = (
  targetPath: string,
  options: { readonly keepShm: boolean; readonly partialCheckpoint?: boolean },
) => {
  const sourceDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-wal-seed-"));
  const sourcePath = NodePath.join(sourceDir, "statev2.sqlite");
  const writer = new NodeSqlite.DatabaseSync(sourcePath);
  const pinner = new NodeSqlite.DatabaseSync(sourcePath);
  try {
    writer.exec(`
      PRAGMA page_size = 4096;
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT NOT NULL);
      CREATE INDEX idx_items_val ON items(val);
    `);
    const insert = writer.prepare("INSERT INTO items (id, val) VALUES (?, ?)");
    const pad = "a".repeat(200);
    writer.exec("BEGIN");
    for (let i = 1; i <= 300; i++) insert.run(i, `v1-${i}-${pad}`);
    writer.exec("COMMIT");

    if (options.partialCheckpoint) {
      // Pin a reader on snapshot 1 so PASSIVE checkpoint can only copy up to here.
      pinner.exec("BEGIN");
      pinner.prepare("SELECT COUNT(*) FROM items").get();

      // Mutate pages heavily in WAL after the pinned read mark.
      const update = writer.prepare("UPDATE items SET val = ? WHERE id = ?");
      writer.exec("BEGIN");
      for (let i = 1; i <= 300; i++) update.run(`v2-${i}-${"b".repeat(200)}`, i);
      for (let i = 301; i <= 600; i++) insert.run(i, `v2-${i}-${"c".repeat(200)}`);
      writer.exec("COMMIT");

      // Checkpoint up to the reader's mark, leaving v2 pages only in -wal.
      writer.exec("PRAGMA wal_checkpoint(PASSIVE)");
    } else {
      writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      writer.exec("INSERT INTO items (id, val) VALUES (999, 'wal-only-row')");
    }

    // Copy files while connections remain open so -wal is preserved uncheckpointed.
    NodeFS.copyFileSync(sourcePath, targetPath);
    NodeFS.copyFileSync(`${sourcePath}-wal`, `${targetPath}-wal`);
    if (options.keepShm && NodeFS.existsSync(`${sourcePath}-shm`)) {
      NodeFS.copyFileSync(`${sourcePath}-shm`, `${targetPath}-shm`);
    }
  } finally {
    if (pinner.isTransaction) pinner.exec("COMMIT");
    pinner.close();
    writer.close();
    NodeFS.rmSync(sourceDir, { recursive: true, force: true });
  }
};

describe.skipIf(HostProcess.Platform.defaultValue() !== "darwin")("fork-app-update.sh", () => {
  let sharedKeychainDir: string | undefined;
  let sharedKeychain: ReturnType<typeof createTempSigningKeychain> | undefined;

  beforeAll(() => {
    sharedKeychainDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-update-kc-"));
    sharedKeychain = createTempSigningKeychain(sharedKeychainDir);
  });

  afterAll(() => {
    sharedKeychain?.cleanup();
    if (sharedKeychainDir) {
      NodeFS.rmSync(sharedKeychainDir, { recursive: true, force: true });
    }
  });

  const signWithSharedKeychain = (appDir: string) => {
    if (!sharedKeychain) {
      throw new Error("shared signing keychain was not initialized");
    }
    signFakeApp(appDir, sharedKeychain.keychainPath, sharedKeychain.identity);
  };

  it.each([
    { label: "with -shm removed", keepShm: false, partialCheckpoint: false, expectedCount: 301 },
    { label: "with -shm present", keepShm: true, partialCheckpoint: false, expectedCount: 301 },
    {
      label: "after partial checkpoint with uncheckpointed WAL frames",
      keepShm: false,
      partialCheckpoint: true,
      expectedCount: 600,
    },
  ])(
    "backs up an uncheckpointed WAL database ($label) and installs the new build",
    ({ keepShm, partialCheckpoint, expectedCount }) => {
      const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-update-test-"));
      // Exercise verification after deleting the signing keychain once to match the Pro host.
      const ephemeralKc =
        !keepShm && !partialCheckpoint ? createTempSigningKeychain(workDir) : undefined;
      try {
        const installedApp = NodePath.join(workDir, "apps", "T3 Code (Beta).app");
        const newBuild = NodePath.join(workDir, "build", "T3 Code (Beta).app");
        const backupRoot = NodePath.join(workDir, "backups");
        const dbPath = NodePath.join(workDir, "userdata", "statev2.sqlite");
        const logFile = NodePath.join(workDir, "update.log");
        NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
        makeFakeApp(installedApp, "0.1.12-fork.20261125");
        makeFakeApp(newBuild, "0.1.12-fork.20261126");
        if (ephemeralKc) {
          signFakeApp(newBuild, ephemeralKc.keychainPath, ephemeralKc.identity);
          ephemeralKc.cleanup();
        } else {
          signWithSharedKeychain(newBuild);
        }
        seedUncheckpointedWalDb(dbPath, { keepShm, partialCheckpoint });

        assert.isTrue(NodeFS.existsSync(`${dbPath}-wal`));
        assert.isAbove(NodeFS.statSync(`${dbPath}-wal`).size, 0);

        const { binDir } = makeStubBin(workDir);
        const result = NodeChildProcess.spawnSync("bash", [updateScript], {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            T3_UPDATE_APP: installedApp,
            T3_UPDATE_BUILD: newBuild,
            T3_UPDATE_STATE_DB: dbPath,
            T3_UPDATE_BACKUP_ROOT: backupRoot,
            T3_UPDATE_LOG: logFile,
          },
        });

        assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
        assert.include(result.stdout, "installed version 0.1.12-fork.20261126");

        const backups = NodeFS.readdirSync(backupRoot);
        assert.equal(backups.length, 1);
        const backedUpDb = NodePath.join(backupRoot, backups[0]!, "statev2.sqlite");
        const verify = new NodeSqlite.DatabaseSync(backedUpDb, { readOnly: true });
        try {
          const check = verify.prepare("PRAGMA quick_check").get() as { quick_check: string };
          assert.equal(check.quick_check, "ok");
          const row = verify.prepare("SELECT COUNT(*) AS count FROM items").get() as {
            count: number;
          };
          assert.equal(row.count, expectedCount);
        } finally {
          verify.close();
        }
      } finally {
        ephemeralKc?.cleanup();
        NodeFS.rmSync(workDir, { recursive: true, force: true });
      }
    },
  );

  it("cleans up the empty backup directory and reopens the unchanged app when backup fails", () => {
    const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-update-fail-"));
    try {
      const installedApp = NodePath.join(workDir, "apps", "T3 Code (Beta).app");
      const newBuild = NodePath.join(workDir, "build", "T3 Code (Beta).app");
      const backupRoot = NodePath.join(workDir, "backups");
      const dbPath = NodePath.join(workDir, "userdata", "statev2.sqlite");
      NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
      makeFakeApp(installedApp, "0.1.12-fork.20261125");
      makeFakeApp(newBuild, "0.1.12-fork.20261126");
      signWithSharedKeychain(newBuild);
      NodeFS.writeFileSync(dbPath, "not a sqlite database");

      const { binDir, openLog } = makeStubBin(workDir);
      const result = NodeChildProcess.spawnSync("bash", [updateScript], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          T3_UPDATE_APP: installedApp,
          T3_UPDATE_BUILD: newBuild,
          T3_UPDATE_STATE_DB: dbPath,
          T3_UPDATE_BACKUP_ROOT: backupRoot,
        },
      });

      assert.equal(result.status, 1);
      assert.include(result.stdout, "database backup failed; nothing else changed");
      assert.equal(NodeFS.existsSync(backupRoot) ? NodeFS.readdirSync(backupRoot).length : 0, 0);
      assert.include(NodeFS.readFileSync(openLog, "utf8"), installedApp);
    } finally {
      NodeFS.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("refuses an ad-hoc signed build before swapping and leaves the installed app in place", () => {
    const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-update-adhoc-"));
    try {
      const installedApp = NodePath.join(workDir, "apps", "T3 Code (Beta).app");
      const newBuild = NodePath.join(workDir, "build", "T3 Code (Beta).app");
      const backupRoot = NodePath.join(workDir, "backups");
      const dbPath = NodePath.join(workDir, "userdata", "statev2.sqlite");
      NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
      makeFakeApp(installedApp, "0.1.12-fork.20261125");
      makeFakeApp(newBuild, "0.1.12-fork.20261126");
      runChecked("codesign", ["--force", "--deep", "--sign", "-", newBuild]);
      NodeFS.writeFileSync(dbPath, "placeholder");

      const { binDir, openLog } = makeStubBin(workDir);
      const result = NodeChildProcess.spawnSync("bash", [updateScript], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          T3_UPDATE_APP: installedApp,
          T3_UPDATE_BUILD: newBuild,
          T3_UPDATE_STATE_DB: dbPath,
          T3_UPDATE_BACKUP_ROOT: backupRoot,
        },
      });

      assert.equal(result.status, 1);
      assert.include(result.stderr, "ad-hoc signed");
      assert.equal(
        NodeFS.readFileSync(
          NodePath.join(installedApp, "Contents", "Resources", "version.txt"),
          "utf8",
        ).trim(),
        "0.1.12-fork.20261125",
      );
      assert.isFalse(NodeFS.existsSync(backupRoot));
      assert.isFalse(NodeFS.existsSync(openLog));
    } finally {
      NodeFS.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("refuses an unsigned build in --dry-run mode too", () => {
    const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-update-unsigned-"));
    try {
      const installedApp = NodePath.join(workDir, "apps", "T3 Code (Beta).app");
      const newBuild = NodePath.join(workDir, "build", "T3 Code (Beta).app");
      const dbPath = NodePath.join(workDir, "userdata", "statev2.sqlite");
      NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
      makeFakeApp(installedApp, "0.1.12-fork.20261125");
      makeFakeApp(newBuild, "0.1.12-fork.20261126");
      NodeFS.writeFileSync(dbPath, "placeholder");

      const result = NodeChildProcess.spawnSync("bash", [updateScript, "--dry-run"], {
        encoding: "utf8",
        env: {
          ...process.env,
          T3_UPDATE_APP: installedApp,
          T3_UPDATE_BUILD: newBuild,
          T3_UPDATE_STATE_DB: dbPath,
        },
      });

      assert.equal(result.status, 1);
      assert.include(result.stderr, "failed codesign --verify --deep --strict");
    } finally {
      NodeFS.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("fork-app-swap.sh --dry-run accepts a signed fork build and refuses an ad-hoc build", () => {
    const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-swap-sign-"));
    try {
      const appsDir = NodePath.join(workDir, "apps");
      const nightlyApp = NodePath.join(appsDir, "T3 Code (Nightly).app");
      const forkBuild = NodePath.join(workDir, "build", "T3 Code (Beta).app");
      const backupRoot = NodePath.join(workDir, "backups");
      const dbPath = NodePath.join(workDir, "userdata", "statev2.sqlite");
      NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
      makeFakeApp(nightlyApp, "0.1.13-nightly.20261126");
      makeFakeApp(forkBuild, "0.1.13-fork.20261127");
      NodeFS.writeFileSync(dbPath, "placeholder");

      runChecked("codesign", ["--force", "--deep", "--sign", "-", forkBuild]);
      const adhoc = NodeChildProcess.spawnSync("bash", [swapScript, "--dry-run", forkBuild], {
        encoding: "utf8",
        env: {
          ...process.env,
          T3_SWAP_APPS_DIR: appsDir,
          T3_SWAP_STATE_DB: dbPath,
          T3_SWAP_BACKUP_ROOT: backupRoot,
        },
      });
      assert.equal(adhoc.status, 1);
      assert.include(adhoc.stderr, "ad-hoc signed");

      signWithSharedKeychain(forkBuild);
      const signed = NodeChildProcess.spawnSync("bash", [swapScript, "--dry-run", forkBuild], {
        encoding: "utf8",
        env: {
          ...process.env,
          T3_SWAP_APPS_DIR: appsDir,
          T3_SWAP_STATE_DB: dbPath,
          T3_SWAP_BACKUP_ROOT: backupRoot,
        },
      });
      assert.equal(signed.status, 0, `stdout:\n${signed.stdout}\nstderr:\n${signed.stderr}`);
      assert.include(signed.stdout, "Signed by:  T3 Code Fork Test");
      assert.include(signed.stdout, "Dry run: nothing changed.");
    } finally {
      NodeFS.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("dry-run previews pruned update backups and build cleanup without changing anything", () => {
    const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-update-dry-"));
    try {
      const installedApp = NodePath.join(workDir, "apps", "T3 Code (Beta).app");
      const buildRoot = NodePath.join(workDir, "staged-build");
      const newBuild = NodePath.join(buildRoot, "mac-arm64", "T3 Code (Beta).app");
      const backupRoot = NodePath.join(workDir, "backups");
      const dbPath = NodePath.join(workDir, "userdata", "statev2.sqlite");
      NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
      NodeFS.mkdirSync(backupRoot, { recursive: true });
      makeFakeApp(installedApp, "0.1.12-fork.20261125");
      makeFakeApp(newBuild, "0.1.12-fork.20261126");
      signWithSharedKeychain(newBuild);
      seedUncheckpointedWalDb(dbPath, { keepShm: false });

      const existing = [
        "20261101-010000-update",
        "20261102-010000-update",
        "20261103-010000-update",
        "20261104-010000-update",
        "20261105-010000-update",
      ];
      for (const name of existing) {
        NodeFS.mkdirSync(NodePath.join(backupRoot, name), { recursive: true });
      }

      const result = NodeChildProcess.spawnSync("bash", [updateScript, "--dry-run"], {
        encoding: "utf8",
        env: {
          ...process.env,
          T3_UPDATE_APP: installedApp,
          T3_UPDATE_BUILD: newBuild,
          T3_UPDATE_BUILD_ROOT: buildRoot,
          T3_UPDATE_STATE_DB: dbPath,
          T3_UPDATE_BACKUP_ROOT: backupRoot,
          T3_UPDATE_KEEP: "4",
        },
      });

      assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      assert.include(
        result.stdout,
        `Would prune old update backup: ${NodePath.join(backupRoot, existing[0]!)}`,
      );
      assert.include(
        result.stdout,
        `Would prune old update backup: ${NodePath.join(backupRoot, existing[1]!)}`,
      );
      assert.notInclude(
        result.stdout,
        `Would prune old update backup: ${NodePath.join(backupRoot, existing[2]!)}`,
      );
      assert.include(result.stdout, `Would remove staged build: ${buildRoot}`);
      assert.deepEqual(NodeFS.readdirSync(backupRoot).toSorted(), existing);
      assert.isTrue(NodeFS.existsSync(buildRoot));
    } finally {
      NodeFS.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("prunes old -update folders by name, protects first-swap/latest/symlinks/other names, preserves rollback, and removes staged build", () => {
    const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-update-prune-"));
    try {
      const appsDir = NodePath.join(workDir, "apps");
      const installedApp = NodePath.join(appsDir, "T3 Code (Beta).app");
      const buildRoot = NodePath.join(workDir, "staged-build");
      const newBuild = NodePath.join(buildRoot, "mac-arm64", "T3 Code (Beta).app");
      const backupRoot = NodePath.join(workDir, "backups");
      const dbPath = NodePath.join(workDir, "userdata", "statev2.sqlite");
      NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
      NodeFS.mkdirSync(backupRoot, { recursive: true });
      makeFakeApp(installedApp, "0.1.12-fork.20261125");
      makeFakeApp(newBuild, "0.1.12-fork.20261126");
      signWithSharedKeychain(newBuild);
      seedUncheckpointedWalDb(dbPath, { keepShm: false });

      // Seed a real first-swap folder + latest symlink for rollback verification.
      const firstSwap = NodePath.join(backupRoot, "20261110-020054");
      makeFakeApp(NodePath.join(firstSwap, "T3 Code (Nightly).app"), "0.1.12-nightly.20261110");
      const swapDb = new NodeSqlite.DatabaseSync(NodePath.join(firstSwap, "statev2.sqlite"));
      swapDb.exec(
        "CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY); INSERT INTO effect_sql_migrations VALUES (1);",
      );
      swapDb.close();
      NodeFS.writeFileSync(
        NodePath.join(firstSwap, "swap.env"),
        "nightly_version=0.1.12-nightly.20261110\nfork_version=0.1.12-fork.20261125\nfork_app=T3 Code (Beta).app\n",
      );
      NodeFS.symlinkSync(firstSwap, NodePath.join(backupRoot, "latest"));

      // Seed 4 prior -update folders; give the oldest-by-name a newer mtime than newer-by-name folders.
      const oldest = NodePath.join(backupRoot, "20261111-010000-update");
      const secondOldest = NodePath.join(backupRoot, "20261112-010000-update");
      const thirdNewest = NodePath.join(backupRoot, "20261113-010000-update");
      const fourthNewest = NodePath.join(backupRoot, "20261114-010000-update");
      for (const dir of [oldest, secondOldest, thirdNewest, fourthNewest]) {
        NodeFS.mkdirSync(dir, { recursive: true });
      }
      const futureSec = 1_900_000_000;
      NodeFS.utimesSync(oldest, futureSec, futureSec);

      // Seed protected non-matching folder and a symlink matching <time>-update.
      const nonMatching = NodePath.join(backupRoot, "beta-20261110-sync");
      NodeFS.mkdirSync(nonMatching, { recursive: true });
      const symlinkTarget = NodePath.join(workDir, "external-target");
      NodeFS.mkdirSync(symlinkTarget, { recursive: true });
      const symlinkUpdate = NodePath.join(backupRoot, "20261101-000000-update");
      NodeFS.symlinkSync(symlinkTarget, symlinkUpdate);

      const { binDir } = makeStubBin(workDir);
      const result = NodeChildProcess.spawnSync("bash", [updateScript], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          T3_UPDATE_APP: installedApp,
          T3_UPDATE_BUILD: newBuild,
          T3_UPDATE_BUILD_ROOT: buildRoot,
          T3_UPDATE_STATE_DB: dbPath,
          T3_UPDATE_BACKUP_ROOT: backupRoot,
          T3_UPDATE_KEEP: "3",
        },
      });

      assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      assert.isFalse(
        NodeFS.existsSync(oldest),
        "oldest-by-name must be removed despite newer mtime",
      );
      assert.isFalse(NodeFS.existsSync(secondOldest));
      assert.isTrue(NodeFS.existsSync(thirdNewest));
      assert.isTrue(NodeFS.existsSync(fourthNewest));
      assert.isTrue(NodeFS.existsSync(firstSwap));
      assert.isTrue(NodeFS.lstatSync(NodePath.join(backupRoot, "latest")).isSymbolicLink());
      assert.isTrue(NodeFS.existsSync(nonMatching));
      assert.isTrue(NodeFS.lstatSync(symlinkUpdate).isSymbolicLink());
      assert.isTrue(NodeFS.existsSync(symlinkTarget));
      assert.isFalse(NodeFS.existsSync(buildRoot), "staged build should be removed after launch");

      const updateDirs = NodeFS.readdirSync(backupRoot).filter((name) => {
        const full = NodePath.join(backupRoot, name);
        return !NodeFS.lstatSync(full).isSymbolicLink() && /^\d{8}-\d{6}-update$/.test(name);
      });
      assert.equal(updateDirs.length, 3);

      // Verify fork-app-rollback.sh --dry-run still passes against the first-swap folder.
      const rollbackDb = new NodeSqlite.DatabaseSync(dbPath);
      rollbackDb.exec(
        "CREATE TABLE IF NOT EXISTS effect_sql_migrations (migration_id INTEGER PRIMARY KEY); INSERT OR IGNORE INTO effect_sql_migrations VALUES (1);",
      );
      rollbackDb.close();
      const rollback = NodeChildProcess.spawnSync("bash", [rollbackScript, "--dry-run"], {
        encoding: "utf8",
        env: {
          ...process.env,
          T3_SWAP_APPS_DIR: appsDir,
          T3_SWAP_STATE_DB: dbPath,
          T3_SWAP_BACKUP_ROOT: backupRoot,
        },
      });
      assert.equal(rollback.status, 0, `stdout:\n${rollback.stdout}\nstderr:\n${rollback.stderr}`);
      assert.include(rollback.stdout, "Dry run: nothing changed.");
    } finally {
      NodeFS.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("defaults to T3_UPDATE_KEEP=1 and respects --keep-build", () => {
    const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-update-keep1-"));
    try {
      const installedApp = NodePath.join(workDir, "apps", "T3 Code (Beta).app");
      const buildRoot = NodePath.join(workDir, "staged-build");
      const newBuild = NodePath.join(buildRoot, "mac-arm64", "T3 Code (Beta).app");
      const backupRoot = NodePath.join(workDir, "backups");
      const dbPath = NodePath.join(workDir, "userdata", "statev2.sqlite");
      NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
      NodeFS.mkdirSync(backupRoot, { recursive: true });
      makeFakeApp(installedApp, "0.1.12-fork.20261125");
      makeFakeApp(newBuild, "0.1.12-fork.20261126");
      signWithSharedKeychain(newBuild);
      seedUncheckpointedWalDb(dbPath, { keepShm: false });

      const priorA = NodePath.join(backupRoot, "20261120-010000-update");
      const priorB = NodePath.join(backupRoot, "20261121-010000-update");
      NodeFS.mkdirSync(priorA, { recursive: true });
      NodeFS.mkdirSync(priorB, { recursive: true });

      const { binDir } = makeStubBin(workDir);
      const result = NodeChildProcess.spawnSync("bash", [updateScript, "--keep-build"], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          T3_UPDATE_APP: installedApp,
          T3_UPDATE_BUILD: newBuild,
          T3_UPDATE_BUILD_ROOT: buildRoot,
          T3_UPDATE_STATE_DB: dbPath,
          T3_UPDATE_BACKUP_ROOT: backupRoot,
        },
      });

      assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      assert.isFalse(NodeFS.existsSync(priorA));
      assert.isFalse(NodeFS.existsSync(priorB));
      assert.equal(NodeFS.readdirSync(backupRoot).length, 1);
      assert.isTrue(NodeFS.existsSync(buildRoot), "--keep-build must preserve staged build");
    } finally {
      NodeFS.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("refuses T3_UPDATE_KEEP of 0 or non-numeric before quitting and removes no backup on failure", () => {
    const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-update-invalid-"));
    try {
      const installedApp = NodePath.join(workDir, "apps", "T3 Code (Beta).app");
      const newBuild = NodePath.join(workDir, "build", "T3 Code (Beta).app");
      const backupRoot = NodePath.join(workDir, "backups");
      const dbPath = NodePath.join(workDir, "userdata", "statev2.sqlite");
      NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
      NodeFS.mkdirSync(backupRoot, { recursive: true });
      makeFakeApp(installedApp, "0.1.12-fork.20261125");
      makeFakeApp(newBuild, "0.1.12-fork.20261126");
      signWithSharedKeychain(newBuild);
      NodeFS.writeFileSync(dbPath, "not a sqlite database");
      const existing = NodePath.join(backupRoot, "20261110-010000-update");
      NodeFS.mkdirSync(existing, { recursive: true });

      const { binDir } = makeStubBin(workDir);
      for (const badKeep of ["0", "abc", "-2", ""]) {
        const res = NodeChildProcess.spawnSync("bash", [updateScript], {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            T3_UPDATE_APP: installedApp,
            T3_UPDATE_BUILD: newBuild,
            T3_UPDATE_STATE_DB: dbPath,
            T3_UPDATE_BACKUP_ROOT: backupRoot,
            T3_UPDATE_KEEP: badKeep,
          },
        });
        assert.equal(res.status, 1);
        assert.include(res.stderr, "T3_UPDATE_KEEP must be an integer >= 1");
      }

      // A failed update (corrupt DB) must not prune existing backups or delete staged build.
      const failed = NodeChildProcess.spawnSync("bash", [updateScript], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          T3_UPDATE_APP: installedApp,
          T3_UPDATE_BUILD: newBuild,
          T3_UPDATE_STATE_DB: dbPath,
          T3_UPDATE_BACKUP_ROOT: backupRoot,
          T3_UPDATE_KEEP: "1",
        },
      });
      assert.equal(failed.status, 1);
      assert.isTrue(NodeFS.existsSync(existing));
      assert.isTrue(NodeFS.existsSync(newBuild));
    } finally {
      NodeFS.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("logs a warning and still exits 0 when pruning an old backup fails", () => {
    const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-update-rmfail-"));
    try {
      const installedApp = NodePath.join(workDir, "apps", "T3 Code (Beta).app");
      const newBuild = NodePath.join(workDir, "build", "T3 Code (Beta).app");
      const backupRoot = NodePath.join(workDir, "backups");
      const dbPath = NodePath.join(workDir, "userdata", "statev2.sqlite");
      NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
      NodeFS.mkdirSync(backupRoot, { recursive: true });
      makeFakeApp(installedApp, "0.1.12-fork.20261125");
      makeFakeApp(newBuild, "0.1.12-fork.20261126");
      signWithSharedKeychain(newBuild);
      seedUncheckpointedWalDb(dbPath, { keepShm: false });

      const lockedBackup = NodePath.join(backupRoot, "20261101-010000-update");
      NodeFS.mkdirSync(lockedBackup, { recursive: true });

      const { binDir, openLog } = makeStubBin(workDir);
      const rmStub = NodePath.join(binDir, "rm");
      NodeFS.writeFileSync(
        rmStub,
        `#!/usr/bin/env bash
for arg in "$@"; do
  if [[ "$arg" == *20261101-010000-update* ]]; then
    echo "rm: permission denied" >&2
    exit 1
  fi
done
exec /bin/rm "$@"
`,
        { mode: 0o755 },
      );

      const result = NodeChildProcess.spawnSync("bash", [updateScript], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          T3_UPDATE_APP: installedApp,
          T3_UPDATE_BUILD: newBuild,
          T3_UPDATE_STATE_DB: dbPath,
          T3_UPDATE_BACKUP_ROOT: backupRoot,
          T3_UPDATE_KEEP: "1",
        },
      });

      assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      assert.include(result.stdout, "warning: could not remove old update backup");
      assert.include(NodeFS.readFileSync(openLog, "utf8"), installedApp);
    } finally {
      NodeFS.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("reclaims intra-page B-tree slack on the live DB when above threshold, preserves uncheckpointed WAL and backup, and honors --no-defrag", () => {
    const seedFragmentedDb = (targetPath: string) => {
      const sourceDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-frag-seed-"));
      const sourcePath = NodePath.join(sourceDir, "statev2.sqlite");
      const db = new NodeSqlite.DatabaseSync(sourcePath);
      try {
        db.exec(`
          PRAGMA page_size = 4096;
          PRAGMA auto_vacuum = INCREMENTAL;
          PRAGMA journal_mode = WAL;
          PRAGMA wal_autocheckpoint = 0;
          CREATE TABLE payloads (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
        `);
        const insert = db.prepare("INSERT INTO payloads (id, body) VALUES (?, ?)");
        const big = "x".repeat(1200);
        db.exec("BEGIN");
        for (let i = 1; i <= 500; i++) insert.run(i, `${i}-${big}`);
        db.exec("COMMIT");
        // Shrink every other row in-place to create intra-page B-tree slack with freelist_count = 0.
        const update = db.prepare("UPDATE payloads SET body = ? WHERE id = ?");
        db.exec("BEGIN");
        for (let i = 1; i <= 500; i++) {
          if (i % 2 === 0) update.run(`short-${i}`, i);
        }
        db.exec("COMMIT");
        db.exec("PRAGMA incremental_vacuum; PRAGMA wal_checkpoint(TRUNCATE);");
        // Add an uncheckpointed WAL row and snapshot while open so -wal stays uncheckpointed.
        db.exec("INSERT INTO payloads (id, body) VALUES (501, 'wal-live-row')");
        NodeFS.copyFileSync(sourcePath, targetPath);
        NodeFS.copyFileSync(`${sourcePath}-wal`, `${targetPath}-wal`);
        if (NodeFS.existsSync(`${sourcePath}-shm`)) {
          NodeFS.copyFileSync(`${sourcePath}-shm`, `${targetPath}-shm`);
        }
      } finally {
        db.close();
        NodeFS.rmSync(sourceDir, { recursive: true, force: true });
      }
    };

    const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-update-defrag-"));
    try {
      const installedApp = NodePath.join(workDir, "apps", "T3 Code (Beta).app");
      const newBuildA = NodePath.join(workDir, "build-a", "T3 Code (Beta).app");
      const newBuildB = NodePath.join(workDir, "build-b", "T3 Code (Beta).app");
      const backupRootA = NodePath.join(workDir, "backups-a");
      const backupRootB = NodePath.join(workDir, "backups-b");
      const dbPathNoDefrag = NodePath.join(workDir, "userdata-a", "statev2.sqlite");
      const dbPathDefrag = NodePath.join(workDir, "userdata-b", "statev2.sqlite");
      NodeFS.mkdirSync(NodePath.dirname(dbPathNoDefrag), { recursive: true });
      NodeFS.mkdirSync(NodePath.dirname(dbPathDefrag), { recursive: true });
      makeFakeApp(installedApp, "0.1.12-fork.20261125");
      makeFakeApp(newBuildA, "0.1.12-fork.20261126");
      makeFakeApp(newBuildB, "0.1.12-fork.20261127");
      signWithSharedKeychain(newBuildA);
      signWithSharedKeychain(newBuildB);
      seedFragmentedDb(dbPathNoDefrag);
      seedFragmentedDb(dbPathDefrag);
      const beforeNoDefragSize = NodeFS.statSync(dbPathNoDefrag).size;
      const beforeDefragSize = NodeFS.statSync(dbPathDefrag).size;
      assert.isTrue(NodeFS.existsSync(`${dbPathDefrag}-wal`));
      assert.isAbove(NodeFS.statSync(`${dbPathDefrag}-wal`).size, 0);

      const { binDir } = makeStubBin(workDir);

      // 1. --no-defrag leaves the fragmented live file size untouched.
      const noDefrag = NodeChildProcess.spawnSync(
        "bash",
        [updateScript, "--no-defrag", "--keep-build"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            T3_UPDATE_APP: installedApp,
            T3_UPDATE_BUILD: newBuildA,
            T3_UPDATE_STATE_DB: dbPathNoDefrag,
            T3_UPDATE_BACKUP_ROOT: backupRootA,
            T3_UPDATE_DEFRAG_MIN_MIB: "0",
          },
        },
      );
      assert.equal(noDefrag.status, 0, `stdout:\n${noDefrag.stdout}\nstderr:\n${noDefrag.stderr}`);
      assert.include(noDefrag.stdout, "skipping live database defrag");
      assert.equal(NodeFS.statSync(dbPathNoDefrag).size, beforeNoDefragSize);

      // 2. Default defrag (with min MiB 0 for small test fixture) shrinks live DB, replays + clears uncheckpointed WAL, and keeps valid backup.
      const defrag = NodeChildProcess.spawnSync("bash", [updateScript], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          T3_UPDATE_APP: installedApp,
          T3_UPDATE_BUILD: newBuildB,
          T3_UPDATE_STATE_DB: dbPathDefrag,
          T3_UPDATE_BACKUP_ROOT: backupRootB,
          T3_UPDATE_DEFRAG_MIN_MIB: "00",
          T3_UPDATE_KEEP: "01",
        },
      });
      assert.equal(defrag.status, 0, `stdout:\n${defrag.stdout}\nstderr:\n${defrag.stderr}`);
      assert.include(defrag.stdout, "defragmented live database verified");
      const afterSize = NodeFS.statSync(dbPathDefrag).size;
      assert.isBelow(afterSize, beforeDefragSize, "live DB should measurably shrink after defrag");
      assert.isFalse(NodeFS.existsSync(`${dbPathDefrag}-wal`));
      assert.isFalse(NodeFS.existsSync(`${dbPathDefrag}-shm`));

      const verifyLive = new NodeSqlite.DatabaseSync(dbPathDefrag, { readOnly: true });
      try {
        assert.equal(
          (verifyLive.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check,
          "ok",
        );
        assert.equal(
          (verifyLive.prepare("SELECT COUNT(*) AS count FROM payloads").get() as { count: number })
            .count,
          501,
        );
        const walRow = verifyLive.prepare("SELECT body FROM payloads WHERE id = 501").get() as {
          body: string;
        };
        assert.equal(walRow.body, "wal-live-row");
      } finally {
        verifyLive.close();
      }

      // Backup exists and passes quick_check with all 501 rows.
      const backups = NodeFS.readdirSync(backupRootB);
      assert.equal(backups.length, 1);
      const verifyBackup = new NodeSqlite.DatabaseSync(
        NodePath.join(backupRootB, backups[0]!, "statev2.sqlite"),
        { readOnly: true },
      );
      try {
        assert.equal(
          (verifyBackup.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check,
          "ok",
        );
        assert.equal(
          (
            verifyBackup.prepare("SELECT COUNT(*) AS count FROM payloads").get() as {
              count: number;
            }
          ).count,
          501,
        );
      } finally {
        verifyBackup.close();
      }
    } finally {
      NodeFS.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("handles empty backup_root in --dry-run, leading-zero env vars, canonicalizes build cleanup guard, and skips cleanup when open fails", () => {
    const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-update-guards-"));
    try {
      const fakeHome = NodePath.join(workDir, "home");
      const installedApp = NodePath.join(workDir, "apps", "T3 Code (Beta).app");
      const newBuild = NodePath.join(fakeHome, "build", "T3 Code (Beta).app");
      const backupRoot = NodePath.join(workDir, "backups");
      const dbPath = NodePath.join(workDir, "userdata", "statev2.sqlite");
      NodeFS.mkdirSync(fakeHome, { recursive: true });
      NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
      NodeFS.mkdirSync(backupRoot, { recursive: true });
      makeFakeApp(installedApp, "0.1.12-fork.20261125");
      makeFakeApp(newBuild, "0.1.12-fork.20261126");
      signWithSharedKeychain(newBuild);
      seedUncheckpointedWalDb(dbPath, { keepShm: false });

      const { binDir } = makeStubBin(workDir);

      // 1. --dry-run with empty backup_root and leading-zero env vars succeeds with empty stderr.
      const emptyDryRun = NodeChildProcess.spawnSync("bash", [updateScript, "--dry-run"], {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: fakeHome,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          T3_UPDATE_APP: installedApp,
          T3_UPDATE_BUILD: newBuild,
          T3_UPDATE_BUILD_ROOT: `${fakeHome}/`,
          T3_UPDATE_STATE_DB: dbPath,
          T3_UPDATE_BACKUP_ROOT: backupRoot,
          T3_UPDATE_KEEP: "01",
          T3_UPDATE_DEFRAG_MIN_MIB: "08",
          T3_UPDATE_DEFRAG_MIN_PCT: "09",
        },
      });
      assert.equal(
        emptyDryRun.status,
        0,
        `stdout:\n${emptyDryRun.stdout}\nstderr:\n${emptyDryRun.stderr}`,
      );
      assert.equal(emptyDryRun.stderr, "");
      // Trailing slash on $HOME must not be accepted as a build cleanup target.
      assert.notInclude(emptyDryRun.stdout, "Would remove staged build:");

      // 2. Parent traversal to $HOME (`$HOME/build/..`) must also be rejected.
      const traversalDryRun = NodeChildProcess.spawnSync("bash", [updateScript, "--dry-run"], {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: fakeHome,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          T3_UPDATE_APP: installedApp,
          T3_UPDATE_BUILD: newBuild,
          T3_UPDATE_BUILD_ROOT: `${fakeHome}/build/..`,
          T3_UPDATE_STATE_DB: dbPath,
          T3_UPDATE_BACKUP_ROOT: backupRoot,
        },
      });
      assert.equal(traversalDryRun.status, 0);
      assert.notInclude(traversalDryRun.stdout, "Would remove staged build:");

      // 3. When `open` fails, old backups and staged build must both be preserved.
      const oldBackup = NodePath.join(backupRoot, "20261101-010000-update");
      NodeFS.mkdirSync(oldBackup, { recursive: true });
      const failOpenBin = NodePath.join(workDir, "bin-fail-open");
      NodeFS.mkdirSync(failOpenBin, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(failOpenBin, "sleep"), "#!/usr/bin/env bash\nexit 0\n", {
        mode: 0o755,
      });
      NodeFS.writeFileSync(NodePath.join(failOpenBin, "open"), "#!/usr/bin/env bash\nexit 1\n", {
        mode: 0o755,
      });

      const failedOpen = NodeChildProcess.spawnSync("bash", [updateScript], {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: fakeHome,
          PATH: `${failOpenBin}:${process.env.PATH ?? ""}`,
          T3_UPDATE_APP: installedApp,
          T3_UPDATE_BUILD: newBuild,
          T3_UPDATE_BUILD_ROOT: NodePath.join(fakeHome, "build"),
          T3_UPDATE_STATE_DB: dbPath,
          T3_UPDATE_BACKUP_ROOT: backupRoot,
          T3_UPDATE_KEEP: "1",
        },
      });
      assert.equal(
        failedOpen.status,
        0,
        `stdout:\n${failedOpen.stdout}\nstderr:\n${failedOpen.stderr}`,
      );
      assert.include(failedOpen.stdout, "keeping old backups and staged build");
      assert.isTrue(NodeFS.existsSync(oldBackup));
      assert.isTrue(NodeFS.existsSync(NodePath.join(fakeHome, "build")));
    } finally {
      NodeFS.rmSync(workDir, { recursive: true, force: true });
    }
  });
});
