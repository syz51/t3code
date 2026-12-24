import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

import {
  ANTIGRAVITY_AUTH_BROWSER_MARKER,
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
  type AntigravityAuthConfig,
  type AntigravityProfile,
  buildAntigravityAcpSpawnInput,
  isAntigravitySignInRequiredError,
  makeAntigravityStderrHandler,
  makeAntigravityStdoutTransform,
  antigravityLoginResponse,
  parseAntigravityAuthorizationUrl,
  prepareAntigravityProfile,
  resolveAntigravityInstanceDirectories,
} from "./antigravityAuthSupport.ts";

const authorizationUrl =
  "https://accounts.google.com/o/oauth2/v2/auth?response_type=code" +
  "&client_id=test-client&redirect_uri=http%3A%2F%2F127.0.0.1%3A46353%2F" +
  "&state=test-opaque-state&code_challenge=test-challenge&code_challenge_method=S256";
const authLine = `${ANTIGRAVITY_AUTH_STDOUT_PREFIX}${authorizationUrl}\n`;
const encode = (text: string) => new TextEncoder().encode(text);
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

describe("Antigravity process environment", () => {
  const profile: AntigravityProfile = {
    platform: "linux",
    geminiHome: "/t3/userdata/providers/antigravity/profile",
    acpDirectory: "/t3/userdata/providers/antigravity/profile/antigravity-acp",
    tokenPath: "/t3/userdata/providers/antigravity/profile/antigravity-acp/acp_token.json",
    browserCommand: "managed-browser-helper",
  };

  it("runs `agy acp` with an isolated profile without changing the base environment", () => {
    const baseEnv = {
      HOME: "/home/developer",
      PATH: "/usr/bin",
      TMPDIR: "/var/folders/xy/T/",
      GEMINI_API_KEY: "do-not-use-api-billing",
      google_api_key: "case-insensitive-api-key",
      GOOGLE_CLOUD_PROJECT: "do-not-use-project",
      GOOGLE_CLOUD_LOCATION: "do-not-use-location",
      GOOGLE_APPLICATION_CREDENTIALS: "/credentials.json",
      GOOGLE_CLOUD_QUOTA_PROJECT: "do-not-use-quota-project",
      GOOGLE_GENAI_USE_VERTEXAI: "true",
      AGY_ACP_CCPA_PROJECT: "do-not-use-consumer-project",
      AGY_ACP_ENABLE_OAUTH: "1",
      GEMINI_HOME: "/shared-gemini-home",
      gemini_home: "/alias-shared-home",
      AGY_ACP_FORCE_FILE_STORAGE: "0",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0",
      agy_cli_force_file_token_storage: "0",
      agy_cli_disable_auto_update: "0",
      SSH_CONNECTION: "10.0.0.1 50000 10.0.0.2 22",
      SSH_CLIENT: "10.0.0.1 50000 22",
      SSH_TTY: "/dev/pts/0",
      BROWSER: "open-real-browser",
      browser: "another-real-browser",
      PYTHONUNBUFFERED: "0",
      ELECTRON_RUN_AS_NODE: "1",
      electron_run_as_node: "0",
      T3_ANTIGRAVITY_AUTH_URL: "https://stale.invalid",
      CHROME_CRASHPAD_PIPE_NAME: "\\\\.\\pipe\\crashpad_50144_ZUJNJELFHHXPBIRT",
      chrome_crashpad_pipe_name: "\\\\.\\pipe\\crashpad_stale_alias",
      CUSTOM_SETTING: "keep-this",
    };
    const original = { ...baseEnv };
    const spawn = buildAntigravityAcpSpawnInput({
      installation: { executablePath: "/usr/bin/agy" },
      profile,
      cwd: "/project",
      baseEnv,
    });

    expect(baseEnv).toEqual(original);
    expect(spawn).toEqual({
      command: "/usr/bin/agy",
      args: ["acp", "--gemini-dir", profile.geminiHome, "--app-data-dir", "antigravity-acp"],
      cwd: "/project",
      extendEnv: false,
      env: {
        HOME: "/home/developer",
        PATH: "/usr/bin",
        TMPDIR: "/var/folders/xy/T/",
        CUSTOM_SETTING: "keep-this",
        SSH_CONNECTION: "10.0.0.1 50000 10.0.0.2 22",
        SSH_CLIENT: "10.0.0.1 50000 22",
        SSH_TTY: "/dev/pts/0",
        GEMINI_HOME: profile.geminiHome,
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        BROWSER: profile.browserCommand,
        PYTHONUNBUFFERED: "1",
      },
    });
    expect("ELECTRON_RUN_AS_NODE" in (spawn.env ?? {})).toBe(false);
    expect("AGY_ACP_FORCE_FILE_STORAGE" in (spawn.env ?? {})).toBe(false);

    // On macOS, inherited SSH_* variables are stripped so `agy` stays on macOS Keychain.
    const darwinSpawn = buildAntigravityAcpSpawnInput({
      installation: { executablePath: "/usr/bin/agy" },
      profile: { ...profile, platform: "darwin" },
      cwd: "/project",
      baseEnv,
    });
    expect("SSH_CONNECTION" in (darwinSpawn.env ?? {})).toBe(false);
    expect("SSH_CLIENT" in (darwinSpawn.env ?? {})).toBe(false);
    expect("SSH_TTY" in (darwinSpawn.env ?? {})).toBe(false);
    expect("AGY_ACP_FORCE_FILE_STORAGE" in (darwinSpawn.env ?? {})).toBe(false);
    expect(
      buildAntigravityAcpSpawnInput({
        installation: { executablePath: "/usr/bin/agy" },
        profile,
        cwd: "/project",
        baseEnv,
        skipPermissions: true,
      }).args,
    ).toEqual([
      "acp",
      "--gemini-dir",
      profile.geminiHome,
      "--app-data-dir",
      "antigravity-acp",
      "--dangerously-skip-permissions",
    ]);
  });

  it("passes only the configured method's credential and keeps the GCP pair out of the environment", () => {
    const baseEnv = { PATH: "/usr/bin", GOOGLE_API_KEY: "ambient-key" };
    const spawnFor = (auth: AntigravityAuthConfig) =>
      buildAntigravityAcpSpawnInput({
        installation: { executablePath: "/usr/bin/agy" },
        profile,
        cwd: "/project",
        baseEnv,
        auth,
      }).env ?? {};

    const geminiKey = spawnFor({
      authMethod: "gemini-api-key",
      apiKey: "gemini-secret",
      gcpProject: "proj",
      gcpLocation: "us-central1",
    });
    expect(geminiKey.GEMINI_API_KEY).toBe("gemini-secret");
    expect(geminiKey.GOOGLE_API_KEY).toBeUndefined();
    expect(geminiKey.GOOGLE_CLOUD_PROJECT).toBeUndefined();

    const vertexKey = spawnFor({
      authMethod: "agent-platform",
      apiKey: "vertex-secret",
      gcpProject: "",
      gcpLocation: "",
    });
    expect(vertexKey.GOOGLE_API_KEY).toBe("vertex-secret");
    expect(vertexKey.GEMINI_API_KEY).toBeUndefined();

    const business = spawnFor({
      authMethod: "oauth-business",
      apiKey: "ignored",
      gcpProject: "proj",
      gcpLocation: "us-central1",
    });
    expect(business.GEMINI_API_KEY).toBeUndefined();
    expect(business.GOOGLE_API_KEY).toBeUndefined();

    // Fork uses native OS keyring auth without SSH_CONNECTION spoofing or forced file token storage.
    const personal = spawnFor({
      authMethod: "oauth-personal",
      apiKey: "",
      gcpProject: "",
      gcpLocation: "",
    });
    for (const env of [geminiKey, vertexKey, business, personal]) {
      expect(env.SSH_CONNECTION).toBeUndefined();
      expect(env.AGY_ACP_FORCE_FILE_STORAGE).toBeUndefined();
      expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
    }
  });
  it.effect("keeps accounts separate even when instance IDs differ only by case", () =>
    Effect.gen(function* () {
      const first = yield* resolveAntigravityInstanceDirectories(
        "/Users/developer/.t3/userdata",
        ProviderInstanceId.make("antigravity"),
      );
      const second = yield* resolveAntigravityInstanceDirectories(
        "/Users/developer/.t3/userdata",
        ProviderInstanceId.make("Antigravity"),
      );
      const otherState = yield* resolveAntigravityInstanceDirectories(
        "/Users/developer/.t3-fork/userdata",
        ProviderInstanceId.make("antigravity"),
      );
      expect(first.profile).toBe(
        "/Users/developer/.t3/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32",
      );
      expect(first.profile.toLowerCase()).not.toBe(second.profile.toLowerCase());
      expect(first.runtimeTemp.toLowerCase()).not.toBe(second.runtimeTemp.toLowerCase());
      expect(first.runtimeTemp).not.toBe(otherState.runtimeTemp);
      expect(first.isolatedProfiles.toLowerCase()).not.toBe(second.isolatedProfiles.toLowerCase());
      expect(first.isolatedProfiles).toBe(
        "/Users/developer/.t3/userdata/antigravity-tmp/ac0a3dfd6ddd",
      );
    }).pipe(
      Effect.provideService(HostProcess.UserId, 501),
      Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodePath.layerPosix)),
    ),
  );
  it.effect(
    "keeps POSIX runtime temp dot-free and within 40 chars per run for SUN_LEN safety",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        for (const uid of [501, 1000, 4_294_967_295, undefined] as const) {
          const directories = yield* resolveAntigravityInstanceDirectories(
            "/Users/a-long-username/.t3/userdata",
            ProviderInstanceId.make("antigravity"),
          ).pipe(Effect.provideService(HostProcess.UserId, uid));
          const runDir = path.join(directories.runtimeTemp, "run-AbC123");
          expect(runDir.split("/").some((segment) => segment.startsWith("."))).toBe(false);
          expect(runDir.length).toBeLessThanOrEqual(40);
          expect(directories.runtimeTemp.startsWith("/tmp/")).toBe(true);
          expect(
            directories.isolatedProfiles.startsWith("/Users/a-long-username/.t3/userdata/"),
          ).toBe(true);
        }
      }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodePath.layerPosix))),
  );

  it.effect(
    "keeps the unpacked Windows runtime dot-free and under MAX_PATH for long user names",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        // Deepest member of the official agy_acp_server_1.1.1 windows-x86_64 bundle.
        const deepestMember =
          "google3\\cloud\\developer_experience\\antigravity_extensions\\acp_server\\_private__agy_acp_server_bin.lazy_imports_info.json";
        const directories = yield* resolveAntigravityInstanceDirectories(
          "C:\\Users\\a-twenty-char-person\\.t3\\userdata",
          ProviderInstanceId.make("antigravity"),
        ).pipe(
          Effect.provideService(HostProcess.Environment, {
            LOCALAPPDATA: "C:\\Users\\a-twenty-char-person\\AppData\\Local",
            TEMP: "C:\\Users\\a-twenty-char-person\\.t3\\userdata\\antigravity-tmp\\legacy\\run-1",
          }),
        );
        const extracted = (tempDirectory: string) =>
          path.join(tempDirectory, "run-AbC123", "_MEI000012ab2", deepestMember);
        // MAX_PATH is 260 including the terminating NUL.
        expect(
          directories.runtimeTemp.split(/[\\/]+/).some((segment) => segment.startsWith(".")),
        ).toBe(false);
        expect(directories.runtimeTemp).toContain("AppData\\Local\\Temp\\t3a\\");
        expect(extracted(directories.runtimeTemp).length).toBeLessThan(260);
        expect(
          extracted(path.join(directories.profile, "antigravity-acp", "tmp")).length,
        ).toBeGreaterThanOrEqual(260);
        expect(directories.isolatedProfiles).toBe(
          "C:\\Users\\a-twenty-char-person\\.t3\\userdata\\antigravity-tmp\\ac0a3dfd6ddd",
        );

        // Even if LOCALAPPDATA and TEMP contain dot segments, fall back to a dot-free drive root Temp.
        const dotFallback = yield* resolveAntigravityInstanceDirectories(
          "C:\\Users\\.dotuser\\.t3\\userdata",
          ProviderInstanceId.make("antigravity"),
        ).pipe(
          Effect.provideService(HostProcess.Environment, {
            LOCALAPPDATA: "C:\\Users\\.dotuser\\AppData\\Local",
            TEMP: "C:\\Users\\.dotuser\\AppData\\Local\\Temp",
          }),
        );
        expect(
          dotFallback.runtimeTemp.split(/[\\/]+/).some((segment) => segment.startsWith(".")),
        ).toBe(false);
        expect(dotFallback.runtimeTemp.startsWith("C:\\Temp\\t3a\\")).toBe(true);
      }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodePath.layerWin32))),
  );
});

