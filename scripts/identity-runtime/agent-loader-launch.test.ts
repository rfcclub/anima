import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix as posixPath, win32 as win32Path } from "node:path";
import {
  EXIT_FETCH,
  EXIT_USAGE,
  EXIT_WRITE,
  LAUNCHERS,
  LoaderError,
  SURFACES,
  buildSpawnCommand,
  identityCachePath,
  launch,
  launcherPlatform,
  parseLaunchArgs,
  resolveLauncher,
  resolveMeshCwd,
  rosterCandidates,
} from "./agent-loader.ts";
import { type FakeRuntime, okJoin, startFakeRuntime } from "./test-support/fake-runtime.ts";

const LOADER_TS = join(import.meta.dir, "agent-loader.ts");
const CMD_SHIM = join(import.meta.dir, "agent-loader.cmd");
const PS1_SHIM = join(import.meta.dir, "agent-loader.ps1");

const IS_WINDOWS = process.platform === "win32";
const PATH_SEP = IS_WINDOWS ? ";" : ":";
const POSIX_SKIP_REASON =
  "POSIX-only integration case: fake launchers are /bin/sh scripts and PATH uses ':' separators";

// Bun does not print skip reasons, so follow the repository pattern (see
// __tests__/work/sandbox.test.ts): announce the skip, then register the cases as skipped.
const posixIntegrationTest = test.skipIf(IS_WINDOWS);
if (IS_WINDOWS) {
  console.warn(
    `${POSIX_SKIP_REASON}; the 11 launcher-spawning integration cases are skipped. ` +
      "Windows-native .cmd launcher coverage runs in the win32 integration suite.",
  );
}

const runtimes: FakeRuntime[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  while (runtimes.length) runtimes.pop()!.stop();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix = "agent-loader-launch-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runtime(handler = okJoin): FakeRuntime {
  const fake = startFakeRuntime(handler);
  runtimes.push(fake);
  return fake;
}

/**
 * Records env + argv NUL-separated: AGENT_NAME, AGENT_IDENTITY_FILE, REASONIX_APPENDIX_FILE, then each arg.
 * Optionally writes its own PID to LAUNCHER_PID_OUT and exits with STUB_EXIT_CODE (default 0).
 */
const STUB_SCRIPT = `#!/bin/sh
if [ -n "\${LAUNCHER_PID_OUT:-}" ]; then
  printf '%s' "$$" > "$LAUNCHER_PID_OUT"
fi
if [ -n "\${STUB_OUT:-}" ]; then
  printf 'AGENT_NAME=%s\\0AGENT_IDENTITY_FILE=%s\\0REASONIX_APPENDIX_FILE=%s\\0' "\${AGENT_NAME-}" "\${AGENT_IDENTITY_FILE-}" "\${REASONIX_APPENDIX_FILE-}" > "$STUB_OUT"
  for a in "$@"; do printf '%s\\0' "$a" >> "$STUB_OUT"; done
fi
exit "\${STUB_EXIT_CODE:-0}"
`;

function writeStub(path: string, mode = 0o755): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, STUB_SCRIPT);
  chmodSync(path, mode);
}

/**
 * Windows-native equivalent of STUB_SCRIPT. A batch file is used because the Windows
 * loader resolves .cmd launchers through cmd.exe. Records the same env/argv payload
 * as the POSIX stub, so the launch assertions are shared.
 */
function writeWindowsStub(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const lines = [
    "@echo off",
    "setlocal EnableExtensions DisableDelayedExpansion",
    'if not defined STUB_OUT exit /b 0',
    '> "%STUB_OUT%" echo AGENT_NAME=%AGENT_NAME%',
    '>> "%STUB_OUT%" echo AGENT_IDENTITY_FILE=%AGENT_IDENTITY_FILE%',
    '>> "%STUB_OUT%" echo REASONIX_APPENDIX_FILE=%REASONIX_APPENDIX_FILE%',
    ":args",
    'if "%~1"=="" goto done',
    '>> "%STUB_OUT%" echo ARG=%~1',
    "shift",
    "goto args",
    ":done",
    "if not defined STUB_EXIT_CODE exit /b 0",
    "exit /b %STUB_EXIT_CODE%",
    "",
  ];
  writeFileSync(path, lines.join("\r\n"));
}

function writeLauncherStub(path: string): void {
  if (IS_WINDOWS) writeWindowsStub(`${path}.cmd`);
  else writeStub(path);
}

interface HarnessEnv {
  root: string;
  home: string;
  launchDir: string;
  binDir: string;
  colonyPath: string;
  out: string;
}

