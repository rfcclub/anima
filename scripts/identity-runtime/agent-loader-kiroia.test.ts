import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, statSync, symlinkSync } from "node:fs";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LAUNCHERS, SURFACES } from "./agent-loader.ts";
import {
  KiroiaError,
  buildAgentFile,
  buildKiroArgs,
  isWindowsBatch,
  kiroAgentName,
  runKiroia,
  windowsBatchCommandLine,
} from "./kiroia.ts";

const KIROIA_TS = join(import.meta.dir, "kiroia.ts");
const KIROIA_SH = join(import.meta.dir, "launchers", "kiro", "kiroia");
const KIROIA_CMD = join(import.meta.dir, "launchers", "win32", "kiro", "kiroia.cmd");

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "kiroia-"));
  tempDirs.push(dir);
  return dir;
}

function setup(identityText = "# Identity of lena\nLine two with \"quotes\" and a \\ backslash.\n") {
  const dir = temp();
  const identity = join(dir, "CORE_IDENTITY.md");
  writeFileSync(identity, identityText, "utf8");
  const agentsDir = join(dir, "agents");
  const env = { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity, KIROIA_BIN: "kiro-stub", KIROIA_AGENTS_DIR: agentsDir };
  return { dir, identity, agentsDir, env };
}

describe("loader tables", () => {
  test("kiro is a supported harness on both platforms", () => {
    expect(SURFACES.kiro!.clientId).toBe("kiro");
    expect(SURFACES.kiro!.surfaceId("lena")).toBe("kiro-lena");
    expect(LAUNCHERS.posix.kiro).toBeDefined();
    expect(LAUNCHERS.win32.kiro).toBeDefined();
  });
});

describe("agent file and arguments", () => {
  test("the agent file carries the identity verbatim as JSON, with a tools list", () => {
    const identity = "# Identity\nA \"quoted\" line, a \\ backslash, and unicode: \u00e9\u1ea1.\n";
    const parsed = JSON.parse(buildAgentFile("lena", identity));
    expect(parsed.name).toBe("anima-lena");
    expect(parsed.prompt).toBe(identity);
    expect(parsed.tools).toEqual(["*"]);
  });

  test("sessions get --agent, subcommands pass through, flags and empty args are kept", () => {
    expect(buildKiroArgs("lena", [])).toEqual(["--agent", "anima-lena"]);
    expect(buildKiroArgs("lena", ["--resume", "a b", ""])).toEqual(["--agent", "anima-lena", "--resume", "a b", ""]);
    expect(buildKiroArgs("lena", ["settings", "list"])).toEqual(["settings", "list"]);
    // A bare positional (an initial prompt) must not drop the identity.
    expect(buildKiroArgs("lena", ["fix the build"])).toEqual(["--agent", "anima-lena", "fix the build"]);
    expect(buildKiroArgs("lena", ["unknownword"])).toEqual(["--agent", "anima-lena", "unknownword"]);
    expect(kiroAgentName("lena")).toBe("anima-lena");
  });
});

describe("Windows batch launch", () => {
  test("only .cmd and .bat on win32 go through cmd.exe", () => {
    expect(isWindowsBatch("C:\\x\\kiro.cmd", "win32")).toBe(true);
    expect(isWindowsBatch("C:\\x\\kiro.BAT", "win32")).toBe(true);
    expect(isWindowsBatch("C:\\x\\kiro-cli.exe", "win32")).toBe(false);
    expect(isWindowsBatch("/x/kiro.cmd", "linux")).toBe(false);
  });

  test("the command line quotes every part and doubles embedded quotes", () => {
    expect(windowsBatchCommandLine("C:\\p q\\k.cmd", ["--agent", "anima-lena", "a b", 'say "hi"', ""])).toBe(
      '"' + '"C:\\p q\\k.cmd" "--agent" "anima-lena" "a b" "say ""hi""" ""' + '"',
    );
  });
});