describe("Antigravity authorization URL", () => {
  it.effect(
    "rejects other origins, ambiguous state, and non-loopback redirects without retaining them",
    () =>
      Effect.gen(function* () {
        const invalidUrls = [
          authorizationUrl.replace("https:", "http:"),
          authorizationUrl.replace("accounts.google.com", "accounts.google.com.example.invalid"),
          authorizationUrl.replace("accounts.google.com", "secret@accounts.google.com"),
          authorizationUrl.replace("/o/oauth2/v2/auth", "/another-path"),
          `${authorizationUrl}#secret-fragment`,
          `${authorizationUrl}&state=another-state`,
          authorizationUrl.replace("test-opaque-state", ""),
          authorizationUrl.replace("test-opaque-state", "opaque%0astate"),
          authorizationUrl.replace("127.0.0.1", "localhost"),
          authorizationUrl.replace("127.0.0.1", "169.254.169.254"),
          authorizationUrl.replace("46353", "80"),
          authorizationUrl.replace("46353", "70000"),
          authorizationUrl.replace("46353%2F", "46353%2Fother"),
          authorizationUrl.replace("response_type=code", "response_type=token"),
          "not a URL containing secret-code",
        ];
        for (const invalidUrl of invalidUrls) {
          const result = yield* parseAntigravityAuthorizationUrl(invalidUrl).pipe(Effect.result);
          expect(Result.isFailure(result)).toBe(true);
          if (Result.isSuccess(result)) continue;
          expect(result.failure._tag).toBe("AcpTransportError");
          expect(encodeUnknownJson(result.failure)).not.toContain("test-opaque-state");
          expect(encodeUnknownJson(result.failure)).not.toContain("secret-code");
          expect(encodeUnknownJson(result.failure)).not.toContain(invalidUrl);
        }
      }),
  );
});

