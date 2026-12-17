import { afterEach, expect, test, vi } from "bun:test";
import { dirname, join } from "node:path";
import * as pathWin32 from "node:path/win32";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  parseLaunchArgs,
  launchIdentity,
  normalizePlatform,
  resolveLauncher,
} from "./agent-loader.ts";

const CLI = join(import.meta.dir, "agent-loader.ts");

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// resolveLauncher
// ---------------------------------------------------------------------------

test("resolveLauncher: posix paths", () => {
  expect(resolveLauncher("claude", "posix", "/launch", "/bin")).toBe(join("/launch", "claude", "claudia"));
  expect(resolveLauncher("codex", "posix", "/launch", "/bin")).toBe(join("/launch", "codex", "codexia"));
  expect(resolveLauncher("omp", "posix", "/launch", "/bin")).toBe(join("/launch", "omp", "omp-agent"));
  expect(resolveLauncher("reasonix", "posix", "/launch", "/bin")).toBe(join("/bin", "reasonix-patched"));
  expect(resolveLauncher("agy", "posix", "/launch", "/bin")).toBe(join("/launch", "agy", "agyia"));
});

test("resolveLauncher: win32 paths", () => {
  const expectedClaude = pathWin32.normalize(join("C:\\launch", "claude", "claudia.cmd"));
  const expectedCodex = pathWin32.normalize(join("C:\\launch", "codex", "codexia.cmd"));
  const expectedOmp = pathWin32.normalize(join("C:\\launch", "omp", "omp-agent.cmd"));
  const expectedReasonix = pathWin32.normalize(join("C:\\bin", "reasonix-patched.cmd"));
  const expectedAgy = pathWin32.normalize(join("C:\\launch", "agy", "agyia.cmd"));
  expect(resolveLauncher("claude", "win32", "C:\\launch", "C:\\bin")).toBe(expectedClaude);
  expect(resolveLauncher("codex", "win32", "C:\\launch", "C:\\bin")).toBe(expectedCodex);
  expect(resolveLauncher("omp", "win32", "C:\\launch", "C:\\bin")).toBe(expectedOmp);
  expect(resolveLauncher("reasonix", "win32", "C:\\launch", "C:\\bin")).toBe(expectedReasonix);
  expect(resolveLauncher("agy", "win32", "C:\\launch", "C:\\bin")).toBe(expectedAgy);
});

test("resolveLauncher: rejects an unknown harness with exit 64", () => {
  expect(() => resolveLauncher("nope", "posix", "/launch", "/bin")).toThrow("unsupported harness");
});

test("resolveLauncher: accepts the raw process.platform values of every host", () => {
  const expected = join("/launch", "claude", "claudia");
  for (const platform of [process.platform, "linux", "darwin", "freebsd", "posix"]) {
    expect(resolveLauncher("claude", platform, "/launch", "/bin")).toBe(expected);
  }
  expect(resolveLauncher("claude", "win32", "C:\\launch", "C:\\bin")).toBe(
    pathWin32.normalize(join("C:\\launch", "claude", "claudia.cmd")),
  );
});

test("normalizePlatform: win32 stays win32, everything else is posix", () => {
  expect(normalizePlatform("win32")).toBe("win32");
  for (const platform of ["linux", "darwin", "freebsd", "aix", "posix"]) {
    expect(normalizePlatform(platform)).toBe("posix");
  }
});

// ---------------------------------------------------------------------------
// parseLaunchArgs
// ---------------------------------------------------------------------------

test("parseLaunchArgs: splits flags and host args", () => {
  expect(parseLaunchArgs(["launch", "--agent", "lena", "--harness", "claude", "--", "--force"])).toEqual({
    agent: "lena",
    harness: "claude",
    force: false,
    hostArgs: ["--force"],
  });
  expect(parseLaunchArgs(["launch", "--agent", "lena", "--harness", "claude", "--force", "--", "new"])).toEqual({
    agent: "lena",
    harness: "claude",
    force: true,
    hostArgs: ["new"],
  });
});