describe("runKiroia", () => {
  test("WHEN the identity is present THEN the agent file is written, Kiro starts with that agent and its exit code is returned", async () => {
    const { agentsDir, env } = setup();
    let seen: { command: string; args: string[] } | undefined;
    const code = await runKiroia({
      env,
      args: ["--resume"],
      spawn: async (command, args) => {
        seen = { command, args };
        return 7;
      },
    });
    expect(code).toBe(7);
    expect(seen).toEqual({ command: "kiro-stub", args: ["--agent", "anima-lena", "--resume"] });
    const file = JSON.parse(readFileSync(join(agentsDir, "anima-lena.json"), "utf8"));
    expect(file.prompt).toContain("Line two");
  });

  test("WHEN launched twice THEN the file reflects the latest identity and no temp file is left", async () => {
    const { identity, agentsDir, env } = setup();
    await runKiroia({ env, args: [], spawn: async () => 0 });
    writeFileSync(identity, "# Newer identity\n", "utf8");
    await runKiroia({ env, args: [], spawn: async () => 0 });
    expect(JSON.parse(readFileSync(join(agentsDir, "anima-lena.json"), "utf8")).prompt).toBe("# Newer identity\n");
    expect(readdirSync(agentsDir)).toEqual(["anima-lena.json"]);
  });

  test("WHEN AGENT_NAME or the identity is missing, unsafe, unreadable or empty THEN it fails closed and Kiro is not started", async () => {
    const started: string[] = [];
    const spawn = async (command: string) => {
      started.push(command);
      return 0;
    };
    const { dir, env, agentsDir } = setup();
    const empty = join(dir, "empty.md");
    writeFileSync(empty, "  \n", "utf8");
    const cases: Array<Record<string, string | undefined>> = [
      { ...env, AGENT_NAME: undefined },
      { ...env, AGENT_NAME: "../evil" },
      { ...env, AGENT_NAME: "Up Per" },
      { ...env, AGENT_IDENTITY_FILE: undefined },
      { ...env, AGENT_IDENTITY_FILE: join(dir, "nope.md") },
      { ...env, AGENT_IDENTITY_FILE: empty },
    ];
    for (const caseEnv of cases) {
      await expect(runKiroia({ env: caseEnv, args: [], spawn })).rejects.toBeInstanceOf(KiroiaError);
    }
    expect(started).toEqual([]);
    expect(existsSync(join(agentsDir, "anima-lena.json"))).toBe(false);
  });

  test("WHEN kiro-cli is not on PATH and KIROIA_BIN is unset THEN it fails closed naming both", async () => {
    const { env } = setup();
    const noBin = { ...env, KIROIA_BIN: undefined };
    await expect(runKiroia({ env: noBin, args: [], which: () => null, spawn: async () => 0 })).rejects.toThrow(/KIROIA_BIN/);
  });

  test("WHEN KIROIA_BIN is unset THEN kiro-cli is resolved from PATH", async () => {
    const { env } = setup();
    let command = "";
    await runKiroia({
      env: { ...env, KIROIA_BIN: undefined },
      args: [],
      which: () => "/resolved/kiro-cli",
      spawn: async (c) => {
        command = c;
        return 0;
      },
    });
    expect(command).toBe("/resolved/kiro-cli");
  });
});