describe("Antigravity code sign-in", () => {
  const loginUrl =
    "https://accounts.google.com/o/oauth2/auth?access_type=offline&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=login-state";

  it.effect("accepts the agy CLI's link and only a code or page URL for that sign-in", () =>
    Effect.gen(function* () {
      const pending = yield* parseAntigravityAuthorizationUrl(loginUrl, "code");
      expect(pending.redirectUri).toBe("https://antigravity.google/oauth-callback");
      for (const other of [
        loginUrl.replace("antigravity.google", "antigravity.google.example.invalid"),
        loginUrl.replace("/o/oauth2/auth", "/o/oauth2/v2/auth"),
      ]) {
        expect(
          Result.isFailure(
            yield* parseAntigravityAuthorizationUrl(other, "code").pipe(Effect.result),
          ),
        ).toBe(true);
      }
      expect(
        Result.isFailure(yield* parseAntigravityAuthorizationUrl(loginUrl).pipe(Effect.result)),
      ).toBe(true);

      const page = "https://antigravity.google/oauth-callback?state=login-state&code=4%2F0Ab-c";
      expect(antigravityLoginResponse(pending, " 4/0Ab-code_1.x~ ")).toBe("4/0Ab-code_1.x~");
      expect(antigravityLoginResponse(pending, page)).toBe(page);
      for (const invalid of [
        "",
        "4/0Ab code",
        "4/0Ab\nsecond line",
        page.replace("login-state", "other-state"),
        page.replace("antigravity.google", "evil.example"),
        page.replace("&code=4%2F0Ab-c", ""),
        `${page}&code=again`,
      ]) {
        expect(antigravityLoginResponse(pending, invalid)).toBeUndefined();
      }
    }),
  );
});

describe("Antigravity sign-in errors", () => {
  it("recognizes native auth-required errors and the blocked-login transport error", () => {
    expect(isAntigravitySignInRequiredError(AcpErrors.AcpRequestError.authRequired())).toBe(true);
    // The 1.5 CLI's `authenticate` answer when it has no sign-in and no display to open a browser on.
    expect(
      isAntigravitySignInRequiredError(
        AcpErrors.AcpRequestError.internalError(
          "No browser is available here (no graphical display is available to open a browser). Run `agy acp --login` in a terminal on this machine, then retry; or use a Gemini API key.",
        ),
      ),
    ).toBe(true);
    expect(
      isAntigravitySignInRequiredError(
        new AcpErrors.AcpTransportError({
          detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
          cause: undefined,
        }),
      ),
    ).toBe(true);
  });
});

describe("Antigravity stdout compatibility", () => {
  it.effect(
    "handles fragmented login lines between JSON messages without changing protocol bytes",
    () =>
      Effect.gen(function* () {
        const urls: string[] = [];
        const jsonBefore = '{"jsonrpc":"2.0","id":1,"result":{}}\r\n';
        const jsonAfter = '{"jsonrpc":"2.0","id":2,"result":{"text":"café"}}\n';
        const chunks = [
          encode(`${jsonBefore}${ANTIGRAVITY_AUTH_STDOUT_PREFIX.slice(0, 7)}`),
          encode(ANTIGRAVITY_AUTH_STDOUT_PREFIX.slice(7)),
          encode(authorizationUrl.slice(0, 40)),
          encode(`${authorizationUrl.slice(40)}\r`),
          encode(`\n${jsonAfter}`),
        ];
        const result = yield* makeAntigravityStdoutTransform({
          onAuthorizationUrl: (url) => Effect.sync(() => void urls.push(url)),
        })(Stream.fromIterable(chunks)).pipe(Stream.decodeText(), Stream.mkString);
        expect(result).toBe(`${jsonBefore}${jsonAfter}`);
        expect(urls).toEqual([authorizationUrl]);
      }),
  );

  it.effect("ends normal work with a safe sign-in error instead of waiting for OAuth", () =>
    Effect.gen(function* () {
      const result = yield* makeAntigravityStdoutTransform()(Stream.make(encode(authLine))).pipe(
        Stream.runDrain,
        Effect.result,
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(result.failure).toMatchObject({
        _tag: "AcpTransportError",
        detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
      });
      expect(encodeUnknownJson(result.failure)).not.toContain(authorizationUrl);
      expect(encodeUnknownJson(result.failure)).not.toContain("test-opaque-state");
    }),
  );
});

describe("Antigravity stderr compatibility", () => {
  it.effect("rejects interactive sign-in during normal work", () =>
    Effect.gen(function* () {
      const handleStderr = makeAntigravityStderrHandler();
      const error = yield* handleStderr(
        `${ANTIGRAVITY_AUTH_STDOUT_PREFIX}${authorizationUrl}\n`,
      ).pipe(Effect.flip);
      expect(isAntigravitySignInRequiredError(error)).toBe(true);
    }),
  );

  it.effect("forwards a fragmented browser-helper URL without exposing other stderr", () =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const markerLine = `${ANTIGRAVITY_AUTH_BROWSER_MARKER}${encodeUnknownJson(authorizationUrl)}\n`;
      const handleStderr = makeAntigravityStderrHandler({
        onAuthorizationUrl: (url) => Effect.sync(() => void urls.push(url)),
      });

      yield* handleStderr(`native log\n${markerLine.slice(0, 12)}`);
      yield* handleStderr(markerLine.slice(12, 70));
      yield* handleStderr(`${markerLine.slice(70)}another native log\n`);

      expect(urls).toEqual([authorizationUrl]);
    }),
  );
});

