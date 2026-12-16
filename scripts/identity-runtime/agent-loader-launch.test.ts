import { afterEach, expect, test, vi } from "bun:test";
import { dirname, join } from "node:path";
import * as pathWin32 from "node:path/win32";
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  EXIT_USAGE,
  parseLaunchArgs,
  launchIdentity,
  resolveLauncher,
} from "./agent-loader.ts";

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

test("resolveLauncher: unknown platform exits 64", () => {
  expect(() => resolveLauncher("claude", "linux", "/launch", "/bin")).toThrow("unsupported platform");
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
  const originalBunPid = Bun.pid;
  Bun.spawn = ((argv: string[], opts: any) => {
    launched.argv = argv;
    launched.env = opts.env;
    return { exited: Promise.resolve(0) };
  }) as any;
  Bun.pid = 12345 as any;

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
  Bun.pid = originalBunPid;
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
  const originalBunPid = Bun.pid;
  Bun.spawn = ((argv: string[], opts: any) => {
    launched.argv = argv;
    launched.env = opts.env;
    return { exited: Promise.resolve(0) };
  }) as any;
  Bun.pid = 12345 as any;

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
  Bun.pid = originalBunPid;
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
  const originalBunPid = Bun.pid;
  Bun.spawn = ((argv: string[], opts: any) => {
    launched.argv = argv;
    launched.env = opts.env;
    return { exited: Promise.resolve(0) };
  }) as any;
  Bun.pid = 12345 as any;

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
  Bun.pid = originalBunPid;
});

test("launchIdentity: returns the harness exit code", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-loader-launch-"));
  const home = join(root, "home");
  const colony = join(root, "colony.json");
  mkdirSync(home, { recursive: true });
  writeFileSync(colony, JSON.stringify({ agents: [{ name: "lena" }] }));

  makeFreshCache(home, "lena");

  const originalBunSpawn = Bun.spawn;
  const originalBunPid = Bun.pid;
  Bun.spawn = () => ({ exited: Promise.resolve(42) }) as any;
  Bun.pid = 12345 as any;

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
  Bun.pid = originalBunPid;
});

// ---------------------------------------------------------------------------
// End-to-end CLI on the current host (POSIX in this sandbox)
// ---------------------------------------------------------------------------

