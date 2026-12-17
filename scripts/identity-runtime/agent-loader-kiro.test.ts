import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 as win32Path } from "node:path";
import { LAUNCHERS, LoaderError, SURFACES, resolveLauncher } from "./agent-loader.ts";

const LOADER_TS = join(import.meta.dir, "agent-loader.ts");
const LOADER_SH = join(import.meta.dir, "agent-loader.sh");
const KIROIA = join(import.meta.dir, "launchers", "kiro", "kiroia");
const KIROIA_CMD = join(import.meta.dir, "launchers", "win32", "kiro", "kiroia.cmd");

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function temp(prefix = "agent-loader-kiro-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Records argv as NUL-separated bytes so an argument with spaces stays one argument. */
const STUB_SCRIPT = `#!/bin/sh
if [ -n "\${KIRO_STUB_OUT:-}" ]; then
  : > "$KIRO_STUB_OUT"
  for a in "$@"; do printf '%s\\0' "$a" >> "$KIRO_STUB_OUT"; done
fi
exit "\${KIRO_STUB_EXIT:-0}"
`;

function writeStub(path: string, body = STUB_SCRIPT, mode = 0o755): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, mode);
  return path;
}

interface KiroEnv {
  root: string;
  home: string;
  agentsDir: string;
  identity: string;
  stub: string;
  stubOut: string;
}

/** A home directory, a stub kiro-cli and an identity file: everything the launcher reads. */
function setup(options: { identityText?: string } = {}): KiroEnv {
  const root = temp();
  const home = join(root, "home");
  const agentsDir = join(root, "kiro-agents");
  mkdirSync(home, { recursive: true });
  const identity = join(home, ".agent-runtime", "lena", "CORE_IDENTITY.md");
  mkdirSync(dirname(identity), { recursive: true });
  writeFileSync(identity, options.identityText ?? "# identity of lena\n");
  const stub = writeStub(join(root, "bin", "kiro-cli"));
  return { root, home, agentsDir, identity, stub, stubOut: join(root, "stub.out") };
}

function launchKiro(env: KiroEnv, args: string[] = [], extra: Record<string, string | undefined> = {}) {
  const base: Record<string, string | undefined> = {
    ...process.env,
    HOME: env.home,
    KIROIA_BIN: env.stub,
    KIROIA_AGENTS_DIR: env.agentsDir,
    KIRO_STUB_OUT: env.stubOut,
    AGENT_NAME: "lena",
    AGENT_IDENTITY_FILE: env.identity,
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete base[key];
    else base[key] = value;
  }
  const result = spawnSync(KIROIA, args, { env: base as NodeJS.ProcessEnv, encoding: "utf8" });
  const recorded = existsSync(env.stubOut) ? readFileSync(env.stubOut, "utf8").split("\0").slice(0, -1) : undefined;
  return { result, argv: recorded };
}

function spawnSyncWithCwd(env: KiroEnv, args: string[], extra: Record<string, string | undefined>, cwd: string) {
  const base: Record<string, string | undefined> = {
    ...process.env,
    HOME: env.home,
    KIROIA_BIN: env.stub,
    KIROIA_AGENTS_DIR: env.agentsDir,
    KIRO_STUB_OUT: env.stubOut,
    AGENT_NAME: "lena",
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete base[key];
    else base[key] = value;
  }
  const result = spawnSync(KIROIA, args, { cwd, env: base as NodeJS.ProcessEnv, encoding: "utf8" });
  const recorded = existsSync(env.stubOut) ? readFileSync(env.stubOut, "utf8").split("\0").slice(0, -1) : undefined;
  return { result, argv: recorded };
}

function agentFile(env: KiroEnv, agent = "lena"): string {
  return join(env.agentsDir, `${agent}.json`);
}

function readAgentFile(env: KiroEnv, agent = "lena"): Record<string, unknown> {
  return JSON.parse(readFileSync(agentFile(env, agent), "utf8")) as Record<string, unknown>;
}