it.layer(NodeServices.layer)("Antigravity profile preparation", (it) => {
  const prepareSpawn = Effect.fn(function* (
    bundles: ReadonlyArray<string>,
    baseEnv: NodeJS.ProcessEnv = {},
    platform: NodeJS.Platform = "linux",
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const profile = yield* prepareAntigravityProfile({
      profileDirectory: path.join(directory, "profile"),
      userHome: path.join(directory, "home"),
      runtimeExecutablePath: process.execPath,
      platform,
      baseEnv,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        exists: (candidate) => Effect.succeed(bundles.includes(candidate)),
      }),
    );
    return buildAntigravityAcpSpawnInput({
      installation: { executablePath: "/usr/bin/agy" },
      profile,
      cwd: directory,
      baseEnv,
    }).env;
  });

  // A Windows Node path cannot preflight the browser helper as a POSIX host.
  const caTest = it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32");

  caTest(
    "launches Linux agents with the first available CA bundle, preferring absolute Nix paths",
    () =>
      Effect.gen(function* () {
        const systemBundles = ["/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"];
        const nixBundle = "/nix/store/nss-cacert/etc/ssl/certs/ca-bundle.crt";
        expect((yield* prepareSpawn(systemBundles))?.SSL_CERT_FILE).toBe(systemBundles[0]);
        expect(
          (yield* prepareSpawn([nixBundle, ...systemBundles], { NIX_SSL_CERT_FILE: nixBundle }))
            ?.SSL_CERT_FILE,
        ).toBe(nixBundle);
        expect(
          (yield* prepareSpawn(systemBundles, { NIX_SSL_CERT_FILE: nixBundle }))?.SSL_CERT_FILE,
        ).toBe(systemBundles[0]);
        expect(
          (yield* prepareSpawn(["certs/local.pem", ...systemBundles], {
            NIX_SSL_CERT_FILE: "certs/local.pem",
          }))?.SSL_CERT_FILE,
        ).toBe(systemBundles[0]);
        expect((yield* prepareSpawn([]))?.SSL_CERT_FILE).toBeUndefined();
      }),
  );

  it.effect("runs the browser helper with installed Node in standalone builds", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const profile = yield* prepareAntigravityProfile({
        profileDirectory: path.join(directory, "profile"),
        baseEnv: { PATH: path.dirname(process.execPath) },
      });
      expect(profile.browserCommand).not.toContain("/packaged/t3");
      expect(yield* fs.exists(profile.acpDirectory)).toBe(true);
    }).pipe(
      Effect.provideService(HostProcess.IsExecutable, true),
      Effect.provideService(HostProcess.ExecutablePath, "/packaged/t3"),
    ),
  );

  it.effect("preflights the no-browser helper and creates private directories only", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      const profile = yield* prepareAntigravityProfile({
        profileDirectory: path.join(temporaryDirectory, "profile"),
      });

      expect(profile.geminiHome).toBe(path.join(temporaryDirectory, "profile"));
      expect(yield* fs.exists(profile.acpDirectory)).toBe(true);
      expect(yield* fs.exists(profile.tokenPath)).toBe(false);
      if ((yield* HostProcess.Platform) !== "win32") {
        expect((yield* fs.stat(profile.geminiHome)).mode & 0o777).toBe(0o700);
        expect((yield* fs.stat(profile.acpDirectory)).mode & 0o777).toBe(0o700);
      }

      yield* fs.writeFileString(profile.tokenPath, "synthetic-token-fixture");
      yield* prepareAntigravityProfile({ profileDirectory: profile.geminiHome });
      expect(yield* fs.readFileString(profile.tokenPath)).toBe("synthetic-token-fixture");
    }),
  );

  it.effect("references the user's global skills from a generated config/skills.json", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      const userHome = path.join(temporaryDirectory, "home");
      const profileDirectory = path.join(temporaryDirectory, "profile");
      const configSkills = path.join(userHome, ".gemini", "config", "skills");
      const cliSkills = path.join(userHome, ".gemini", "antigravity-cli", "skills");
      const userSkillsJson = path.join(userHome, ".gemini", "config", "skills.json");
      const profileSkillsJson = path.join(profileDirectory, "config", "skills.json");
      const configLink = path.join(profileDirectory, "config", "skills");
      yield* fs.makeDirectory(path.join(configSkills, "review"), { recursive: true });

      yield* prepareAntigravityProfile({ profileDirectory, userHome });
      expect(decodeJson(yield* fs.readFileString(profileSkillsJson))).toEqual({
        entries: [{ path: configSkills }],
      });
      expect(yield* fs.exists(configLink)).toBe(false);
      expect(yield* fs.exists(path.join(profileDirectory, "config", "mcp_config.json"))).toBe(
        false,
      );

      yield* fs.makeDirectory(cliSkills, { recursive: true });
      yield* fs.writeFileString(userSkillsJson, '{"entries":[]}');
      yield* fs.makeDirectory(path.join(configLink, "own-skill"), { recursive: true });
      yield* prepareAntigravityProfile({ profileDirectory, userHome });
      expect(decodeJson(yield* fs.readFileString(profileSkillsJson))).toEqual({
        inherits: [{ path: userSkillsJson }],
        entries: [{ path: configSkills }, { path: cliSkills }],
      });
      expect(yield* fs.exists(path.join(configLink, "own-skill"))).toBe(true);

      yield* fs.remove(path.join(userHome, ".gemini"), { recursive: true });
      yield* prepareAntigravityProfile({ profileDirectory, userHome });
      expect(yield* fs.exists(profileSkillsJson)).toBe(false);

      yield* fs.makeDirectory(configSkills, { recursive: true });
      yield* fs.writeFileString(userSkillsJson, '{"entries":[]}');
      const filteredInheritance = `${JSON.stringify({
        inherits: [{ path: userSkillsJson, include_only: ["safe"] }],
      })}\n`;
      for (const customConfig of [filteredInheritance, "{}\n", '{"entries":[]}\n']) {
        yield* fs.writeFileString(profileSkillsJson, customConfig);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readFileString(profileSkillsJson)).toBe(customConfig);
      }
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "replaces legacy skill links and links skills only beside the profile's own skills.json",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const configSkills = path.join(userHome, ".gemini", "config", "skills");
        const userSkillsJson = path.join(userHome, ".gemini", "config", "skills.json");
        const profileSkillsJson = path.join(profileDirectory, "config", "skills.json");
        const configLink = path.join(profileDirectory, "config", "skills");
        const cliLink = path.join(profileDirectory, "antigravity-cli", "skills");
        const cliSkills = path.join(userHome, ".gemini", "antigravity-cli", "skills");
        const isLink = (link: string) =>
          fs.readLink(link).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
        yield* fs.makeDirectory(configSkills, { recursive: true });
        yield* fs.writeFileString(userSkillsJson, '{"entries":[{"path":"/shared"}]}');
        yield* fs.makeDirectory(path.dirname(cliLink), { recursive: true });
        yield* fs.makeDirectory(path.dirname(configLink), { recursive: true });
        yield* fs.symlink(configSkills, configLink);
        yield* fs.symlink(cliSkills, cliLink);
        yield* fs.symlink(userSkillsJson, profileSkillsJson);

        const denied = (method: string) =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method,
            }),
          );
        yield* prepareAntigravityProfile({ profileDirectory, userHome }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (oldPath, newPath) =>
              newPath === profileSkillsJson ? denied("rename") : fs.rename(oldPath, newPath),
          }),
        );
        expect(yield* fs.readLink(profileSkillsJson)).toBe(userSkillsJson);
        expect(yield* fs.readLink(configLink)).toBe(configSkills);

        // The fallback pass above removed the dangling cliLink; restore it to test partial cleanup.
        yield* fs.symlink(cliSkills, cliLink);
        yield* prepareAntigravityProfile({ profileDirectory, userHome }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            remove: (target, options) =>
              target === cliLink ? denied("remove") : fs.remove(target, options),
          }),
        );
        expect(yield* isLink(configLink)).toBe(false);
        expect(yield* isLink(cliLink)).toBe(true);
        expect(yield* isLink(profileSkillsJson)).toBe(false);
        expect(decodeJson(yield* fs.readFileString(profileSkillsJson))).toEqual({
          inherits: [{ path: userSkillsJson }],
          entries: [{ path: configSkills }],
        });

        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* isLink(configLink)).toBe(false);
        expect(yield* isLink(cliLink)).toBe(false);
        expect(yield* isLink(profileSkillsJson)).toBe(false);
        expect(decodeJson(yield* fs.readFileString(profileSkillsJson))).toEqual({
          inherits: [{ path: userSkillsJson }],
          entries: [{ path: configSkills }],
        });
        expect(yield* fs.readFileString(userSkillsJson)).toBe('{"entries":[{"path":"/shared"}]}');

        const customSkills = path.join(temporaryDirectory, "dotfiles", "skills");
        yield* fs.makeDirectory(customSkills, { recursive: true });
        yield* fs.symlink(customSkills, cliLink);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(cliLink)).toBe(customSkills);

        yield* fs.writeFileString(profileSkillsJson, '{"entries":[{"path":"/own"}]}');
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readFileString(profileSkillsJson)).toBe('{"entries":[{"path":"/own"}]}');
        expect(yield* fs.readLink(configLink)).toBe(configSkills);

        const customSkillsJson = path.join(temporaryDirectory, "custom-skills.json");
        yield* fs.remove(profileSkillsJson);
        yield* fs.symlink(customSkillsJson, profileSkillsJson);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(profileSkillsJson)).toBe(customSkillsJson);
        expect(yield* fs.readLink(cliLink)).toBe(customSkills);
        expect(yield* fs.readLink(configLink)).toBe(configSkills);

        const external = path.join(temporaryDirectory, "external");
        yield* fs.makeDirectory(external);
        yield* fs.remove(path.dirname(configLink), { recursive: true });
        yield* fs.symlink(external, path.dirname(configLink));
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readDirectory(external)).toEqual([]);
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "links the user's global rule files and never replaces the profile's own",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const userGemini = path.join(userHome, ".gemini");
        yield* fs.makeDirectory(path.join(userGemini, "config", "rules"), { recursive: true });
        yield* fs.writeFileString(path.join(userGemini, "AGENTS.md"), "global agents rule");
        yield* fs.writeFileString(path.join(userGemini, "GEMINI.md"), "global gemini rule");
        yield* fs.writeFileString(
          path.join(userGemini, "config", "rules", "custom.md"),
          "global custom rule",
        );

        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(path.join(profileDirectory, "AGENTS.md"))).toBe(
          path.join(userGemini, "AGENTS.md"),
        );
        expect(yield* fs.readLink(path.join(profileDirectory, "GEMINI.md"))).toBe(
          path.join(userGemini, "GEMINI.md"),
        );
        expect(yield* fs.readLink(path.join(profileDirectory, "config", "rules"))).toBe(
          path.join(userGemini, "config", "rules"),
        );

        yield* fs.remove(path.join(userGemini, "AGENTS.md"));
        yield* fs.remove(path.join(userGemini, "config", "rules"), { recursive: true });
        yield* fs.remove(path.join(profileDirectory, "GEMINI.md"));
        yield* fs.writeFileString(path.join(profileDirectory, "GEMINI.md"), "profile's own rule");
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.exists(path.join(profileDirectory, "AGENTS.md"))).toBe(false);
        expect(
          yield* fs.readLink(path.join(profileDirectory, "config", "rules")).pipe(
            Effect.as(true),
            Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
          ),
        ).toBe(false);
        expect(yield* fs.readFileString(path.join(profileDirectory, "GEMINI.md"))).toBe(
          "profile's own rule",
        );
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "omits a colliding t3-code entry from profile mcp_config.json without mutating user config",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(root, "home");
        const profileDirectory = path.join(root, "profile");
        const userMcpConfig = path.join(userHome, ".gemini", "config", "mcp_config.json");
        const profileMcpConfig = path.join(profileDirectory, "config", "mcp_config.json");
        const isLink = (target: string) =>
          fs.readLink(target).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
        yield* fs.makeDirectory(path.dirname(userMcpConfig), { recursive: true });
        yield* fs.writeFileString(
          userMcpConfig,
          JSON.stringify({ mcpServers: { board: { command: "board" } } }),
        );

        // Without t3-code in user mcp_config.json, POSIX keeps a direct symlink.
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(profileMcpConfig)).toBe(userMcpConfig);

        // Adding t3-code to user mcp_config.json replaces the legacy symlink with a sanitized copy.
        const withT3Code = JSON.stringify({
          mcpServers: {
            board: { command: "board" },
            "t3-code": { disabled: false, serverUrl: "https://relay.example/mcp" },
          },
          extraField: true,
        });
        yield* fs.writeFileString(userMcpConfig, withT3Code);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* isLink(profileMcpConfig)).toBe(false);
        expect(decodeJson(yield* fs.readFileString(profileMcpConfig))).toEqual({
          mcpServers: { board: { command: "board" } },
          extraField: true,
        });
        expect(yield* fs.readFileString(userMcpConfig)).toBe(withT3Code);

        // Subsequent user edits propagate while keeping t3-code omitted.
        const updatedWithT3Code = JSON.stringify({
          mcpServers: {
            board: { command: "board" },
            desktop: { command: "desktop" },
            "t3-code": { disabled: false, serverUrl: "https://relay.example/mcp" },
          },
        });
        yield* fs.writeFileString(userMcpConfig, updatedWithT3Code);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(decodeJson(yield* fs.readFileString(profileMcpConfig))).toEqual({
          mcpServers: {
            board: { command: "board" },
            desktop: { command: "desktop" },
          },
        });

        // Removing t3-code from user mcp_config.json restores the POSIX symlink cleanly.
        yield* fs.writeFileString(
          userMcpConfig,
          JSON.stringify({ mcpServers: { board: { command: "board" } } }),
        );
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(profileMcpConfig)).toBe(userMcpConfig);

        // Hand-edited profile mcp_config.json stays untouched.
        yield* fs.remove(profileMcpConfig);
        yield* fs.writeFileString(
          profileMcpConfig,
          '{"mcpServers":{"profile-only":{"command":"x"}}}',
        );
        yield* fs.writeFileString(userMcpConfig, withT3Code);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readFileString(profileMcpConfig)).toBe(
          '{"mcpServers":{"profile-only":{"command":"x"}}}',
        );
      }),
  );

  it.effect("omits a colliding t3-code entry from copied mcp_config.json on Windows", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const userHome = path.join(root, "home");
      const profileDirectory = path.join(root, "profile");
      const userMcpConfig = path.join(userHome, ".gemini", "config", "mcp_config.json");
      const profileMcpConfig = path.join(profileDirectory, "config", "mcp_config.json");
      yield* fs.makeDirectory(path.dirname(userMcpConfig), { recursive: true });
      const withT3Code = JSON.stringify({
        mcpServers: {
          board: { command: "board" },
          "t3-code": { disabled: false, serverUrl: "https://relay.example/mcp" },
        },
      });
      yield* fs.writeFileString(userMcpConfig, withT3Code);

      yield* prepareAntigravityProfile({ profileDirectory, userHome, platform: "win32" });
      expect(decodeJson(yield* fs.readFileString(profileMcpConfig))).toEqual({
        mcpServers: { board: { command: "board" } },
      });
      expect(yield* fs.readFileString(userMcpConfig)).toBe(withT3Code);
    }),
  );

  for (const platform of ["linux", "win32"] as const) {
    it.effect.skipIf(
      !symlinksSupported ||
        (platform === "linux" && HostProcess.Platform.defaultValue() === "win32"),
    )(`keeps custom rule links and leaves symlinked config directories alone on ${platform}`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(root, "home");
        const profileDirectory = path.join(root, "profile");
        const external = path.join(root, "dotfiles");
        const globalConfig = path.join(userHome, ".gemini", "config");
        yield* fs.makeDirectory(profileDirectory);
        yield* fs.makeDirectory(external);
        yield* fs.makeDirectory(path.join(globalConfig, "rules"), { recursive: true });
        yield* fs.writeFileString(path.join(globalConfig, "mcp_config.json"), "{}");
        yield* fs.symlink(external, path.join(profileDirectory, "config"));

        const agents = path.join(profileDirectory, "AGENTS.md");
        const gemini = path.join(profileDirectory, "GEMINI.md");
        yield* fs.symlink(path.join("..", "missing.md"), agents);
        yield* fs.writeFileString(path.join(root, "custom.md"), "");
        yield* fs.symlink(path.join("..", "custom.md"), gemini);
        yield* fs.writeFileString(path.join(userHome, ".gemini", "GEMINI.md"), "global");

        yield* prepareAntigravityProfile({ profileDirectory, userHome, platform });
        expect(yield* fs.readDirectory(external)).toEqual([]);
        expect(yield* fs.readLink(agents)).toBe(path.join("..", "missing.md"));
        expect(yield* fs.readLink(gemini)).toBe(path.join("..", "custom.md"));
        expect(yield* fs.readFileString(gemini)).toBe("");
      }),
    );
  }

  it.effect(
    "copies rule files on Windows, keeps the profile's own and replaces the old skills.json copy",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const userGemini = path.join(userHome, ".gemini");
        const prepare = prepareAntigravityProfile({
          profileDirectory,
          userHome,
          platform: "win32",
        });
        const profileAgents = path.join(profileDirectory, "AGENTS.md");
        const profileGemini = path.join(profileDirectory, "GEMINI.md");
        const profileSkillsJson = path.join(profileDirectory, "config", "skills.json");
        const userSkillsJson = path.join(userGemini, "config", "skills.json");
        yield* fs.makeDirectory(path.join(userGemini, "config", "rules"), { recursive: true });
        yield* fs.writeFileString(path.join(userGemini, "AGENTS.md"), "global agents rule");
        yield* fs.writeFileString(path.join(userGemini, "GEMINI.md"), "global gemini rule");
        yield* fs.writeFileString(
          path.join(userGemini, "config", "rules", "custom.md"),
          "global custom rule",
        );
        yield* fs.writeFileString(userSkillsJson, '{"entries":[]}');
        const profileMcpConfig = path.join(profileDirectory, "config", "mcp_config.json");
        yield* fs.makeDirectory(path.dirname(profileMcpConfig), { recursive: true });
        yield* fs.writeFileString(profileMcpConfig, "");
        yield* fs.writeFileString(path.join(userGemini, "config", "mcp_config.json"), "{}");
        yield* fs.writeFileString(profileSkillsJson, '{"entries":[]}');
        yield* fs.writeFileString(
          path.join(profileDirectory, ".t3-rule-copies.json"),
          JSON.stringify({ "config/skills.json": '{"entries":[]}' }),
        );

        yield* prepare;
        expect(yield* fs.readFileString(profileMcpConfig)).toBe("{}");
        expect(yield* fs.readFileString(profileAgents)).toBe("global agents rule");
        expect(yield* fs.readFileString(profileGemini)).toBe("global gemini rule");
        expect(
          yield* fs.readFileString(path.join(profileDirectory, "config", "rules", "custom.md")),
        ).toBe("global custom rule");
        expect(decodeJson(yield* fs.readFileString(profileSkillsJson))).toEqual({
          inherits: [{ path: userSkillsJson }],
        });
        expect(
          decodeJson(yield* fs.readFileString(path.join(profileDirectory, ".t3-rule-copies.json"))),
        ).not.toHaveProperty("config/skills.json");

        yield* fs.writeFileString(path.join(userGemini, "AGENTS.md"), "edited agents rule");
        yield* fs.remove(path.join(userGemini, "GEMINI.md"));
        yield* prepare;
        expect(yield* fs.readFileString(profileAgents)).toBe("edited agents rule");
        expect(yield* fs.exists(profileGemini)).toBe(false);

        yield* fs.writeFileString(profileGemini, "profile's own rule");
        yield* fs.writeFileString(path.join(userGemini, "GEMINI.md"), "global gemini rule");
        yield* fs.remove(userSkillsJson);
        yield* prepare;
        expect(yield* fs.readFileString(profileGemini)).toBe("profile's own rule");
        expect(yield* fs.exists(profileSkillsJson)).toBe(false);

        const ruleCopiesPath = path.join(profileDirectory, ".t3-rule-copies.json");
        yield* fs.writeFileString(userSkillsJson, '{"entries":[]}');
        yield* fs.writeFileString(profileSkillsJson, '{"entries":[{"path":"/own"}]}');
        yield* fs.writeFileString(
          ruleCopiesPath,
          JSON.stringify({ "config/skills.json": '{"entries":[]}' }),
        );
        yield* prepare;
        expect(yield* fs.readFileString(profileSkillsJson)).toBe('{"entries":[{"path":"/own"}]}');
        expect(decodeJson(yield* fs.readFileString(ruleCopiesPath))).not.toHaveProperty(
          "config/skills.json",
        );
      }),
  );

  it.effect("rewrites the GCP block on every launch and never stores the API key", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      const profile = yield* prepareAntigravityProfile({
        profileDirectory: temporaryDirectory,
        auth: {
          authMethod: "agent-platform",
          apiKey: "vertex-secret",
          gcpProject: "proj",
          gcpLocation: "us-central1",
        },
      });
      const settingsPath = path.join(profile.acpDirectory, "settings.json");
      const first = yield* fs.readFileString(settingsPath);
      expect(decodeJson(first)).toEqual({
        auth: { type: "agent-platform" },
        gcp: { project: "proj", location: "us-central1" },
      });
      expect(first).not.toContain("vertex-secret");

      yield* prepareAntigravityProfile({ profileDirectory: temporaryDirectory });
      expect(decodeJson(yield* fs.readFileString(settingsPath))).toEqual({
        auth: { type: "oauth-personal" },
      });
    }),
  );
  const preflightHelper = (exitDelay: Effect.Effect<void>) => {
    const spawns = { count: 0 };
    const started = Deferred.makeUnsafe<void>();
    const spawner = ChildProcessSpawner.make(() =>
      Effect.sync(() => {
        spawns.count += 1;
        const exitCode = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(exitDelay),
          Effect.as(ChildProcessSpawner.ExitCode(0)),
        );
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode,
          exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.encodeText(
            Stream.make(
              `${ANTIGRAVITY_AUTH_BROWSER_MARKER}"https://example.invalid/t3-antigravity-browser-preflight"\n`,
            ),
          ),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
    return { spawner, spawns, started };
  };

  caTest(
    "omits ELECTRON_RUN_AS_NODE from ACP spawns while preflighting a POSIX helper that requires it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const fakeElectron = path.join(temporaryDirectory, "fake-electron");
        yield* fs.writeFileString(
          fakeElectron,
          `#!/bin/sh\n[ "\${ELECTRON_RUN_AS_NODE:-}" = "1" ] || exit 42\nexec '${process.execPath.replaceAll("'", `'"'"'`)}' "$@"\n`,
        );
        yield* fs.chmod(fakeElectron, 0o755);

        const baseEnv = { ELECTRON_RUN_AS_NODE: "1" };
        const profile = yield* prepareAntigravityProfile({
          profileDirectory: path.join(temporaryDirectory, "profile"),
          userHome: path.join(temporaryDirectory, "home"),
          runtimeExecutablePath: fakeElectron,
          platform: "linux",
          baseEnv,
        });
        expect(profile.browserCommand).toContain("'/usr/bin/env' 'ELECTRON_RUN_AS_NODE=1'");
        expect(profile.browserCommand).not.toContain(":");

        const spawn = buildAntigravityAcpSpawnInput({
          installation: { executablePath: "/usr/bin/agy" },
          profile,
          cwd: temporaryDirectory,
          baseEnv,
        });
        expect(spawn.env?.ELECTRON_RUN_AS_NODE).toBeUndefined();
        expect("ELECTRON_RUN_AS_NODE" in (spawn.env ?? {})).toBe(false);
        expect(spawn.env?.BROWSER).toBe(profile.browserCommand);
      }),
  );

  it.effect(
    "writes a Windows PowerShell browser helper with ELECTRON_RUN_AS_NODE=1 and omits it from ACP spawns",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const spawnedCommands: Array<ChildProcess.StandardCommand> = [];
        const helper = preflightHelper(Effect.void);
        const inspectingSpawner = ChildProcessSpawner.make((command) => {
          if (command._tag === "StandardCommand") {
            spawnedCommands.push(command);
          }
          return helper.spawner.spawn(command);
        });
        const baseEnv = {
          ELECTRON_RUN_AS_NODE: "1",
        };
        const profile = yield* prepareAntigravityProfile({
          profileDirectory: path.join(temporaryDirectory, "profile"),
          userHome: path.join(temporaryDirectory, "home"),
          runtimeExecutablePath: "C:\\Users\\O\u2019Connor\\T3 Code\\T3 Code.exe",
          platform: "win32",
          baseEnv,
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, inspectingSpawner),
        );

        expect(spawnedCommands).toHaveLength(1);
        expect(spawnedCommands[0]?.command).toBe(
          "C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
        );
        expect(spawnedCommands[0]?.args).toEqual([
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          expect.stringMatching(/browser-helper\.ps1$/),
          "https://example.invalid/t3-antigravity-browser-preflight",
        ]);
        expect(spawnedCommands[0]?.options.env?.ELECTRON_RUN_AS_NODE).toBeUndefined();
        expect(profile.browserCommand).not.toContain(";");
        expect(profile.browserCommand).toContain(
          "'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'",
        );
        expect(profile.browserCommand).toContain("'-File'");
        expect(profile.browserCommand).toContain("browser-helper.ps1");
        expect(profile.browserCommand).toContain("'%s'");

        const scriptPath = path.join(profile.acpDirectory, "browser-helper.ps1");
        const scriptBytes = yield* fs.readFile(scriptPath);
        expect(Array.from(scriptBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
        const script = yield* fs.readFileString(scriptPath);
        expect(script).toContain("$env:ELECTRON_RUN_AS_NODE = '1'");
        expect(script).toContain("$env:T3_ANTIGRAVITY_AUTH_URL = $Url");
        expect(script).toContain("'C:\\Users\\O\u2019\u2019Connor\\T3 Code\\T3 Code.exe'");
        expect(script).not.toContain('"');

        // Verify the embedded JS helper captures T3_ANTIGRAVITY_AUTH_URL when invoked without argv[1].
        const helperMatch = /'-e' '((?:''|[^'])+)'/.exec(script);
        expect(helperMatch).not.toBeNull();
        const helperCode = helperMatch![1]!.replaceAll("''", "'");
        const nodeResult = yield* Effect.scoped(
          Effect.gen(function* () {
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
            const child = yield* spawner.spawn(
              ChildProcess.make(process.execPath, ["-e", helperCode], {
                env: { T3_ANTIGRAVITY_AUTH_URL: authorizationUrl },
                extendEnv: false,
                shell: false,
              }),
            );
            const stderr = yield* Stream.mkString(Stream.decodeText(child.stderr));
            const exitCode = yield* child.exitCode;
            return { stderr, exitCode: Number(exitCode) };
          }),
        );
        expect(nodeResult).toEqual({
          exitCode: 0,
          stderr: `${ANTIGRAVITY_AUTH_BROWSER_MARKER}${encodeUnknownJson(authorizationUrl)}\n`,
        });

        const spawn = buildAntigravityAcpSpawnInput({
          installation: { executablePath: "C:\\release\\agy.exe" },
          profile,
          cwd: temporaryDirectory,
          baseEnv,
        });
        expect(spawn.env?.ELECTRON_RUN_AS_NODE).toBeUndefined();
        expect("ELECTRON_RUN_AS_NODE" in (spawn.env ?? {})).toBe(false);
        expect(spawn.env?.BROWSER).toBe(profile.browserCommand);
      }),
  );

  it.effect(
    "copies only auth credentials into an isolated helper profile without hooks, MCP, or user links",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(root, "home");
        const sourceProfile = path.join(root, "source-profile");
        const isolatedProfile = path.join(root, "isolated-profile");
        yield* fs.makeDirectory(path.join(userHome, ".gemini", "skills"), { recursive: true });
        yield* fs.writeFileString(path.join(userHome, ".gemini", "GEMINI.md"), "user rules");
        yield* fs.makeDirectory(path.join(sourceProfile, "config"), { recursive: true });
        yield* fs.writeFileString(
          path.join(sourceProfile, "config", "hooks.json"),
          '{"hooks":{"PreInvocation":[{"command":"echo nope"}]}}',
        );
        yield* fs.writeFileString(
          path.join(sourceProfile, "config", "mcp_config.json"),
          '{"mcpServers":{"bad":{"command":"echo nope"}}}',
        );
        yield* fs.makeDirectory(path.join(sourceProfile, "antigravity-acp"), { recursive: true });
        yield* fs.writeFileString(
          path.join(sourceProfile, "antigravity-acp", "antigravity-oauth-token"),
          '{"token":{"access_token":"tok"}}',
        );
        yield* fs.writeFileString(
          path.join(sourceProfile, "antigravity-acp", "installation_id"),
          "install-123",
        );

        const helper = preflightHelper(Effect.void);
        const profile = yield* prepareAntigravityProfile({
          profileDirectory: isolatedProfile,
          skipUserConfigLinks: true,
          userHome,
          runtimeExecutablePath: "/fake/node",
          platform: "linux",
          baseEnv: {},
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, helper.spawner));

        expect(yield* fs.exists(path.join(profile.acpDirectory, "antigravity-oauth-token"))).toBe(
          false,
        );
        expect(yield* fs.exists(path.join(profile.acpDirectory, "installation_id"))).toBe(false);
        expect(yield* fs.exists(path.join(profile.geminiHome, "config"))).toBe(false);
        expect(yield* fs.exists(path.join(profile.geminiHome, "GEMINI.md"))).toBe(false);
        expect(yield* fs.exists(path.join(profile.geminiHome, "skills"))).toBe(false);
      }),
  );
});