describe("static checks (any platform)", () => {
  const shim = readFileSync(KIROIA_CMD, "utf8");
  const source = readFileSync(KIROIA_TS, "utf8");

  test("the Windows shim uses CRLF and delegates to kiroia.ts through bun", () => {
    expect(shim).toContain("\r\n");
    expect(/[^\r]\n/.test(shim)).toBe(false);
    expect(shim).toContain('bun "%~dp0..\\..\\..\\kiroia.ts" %*');
    expect(shim).toContain("exit /b %ERRORLEVEL%");
  });

  test("no key, token, endpoint or absolute user path", () => {
    for (const text of [shim, source]) {
      expect(text).not.toMatch(/(sk-|ghp_|github_pat_|xpl_|tp-|cb_)[A-Za-z0-9]/);
      expect(text).not.toMatch(/https?:\/\//);
      expect(text).not.toMatch(/[A-Za-z]:\\Users\\/i);
      expect(text).not.toMatch(/\/Users\/|\/home\//);
    }
  });
});

// The shim needs cmd.exe, so the end-to-end cases run only on Windows.
describe.skipIf(process.platform !== "win32")("kiroia.cmd (runs on Windows with a stub binary)", () => {
  test("WHEN started through the shim THEN the stub receives --agent and the arguments and its exit code passes through", () => {
    const { dir, env, agentsDir } = setup();
    const out = join(dir, "stub-out.txt");
    const stub = join(dir, "stub-kiro.cmd");
    writeFileSync(
      stub,
      ["@echo off", 'set "OUT=%STUB_OUT%"', 'echo %* > "%OUT%"', "exit /b 7", ""].join("\r\n"),
    );
    const result = spawnSync("cmd.exe", ["/d", "/c", KIROIA_CMD, "--resume"], {
      env: { ...process.env, ...env, KIROIA_BIN: stub, STUB_OUT: out } as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
    expect(result.status).toBe(7);
    const seen = readFileSync(out, "utf8").replace(/"/g, "");
    expect(seen).toContain("--agent anima-lena");
    expect(seen).toContain("--resume");
    expect(JSON.parse(readFileSync(join(agentsDir, "anima-lena.json"), "utf8")).prompt).toContain("Line two");
  });

  test("WHEN AGENT_NAME is unset THEN the shim exits 1 and the stub does not run", () => {
    const { dir, env } = setup();
    const out = join(dir, "stub-out.txt");
    const stub = join(dir, "stub-kiro.cmd");
    writeFileSync(stub, ["@echo off", 'echo ran > "%STUB_OUT%"', "exit /b 7", ""].join("\r\n"));
    const result = spawnSync("cmd.exe", ["/d", "/c", KIROIA_CMD], {
      env: { ...process.env, ...env, AGENT_NAME: "", KIROIA_BIN: stub, STUB_OUT: out } as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(existsSync(out)).toBe(false);
  });

  test("WHEN given an empty-string argument and a spaced argument THEN the stub receives exact argv through %*", () => {
    const { dir, env } = setup();
    const out = join(dir, "stub-argv.json");
    const stubScript = join(dir, "stub-argv.ts");
    const stub = join(dir, "stub-kiro.cmd");
    writeFileSync(
      stubScript,
      [
        'import { writeFileSync } from "node:fs";',
        'writeFileSync(process.env.STUB_OUT!, JSON.stringify(Bun.argv.slice(2)), "utf8");',
        "process.exit(7);",
        "",
      ].join("\n"),
    );
    writeFileSync(
      stub,
      ["@echo off", 'bun "%~dp0stub-argv.ts" %*', "exit /b %ERRORLEVEL%", ""].join("\r\n"),
    );
    const result = spawnSync("cmd.exe", ["/d", "/s", "/c", windowsBatchCommandLine(KIROIA_CMD, ["", "a b"])], {
      env: { ...process.env, ...env, KIROIA_BIN: stub, STUB_OUT: out } as NodeJS.ProcessEnv,
      encoding: "utf8",
      windowsVerbatimArguments: true,
    });
    expect(result.status).toBe(7);
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(["--agent", "anima-lena", "", "a b"]);
  });
});

describe.skipIf(process.platform === "win32")("kiroia (main-host wrapper)", () => {
  test("the wrapper exists and is executable", () => {
    expect(readFileSync(KIROIA_SH, "utf8").startsWith("#!/bin/sh")).toBe(true);
    expect(statSync(KIROIA_SH).mode & 0o111).not.toBe(0);
  });

  test("WHEN started directly or through a symlink THEN the stub gets --agent and its exit code passes through", () => {
    const { dir, env, agentsDir } = setup();
    const stub = join(dir, "stub-kiro");
    const out = join(dir, "stub-out.txt");
    writeFileSync(stub, '#!/bin/sh\nprintf "%s\\n" "$@" > "$STUB_OUT"\nexit 7\n');
    chmodSync(stub, 0o755);
    const link = join(dir, "kiroia-link");
    symlinkSync(KIROIA_SH, link);
    for (const launcher of [KIROIA_SH, link]) {
      const result = spawnSync(launcher, ["--resume"], {
        env: { ...process.env, ...env, KIROIA_BIN: stub, STUB_OUT: out } as NodeJS.ProcessEnv,
        encoding: "utf8",
      });
      expect(result.status).toBe(7);
      expect(readFileSync(out, "utf8").split("\n").filter(Boolean)).toEqual(["--agent", "anima-lena", "--resume"]);
      expect(JSON.parse(readFileSync(join(agentsDir, "anima-lena.json"), "utf8")).prompt).toContain("Line two");
    }
  });

  test("WHEN AGENT_NAME is unset THEN it exits 1 and the stub does not run", () => {
    const { dir, env } = setup();
    const stub = join(dir, "stub-kiro");
    const out = join(dir, "ran.txt");
    writeFileSync(stub, '#!/bin/sh\necho ran > "$STUB_OUT"\n');
    chmodSync(stub, 0o755);
    const result = spawnSync(KIROIA_SH, [], {
      env: { ...process.env, ...env, AGENT_NAME: "", KIROIA_BIN: stub, STUB_OUT: out } as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(existsSync(out)).toBe(false);
  });
});