function setup(options: { without?: string[]; agents?: string[] } = {}): HarnessEnv {
  const root = makeTempDir();
  const home = join(root, "home");
  const launchDir = join(root, "scripts");
  const binDir = join(root, "bin");
  const colonyPath = join(home, ".anima", "data", "colony.json");
  mkdirSync(dirname(colonyPath), { recursive: true });
  const agents = options.agents ?? ["lena", "pia", "rhea"];
  writeFileSync(colonyPath, JSON.stringify({ agents: agents.map((name) => ({ name })) }));

  const stubs: Record<string, string> = {
    claude: join(launchDir, "claude", "claudia"),
    codex: join(launchDir, "codex", "codexia"),
    omp: join(launchDir, "omp", "omp-agent"),
    agy: join(launchDir, "agy", "agyia"),
    reasonix: join(binDir, "reasonix-patched"),
  };
  for (const [harness, path] of Object.entries(stubs)) {
    if (!options.without?.includes(harness)) writeLauncherStub(path);
  }
  return { root, home, launchDir, binDir, colonyPath, out: join(root, "stub.out") };
}

function cachePath(home: string, agent: string): string {
  return join(home, ".agent-runtime", agent, "CORE_IDENTITY.md");
}

function writeCache(home: string, agent: string, content: string, ageMinutes = 0): string {
  const path = cachePath(home, agent);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  const when = (Date.now() - ageMinutes * 60_000) / 1000;
  utimesSync(path, when, when);
  return path;
}

function recorded(outPath: string): { env: string[]; argv: string[] } {
  if (IS_WINDOWS) {
    const lines = readFileSync(outPath, "utf8").split(/\r?\n/);
    const env = lines.slice(0, 3).map((line) => line.trimEnd());
    const argv = lines
      .slice(3)
      .filter((line) => line.startsWith("ARG="))
      .map((line) => line.slice(4).trimEnd());
    return { env, argv };
  }
  const parts = readFileSync(outPath, "utf8").split("\0");
  parts.pop();
  return { env: parts.slice(0, 3), argv: parts.slice(3) };
}

function childEnv(env: HarnessEnv, origin: string, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const base: Record<string, string | undefined> = {
    ...process.env,
    AGENT_LOADER_MESH: "0",
    HOME: env.home,
    // os.homedir() reads USERPROFILE on Windows; without this the loader under test
    // reads the developer's real roster and cache.
    USERPROFILE: env.home,
    AGENT_LOADER_LAUNCH_DIR: env.launchDir,
    IDENTITY_RUNTIME_URL: origin,
    PATH: IS_WINDOWS
      ? [
          env.binDir,
          dirname(process.execPath),
          // Keep cmd.exe resolvable when ComSpec is absent from the child env.
          ...(process.env.SystemRoot ? [join(process.env.SystemRoot, "System32")] : []),
        ].join(PATH_SEP)
      : [env.binDir, dirname(process.execPath), "/usr/bin", "/bin"].join(PATH_SEP),
    STUB_OUT: env.out,
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete base[key];
    else base[key] = value;
  }
  return base;
}