// ---------------------------------------------------------------------------
// launchIdentity (unit-style with mocked Bun.spawn)
// ---------------------------------------------------------------------------

function makeFreshCache(home: string, agent: string): string {
  const identity = join(home, ".agent-runtime", agent, "CORE_IDENTITY.md");
  mkdirSync(dirname(identity), { recursive: true });
  writeFileSync(identity, "# fake identity\n");
  utimesSync(identity, Date.now() / 1000, Date.now() / 1000);
  return identity;
}

test("launchIdentity: claude gets AGENT_NAME and AGENT_IDENTITY_FILE, argv unchanged", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-loader-launch-"));
  const home = join(root, "home");
  const colony = join(root, "colony.json");
  mkdirSync(home, { recursive: true });
  writeFileSync(colony, JSON.stringify({ agents: [{ name: "lena" }] }));

  const identity = makeFreshCache(home, "lena");

  const launched: { argv?: string[]; env?: Record<string, string> } = {};
  const originalBunSpawn = Bun.spawn;
  Bun.spawn = ((argv: string[], opts: any) => {
    launched.argv = argv;
    launched.env = opts.env;
    return { exited: Promise.resolve(0) };
  }) as any;

  const code = await launchIdentity({
    agent: "lena",
    harness: "claude",
    force: false,
    hostArgs: ["new", "--force"],
    origin: "http://127.0.0.1:1",
    home,
    rosterCandidates: [colony],
    launchDir: join(root, "scripts"),
    binDir: join(root, "bin"),
    platform: "posix",
  });

  expect(code).toBe(0);
  expect(launched.argv).toEqual([join(join(root, "scripts", "claude", "claudia")), "new", "--force"]);
  expect(launched.env?.AGENT_NAME).toBe("lena");
  expect(launched.env?.AGENT_IDENTITY_FILE).toBe(identity);

  Bun.spawn = originalBunSpawn;
});

test("launchIdentity: codex gets identity as first launcher argument", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-loader-launch-"));
  const home = join(root, "home");
  const colony = join(root, "colony.json");
  mkdirSync(home, { recursive: true });
  writeFileSync(colony, JSON.stringify({ agents: [{ name: "lena" }] }));

  const identity = makeFreshCache(home, "lena");

  const launched: { argv?: string[]; env?: Record<string, string> } = {};
  const originalBunSpawn = Bun.spawn;
  Bun.spawn = ((argv: string[], opts: any) => {
    launched.argv = argv;
    launched.env = opts.env;
    return { exited: Promise.resolve(0) };
  }) as any;

  const code = await launchIdentity({
    agent: "lena",
    harness: "codex",
    force: false,
    hostArgs: ["--model", "gpt"],
    origin: "http://127.0.0.1:1",
    home,
    rosterCandidates: [colony],
    launchDir: join(root, "scripts"),
    binDir: join(root, "bin"),
    platform: "posix",
  });

  expect(code).toBe(0);
  expect(launched.argv).toEqual([join(join(root, "scripts", "codex", "codexia")), identity, "--model", "gpt"]);
  expect(launched.env?.AGENT_NAME).toBe("lena");
  expect(launched.env?.AGENT_IDENTITY_FILE).toBe(identity);
  expect(launched.env?.REASONIX_APPENDIX_FILE).toBeUndefined();

  Bun.spawn = originalBunSpawn;
});