describe("kiro in the loader's harness table", () => {
  test("the surface identifies the agent as kiro-<agent>", () => {
    expect(SURFACES.kiro!.clientId).toBe("kiro");
    expect(SURFACES.kiro!.surfaceId("lena")).toBe("kiro-lena");
  });

  test("both platforms look for kiro/kiroia under the launch directory", () => {
    expect(LAUNCHERS.posix.kiro).toEqual({ kind: "path", segments: ["kiro", "kiroia"], extensions: [""] });
    expect(LAUNCHERS.win32.kiro).toEqual({
      kind: "path",
      segments: ["kiro", "kiroia"],
      extensions: [".cmd", ".exe", ".bat", ".ps1"],
    });

    expect(
      resolveLauncher({ harness: "kiro", launchDir: "/srv/scripts", platform: "posix", accessCheck: () => true }),
    ).toBe("/srv/scripts/kiro/kiroia");

    const checked: string[] = [];
    const resolved = resolveLauncher({
      harness: "kiro",
      launchDir: "D:\\repo\\launchers\\win32",
      platform: "win32",
      pathApi: win32Path,
      accessCheck: (candidate) => {
        checked.push(candidate);
        return candidate.endsWith(".cmd");
      },
    });
    expect(resolved).toBe("D:\\repo\\launchers\\win32\\kiro\\kiroia.cmd");
    expect(checked[0]).toBe("D:\\repo\\launchers\\win32\\kiro\\kiroia.cmd");
  });

  test("an unsupported harness is still refused, and kiro is named as supported", () => {
    expect(LAUNCHERS.posix.crush).toBeUndefined();
    expect(LAUNCHERS.win32.crush).toBeUndefined();
    try {
      resolveLauncher({ harness: "crush", launchDir: "/srv/scripts", platform: "posix", accessCheck: () => true });
      throw new Error("expected resolveLauncher to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(LoaderError);
      expect((error as LoaderError).code).toBe(64);
      expect((error as LoaderError).message).toContain("kiro");
    }
  });

  test("the shell dispatcher routes kiro to <launch dir>/kiro/kiroia like the table does", () => {
    const source = readFileSync(LOADER_SH, "utf8");
    expect(source).toMatch(/^\s*kiro\)\s+launcher=\$launch_dir\/kiro\/kiroia\s*;;$/m);
    const dispatched = [...source.matchAll(/^ {2}([a-z]+)\) +launcher=/gm)].map((match) => match[1]).sort();
    expect(dispatched).toEqual(Object.keys(SURFACES).sort());
  });
});