async function runCli(
  env: HarnessEnv,
  origin: string,
  args: string[],
  extraEnv: Record<string, string | undefined> = {},
  cwd?: string,
): Promise<{ stdout: string; stderr: string; code: number }> {
  const proc = Bun.spawn([process.execPath, LOADER_TS, ...args], {
    cwd,
    env: childEnv(env, origin, extraEnv),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

async function expectLoaderError(promise: Promise<unknown>): Promise<LoaderError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(LoaderError);
    return error as LoaderError;
  }
  throw new Error("expected promise to reject with LoaderError");
}

async function waitForFile(path: string, timeoutMs = 5_000): Promise<string> {
  const started = Date.now();
  while (!existsSync(path) || readFileSync(path, "utf8") === "") {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${path}`);
    await Bun.sleep(25);
  }
  return readFileSync(path, "utf8");
}

describe("parseLaunchArgs", () => {
  test("parses launch args and distinguishes leading --force from host args", () => {
    expect(parseLaunchArgs(["launch", "lena", "claude"])).toEqual({
      agent: "lena",
      harness: "claude",
      force: false,
      hostArgs: [],
    });
    expect(parseLaunchArgs(["launch", "--force", "lena", "codex", "-C", "repo"])).toEqual({
      agent: "lena",
      harness: "codex",
      force: true,
      hostArgs: ["-C", "repo"],
    });
    expect(parseLaunchArgs(["launch", "lena", "claude", "--force", "--model", "x"])).toEqual({
      agent: "lena",
      harness: "claude",
      force: false,
      hostArgs: ["--force", "--model", "x"],
    });
  });

  test("rejects a flag-shaped positional where agent or harness belongs", () => {
    for (const argv of [
      ["launch", "--agent", "claude"],
      ["launch", "--harness", "claude", "---model"],
      ["launch", "--force", "--agent", "claude"],
    ]) {
      let thrown: unknown;
      try {
        parseLaunchArgs(argv);
      } catch (error) {
        thrown = error;
      }
      expect({ argv, error: thrown }).toEqual({
        argv,
        error: expect.objectContaining({ code: EXIT_USAGE }),
      });
    }
  });

  test("rejects bad subcommand or fewer than two positional args with EXIT_USAGE", () => {
    for (const argv of [[], ["prepare", "lena", "claude"], ["launch"], ["launch", "lena"], ["launch", "--force", "lena"]]) {
      try {
        parseLaunchArgs(argv);
        throw new Error(`expected parseLaunchArgs(${JSON.stringify(argv)}) to throw`);
      } catch (error) {
        expect(error).toBeInstanceOf(LoaderError);
        expect((error as LoaderError).code).toBe(EXIT_USAGE);
        expect((error as LoaderError).message).toContain("usage");
      }
    }
  });
});

describe("launch() and CLI fake-launcher integration", () => {
  test("usage errors (<2 args, bad subcommand) exit 64 before network", async () => {
    const fake = runtime();
    const env = setup();
    for (const args of [[], ["bogus"], ["launch"], ["launch", "lena"], ["launch", "--force", "lena"]]) {
      const result = await runCli(env, fake.url, args);
      expect(result.code).toBe(EXIT_USAGE);
      expect(result.stderr).toContain("usage");
    }
    expect(existsSync(env.out)).toBe(false);
    expect(fake.requests).toEqual([]);
  });

  test("agent not in colony.json roster exits 64 before network and launches nothing", async () => {
    const fake = runtime();
    const env = setup();

    const directErr = await expectLoaderError(
      launch({
        agent: "nobody",
        harness: "claude",
        force: false,
        hostArgs: [],
        origin: fake.url,
        home: env.home,
        launchDir: env.launchDir,
        rosterCandidates: [env.colonyPath],
        repoRoot: env.root,
        env: childEnv(env, fake.url),
      }),
    );
    expect(directErr.code).toBe(EXIT_USAGE);
    expect(directErr.message).toContain("nobody");

    const cli = await runCli(env, fake.url, ["launch", "nobody", "claude"]);
    expect(cli.code).toBe(EXIT_USAGE);
    expect(cli.stderr).toContain("nobody");
    expect(existsSync(env.out)).toBe(false);
    expect(fake.requests).toEqual([]);
  });

  test("unsupported harness exits 64 before network and launches nothing", async () => {
    const fake = runtime();
    const env = setup();

    for (const harness of ["vim", "crush", "constructor"]) {
      const directErr = await expectLoaderError(
        launch({
          agent: "lena",
          harness,
          force: false,
          hostArgs: [],
          origin: fake.url,
          home: env.home,
          launchDir: env.launchDir,
          rosterCandidates: [env.colonyPath],
          repoRoot: env.root,
          env: childEnv(env, fake.url),
        }),
      );
      expect(directErr.code).toBe(EXIT_USAGE);
      expect(directErr.message).toContain(`'${harness}'`);

      const cli = await runCli(env, fake.url, ["launch", "lena", harness]);
      expect(cli.code).toBe(EXIT_USAGE);
      expect(cli.stderr).toContain(`'${harness}'`);
    }
    expect(existsSync(env.out)).toBe(false);
    expect(fake.requests).toEqual([]);
  });

  test("missing launcher exits 64 before network for every harness", async () => {
    const fake = runtime();
    for (const harness of Object.keys(SURFACES)) {
      const env = setup({ without: [harness] });
      const directErr = await expectLoaderError(
        launch({
          agent: "lena",
          harness,
          force: false,
          hostArgs: [],
          origin: fake.url,
          home: env.home,
          launchDir: env.launchDir,
          rosterCandidates: [env.colonyPath],
          repoRoot: env.root,
          env: childEnv(env, fake.url),
        }),
      );
      expect(directErr.code).toBe(EXIT_USAGE);
      expect(directErr.message).toContain("launcher");

      const cli = await runCli(env, fake.url, ["launch", "lena", harness]);
      expect(cli.code).toBe(EXIT_USAGE);
      expect(cli.stderr).toContain("launcher");
      expect(existsSync(env.out)).toBe(false);
    }
    expect(fake.requests).toEqual([]);
  });

  posixIntegrationTest("unreachable runtime with no cache exits 69 and launches nothing", async () => {
    const env = setup();
    const cli = await runCli(env, "http://127.0.0.1:1", ["launch", "lena", "claude"]);
    expect(cli.code).toBe(EXIT_FETCH);
    expect(cli.stderr).toContain("lena");
    expect(existsSync(env.out)).toBe(false);
    expect(existsSync(cachePath(env.home, "lena"))).toBe(false);
  });

  posixIntegrationTest("non-2xx runtime with stale cache exits 69, launches nothing, and preserves stale cache", async () => {
    const fake = runtime(() => Response.json({ error: "unavailable" }, { status: 503 }));
    const env = setup();
    const cached = writeCache(env.home, "lena", "OLD_PROJECTION", 45);

    const directErr = await expectLoaderError(
      launch({
        agent: "lena",
        harness: "claude",
        force: false,
        hostArgs: [],
        origin: fake.url,
        home: env.home,
        launchDir: env.launchDir,
        rosterCandidates: [env.colonyPath],
        repoRoot: env.root,
        env: childEnv(env, fake.url),
      }),
    );
    expect(directErr.code).toBe(EXIT_FETCH);

    const cli = await runCli(env, fake.url, ["launch", "lena", "claude"]);
    expect(cli.code).toBe(EXIT_FETCH);
    expect(existsSync(env.out)).toBe(false);
    expect(readFileSync(cached, "utf8")).toBe("OLD_PROJECTION");
  });

  posixIntegrationTest("unwritable cache path exits 73 and launches nothing", async () => {
    const fake = runtime();
    const env = setup();
    // Place a regular file where ~/.agent-runtime directory must be created.
    writeFileSync(join(env.home, ".agent-runtime"), "blocking file");

    const cli = await runCli(env, fake.url, ["launch", "lena", "claude"]);
    expect(cli.code).toBe(EXIT_WRITE);
    expect(cli.stderr).toContain("lena");
    expect(existsSync(env.out)).toBe(false);
  });

  posixIntegrationTest("fresh cache (<30m) makes zero network calls and launches with AGENT_NAME and AGENT_IDENTITY_FILE", async () => {
    const fake = runtime();
    const env = setup();
    const cached = writeCache(env.home, "lena", "CACHED_IDENTITY", 10);

    const cli = await runCli(env, fake.url, ["launch", "lena", "claude", "--resume"]);
    expect(cli.code).toBe(0);
    expect(fake.requests).toEqual([]);
    const rec = recorded(env.out);
    expect(rec.env[0]).toBe("AGENT_NAME=lena");
    expect(rec.env[1]).toBe(`AGENT_IDENTITY_FILE=${cached}`);
    expect(rec.argv).toEqual(["--resume"]);
    expect(readFileSync(cached, "utf8")).toBe("CACHED_IDENTITY");
  });

  posixIntegrationTest("leading --force refreshes fresh cache; --force after harness is passed through in hostArgs", async () => {
    const fake = runtime();
    const env = setup();
    const cached = writeCache(env.home, "lena", "FRESH_CACHE", 2);

    const passThrough = await runCli(env, fake.url, ["launch", "lena", "claude", "--force", "extra"]);
    expect(passThrough.code).toBe(0);
    expect(fake.requests).toEqual([]);
    expect(recorded(env.out).argv).toEqual(["--force", "extra"]);
    expect(readFileSync(cached, "utf8")).toBe("FRESH_CACHE");

    const forced = await runCli(env, fake.url, ["launch", "--force", "lena", "claude", "--model", "fast"]);
    expect(forced.code).toBe(0);
    expect(fake.requests).toEqual(["POST /identity-runtime/lena/join"]);
    expect(recorded(env.out).argv).toEqual(["--model", "fast"]);
    expect(readFileSync(cached, "utf8")).toBe("# identity of lena\n");
  });

  posixIntegrationTest("harness contract: codex receives identity path as first arg followed by hostArgs", async () => {
    const fake = runtime();
    const env = setup();
    const cli = await runCli(env, fake.url, ["launch", "lena", "codex", "--model", "gpt", "exec", "hi there"]);
    expect(cli.code).toBe(0);
    const idFile = cachePath(env.home, "lena");
    const rec = recorded(env.out);
    expect(rec.env[0]).toBe("AGENT_NAME=lena");
    expect(rec.env[1]).toBe(`AGENT_IDENTITY_FILE=${idFile}`);
    expect(rec.argv).toEqual([idFile, "--model", "gpt", "exec", "hi there"]);
    expect(fake.bodies[0]).toMatchObject({ clientId: "codex", surfaceId: "codex-lena" });
  });

  posixIntegrationTest("harness contract: reasonix resolves via PATH and receives REASONIX_APPENDIX_FILE", async () => {
    const fake = runtime();
    const env = setup();
    const cli = await runCli(env, fake.url, ["launch", "lena", "reasonix", "-p", "hello world"]);
    expect(cli.code).toBe(0);
    const idFile = cachePath(env.home, "lena");
    const rec = recorded(env.out);
    expect(rec.env).toEqual([
      "AGENT_NAME=lena",
      `AGENT_IDENTITY_FILE=${idFile}`,
      `REASONIX_APPENDIX_FILE=${idFile}`,
    ]);
    expect(rec.argv).toEqual(["-p", "hello world"]);
    expect(fake.bodies[0]).toMatchObject({ clientId: "reasonix", surfaceId: "reasonix-lena" });
  });

  posixIntegrationTest("harness contracts: claude, omp, and agy pass hostArgs untouched", async () => {
    const fake = runtime();
    const cases: Array<{ agent: string; harness: string; args: string[]; surfaceId: string }> = [
      { agent: "pia", harness: "claude", args: ["new", "", "a b", "--", "'quoted'"], surfaceId: "claudia-pia" },
      { agent: "rhea", harness: "omp", args: ["/work/repo", "--", "--model", "x"], surfaceId: "rhea-omp" },
      { agent: "lena", harness: "agy", args: ["-p", "a b", "--effort", "high"], surfaceId: "agy-lena" },
    ];
    for (const [idx, c] of cases.entries()) {
      const env = setup();
      const cli = await runCli(env, fake.url, ["launch", c.agent, c.harness, ...c.args]);
      expect(cli.code).toBe(0);
      const idFile = cachePath(env.home, c.agent);
      const rec = recorded(env.out);
      expect(rec.env[0]).toBe(`AGENT_NAME=${c.agent}`);
      expect(rec.env[1]).toBe(`AGENT_IDENTITY_FILE=${idFile}`);
      expect(rec.env[2]).toBe("REASONIX_APPENDIX_FILE=");
      expect(rec.argv).toEqual(c.args);
      expect(fake.bodies[idx]).toMatchObject({ clientId: c.harness, surfaceId: c.surfaceId });
    }
  });

  posixIntegrationTest("non-zero exit code from fake launcher is propagated by launch() and CLI", async () => {
    const fake = runtime();
    const env = setup();

    const directCode = await launch({
      agent: "lena",
      harness: "claude",
      force: false,
      hostArgs: [],
      origin: fake.url,
      home: env.home,
      launchDir: env.launchDir,
      rosterCandidates: [env.colonyPath],
      repoRoot: env.root,
      env: childEnv(env, fake.url, { STUB_EXIT_CODE: "42" }),
    });
    expect(directCode).toBe(42);

    const cli = await runCli(env, fake.url, ["launch", "lena", "claude"], { STUB_EXIT_CODE: "42" });
    expect(cli.code).toBe(42);
  });

  posixIntegrationTest("Colony Mesh sidecar receives --agent, --harness, --parent, --cwd for omp and codex -C", async () => {
    const fake = runtime();
    const projects = makeTempDir("agent-loader-projects-");
    const projectA = join(projects, "project-a");
    const projectB = join(projects, "project-b");
    mkdirSync(projectA);
    mkdirSync(projectB);

    // Case 1: omp with explicit project dir and AGENT_LOADER_MESH unset (enabled by default).
    {
      const env = setup();
      const sidecar = join(env.root, "fake-sidecar.ts");
      const sidecarOut = join(env.root, "sidecar.out");
      const pidOut = join(env.root, "launcher.pid");
      const meshLog = join(env.root, "logs", "mesh.log");
      writeFileSync(sidecar, 'await Bun.write(process.env.SIDECAR_OUT!, JSON.stringify(Bun.argv.slice(2)));\n');

      const cli = await runCli(
        env,
        fake.url,
        ["launch", "rhea", "omp", projectB],
        {
          AGENT_LOADER_MESH: undefined,
          AGENT_LOADER_MESH_SIDECAR: sidecar,
          AGENT_LOADER_MESH_LOG: meshLog,
          SIDECAR_OUT: sidecarOut,
          LAUNCHER_PID_OUT: pidOut,
        },
        projectA,
      );
      expect(cli.code).toBe(0);
      const pid = await waitForFile(pidOut);
      const sidecarArgs = JSON.parse(await waitForFile(sidecarOut)) as string[];
      expect(sidecarArgs).toEqual([
        "--agent",
        "rhea",
        "--harness",
        "omp",
        "--parent",
        pid,
        "--cwd",
        realpathSync(projectB),
      ]);
      expect(existsSync(meshLog)).toBe(true);
    }

    // Case 2: codex with -C <projectB> and AGENT_LOADER_MESH=1.
    {
      const env = setup();
      const sidecar = join(env.root, "fake-sidecar.ts");
      const sidecarOut = join(env.root, "sidecar.out");
      const pidOut = join(env.root, "launcher.pid");
      writeFileSync(sidecar, 'await Bun.write(process.env.SIDECAR_OUT!, JSON.stringify(Bun.argv.slice(2)));\n');

      const cli = await runCli(
        env,
        fake.url,
        ["launch", "lena", "codex", "-C", projectB, "--model", "gpt"],
        {
          AGENT_LOADER_MESH: "1",
          AGENT_LOADER_MESH_SIDECAR: sidecar,
          SIDECAR_OUT: sidecarOut,
          LAUNCHER_PID_OUT: pidOut,
        },
        projectA,
      );
      expect(cli.code).toBe(0);
      const pid = await waitForFile(pidOut);
      const sidecarArgs = JSON.parse(await waitForFile(sidecarOut)) as string[];
      expect(sidecarArgs).toEqual([
        "--agent",
        "lena",
        "--harness",
        "codex",
        "--parent",
        pid,
        "--cwd",
        realpathSync(projectB),
      ]);
    }
  });

  posixIntegrationTest("Colony Mesh sidecar is fail-open when disabled (AGENT_LOADER_MESH=0) or missing", async () => {
    const fake = runtime();
    const modes: Array<Record<string, string | undefined>> = [
      { AGENT_LOADER_MESH: "0" },
      { AGENT_LOADER_MESH: "1", AGENT_LOADER_MESH_SIDECAR: "/nonexistent/mesh-sidecar.ts" },
    ];
    for (const mode of modes) {
      const env = setup();
      const sidecar = join(env.root, "fake-sidecar.ts");
      const sidecarOut = join(env.root, "sidecar.out");
      const pidOut = join(env.root, "launcher.pid");
      writeFileSync(sidecar, 'await Bun.write(process.env.SIDECAR_OUT!, JSON.stringify(Bun.argv.slice(2)));\n');

      const cli = await runCli(env, fake.url, ["launch", "rhea", "omp"], {
        AGENT_LOADER_MESH_SIDECAR: sidecar,
        ...mode,
        SIDECAR_OUT: sidecarOut,
        LAUNCHER_PID_OUT: pidOut,
      });
      expect(cli.code).toBe(0);
      expect(await waitForFile(pidOut)).toMatch(/^[0-9]+$/);
      await Bun.sleep(150);
      expect(existsSync(sidecarOut)).toBe(false);
    }
  });
});

describe("Windows (win32) and path-separator unit tests", () => {
  test("identityCachePath and rosterCandidates use Windows backslashes with win32Path", () => {
    expect(identityCachePath("C:\\Users\\user", "lena", win32Path)).toBe(
      "C:\\Users\\user\\.agent-runtime\\lena\\CORE_IDENTITY.md",
    );
    expect(rosterCandidates("C:\\repos\\anima", "C:\\Users\\user", win32Path)).toEqual([
      "C:\\Users\\user\\.anima\\data\\colony.json",
      "C:\\repos\\anima\\data\\colony.json",
    ]);

    expect(identityCachePath("/home/user", "lena", posixPath)).toBe(
      "/home/user/.agent-runtime/lena/CORE_IDENTITY.md",
    );
    expect(rosterCandidates("/repos/anima", "/home/user", posixPath)).toEqual([
      "/home/user/.anima/data/colony.json",
      "/repos/anima/data/colony.json",
    ]);
  });

  test("resolveLauncher on win32 resolves script extensions in preference order (.cmd > .exe > .bat > .ps1)", () => {
    const launchDir = "C:\\Users\\user\\scripts";
    const base = "C:\\Users\\user\\scripts\\claude\\claudia";

    const checked: Array<{ candidate: string; plat: string }> = [];
    const pick = (existing: Set<string>) =>
      resolveLauncher({
        harness: "claude",
        launchDir,
        platform: "win32",
        pathApi: win32Path,
        accessCheck: (candidate, plat) => {
          checked.push({ candidate, plat });
          return existing.has(candidate);
        },
      });

    expect(pick(new Set([`${base}.ps1`, `${base}.cmd`, `${base}.exe`]))).toBe(`${base}.cmd`);
    expect(pick(new Set([`${base}.ps1`, `${base}.bat`, `${base}.exe`]))).toBe(`${base}.exe`);
    expect(pick(new Set([`${base}.ps1`, `${base}.bat`]))).toBe(`${base}.bat`);
    expect(pick(new Set([`${base}.ps1`]))).toBe(`${base}.ps1`);
    expect(checked.every((entry) => entry.plat === "win32")).toBe(true);

    // Throws LoaderError(64) when no extension matches.
    try {
      pick(new Set());
      throw new Error("expected resolveLauncher to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(LoaderError);
      expect((error as LoaderError).code).toBe(EXIT_USAGE);
      expect((error as LoaderError).message).toContain(base);
    }
  });

  test("resolveLauncher on win32 resolves reasonix-patched on ;-separated PATH including quoted entries", () => {
    const pathEnv = '"C:\\Program Files\\Tools";;D:\\bin';

    const hitQuoted = resolveLauncher({
      harness: "reasonix",
      launchDir: "C:\\Users\\user\\scripts",
      pathEnv,
      platform: "win32",
      pathApi: win32Path,
      accessCheck: (candidate) => candidate === "C:\\Program Files\\Tools\\reasonix-patched.exe",
    });
    expect(hitQuoted).toBe("C:\\Program Files\\Tools\\reasonix-patched.exe");

    const hitSecondDir = resolveLauncher({
      harness: "reasonix",
      launchDir: "C:\\Users\\user\\scripts",
      pathEnv,
      platform: "win32",
      pathApi: win32Path,
      accessCheck: (candidate) => candidate === "D:\\bin\\reasonix-patched.cmd",
    });
    expect(hitSecondDir).toBe("D:\\bin\\reasonix-patched.cmd");

    const hitBare = resolveLauncher({
      harness: "reasonix",
      launchDir: "C:\\Users\\user\\scripts",
      pathEnv,
      platform: "win32",
      pathApi: win32Path,
      accessCheck: (candidate) => candidate === "D:\\bin\\reasonix-patched",
    });
    expect(hitBare).toBe("D:\\bin\\reasonix-patched");

    // Throws LoaderError(64) when absent on PATH.
    try {
      resolveLauncher({
        harness: "reasonix",
        launchDir: "C:\\Users\\user\\scripts",
        pathEnv,
        platform: "win32",
        pathApi: win32Path,
        accessCheck: () => false,
      });
      throw new Error("expected resolveLauncher to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(LoaderError);
      expect((error as LoaderError).code).toBe(EXIT_USAGE);
      expect((error as LoaderError).message).toContain("reasonix-patched");
    }
  });

  test("buildSpawnCommand wraps .ps1/.cmd/.bat on win32 and passes .exe and posix launchers directly", () => {
    expect(buildSpawnCommand("C:\\scripts\\claudia.ps1", ["-p", "hi"], "win32", {})).toEqual([
      "powershell.exe",
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      "C:\\scripts\\claudia.ps1",
      "-p",
      "hi",
    ]);
    expect(buildSpawnCommand("C:\\scripts\\claudia.PS1", [], "win32", {})).toEqual([
      "powershell.exe",
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      "C:\\scripts\\claudia.PS1",
    ]);

    expect(
      buildSpawnCommand("C:\\scripts\\claudia.cmd", ["arg1"], "win32", {
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
      }),
    ).toEqual(["C:\\Windows\\System32\\cmd.exe", "/c", "C:\\scripts\\claudia.cmd", "arg1"]);

    expect(
      buildSpawnCommand("C:\\scripts\\claudia.bat", ["arg1"], "win32", {
        COMSPEC: "C:\\Custom\\cmd.exe",
      }),
    ).toEqual(["C:\\Custom\\cmd.exe", "/c", "C:\\scripts\\claudia.bat", "arg1"]);

    expect(buildSpawnCommand("C:\\scripts\\claudia.cmd", [], "win32", {})).toEqual([
      "cmd.exe",
      "/c",
      "C:\\scripts\\claudia.cmd",
    ]);

    expect(buildSpawnCommand("C:\\bin\\reasonix-patched.exe", ["-p", "hi"], "win32", {})).toEqual([
      "C:\\bin\\reasonix-patched.exe",
      "-p",
      "hi",
    ]);

    expect(buildSpawnCommand("/usr/local/bin/claudia.ps1", ["--flag"], "posix", {})).toEqual([
      "/usr/local/bin/claudia.ps1",
      "--flag",
    ]);
  });

  test("resolveMeshCwd resolves Windows C:\\ paths with win32Path and custom realpath", () => {
    const cwd = "C:\\work\\project-a";
    const identityRealpath = (target: string) => target;

    expect(resolveMeshCwd("omp", ["C:\\work\\project-b"], cwd, win32Path, identityRealpath)).toBe(
      "C:\\work\\project-b",
    );
    expect(resolveMeshCwd("omp", ["..\\project-b"], cwd, win32Path, identityRealpath)).toBe(
      "C:\\work\\project-b",
    );
    expect(resolveMeshCwd("omp", ["--", "--model", "x"], cwd, win32Path, identityRealpath)).toBe(cwd);

    expect(resolveMeshCwd("codex", ["-C", "C:\\work\\project-b"], cwd, win32Path, identityRealpath)).toBe(
      "C:\\work\\project-b",
    );
    expect(resolveMeshCwd("codex", ["--cd", "..\\project-b"], cwd, win32Path, identityRealpath)).toBe(
      "C:\\work\\project-b",
    );
    expect(resolveMeshCwd("codex", ["--cd=C:\\work\\project-b"], cwd, win32Path, identityRealpath)).toBe(
      "C:\\work\\project-b",
    );
    expect(resolveMeshCwd("codex", ["-CC:\\work\\project-b"], cwd, win32Path, identityRealpath)).toBe(
      "C:\\work\\project-b",
    );
    expect(resolveMeshCwd("codex", ["--", "-C", "C:\\work\\project-b"], cwd, win32Path, identityRealpath)).toBe(cwd);

    // Falls back to resolved path when realpath throws.
    const throwingRealpath = (): string => {
      throw new Error("ENOENT");
    };
    expect(resolveMeshCwd("omp", ["..\\missing"], cwd, win32Path, throwingRealpath)).toBe("C:\\work\\missing");
  });

  test("LAUNCHERS.posix and LAUNCHERS.win32 cover the exact same harness keys as SURFACES", () => {
    const surfaceKeys = Object.keys(SURFACES).sort();
    expect(Object.keys(LAUNCHERS.posix).sort()).toEqual(surfaceKeys);
    expect(Object.keys(LAUNCHERS.win32).sort()).toEqual(surfaceKeys);
    expect(launcherPlatform("win32")).toBe("win32");
    expect(launcherPlatform("darwin")).toBe("posix");
    expect(launcherPlatform("linux")).toBe("posix");
  });

  test("agent-loader.cmd and agent-loader.ps1 are thin forwarding shims with no business logic", () => {
    expect(existsSync(CMD_SHIM)).toBe(true);
    expect(existsSync(PS1_SHIM)).toBe(true);

    const cmdSource = readFileSync(CMD_SHIM, "utf8");
    const ps1Source = readFileSync(PS1_SHIM, "utf8");

    expect(cmdSource).toContain("agent-loader.ts");
    expect(cmdSource).toContain("launch %*");
    expect(cmdSource).toContain("exit /b %ERRORLEVEL%");
    expect(cmdSource.trim().split(/\r?\n/).length).toBeLessThanOrEqual(4);

    expect(ps1Source).toContain("agent-loader.ts");
    expect(ps1Source).toContain("launch @args");
    expect(ps1Source).toContain("exit $LASTEXITCODE");
    expect(ps1Source.trim().split(/\r?\n/).length).toBeLessThanOrEqual(3);

    for (const source of [cmdSource, ps1Source]) {
      expect(source).not.toMatch(/CORE_IDENTITY|identity-runtime|colony\.json/i);
      for (const harness of Object.keys(SURFACES)) {
        expect(source).not.toMatch(new RegExp(`\\b${harness}\\b`, "i"));
      }
    }
  });
});

describe.skipIf(process.platform !== "win32")("launch() with native Windows .cmd fake launchers", () => {
  test("identity env and host args are exported to the .cmd launcher", async () => {
    const fake = runtime();
    const env = setup();
    const cli = await runCli(env, fake.url, ["launch", "lena", "claude", "--resume", "a b"]);
    expect(cli.code).toBe(0);
    const idFile = cachePath(env.home, "lena");
    const rec = recorded(env.out);
    expect(rec.env).toEqual(["AGENT_NAME=lena", `AGENT_IDENTITY_FILE=${idFile}`, "REASONIX_APPENDIX_FILE="]);
    expect(rec.argv).toEqual(["--resume", "a b"]);
    expect(fake.bodies[0]).toMatchObject({ clientId: "claude", surfaceId: "claudia-lena" });
  });

  test("exit code from the .cmd launcher is propagated by launch() and the CLI", async () => {
    const fake = runtime();
    const env = setup();

    const directCode = await launch({
      agent: "lena",
      harness: "claude",
      force: false,
      hostArgs: [],
      origin: fake.url,
      home: env.home,
      launchDir: env.launchDir,
      rosterCandidates: [env.colonyPath],
      repoRoot: env.root,
      env: childEnv(env, fake.url, { STUB_EXIT_CODE: "42" }),
    });
    expect(directCode).toBe(42);

    const cli = await runCli(env, fake.url, ["launch", "lena", "claude"], { STUB_EXIT_CODE: "42" });
    expect(cli.code).toBe(42);
  });

  test("usage errors exit 64 before network", async () => {
    const fake = runtime();
    const env = setup();
    for (const args of [[], ["bogus"], ["launch"], ["launch", "lena"]]) {
      const cli = await runCli(env, fake.url, args);
      expect(cli.code).toBe(EXIT_USAGE);
      expect(cli.stderr).toContain("usage");
    }
    expect(existsSync(env.out)).toBe(false);
    expect(fake.requests).toEqual([]);
  });

  test("unknown agent and unsupported harness exit 64 before network", async () => {
    const fake = runtime();
    const env = setup();

    const unknown = await runCli(env, fake.url, ["launch", "nobody", "claude"]);
    expect(unknown.code).toBe(EXIT_USAGE);
    expect(unknown.stderr).toContain("nobody");

    for (const harness of ["vim", "crush"]) {
      const unsupported = await runCli(env, fake.url, ["launch", "lena", harness]);
      expect(unsupported.code).toBe(EXIT_USAGE);
      expect(unsupported.stderr).toContain(`'${harness}'`);
    }
    expect(existsSync(env.out)).toBe(false);
    expect(fake.requests).toEqual([]);
  });

  test("unreachable runtime with no cache exits 69 and launches nothing", async () => {
    const env = setup();
    const cli = await runCli(env, "http://127.0.0.1:1", ["launch", "lena", "claude"]);
    expect(cli.code).toBe(EXIT_FETCH);
    expect(cli.stderr).toContain("lena");
    expect(existsSync(env.out)).toBe(false);
    expect(existsSync(cachePath(env.home, "lena"))).toBe(false);
  });

  test("unwritable cache path exits 73 and launches nothing", async () => {
    const fake = runtime();
    const env = setup();
    writeFileSync(join(env.home, ".agent-runtime"), "blocking file");

    const cli = await runCli(env, fake.url, ["launch", "lena", "claude"]);
    expect(cli.code).toBe(EXIT_WRITE);
    expect(cli.stderr).toContain("lena");
    expect(existsSync(env.out)).toBe(false);
  });
});
