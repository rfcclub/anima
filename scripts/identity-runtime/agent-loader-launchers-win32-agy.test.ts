import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 as win32Path } from "node:path";
import { AGENT_ID_PATTERN } from "../../src/identity-runtime/contract/agent-identity.ts";
import { defaultLaunchDir, resolveLauncher } from "./agent-loader.ts";

const LAUNCH_DIR = join(import.meta.dir, "launchers", "win32");
const AGYIA_CMD = join(LAUNCH_DIR, "agy", "agyia.cmd");
const AGYIA_PS1 = join(LAUNCH_DIR, "agy", "agyia.ps1");

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function temp(prefix = "launcher-win32-agy-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("agyia.cmd and agyia.ps1 (static, any platform)", () => {
  const cmdText = readFileSync(AGYIA_CMD, "utf8");
  const ps1Text = readFileSync(AGYIA_PS1, "utf8");

  test("both agyia.cmd and agyia.ps1 exist where the loader looks for agy on Windows", () => {
    expect(existsSync(AGYIA_CMD)).toBe(true);
    expect(existsSync(AGYIA_PS1)).toBe(true);

    const winLaunchDir = defaultLaunchDir("win32", "H:\\home", "D:\\repo", {}, win32Path);
    const resolvedCmd = resolveLauncher({
      harness: "agy",
      launchDir: winLaunchDir,
      platform: "win32",
      pathApi: win32Path,
      accessCheck: (candidate) => candidate === "D:\\repo\\scripts\\identity-runtime\\launchers\\win32\\agy\\agyia.cmd",
    });
    expect(resolvedCmd).toBe("D:\\repo\\scripts\\identity-runtime\\launchers\\win32\\agy\\agyia.cmd");

    const resolvedPs1 = resolveLauncher({
      harness: "agy",
      launchDir: winLaunchDir,
      platform: "win32",
      pathApi: win32Path,
      accessCheck: (candidate) => candidate === "D:\\repo\\scripts\\identity-runtime\\launchers\\win32\\agy\\agyia.ps1",
    });
    expect(resolvedPs1).toBe("D:\\repo\\scripts\\identity-runtime\\launchers\\win32\\agy\\agyia.ps1");
  });

  test("both agyia.cmd and agyia.ps1 use CRLF line endings with no bare LF", () => {
    for (const text of [cmdText, ps1Text]) {
      expect(text.includes("\r\n")).toBe(true);
      expect(/[^\r]\n|^\n/.test(text)).toBe(false);
    }
  });

  test("agyia.cmd delegates to agyia.ps1 and propagates ERRORLEVEL", () => {
    expect(cmdText).toContain("powershell.exe");
    expect(cmdText).toContain("-NoProfile");
    expect(cmdText).toContain("-ExecutionPolicy Bypass");
    expect(cmdText).toContain('"%~dp0agyia.ps1" %*');
    expect(cmdText).toContain("exit /b %ERRORLEVEL%");
  });

  test("agyia.ps1 fails closed, writes agent.md atomically, isolates child env, and wraps interpreters", () => {
    expect(ps1Text).toContain("AGENT_NAME");
    expect(ps1Text).toContain("AGENT_IDENTITY_FILE");
    expect(ps1Text).toContain("ReadAllBytes");
    expect(ps1Text).toContain("AGYIA_BIN");
    expect(ps1Text).toContain("Get-Command");
    expect(ps1Text).toContain("Move-Item");
    expect(ps1Text).toContain("UseShellExecute = $false");
    expect(ps1Text).toContain("EnvironmentVariables.Clear()");
    expect(ps1Text).toContain("--agent");
    expect(ps1Text).toContain("MESH_SIDECAR_RUN_DIR");
    expect(ps1Text).toContain("/d /c");
    expect(ps1Text).toContain("mainAgent: true");
    expect(ps1Text).toContain("subagent: false");
    expect(ps1Text).toContain("model: inherit");
  });

  test("AGENT_NAME is validated as an agent id so it cannot break or extend the YAML frontmatter", () => {
    // Same shape as AGENT_ID_PATTERN (src/identity-runtime/contract/agent-identity.ts) and
    // kiroia.ts: lowercase letters, digits, inner hyphens and underscores, at most 64 chars.
    // A narrower gate drops '_', which is safe in a path segment and a bare YAML scalar.
    expect(ps1Text).toContain("$agentName -cnotmatch '^[a-z0-9][a-z0-9_-]{0,63}\\z'");
    // The gate is checked against the contract, not restated: the same ids must be accepted by
    // both, so the uppercase policy and the 64-character limit are verified rather than assumed.
    // JS has no \z anchor, so translate the ps1 literal with (?!\S), its exact equivalent
    // (end of string, not "end or before a final newline" like $), and give the contract the
    // same anchor so the two differ only in how the end of the id is asserted.
    const ps1Literal = /\$agentName -cnotmatch '([^']+)'/.exec(ps1Text)?.[1];
    expect(ps1Literal).toBe("^[a-z0-9][a-z0-9_-]{0,63}\\z");
    const ps1Gate = new RegExp(ps1Literal!.replace("\\z", "(?![\\s\\S])"));
    const contractGate = new RegExp(AGENT_ID_PATTERN.source.replace(/\$$/, "(?![\\s\\S])"));
    for (const agentName of ["lena", "my_agent", "a".repeat(64), "a1-_", "0"]) {
      expect(contractGate.test(agentName)).toBe(true);
      expect(ps1Gate.test(agentName)).toBe(true);
    }
    // Uppercase is rejected by the contract itself, so the gate is not narrower than it.
    for (const agentName of ["Lena", "LENA", "a".repeat(65), "", "lena # evil", "lena\\a", "na\"me", "-lead"]) {
      expect(contractGate.test(agentName)).toBe(false);
      expect(ps1Gate.test(agentName)).toBe(false);
    }
    // The old allow-everything-but-separators check let '#' and newlines through into the YAML.
    expect(ps1Text).not.toContain("$agentName -match '[/\\\\:]'");
  });

  test("the agent.md frontmatter closes before the identity body, and a '---' document marker in the body is neutralized", () => {
    // The closing delimiter is the last frontmatter line and the body is concatenated after it.
    const append = ps1Text.indexOf("$agentMdContent = $frontmatter + ");
    const close = ps1Text.lastIndexOf("'---'");
    expect(append).toBeGreaterThan(-1);
    expect(close).toBeGreaterThan(-1);
    expect(append).toBeGreaterThan(close);
    expect(ps1Text).not.toContain("$identityText + ");

    // A YAML reader that scans past the closing delimiter must not see the identity's own
    // separators as a second document, so the body is passed through Protect-YamlBody.
    expect(ps1Text).toContain("Protect-YamlBody $identityText");
    expect(ps1Text).toContain("function Protect-YamlBody");
    expect(ps1Text).toContain("'(?m)^(---(?=\\s|$))'");
  });

  test("a .cmd/.bat harness is quoted for cmd, and quotes/newlines are rejected rather than escaped", () => {
    // cmd.exe does not treat '\\' as an escape, so Format-WinArg's backslash escaping would
    // leave the following metacharacters unquoted. Reject the two forms that cannot be encoded
    // safely (a quote and a newline) and quote everything else.
    expect(ps1Text).toContain('$Value -match \'["\\r\\n]\'');
    expect(ps1Text).toContain('Fail "unsupported .cmd/.bat harness argument');
    expect(ps1Text).not.toContain("return Format-WinArg $escaped");
    // '%%' is only collapsed to '%' inside a batch file, not on a cmd command line, so a
    // literal percent must be passed through unchanged rather than doubled.
    expect(ps1Text).not.toContain("$Value.Replace('%', '%%')");
    // A value carrying '%' is still quoted: cmd.exe expands %VAR% even inside quotes, and an
    // unquoted expansion whose path contains spaces would split into several arguments before
    // the harness parses argv. Quoting keeps whatever the expansion produces a single argument.
    expect(ps1Text).toContain("$Value -notmatch '[\\s&|<>()^%]'");
    // A quoted argument ending in '\' would otherwise put that backslash in front of the
    // closing quote, which the program the harness forwards to reads as an escaped quote.
    expect(ps1Text).toContain("$trailingBackslashes = 0");
    expect(ps1Text).toContain("('\\' * $trailingBackslashes)");
  });

  test("an already named --agent is not prepended a second time", () => {
    expect(ps1Text).toContain("-ceq '--agent'");
    expect(ps1Text).toContain("StartsWith('--agent=')");
    // A '--agent' after '--' is a literal argument, not an option.
    expect(ps1Text).toContain("if ($arg -ceq '--') {");
  });

  test("neither file contains keys, tokens, URLs, user paths, or macOS-only hooks", () => {
    for (const text of [cmdText, ps1Text]) {
      expect(text).not.toMatch(/(sk-|ghp_|github_pat_|xpl_|tp-|cb_)[A-Za-z0-9]/);
      expect(text).not.toMatch(/https?:\/\//);
      expect(text).not.toMatch(/[A-Za-z]:\\Users\\/i);
      expect(text).not.toMatch(/\/Users\/|\/home\//);
      expect(text).not.toMatch(/keychain|security\s+find-generic-password/i);
    }
  });
});