describe("kiroia (main host launcher)", () => {
  test("writes the agent file for AGENT_NAME and starts kiro-cli with that agent", () => {
    const env = setup();
    const { result, argv } = launchKiro(env, ["-p", "hello world", "--model", "x"]);

    expect(result.status).toBe(0);
    expect(argv).toEqual(["--agent", "lena", "-p", "hello world", "--model", "x"]);

    const agent = readAgentFile(env);
    expect(agent.name).toBe("lena");
    expect(agent.prompt).toBe(`file://${env.identity}`);
    expect(readFileSync(env.identity, "utf8")).toBe("# identity of lena\n");
  });

  test("passes the kiro exit code through and starts nothing else", () => {
    const env = setup();
    const { result } = launchKiro(env, [], { KIRO_STUB_EXIT: "42" });
    expect(result.status).toBe(42);
  });

  test("fails closed when AGENT_NAME or AGENT_IDENTITY_FILE is missing, unreadable or empty", () => {
    const cases: Array<{ label: string; extra: Record<string, string | undefined> }> = [
      { label: "AGENT_NAME unset", extra: { AGENT_NAME: undefined } },
      { label: "AGENT_NAME empty", extra: { AGENT_NAME: "" } },
      { label: "AGENT_NAME with a path separator", extra: { AGENT_NAME: "../evil" } },
      { label: "AGENT_NAME with a slash", extra: { AGENT_NAME: "a/b" } },
      { label: "AGENT_NAME starting with a dot", extra: { AGENT_NAME: ".hidden" } },
      { label: "AGENT_NAME starting with a hyphen", extra: { AGENT_NAME: "-flag" } },
      { label: "AGENT_IDENTITY_FILE unset", extra: { AGENT_IDENTITY_FILE: undefined } },
      { label: "AGENT_IDENTITY_FILE empty", extra: { AGENT_IDENTITY_FILE: "" } },
    ];
    for (const c of cases) {
      const env = setup();
      const { result, argv } = launchKiro(env, ["-p", "hi"], c.extra);
      expect({ label: c.label, status: result.status === 0 }).toEqual({ label: c.label, status: false });
      expect(argv).toBeUndefined();
      expect(existsSync(agentFile(env))).toBe(false);
    }

    const env = setup();
    const missing = launchKiro(env, [], { AGENT_IDENTITY_FILE: join(env.root, "nope.md") });
    expect(missing.result.status).not.toBe(0);
    expect(missing.argv).toBeUndefined();
    expect(existsSync(agentFile(env))).toBe(false);

    // An identity file that exists but cannot be read also fails closed.
    if (process.getuid?.() !== 0) {
      const locked = join(env.root, "locked.md");
      writeFileSync(locked, "# unreadable\n");
      chmodSync(locked, 0o000);
      const denied = spawnSync(KIROIA, [], {
        env: {
          ...process.env,
          HOME: env.home,
          KIROIA_BIN: env.stub,
          KIROIA_AGENTS_DIR: env.agentsDir,
          KIRO_STUB_OUT: env.stubOut,
          AGENT_NAME: "lena",
          AGENT_IDENTITY_FILE: locked,
        } as NodeJS.ProcessEnv,
        encoding: "utf8",
      });
      expect(denied.status).not.toBe(0);
      expect(existsSync(env.stubOut)).toBe(false);
      expect(existsSync(agentFile(env))).toBe(false);
      chmodSync(locked, 0o600);
    }

    const empty = join(env.root, "empty.md");
    writeFileSync(empty, "");
    const blank = launchKiro(env, [], { AGENT_IDENTITY_FILE: empty });
    expect(blank.result.status).not.toBe(0);
    expect(blank.argv).toBeUndefined();
    expect(existsSync(agentFile(env))).toBe(false);
  });

  test("a second launch rewrites the agent file with the latest identity and leaves no partial file", () => {
    const env = setup({ identityText: "# first identity\n" });
    expect(launchKiro(env).result.status).toBe(0);
    expect(readAgentFile(env).prompt).toBe(`file://${env.identity}`);

    // A different identity path: the second launch must follow it, not keep the first.
    writeFileSync(env.identity, "# second identity\n");
    const second = join(env.home, ".agent-runtime", "lena", "IDENTITY_V2.md");
    writeFileSync(second, "# second identity\n");
    expect(launchKiro(env, [], { AGENT_IDENTITY_FILE: second }).result.status).toBe(0);
    expect(readAgentFile(env).prompt).toBe(`file://${second}`);
    expect(readFileSync(second, "utf8")).toBe("# second identity\n");

    // A per-agent file per agent, and no temp file survives a successful write.
    const other = join(env.agentsDir, "pia.json");
    mkdirSync(dirname(other), { recursive: true });
    writeFileSync(other, "{}");
    const entries = readdirSync(env.agentsDir).sort();
    expect(entries).toEqual(["lena.json", "pia.json"]);
    expect(entries.some((entry) => entry.includes(".tmp"))).toBe(false);
  });

  test("the identity content is written as a file:// prompt and the file is replaced atomically", () => {
    const text = readFileSync(KIROIA, "utf8");
    // Atomic: a temp file in the same directory, then a rename over the target.
    expect(text).toContain("mktemp");
    expect(text).toContain("mv ");
    expect(text).toContain("file://");
    expect(text).toContain('"prompt"');
    expect(text).toContain(".kiro/agents");
    expect(text).toContain("kiro-cli");
    expect(text).toContain("--agent");
    // No credential is read or printed, and nothing user-specific is baked in.
    expect(text).not.toMatch(/keychain|security\s+find-generic-password|API_KEY|TOKEN=/);
    expect(text).not.toMatch(/\/Users\/|\/home\//);
  });

  test("a relative identity path becomes an absolute file:// URI, not a cwd-dependent one", () => {
    const env = setup();
    const relative = join(env.root, "bin", "rel.md");
    writeFileSync(relative, "# relative identity\n");
    const root = realpathSync(env.root);
    const { result, argv } = spawnSyncWithCwd(env, ["-p", "hi"], {
      AGENT_IDENTITY_FILE: relative.slice(env.root.length + 1),
    }, root);
    expect(result.status).toBe(0);
    expect(argv).toEqual(["--agent", "lena", "-p", "hi"]);
    // Absolute and cwd-independent: the URI names the file, not the directory kiro starts in.
    expect(readAgentFile(env).prompt).toBe(`file://${join(root, "bin", "rel.md")}`);
  });
});

describe("loader end to end for kiro (fresh cache, no network)", () => {
  function loaderEnv(env: KiroEnv) {
    const launchDir = join(env.root, "launch");
    mkdirSync(join(launchDir, "kiro"), { recursive: true });
    const copied = join(launchDir, "kiro", "kiroia");
    writeFileSync(copied, readFileSync(KIROIA));
    chmodSync(copied, 0o755);

    const colony = join(env.home, ".anima", "data", "colony.json");
    mkdirSync(dirname(colony), { recursive: true });
    writeFileSync(colony, JSON.stringify({ agents: [{ name: "lena" }] }));

    // Fresh cache: the loader must not need the runtime to start kiro.
    const when = Date.now() / 1000;
    utimesSync(env.identity, when, when);

    return {
      ...process.env,
      HOME: env.home,
      AGENT_LOADER_MESH: "0",
      AGENT_LOADER_LAUNCH_DIR: launchDir,
      // Unroutable on purpose: a fetch here would fail the run.
      IDENTITY_RUNTIME_URL: "http://127.0.0.1:1",
      PATH: `${env.root}/bin:/usr/bin:/bin`,
      KIROIA_BIN: env.stub,
      KIROIA_AGENTS_DIR: env.agentsDir,
      KIRO_STUB_OUT: env.stubOut,
    } as NodeJS.ProcessEnv;
  }

  test("launch <agent> kiro prepares the identity, starts kiro with the agent, and returns its exit code", async () => {
    const env = setup();
    const proc = Bun.spawn([process.execPath, LOADER_TS, "launch", "lena", "kiro", "-p", "hi there"], {
      env: loaderEnv(env),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(stdout).toBe("");
    expect(readFileSync(env.stubOut, "utf8").split("\0").slice(0, -1)).toEqual(["--agent", "lena", "-p", "hi there"]);
    expect(readAgentFile(env).prompt).toBe(`file://${env.identity}`);
  });

  test("a non-zero kiro exit is the exit code of the loader command", async () => {
    const env = setup();
    const proc = Bun.spawn([process.execPath, LOADER_TS, "launch", "lena", "kiro"], {
      env: { ...loaderEnv(env), KIRO_STUB_EXIT: "42" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(42);
  });
});

describe("kiroia.cmd (Windows launcher, static checks on any platform)", () => {
  test("exists where the loader looks for kiro on Windows and uses CRLF", () => {
    expect(existsSync(KIROIA_CMD)).toBe(true);
    const text = readFileSync(KIROIA_CMD, "utf8");
    expect(text.includes("\r\n")).toBe(true);
    expect(/[^\r]\n/.test(text)).toBe(false);
  });

  test("validates the identity, writes the agent file atomically and passes arguments through", () => {
    const text = readFileSync(KIROIA_CMD, "utf8");
    expect(text).toContain("AGENT_NAME");
    expect(text).toContain("AGENT_IDENTITY_FILE");
    expect(text).toContain(".kiro");
    expect(text).toContain("agents");
    expect(text).toContain("file://");
    expect(text).toContain("--agent");
    expect(text).toContain("kiro-cli");
    expect(text).toContain("%*");
    expect(text).toContain("exit /b %ERRORLEVEL%");
    expect((text.match(/exit \/b 1/g) ?? []).length).toBeGreaterThanOrEqual(4);
    // The write goes through a temp file that is moved over the target.
    expect(text).toMatch(/move \/y/i);
  });

  test("reads and prints no credential and names no user path or endpoint", () => {
    const text = readFileSync(KIROIA_CMD, "utf8");
    expect(text).not.toMatch(/(sk-|ghp_|github_pat_|xpl_|tp-|cb_)[A-Za-z0-9]/);
    expect(text).not.toMatch(/https?:\/\//);
    expect(text).not.toMatch(/[A-Za-z]:\\Users\\/i);
    expect(text).not.toMatch(/keychain|security\s+find-generic-password/i);
  });
});

// cmd.exe only exists on Windows, so the runtime cases run there and are skipped elsewhere.
describe.skipIf(process.platform !== "win32")("kiroia.cmd (runs on Windows with a stub harness)", () => {
  function runWindows(env: KiroEnv, options: { args?: string[]; extra?: Record<string, string | undefined> } = {}) {
    const stub = join(env.root, "bin", "stub-kiro.cmd");
    writeFileSync(
      stub,
      `@echo off\r\ntype nul > "%KIRO_STUB_OUT%"\r\n:loop\r\nif "%~1"=="" goto :done\r\necho ARG:[%~1]>> "%KIRO_STUB_OUT%"\r\nshift\r\ngoto :loop\r\n:done\r\nexit /b 7\r\n`,
    );
    const base: Record<string, string | undefined> = {
      ...process.env,
      USERPROFILE: env.home,
      KIROIA_BIN: stub,
      KIROIA_AGENTS_DIR: env.agentsDir,
      KIRO_STUB_OUT: env.stubOut,
      AGENT_NAME: "lena",
      AGENT_IDENTITY_FILE: env.identity,
    };
    for (const [key, value] of Object.entries(options.extra ?? {})) {
      if (value === undefined) delete base[key];
      else base[key] = value;
    }
    const result = spawnSync("cmd.exe", ["/d", "/c", KIROIA_CMD, ...(options.args ?? [])], {
      env: base as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
    const seen = existsSync(env.stubOut) ? readFileSync(env.stubOut, "utf8").trim().split(/\r?\n/) : undefined;
    return { result, seen };
  }

  test("writes the agent file, starts kiro with --agent <name>, and passes the exit code through", () => {
    const env = setup();
    const { result, seen } = runWindows(env, { args: ["-p", "hi there"] });
    expect(result.status).toBe(7);
    expect(seen).toEqual(["--agent", "lena", "-p", "hi there"]);
    expect(readAgentFile(env).prompt).toContain("file://");
  });

  test("fails closed and starts nothing when the name or identity is missing or empty", () => {
    for (const extra of [
      { AGENT_NAME: undefined },
      { AGENT_IDENTITY_FILE: undefined },
      { AGENT_IDENTITY_FILE: join(temp(), "nope.md") },
    ]) {
      const env = setup();
      const { result, seen } = runWindows(env, { extra });
      expect(result.status).toBe(1);
      expect(seen).toBeUndefined();
      expect(existsSync(agentFile(env))).toBe(false);
    }
  });
});