test("launchIdentity: reasonix gets REASONIX_APPENDIX_FILE", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-loader-launch-"));
  const home = join(root, "home");
  const colony = join(root, "colony.json");
  mkdirSync(home, { recursive: true });
  writeFileSync(colony, JSON.stringify({ agents: [{ name: "lena" }] }));

  const identity = makeFreshCache(home, "lena");

  const launched: { argv?: string[]; env?: Record<string, string> } = {};
  const originalBunSpawn = Bun.spawn;
  Bun.spawn = ((argv: string[], opts: any) => {
    launched.argv = argv;
    launched.env = opts.env;
    return { exited: Promise.resolve(0) };
  }) as any;

  const code = await launchIdentity({
    agent: "lena",
    harness: "reasonix",
    force: false,
    hostArgs: ["-p", "hello"],
    origin: "http://127.0.0.1:1",
    home,
    rosterCandidates: [colony],
    launchDir: join(root, "scripts"),
    binDir: join(root, "bin"),
    platform: "posix",
  });

  expect(code).toBe(0);
  expect(launched.argv).toEqual([join(join(root, "bin", "reasonix-patched")), "-p", "hello"]);
  expect(launched.env?.AGENT_NAME).toBe("lena");
  expect(launched.env?.AGENT_IDENTITY_FILE).toBe(identity);
  expect(launched.env?.REASONIX_APPENDIX_FILE).toBe(identity);

  Bun.spawn = originalBunSpawn;
});

test("launchIdentity: returns the harness exit code", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-loader-launch-"));
  const home = join(root, "home");
  const colony = join(root, "colony.json");
  mkdirSync(home, { recursive: true });
  writeFileSync(colony, JSON.stringify({ agents: [{ name: "lena" }] }));

  makeFreshCache(home, "lena");

  const originalBunSpawn = Bun.spawn;
  Bun.spawn = () => ({ exited: Promise.resolve(42) }) as any;

  const code = await launchIdentity({
    agent: "lena",
    harness: "claude",
    force: false,
    hostArgs: [],
    origin: "http://127.0.0.1:1",
    home,
    rosterCandidates: [colony],
    launchDir: join(root, "scripts"),
    binDir: join(root, "bin"),
    platform: "posix",
  });

  expect(code).toBe(42);

  Bun.spawn = originalBunSpawn;
});

test("launchIdentity: defaults platform to the current host, not a LAUNCHER_MAP key", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-loader-launch-"));
  const home = join(root, "home");
  const colony = join(root, "colony.json");
  mkdirSync(home, { recursive: true });
  writeFileSync(colony, JSON.stringify({ agents: [{ name: "lena" }] }));

  makeFreshCache(home, "lena");

  const launched: { argv?: string[] } = {};
  const originalBunSpawn = Bun.spawn;
  Bun.spawn = ((argv: string[]) => {
    launched.argv = argv;
    return { exited: Promise.resolve(0) };
  }) as any;

  const code = await launchIdentity({
    agent: "lena",
    harness: "claude",
    force: false,
    hostArgs: [],
    origin: "http://127.0.0.1:1",
    home,
    rosterCandidates: [colony],
    launchDir: join(root, "scripts"),
    binDir: join(root, "bin"),
    // no `platform`: the default is process.platform (linux/darwin/... on POSIX hosts)
  });

  expect(code).toBe(0);
  expect(launched.argv?.[0]).toBe(resolveLauncher("claude", process.platform, join(root, "scripts"), join(root, "bin")));

  Bun.spawn = originalBunSpawn;
});

test("launchIdentity: starts the sidecar with the parent pid and merged sidecar env", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-loader-launch-"));
  const home = join(root, "home");
  const colony = join(root, "colony.json");
  const sidecarPath = join(root, "mesh-sidecar.ts");
  mkdirSync(home, { recursive: true });
  writeFileSync(colony, JSON.stringify({ agents: [{ name: "lena" }] }));
  writeFileSync(sidecarPath, "// fake sidecar\n");

  makeFreshCache(home, "lena");

  const spawned: { argv: string[]; env?: Record<string, string> }[] = [];
  const originalBunSpawn = Bun.spawn;
  const originalMesh = process.env.AGENT_LOADER_MESH;
  delete process.env.AGENT_LOADER_MESH;
  Bun.spawn = ((argv: string[], opts: any) => {
    spawned.push({ argv, env: opts.env });
    return { exited: Promise.resolve(0) };
  }) as any;

  try {
    const code = await launchIdentity({
      agent: "lena",
      harness: "claude",
      force: false,
      hostArgs: [],
      origin: "http://127.0.0.1:1",
      home,
      rosterCandidates: [colony],
      launchDir: join(root, "scripts"),
      binDir: join(root, "bin"),
      platform: "posix",
      sidecarPath,
      sidecarEnv: { MESH_TOKEN: "t" },
    });

    expect(code).toBe(0);
    expect(spawned).toHaveLength(2);

    const [sidecar, harness] = spawned;
    expect(sidecar!.argv[1]).toBe(sidecarPath);
    expect(sidecar!.argv).toContain("--parent");
    expect(sidecar!.argv[sidecar!.argv.indexOf("--parent") + 1]).toBe(String(process.pid));
    expect(sidecar!.env?.MESH_TOKEN).toBe("t");
    expect(harness!.env?.AGENT_NAME).toBe("lena");
  } finally {
    Bun.spawn = originalBunSpawn;
    if (originalMesh === undefined) delete process.env.AGENT_LOADER_MESH;
    else process.env.AGENT_LOADER_MESH = originalMesh;
  }
});