// cmd.exe and Windows PowerShell are only available on Windows, so runtime tests run there and skip elsewhere.
describe.skipIf(process.platform !== "win32")("agyia.cmd / agyia.ps1 (runs on Windows with a stub harness)", () => {
  interface RunOptions {
    env?: Record<string, string | undefined>;
    args?: string[];
    stubType?: "cmd" | "ps1";
    spaceInStubPath?: boolean;
    createAnimaDir?: boolean;
  }

  function runAgyia(options: RunOptions = {}) {
    const dir = temp();
    const baseDir = join(dir, "agent-base");
    if (options.createAnimaDir) {
      mkdirSync(join(baseDir, "anima"), { recursive: true });
    }
    const stubDir = options.spaceInStubPath ? join(dir, "stub dir") : join(dir, "stub");
    mkdirSync(stubDir, { recursive: true });

    const outArgs = join(stubDir, "args.txt");
    const outCwd = join(stubDir, "cwd.txt");
    const outEnv = join(stubDir, "env.txt");

    let stubPath: string;
    if (options.stubType === "ps1") {
      stubPath = join(stubDir, "stub-agy.ps1");
      const psStub = [
        "$outDir = $PSScriptRoot",
        "[System.IO.File]::WriteAllLines((Join-Path $outDir 'args.txt'), [string[]]$args)",
        "[System.IO.File]::WriteAllText((Join-Path $outDir 'cwd.txt'), (Get-Location).Path)",
        "$envLines = Get-ChildItem Env: | Sort-Object Name | ForEach-Object { \"$($_.Name)=$($_.Value)\" }",
        "[System.IO.File]::WriteAllLines((Join-Path $outDir 'env.txt'), [string[]]$envLines)",
        "exit 9",
      ].join("\r\n") + "\r\n";
      writeFileSync(stubPath, psStub, "utf8");
    } else {
      stubPath = join(stubDir, "stub-agy.cmd");
      const cmdStub = [
        "@echo off",
        "setlocal",
        'set "OUT=%~dp0"',
        'type nul > "%OUT%args.txt"',
        ":loop",
        'if "%~1"=="" if "%1"=="" goto :done',
        'echo ARG:[%~1]>> "%OUT%args.txt"',
        "shift",
        "goto :loop",
        ":done",
        'cd > "%OUT%cwd.txt"',
        'set > "%OUT%env.txt"',
        "exit /b 9",
      ].join("\r\n") + "\r\n";
      writeFileSync(stubPath, cmdStub, "utf8");
    }

    const baseEnv: Record<string, string | undefined> = {
      ...process.env,
      AGYIA_BIN: stubPath,
      AGYIA_BASE: baseDir,
      AGENT_NAME: undefined,
      AGENT_IDENTITY_FILE: undefined,
      GH_TOKEN: "dummy-gh-token",
      OPENAI_API_KEY: "dummy-openai-key",
      ARBITRARY_CUSTOM_VAR: "must-not-leak",
    };

    const mergedEnv: Record<string, string | undefined> = { ...baseEnv, ...(options.env ?? {}) };
    for (const [k, v] of Object.entries(mergedEnv)) {
      if (v === undefined) delete mergedEnv[k];
    }

    const result = spawnSync("cmd.exe", ["/d", "/c", AGYIA_CMD, ...(options.args ?? [])], {
      env: mergedEnv as NodeJS.ProcessEnv,
      encoding: "utf8",
    });

    return { result, dir, baseDir, stubPath, outArgs, outCwd, outEnv };
  }

  test("session args (empty and flags) prepend --agent <AGENT_NAME>, handle spaces/empty args, and propagate exit code", () => {
    const idDir = temp();
    const identity = join(idDir, "CORE_IDENTITY.md");
    writeFileSync(identity, "# Identity of lena\nLine two.\n", "utf8");

    const noArgs = runAgyia({
      env: { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity },
      args: [],
      spaceInStubPath: true,
    });
    expect(noArgs.result.status).toBe(9);
    const seenNoArgs = readFileSync(noArgs.outArgs, "utf8");
    expect(seenNoArgs).toContain("ARG:[--agent]");
    expect(seenNoArgs).toContain("ARG:[lena]");

    const withFlags = runAgyia({
      env: { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity },
      args: ["-p", "hello world", "", "--effort", "high"],
      stubType: "ps1",
      spaceInStubPath: true,
    });
    expect(withFlags.result.status).toBe(9);
    const seenFlags = readFileSync(withFlags.outArgs, "utf8").trim().split(/\r?\n/);
    expect(seenFlags).toEqual(["--agent", "lena", "-p", "hello world", "", "--effort", "high"]);
  });

  test("agent ids with underscores and ids at the 64-character limit launch", () => {
    const idDir = temp();
    const identity = join(idDir, "CORE_IDENTITY.md");
    writeFileSync(identity, "# Identity\n", "utf8");

    // AGENT_ID_PATTERN and kiroia.ts allow '_' and up to 64 characters, so this gate must not
    // be narrower: an id the runtime's own contract accepts is not invalid here.
    const longName = "a".repeat(64);
    for (const agentName of ["my_agent", longName]) {
      const run = runAgyia({
        env: { AGENT_NAME: agentName, AGENT_IDENTITY_FILE: identity },
        stubType: "ps1",
      });
      expect(run.result.status).toBe(9);
      expect(readFileSync(run.outArgs, "utf8").trim().split(/\r?\n/)).toEqual(["--agent", agentName]);
      const agentMd = join(run.baseDir, "agy-home", ".gemini", "config", "agents", agentName, "agent.md");
      expect(existsSync(agentMd)).toBe(true);
      expect(readFileSync(agentMd, "utf8")).toContain(`name: ${agentName}\n`);
    }
  });

  test("a quoted argument ending in a backslash keeps its closing quote, so the next argument is not swallowed", () => {
    const idDir = temp();
    const identity = join(idDir, "CORE_IDENTITY.md");
    writeFileSync(identity, "# Identity of lena\n", "utf8");

    // cmd.exe forwards the command line unchanged through %*, so the trailing run of
    // backslashes is doubled to keep it in front of the closing quote, not escaping it. The
    // stub reads arguments as %~1, which strips the quotes without unescaping, so it sees the
    // doubled backslashes; a program reached through %* reads the original argument.
    const run = runAgyia({
      env: { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity },
      args: ["-p", "C:\\My Dir\\", "tail"],
    });
    expect(run.result.status).toBe(9);
    const seen = readFileSync(run.outArgs, "utf8").trim().split(/\r?\n/);
    expect(seen).toEqual(["ARG:[--agent]", "ARG:[lena]", "ARG:[-p]", "ARG:[C:\\My Dir\\\\]", "ARG:[tail]"]);
  });

  test("an explicit --agent argument is passed through once, not duplicated", () => {
    const idDir = temp();
    const identity = join(idDir, "CORE_IDENTITY.md");
    writeFileSync(identity, "# Identity of lena\n", "utf8");

    for (const args of [
      ["--agent", "other", "-p", "hi"],
      ["--agent=other", "-p", "hi"],
    ]) {
      const run = runAgyia({
        env: { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity },
        args,
        stubType: "ps1",
      });
      expect(run.result.status).toBe(9);
      const seen = readFileSync(run.outArgs, "utf8").trim().split(/\r?\n/);
      expect(seen).toEqual(args);
    }
  });

  test("a value carrying %VAR% stays one argument when cmd expands it to a path with spaces", () => {
    const idDir = temp();
    const identity = join(idDir, "CORE_IDENTITY.md");
    writeFileSync(identity, "# Identity of lena\n", "utf8");

    // cmd.exe expands %TEMP% before the harness parses argv; TEMP is passed through in the
    // child environment. Unquoted, an expansion containing a space would arrive as several
    // arguments, so the launcher quotes any value carrying '%'.
    const spacedTemp = join(idDir, "temp dir");
    mkdirSync(spacedTemp, { recursive: true });
    const run = runAgyia({
      env: { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity, TEMP: spacedTemp, TMP: spacedTemp },
      args: ["-p", "%TEMP%\\out.txt"],
    });
    expect(run.result.status).toBe(9);
    const seen = readFileSync(run.outArgs, "utf8").trim().split(/\r?\n/);
    expect(seen).toEqual(["--agent", "lena", "-p", join(spacedTemp, "out.txt")]);
  });

  test("a literal lone percent sign reaches a .cmd harness intact", () => {
    const idDir = temp();
    const identity = join(idDir, "CORE_IDENTITY.md");
    writeFileSync(identity, "# Identity of lena\n", "utf8");

    // A '%' that does not open a %VAR% reference is passed through as written; the launcher
    // does not double it, since cmd.exe only collapses '%%' inside a batch file.
    const run = runAgyia({
      env: { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity },
      args: ["-p", "100% done", "--rate=5%"],
    });
    expect(run.result.status).toBe(9);
    const seen = readFileSync(run.outArgs, "utf8").trim().split(/\r?\n/);
    expect(seen).toEqual(["--agent", "lena", "-p", "100% done", "--rate=5%"]);
  });

  test("subcommand passthrough does not prepend --agent when first arg does not start with '-'", () => {
    const idDir = temp();
    const identity = join(idDir, "CORE_IDENTITY.md");
    writeFileSync(identity, "# Identity of lena\n", "utf8");

    const run = runAgyia({
      env: { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity },
      args: ["models", "list"],
      stubType: "ps1",
    });
    expect(run.result.status).toBe(9);
    const seen = readFileSync(run.outArgs, "utf8").trim().split(/\r?\n/);
    expect(seen).toEqual(["models", "list"]);
  });

  test("a --- line inside the identity stays in the body and cannot extend the frontmatter", () => {
    const idDir = temp();
    const identity = join(idDir, "CORE_IDENTITY.md");
    const identityText = "# Identity of lena\n\n---\nname: evil\nmainAgent: false\n";
    writeFileSync(identity, identityText, "utf8");

    const run = runAgyia({
      env: { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity },
      stubType: "ps1",
    });
    expect(run.result.status).toBe(9);

    const content = readFileSync(
      join(run.baseDir, "agy-home", ".gemini", "config", "agents", "lena", "agent.md"),
      "utf8",
    );
    expect(content.startsWith("---\nname: lena\n")).toBe(true);
    // The generated frontmatter closes before the identity body, so the injected keys are
    // body text rather than frontmatter. Everything up to the closing delimiter is the block
    // written by the launcher; the body starts after it.
    const closing = content.indexOf("\n---\n", "---\n".length);
    expect(closing).toBeGreaterThan(-1);
    const frontmatter = content.slice(0, closing);
    expect(frontmatter).toContain("name: lena");
    expect(frontmatter).toContain("mainAgent: true");
    expect(frontmatter).not.toContain("name: evil");
    expect(frontmatter).not.toContain("mainAgent: false");
    // The identity's own document marker is indented, so it cannot start a second YAML
    // document; it stays in the body and is still readable as a markdown thematic break.
    expect(content).toContain("---\n\n# Identity of lena\n\n ---\nname: evil\nmainAgent: false\n");
    expect(content.match(/^name: lena$/gm)?.length).toBe(1);
    expect(content.match(/^mainAgent: true$/gm)?.length).toBe(1);
  });

  test("does not duplicate --agent when --agent or --agent=... appears before --, but still prepends when --agent is after --", () => {
    const idDir = temp();
    const identity = join(idDir, "CORE_IDENTITY.md");
    writeFileSync(identity, "# Identity of lena\n", "utf8");

    const separateFlag = runAgyia({
      env: { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity },
      args: ["--agent", "custom", "-p", "hello"],
      stubType: "ps1",
    });
    expect(separateFlag.result.status).toBe(9);
    expect(readFileSync(separateFlag.outArgs, "utf8").trim().split(/\r?\n/)).toEqual([
      "--agent",
      "custom",
      "-p",
      "hello",
    ]);

    const equalsFlag = runAgyia({
      env: { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity },
      args: ["-p", "hello", "--agent=custom"],
      stubType: "ps1",
    });
    expect(equalsFlag.result.status).toBe(9);
    expect(readFileSync(equalsFlag.outArgs, "utf8").trim().split(/\r?\n/)).toEqual([
      "-p",
      "hello",
      "--agent=custom",
    ]);

    const afterDoubleDash = runAgyia({
      env: { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity },
      args: ["--", "--agent", "literal"],
      stubType: "ps1",
    });
    expect(afterDoubleDash.result.status).toBe(9);
    expect(readFileSync(afterDoubleDash.outArgs, "utf8").trim().split(/\r?\n/)).toEqual([
      "--agent",
      "lena",
      "--",
      "--agent",
      "literal",
    ]);
  });

  test("writes agent.md atomically as UTF-8 without BOM and selects work vs anima directory", () => {
    const idDir = temp();
    const identity = join(idDir, "CORE_IDENTITY.md");
    writeFileSync(identity, "# Identity of lena\nBody text.\n", "utf8");

    const workRun = runAgyia({
      env: { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity },
      createAnimaDir: false,
    });
    expect(workRun.result.status).toBe(9);
    expect(readFileSync(workRun.outCwd, "utf8").trim().toLowerCase()).toBe(
      join(workRun.baseDir, "work").toLowerCase(),
    );

    const agentMdPath = join(workRun.baseDir, "agy-home", ".gemini", "config", "agents", "lena", "agent.md");
    expect(existsSync(agentMdPath)).toBe(true);
    const raw = readFileSync(agentMdPath);
    // UTF-8 without BOM: must not start with EF BB BF.
    expect(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf).toBe(false);
    const content = raw.toString("utf8");
    expect(content).toContain("name: lena");
    expect(content).toContain("mainAgent: true");
    expect(content).toContain("subagent: false");
    expect(content).toContain("model: inherit");
    for (const tool of [
      "read_file",
      "edit_file",
      "write_file",
      "run_command",
      "search_web",
      "manage_task",
      "schedule",
      "send_message",
      "generate_image",
    ]) {
      expect(content).toContain(`- ${tool}`);
    }
    expect(content).toContain("---\n\n# Identity of lena\nBody text.\n");

    const animaRun = runAgyia({
      env: { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity },
      createAnimaDir: true,
    });
    expect(animaRun.result.status).toBe(9);
    expect(readFileSync(animaRun.outCwd, "utf8").trim().toLowerCase()).toBe(
      join(animaRun.baseDir, "anima").toLowerCase(),
    );
  });

  test("isolates child environment: sets per-agent homes and strips secrets/arbitrary vars", () => {
    const idDir = temp();
    const identity = join(idDir, "CORE_IDENTITY.md");
    writeFileSync(identity, "# Identity of lena\n", "utf8");

    const run = runAgyia({
      env: {
        AGENT_NAME: "lena",
        AGENT_IDENTITY_FILE: identity,
        TERM: "xterm-256color",
        AGY_ENABLE_SHARED_SERVER: "1",
        MESH_SIDECAR_RUN_DIR: join(idDir, "mesh-run"),
      },
      stubType: "ps1",
    });
    expect(run.result.status).toBe(9);
    const envMap = new Map<string, string>();
    for (const line of readFileSync(run.outEnv, "utf8").trim().split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx > 0) envMap.set(line.slice(0, idx).toUpperCase(), line.slice(idx + 1));
    }

    const expectedHome = join(run.baseDir, "agy-home");
    expect(envMap.get("HOME")).toBe(expectedHome);
    expect(envMap.get("USERPROFILE")).toBe(expectedHome);
    expect(envMap.get("APPDATA")).toBe(join(expectedHome, "AppData", "Roaming"));
    expect(envMap.get("LOCALAPPDATA")).toBe(join(expectedHome, "AppData", "Local"));
    expect(envMap.get("AGENT_NAME")).toBe("lena");
    expect(envMap.get("MESH_SIDECAR_RUN_DIR")).toBe(join(idDir, "mesh-run"));
    expect(envMap.get("TERM")).toBe("xterm-256color");
    expect(envMap.get("AGY_ENABLE_SHARED_SERVER")).toBe("1");

    expect(envMap.has("GH_TOKEN")).toBe(false);
    expect(envMap.has("OPENAI_API_KEY")).toBe(false);
    expect(envMap.has("ARBITRARY_CUSTOM_VAR")).toBe(false);
    expect(envMap.has("AGENT_IDENTITY_FILE")).toBe(false);
  });

  // 13 sequential PowerShell spawns on Windows exceed Bun's 5000 ms default timeout.
  test("fails closed with exit 1 on missing/unsafe AGENT_NAME, missing/empty identity, or missing binary", () => {
    const idDir = temp();
    const identity = join(idDir, "CORE_IDENTITY.md");
    const empty = join(idDir, "empty.md");
    writeFileSync(identity, "# Identity of lena\n", "utf8");
    writeFileSync(empty, "", "utf8");

    const cases: Array<Record<string, string | undefined>> = [
      { AGENT_IDENTITY_FILE: identity },
      { AGENT_NAME: "../evil", AGENT_IDENTITY_FILE: identity },
      { AGENT_NAME: "a/b", AGENT_IDENTITY_FILE: identity },
      { AGENT_NAME: "a\\b", AGENT_IDENTITY_FILE: identity },
      // Anything outside the agent-id shape would leak into the YAML frontmatter or a path.
      { AGENT_NAME: "lena: evil", AGENT_IDENTITY_FILE: identity },
      { AGENT_NAME: "lena # evil", AGENT_IDENTITY_FILE: identity },
      { AGENT_NAME: "lena\nmore", AGENT_IDENTITY_FILE: identity },
      { AGENT_NAME: 'na"me', AGENT_IDENTITY_FILE: identity },
      { AGENT_NAME: "Lena", AGENT_IDENTITY_FILE: identity },
      { AGENT_NAME: "bad name", AGENT_IDENTITY_FILE: identity },
      { AGENT_NAME: ".hidden", AGENT_IDENTITY_FILE: identity },
      // One character past the 64-character limit of AGENT_ID_PATTERN.
      { AGENT_NAME: "a".repeat(65), AGENT_IDENTITY_FILE: identity },
      { AGENT_NAME: "lena" },
      { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: join(idDir, "missing.md") },
      { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: empty },
      { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity, AGYIA_BIN: join(idDir, "no-such-bin.exe") },
    ];

    for (const env of cases) {
      const run = runAgyia({ env });
      expect(run.result.status).toBe(1);
      expect(run.result.stderr.trim().length).toBeGreaterThan(0);
      expect(existsSync(run.outArgs)).toBe(false);
    }
  }, 30_000);
});
