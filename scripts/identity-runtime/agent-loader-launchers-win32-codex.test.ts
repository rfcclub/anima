import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 as win32Path } from "node:path";
import { defaultLaunchDir, resolveLauncher } from "./agent-loader.ts";

const LAUNCH_DIR = join(import.meta.dir, "launchers", "win32");
const CODEXIA_CMD = join(LAUNCH_DIR, "codex", "codexia.cmd");
const CODEXIA_PS1 = join(LAUNCH_DIR, "codex", "codexia.ps1");

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function temp(prefix = "launcher-win32-codex-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("codexia.cmd and codexia.ps1 (static, any platform)", () => {
  const cmdText = readFileSync(CODEXIA_CMD, "utf8");
  const ps1Text = readFileSync(CODEXIA_PS1, "utf8");

  test("both files exist where the loader looks for codex on Windows", () => {
    expect(existsSync(CODEXIA_CMD)).toBe(true);
    expect(existsSync(CODEXIA_PS1)).toBe(true);

    const winLaunchDir = defaultLaunchDir("win32", "H:\\home", "D:\\repo", {}, win32Path);
    expect(winLaunchDir).toBe("D:\\repo\\scripts\\identity-runtime\\launchers\\win32");

    for (const expected of ["codexia.cmd", "codexia.ps1"]) {
      const resolved = resolveLauncher({
        harness: "codex",
        launchDir: winLaunchDir,
        platform: "win32",
        pathApi: win32Path,
        accessCheck: (candidate) => candidate === `D:\\repo\\scripts\\identity-runtime\\launchers\\win32\\codex\\${expected}`,
      });
      expect(resolved).toContain(expected);
    }
  });

  test("both files use CRLF line endings with no bare LF", () => {
    for (const text of [cmdText, ps1Text]) {
      expect(text.includes("\r\n")).toBe(true);
      expect(/[^\r]\n|^\n/.test(text)).toBe(false);
    }
  });

  test("codexia.cmd delegates to codexia.ps1 and propagates ERRORLEVEL", () => {
    expect(cmdText).toContain("powershell.exe");
    expect(cmdText).toContain("-NoProfile");
    expect(cmdText).toContain("-ExecutionPolicy Bypass");
    expect(cmdText).toContain('"%~dp0codexia.ps1" %*');
    expect(cmdText).toContain("exit /b %ERRORLEVEL%");
  });

  test("codexia.ps1 fails closed and passes the identity as developer_instructions", () => {
    expect(ps1Text).toContain("AGENT_NAME");
    expect(ps1Text).toContain("^[A-Za-z0-9][A-Za-z0-9_-]*$");
    expect(ps1Text).toContain("AGENT_IDENTITY_FILE");
    expect(ps1Text).toContain("ReadAllBytes");
    expect(ps1Text).toContain("CODEXIA_BIN");
    expect(ps1Text).toContain("Get-Command");
    expect(ps1Text).toContain("developer_instructions = '''");
    // The TOML literal delimiter inside the projection cannot be embedded safely.
    expect(ps1Text).toContain(`Contains("'''")`);
    expect((ps1Text.match(/Fail "/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });

  test("a .cmd/.bat shim gets the identity out of band, never on the cmd.exe command line", () => {
    // cmd.exe ends a command at the first LF, expands %VAR%, treats ^ & | < > specially and
    // caps the line at 8191 chars, so the multi-line identity cannot ride on that line.
    expect(ps1Text).toContain("Get-CodexHome");
    expect(ps1Text).toContain("Write-CodexProfile");
    expect(ps1Text).toContain("Assert-NoProfileOverride");
    expect(ps1Text).toContain('$childArgs = @(\'-p\', $profileName)');
    // The .cmd branch is the one that writes the profile and selects it by name.
    const cmdBranch = ps1Text.slice(ps1Text.indexOf("if ($ext -eq '.cmd' -or $ext -eq '.bat') {"));
    expect(cmdBranch).toContain("Write-CodexProfile");
    expect(cmdBranch).toContain('$childArgs = @(\'-p\', $profileName)');
    // The direct .exe/.ps1 branch keeps the original -c transport.
    expect(ps1Text).toContain('$childArgs = @(\'-c\', "developer_instructions =');
  });

  test("neither file contains keys, tokens, URLs, user paths, or a hard-coded binary path", () => {
    for (const text of [cmdText, ps1Text]) {
      expect(text).not.toMatch(/(sk-|ghp_|github_pat_|xpl_|tp-|cb_)[A-Za-z0-9]/);
      expect(text).not.toMatch(/https?:\/\//);
      expect(text).not.toMatch(/[A-Za-z]:\\Users\\/i);
      expect(text).not.toMatch(/\/Users\/|\/home\//);
    }
  });
});

// cmd.exe and Windows PowerShell only exist on Windows, so the runtime cases run there and skip elsewhere.
describe.skipIf(process.platform !== "win32")("codexia.cmd (runs on Windows with a stub harness)", () => {
  /**
   * The stub is a .ps1: the identity reaches codex as a single multi-line argument, which a batch
   * stub cannot receive. Each argument is written NUL-separated, so the test sees it verbatim.
   */
  function run(env: Record<string, string | undefined>, args: string[] = []) {
    const dir = temp();
    const out = join(dir, "stub-out.txt");
    const stub = join(dir, "stub-codex.ps1");
    writeFileSync(
      stub,
      [
        "$joined = ($args | ForEach-Object { $_ }) -join [char]0",
        "[System.IO.File]::WriteAllText($env:STUB_OUT, $joined)",
        "exit 7",
      ].join("\r\n") + "\r\n",
    );
    const base: Record<string, string | undefined> = {
      ...process.env,
      CODEXIA_BIN: stub,
      STUB_OUT: out,
      AGENT_NAME: undefined,
      AGENT_IDENTITY_FILE: undefined,
    };
    const result = spawnSync("cmd.exe", ["/d", "/c", CODEXIA_CMD, ...args], {
      env: { ...base, ...env } as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
    const seen = existsSync(out) ? readFileSync(out, "utf8").split("\0") : undefined;
    return { result, seen, out };
  }

  test("WHEN the identity is present THEN the stub gets the developer context, the remaining arguments and the exit code", () => {
    const dir = temp();
    const identity = join(dir, "CORE_IDENTITY.md");
    writeFileSync(identity, "# identity of lena\nline two\n");
    const { result, seen } = run({ AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity }, [
      identity,
      "--model",
      "gpt",
      "exec",
      "hi there",
    ]);
    expect(result.status).toBe(7);
    expect(seen).toEqual([
      "-c",
      "developer_instructions = '''# identity of lena\nline two\n'''",
      "--model",
      "gpt",
      "exec",
      "hi there",
    ]);
  });

  test("WHEN AGENT_NAME or the identity is missing, empty or unsafe THEN it exits non-zero and the harness is not started", () => {
    const dir = temp();
    const identity = join(dir, "CORE_IDENTITY.md");
    const empty = join(dir, "empty.md");
    const triple = join(dir, "triple.md");
    writeFileSync(identity, "# identity\n");
    writeFileSync(empty, "");
    writeFileSync(triple, "has ''' inside\n");

    const cases: Array<{ env: Record<string, string | undefined>; args: string[] }> = [
      { env: { AGENT_IDENTITY_FILE: identity }, args: [identity] },
      { env: { AGENT_NAME: "lena" }, args: [identity] },
      { env: { AGENT_NAME: "bad name", AGENT_IDENTITY_FILE: identity }, args: [identity] },
      { env: { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: join(dir, "missing.md") }, args: [join(dir, "missing.md")] },
      { env: { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: empty }, args: [empty] },
      { env: { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: triple }, args: [triple] },
      { env: { AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity }, args: [] },
    ];

    for (const { env, args } of cases) {
      const { result, out } = run(env, args);
      expect(result.status).not.toBe(0);
      expect(result.stderr.trim().length).toBeGreaterThan(0);
      expect(existsSync(out)).toBe(false);
    }
  });

  /**
   * Runs the launcher with a real .cmd shim as CODEXIA_BIN. The shim records each argument on its
   * own line, because a batch file can only receive single-line arguments. CODEX_HOME is redirected
   * so the identity profile is written next to the stub output instead of the user's own .codex.
   */
  function runWithCmdShim(
    env: Record<string, string | undefined>,
    args: string[],
    identityText: string,
  ) {
    const dir = temp();
    const identity = join(dir, "CORE_IDENTITY.md");
    writeFileSync(identity, identityText);
    const out = join(dir, "stub-out.txt");
    const stub = join(dir, "stub-codex.cmd");
    writeFileSync(
      stub,
      [
        "@echo off",
        ":next",
        'if "%~1"=="" goto :done',
        '>>"%STUB_OUT%" echo(%~1',
        "shift",
        "goto :next",
        ":done",
        "exit /b 7",
      ].join("\r\n") + "\r\n",
    );
    const base: Record<string, string | undefined> = {
      ...process.env,
      CODEXIA_BIN: stub,
      CODEX_HOME: dir,
      STUB_OUT: out,
      AGENT_NAME: undefined,
      AGENT_IDENTITY_FILE: undefined,
    };
    const result = spawnSync("cmd.exe", ["/d", "/c", CODEXIA_CMD, identity, ...args], {
      env: { ...base, AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity, ...env } as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
    const seen = existsSync(out) ? readFileSync(out, "utf8").split(/\r?\n/).filter(Boolean) : undefined;
    const profile = join(dir, "codexia-lena.config.toml");
    const profileText = existsSync(profile) ? readFileSync(profile, "utf8") : undefined;
    return { result, seen, out, profileText };
  }

  test("a .cmd shim gets a multi-line identity with cmd metacharacters through the profile, not the command line", () => {
    const identityText = "# identity of lena\n100% & ^ | <tag> \"quoted\"\nline three\n";
    const { result, seen, profileText } = runWithCmdShim({}, ["--model", "gpt", "exec", "hi there"], identityText);
    expect(result.status).toBe(7);
    // Only the profile selector and host arguments travel through cmd.exe; the identity does not.
    expect(seen).toEqual(["-p", "codexia-lena", "--model", "gpt", "exec", "hi there"]);
    expect(profileText).toBe("developer_instructions = '''" + identityText + "'''\n");
  });

  test("a .cmd shim can carry an identity longer than cmd.exe's 8191-character line limit", () => {
    const identityText = "x".repeat(20_000) + "\nsecond line\n";
    const { result, seen, profileText } = runWithCmdShim({}, [], identityText);
    expect(result.status).toBe(7);
    expect(seen).toEqual(["-p", "codexia-lena"]);
    expect(profileText).toContain("x".repeat(20_000));
  });

  test("a host argument that selects another profile fails closed before a .cmd shim starts", () => {
    const identityText = "# identity\n";
    const { result, out } = runWithCmdShim({}, ["--profile", "other"], identityText);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("already select a profile");
    expect(existsSync(out)).toBe(false);
  });
});