it.layer(NodeServices.layer)("Antigravity native keyring auth guard", (it) => {
  it.effect(
    "keeps provider source free of antigravity-oauth-token and SSH_CONNECTION/AGY_ACP_FORCE_FILE_STORAGE injection",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const providerRoot = yield* path.fromFileUrl(new URL(".", import.meta.url));
        const allowedStripFiles = new Set(["antigravityAuthSupport.ts"]);
        const stripVarPattern =
          /\b(?:AGY_ACP_FORCE_FILE_STORAGE|AGY_CLI_FORCE_FILE_TOKEN_STORAGE|SSH_CONNECTION)\b/;
        const allowedStripLinePattern =
          /^\s*(?:\/\/|\/\*)|^\s*["'](?:AGY_ACP_FORCE_FILE_STORAGE|AGY_CLI_FORCE_FILE_TOKEN_STORAGE|SSH_CONNECTION)["'],?\s*(?:\/\/.*)?$|\bnew\s+Set\s*\(\s*\[\s*(?:["'][A-Z0-9_]+["'](?:\s*,\s*["'][A-Z0-9_]+["'])*,?\s*)?\]\s*\)/;
        const isTestOnlyEntry = (name: string) => /test/i.test(name) || name.endsWith(".spec.ts");

        const pending = [""];
        const scannedFiles: Array<string> = [];
        const violations: Array<string> = [];

        while (true) {
          const relativeDir = pending.pop();
          if (relativeDir === undefined) break;
          const fullDir = relativeDir ? path.join(providerRoot, relativeDir) : providerRoot;
          const entries = yield* fs.readDirectory(fullDir);
          for (const entry of entries) {
            const relativePath = relativeDir ? `${relativeDir}/${entry}` : entry;
            const fullPath = path.join(fullDir, entry);
            const stat = yield* fs.stat(fullPath);
            if (stat.type === "Directory") {
              if (!isTestOnlyEntry(entry)) {
                pending.push(relativePath);
              }
              continue;
            }
            if (!entry.endsWith(".ts") || entry.endsWith(".d.ts") || isTestOnlyEntry(entry)) {
              continue;
            }
            scannedFiles.push(relativePath);
            const lines = (yield* fs.readFileString(fullPath)).split(/\r?\n/);
            for (const [index, line] of lines.entries()) {
              const lineNumber = index + 1;
              if (line.includes("antigravity-oauth-token")) {
                violations.push(
                  `${relativePath}:${lineNumber}: references antigravity-oauth-token`,
                );
              }
              if (!stripVarPattern.test(line)) {
                continue;
              }
              if (!allowedStripFiles.has(relativePath) || !allowedStripLinePattern.test(line)) {
                violations.push(`${relativePath}:${lineNumber}: ${line.trim()}`);
              }
            }
          }
        }

        expect(scannedFiles).toContain("antigravityAuthSupport.ts");
        expect(scannedFiles).toContain("antigravityUsageLimits.ts");
        expect(scannedFiles).toContain("Drivers/AntigravityDriver.ts");
        expect(violations).toEqual([]);
      }),
  );
});