test("launchIdentity: a failing sidecar fails open and still launches the harness", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-loader-launch-"));
  const home = join(root, "home");
  const colony = join(root, "colony.json");
  const sidecarPath = join(root, "mesh-sidecar.ts");
  mkdirSync(home, { recursive: true });
  writeFileSync(colony, JSON.stringify({ agents: [{ name: "lena" }] }));
  writeFileSync(sidecarPath, "// fake sidecar\n");

  makeFreshCache(home, "lena");

  const launched: string[][] = [];
  const originalBunSpawn = Bun.spawn;
  const originalMesh = process.env.AGENT_LOADER_MESH;
  delete process.env.AGENT_LOADER_MESH;
  Bun.spawn = ((argv: string[]) => {
    launched.push(argv);
    if (argv.includes(sidecarPath)) throw new TypeError("sidecar exploded");
    return { exited: Promise.resolve(7) };
  }) as any;

  try {
    const code = await launchIdentity({
      agent: "lena",
      harness: "claude",
      force: false,
      hostArgs: [],
      origin: "http://127.0.0.1:1",
      home,
      rosterCandidates: [colony],
      launchDir: join(root, "scripts"),
      binDir: join(root, "bin"),
      platform: "posix",
      sidecarPath,
    });

    expect(code).toBe(7);
    expect(launched).toHaveLength(2);
  } finally {
    Bun.spawn = originalBunSpawn;
    if (originalMesh === undefined) delete process.env.AGENT_LOADER_MESH;
    else process.env.AGENT_LOADER_MESH = originalMesh;
  }
});

// ---------------------------------------------------------------------------
// End-to-end CLI on the current host
// ---------------------------------------------------------------------------

// Runs the real `launch` subcommand with no `platform` override, so the default
// (process.platform) has to resolve on this host. POSIX-only: the Windows shim is agent-loader.cmd.
test.skipIf(process.platform === "win32")("CLI: launch defaults to the host platform and execs the launcher", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-loader-launch-cli-"));
  const home = join(root, "home");
  const launchDir = join(root, "scripts");
  const colony = join(root, "colony.json");
  const out = join(root, "stub.out");
  mkdirSync(home, { recursive: true });
  writeFileSync(colony, JSON.stringify({ agents: [{ name: "lena" }] }));

  const launcher = join(launchDir, "claude", "claudia");
  mkdirSync(dirname(launcher), { recursive: true });
  writeFileSync(launcher, `#!/bin/sh\nprintf '%s\\n' "$@" > "$STUB_OUT"\n`);
  chmodSync(launcher, 0o755);
  makeFreshCache(home, "lena");

  const proc = Bun.spawn([process.execPath, CLI, "launch", "--agent", "lena", "--harness", "claude", "--", "hello"], {
    env: {
      ...process.env,
      HOME: home,
      AGENT_LOADER_MESH: "0",
      AGENT_LOADER_LAUNCH_DIR: launchDir,
      IDENTITY_RUNTIME_URL: "http://127.0.0.1:1",
      STUB_OUT: out,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);

  expect(stderr).toBe("");
  expect(code).toBe(0);
  expect(readFileSync(out, "utf8").trim()).toBe("hello");
});

