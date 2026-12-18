import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 as win32Path } from "node:path";
import { EXIT_USAGE, LoaderError, defaultLaunchDir, resolveLauncher } from "./agent-loader.ts";

const LAUNCH_DIR = join(import.meta.dir, "launchers", "win32");
const REASONIX_CMD = join(LAUNCH_DIR, "reasonix-patched.cmd");

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function temp(prefix = "launcher-win32-reasonix-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("reasonix-patched.cmd (static, any platform)", () => {
  const text = readFileSync(REASONIX_CMD, "utf8");

  test("every goto target is a label that exists, and every label is reached", () => {
    const lines = text.split(/\r?\n/);
    const labels = new Set(lines.filter((l) => /^:[A-Za-z]/.test(l)).map((l) => l.trim().slice(1).toLowerCase()));
    const targets = [...text.matchAll(/(?:goto|call) :([A-Za-z]+)/gi)].map((m) => m[1]!.toLowerCase());
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) expect(labels.has(target)).toBe(true);
    for (const label of labels) expect(targets).toContain(label);
  });

  test("the safe-name check pipes `set AGENT_NAME` straight into findstr with no redirect", () => {
    const checks = text.split(/\r?\n/).filter((l) => /^set AGENT_NAME\s*\|/i.test(l.trim()) && l.includes("[A-Za-z0-9]"));
    expect(checks).toHaveLength(1);
    // A redirect such as `2>nul` before the pipe makes `set` fail for every valid name (regression from #1042).
    expect(checks[0]!.trim()).toBe(
      'set AGENT_NAME | findstr /r /c:"^AGENT_NAME=[A-Za-z0-9][A-Za-z0-9_-]*$" >nul',
    );
    const beforePipe = checks[0]!.slice(0, checks[0]!.indexOf("|"));
    expect(beforePipe).not.toMatch(/[<>]/);
  });

  test("it exists and the loader finds it without a PATH hit", () => {
    expect(existsSync(REASONIX_CMD)).toBe(true);

    const winLaunchDir = defaultLaunchDir("win32", "H:\\home", "D:\\repo", {}, win32Path);
    const resolved = resolveLauncher({
      harness: "reasonix",
      launchDir: winLaunchDir,
      pathEnv: "",
      platform: "win32",
      pathApi: win32Path,
      accessCheck: (candidate) =>
        candidate === "D:\\repo\\scripts\\identity-runtime\\launchers\\win32\\reasonix-patched.cmd",
    });
    expect(resolved).toBe("D:\\repo\\scripts\\identity-runtime\\launchers\\win32\\reasonix-patched.cmd");
  });

  test("the shipped launcher wins over a PATH hit and a miss everywhere still exits 64", () => {
    const launchDir = "D:\\repo\\scripts\\identity-runtime\\launchers\\win32";
    const shipped = "D:\\repo\\scripts\\identity-runtime\\launchers\\win32\\reasonix-patched.cmd";
    const onPath = "D:\\tools\\reasonix-patched.exe";

    expect(
      resolveLauncher({
        harness: "reasonix",
        launchDir,
        pathEnv: "D:\\tools",
        platform: "win32",
        pathApi: win32Path,
        accessCheck: (candidate) => candidate === shipped || candidate === onPath,
      }),
    ).toBe(shipped);

    // PATH still resolves when the repository does not ship the file (an installed layout without it).
    expect(
      resolveLauncher({
        harness: "reasonix",
        launchDir,
        pathEnv: "D:\\tools",
        platform: "win32",
        pathApi: win32Path,
        accessCheck: (candidate) => candidate === onPath,
      }),
    ).toBe(onPath);

    try {
      resolveLauncher({
        harness: "reasonix",
        launchDir,
        pathEnv: "D:\\tools",
        platform: "win32",
        pathApi: win32Path,
        accessCheck: () => false,
      });
      throw new Error("expected resolveLauncher to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(LoaderError);
      expect((error as LoaderError).code).toBe(EXIT_USAGE);
      expect((error as LoaderError).message).toContain("launcher not found");
    }
  });

  test("it uses CRLF line endings so cmd.exe labels resolve", () => {
    expect(text.includes("\r\n")).toBe(true);
    expect(/[^\r]\n/.test(text)).toBe(false);
  });

  test("it fails closed and passes the identity through REASONIX_APPENDIX_FILE", () => {
    expect(text).toContain("AGENT_NAME");
    expect(text).toContain("AGENT_IDENTITY_FILE");
    expect((text.match(/exit \/b 1/g) ?? []).length).toBeGreaterThanOrEqual(5);
    expect(text).toContain('set "REASONIX_APPENDIX_FILE=%AGENT_IDENTITY_FILE%"');
    // Existence and readability are separated so a missing file reports missing rather than unreadable.
    expect(text).toMatch(/if not exist "%AGENT_IDENTITY_FILE%" goto :missing\r\n/);
    expect(text).toMatch(/:missing\r\necho reasonix-patched: identity file is missing: %AGENT_IDENTITY_FILE% 1>&2\r\nexit \/b 1/);
    expect(text).toMatch(/type "%AGENT_IDENTITY_FILE%" >nul 2>&1\r\nif errorlevel 1 goto :unreadable/);
    expect(text).toContain("exit /b %ERRORLEVEL%");
  });

  test("it restricts the identity file to the agent cache path and denies only a quote or percent sign in REASONIXIA_BIN", () => {
    expect(text).toContain("goto :badidentity");
    expect(text).toContain("goto :badbin");
    expect(text).toMatch(/findstr \/i \/r \/c:"\^AGENT_IDENTITY_FILE=[^\r\n]*\.agent-runtime[^\r\n]*%AGENT_NAME%[^\r\n]*CORE_IDENTITY/);
    expect(text).toMatch(/findstr \/r \/c:"\^REASONIXIA_BIN=\.\*\[%%\]"/);
    // cmd metacharacters are rejected before the suffix check, which alone accepts any prefix.
    expect(text).toMatch(/findstr \/r \/c:"\^AGENT_IDENTITY_FILE=\.\*\[&\|<>%%\]"/);
    // A quote is checked by delayed expansion, never by a backslash-escaped quote in a findstr pattern (cmd has no such escape).
    expect(text).toContain('if not "!ID_NOQUOTE!"=="!AGENT_IDENTITY_FILE!" goto :checkbadidentity');
    expect(text).toContain('if not "!BIN_NOQUOTE!"=="!REASONIXIA_BIN!" goto :checkbadbin');
    expect(text).not.toMatch(/findstr[^\r\n]*\\"/);
    expect(text).not.toMatch(/if "%AGENT_IDENTITY_FILE%"==""/);
    // After validation REASONIXIA_BIN has no quote or percent sign, so this comparison is safe and covers an empty value.
    expect(text).toContain('if "%REASONIXIA_BIN%"=="" set "REASONIXIA_BIN=reasonix"');
    expect(text).toContain('if "!AGENT_NAME!"=="" goto :checknoname');
    expect(text.indexOf("AGENT_IDENTITY_FILE=.*[")).toBeLessThan(text.indexOf("findstr /i /r"));
    // The identity check runs before the file is read.
    expect(text.indexOf("call :check")).toBeLessThan(text.indexOf('type "%AGENT_IDENTITY_FILE%"'));
    expect(text.indexOf("call :check")).toBeLessThan(text.indexOf('"%REASONIXIA_BIN%" %*'));
    // Setlocal scopes are balanced: the one in the main body is closed by exit, the one in :check by endlocal on every path.
    expect((text.match(/^setlocal /gm) ?? []).length).toBe(2);
    expect((text.match(/^endlocal\r$/gm) ?? []).length).toBe(6);
  });

  test("it checks AGENT_NAME without %AGENT_NAME% expansion so a double quote cannot break cmd parsing", () => {
    expect(text).not.toMatch(/\bif\b[^\r\n]*%AGENT_NAME%/i);
    expect(text).toContain("if not defined AGENT_NAME goto :checknoname");
  });

  test("it contains no key, token, endpoint or absolute user path", () => {
    expect(text).not.toMatch(/(sk-|ghp_|github_pat_|xpl_|tp-|cb_)[A-Za-z0-9]/);
    expect(text).not.toMatch(/https?:\/\//);
    expect(text).not.toMatch(/[A-Za-z]:\\Users\\/i);
    expect(text).not.toMatch(/\/Users\/|\/home\//);
  });
});

// cmd.exe is only available on Windows, so the runtime cases run there and skip elsewhere.
describe.skipIf(process.platform !== "win32")("reasonix-patched.cmd (runs on Windows with a stub harness)", () => {
  function identityFor(name: string, content = "# identity\n"): string {
    const dir = join(temp(), ".agent-runtime", name);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "CORE_IDENTITY.md");
    writeFileSync(file, content);
    return file;
  }

  function run(env: Record<string, string | undefined>, args: string[] = []) {
    const dir = temp();
    const out = join(dir, "stub-out.txt");
    const stub = join(dir, "stub-reasonix.cmd");
    writeFileSync(
      stub,
      [
        "@echo off",
        'echo name=%AGENT_NAME%> "%STUB_OUT%"',
        'echo appendix=%REASONIX_APPENDIX_FILE%>> "%STUB_OUT%"',
        ":loop",
        'if [%1]==[] goto :done',
        'echo ARG:[%~1]>> "%STUB_OUT%"',
        "shift",
        "goto :loop",
        ":done",
        "exit /b 7",
      ].join("\r\n") + "\r\n",
    );
    const base: Record<string, string | undefined> = {
      ...process.env,
      REASONIXIA_BIN: stub,
      STUB_OUT: out,
      AGENT_NAME: undefined,
      AGENT_IDENTITY_FILE: undefined,
      REASONIX_APPENDIX_FILE: undefined,
    };
    // Remove undefined entries outright so a variable is really unset, whatever the runtime does with undefined.
    const childEnv = Object.fromEntries(
      Object.entries({ ...base, ...env }).filter(([, value]) => value !== undefined),
    ) as NodeJS.ProcessEnv;
    const result = spawnSync("cmd.exe", ["/d", "/c", REASONIX_CMD, ...args], {
      env: childEnv,
      encoding: "utf8",
    });
    return { result, out, dir };
  }

  test("WHEN the identity is present THEN the stub gets the appendix file, the arguments and the exit code", () => {
    const identity = identityFor("lena");
    const { result, out } = run({ AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity }, ["-p", "hello world"]);
    expect(result.status).toBe(7);
    const seen = readFileSync(out, "utf8");
    expect(seen).toContain("name=lena");
    expect(seen).toContain(`appendix=${identity}`);
    expect(seen).toContain("ARG:[-p]");
    expect(seen).toContain("ARG:[hello world]");
  });

  test("WHEN AGENT_NAME is unset THEN it exits 1 and the harness is not started", () => {
    const identity = identityFor("lena");
    const { result, out } = run({ AGENT_IDENTITY_FILE: identity });
    expect(result.status).toBe(1);
    expect(existsSync(out)).toBe(false);
  });

  test("WHEN AGENT_NAME is empty THEN it exits 1 with the missing-name error and the harness is not started", () => {
    const identity = identityFor("lena");
    const { result, out } = run({ AGENT_NAME: "", AGENT_IDENTITY_FILE: identity });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("reasonix-patched: AGENT_NAME is not set");
    expect(existsSync(out)).toBe(false);
  });

  test("WHEN AGENT_NAME is not a safe name THEN it exits 1 with the safe-name error and the harness is not started", () => {
    const identity = identityFor("lena");
    for (const name of ["a&calc", "-lead", "has space", "x|y", 'a"b', '"', 'a"&calc']) {
      const { result, out } = run({ AGENT_NAME: name, AGENT_IDENTITY_FILE: identity });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("reasonix-patched: AGENT_NAME is not a safe agent name");
      expect(result.stderr).not.toMatch(/unexpected at this time|syntax of the command/i);
      expect(existsSync(out)).toBe(false);
    }
  });

  test("WHEN the identity file is missing or empty THEN it exits 1 and the harness is not started", () => {
    const empty = identityFor("lena", "");
    const missing = run({ AGENT_NAME: "lena", AGENT_IDENTITY_FILE: join(temp(), ".agent-runtime", "lena", "CORE_IDENTITY.md") });
    expect(missing.result.status).toBe(1);
    expect(missing.result.stderr).toContain("reasonix-patched: identity file is missing:");
    expect(missing.result.stderr).not.toContain("unreadable identity");
    expect(existsSync(missing.out)).toBe(false);
    const blank = run({ AGENT_NAME: "lena", AGENT_IDENTITY_FILE: empty });
    expect(blank.result.status).toBe(1);
    expect(blank.result.stderr).toContain("reasonix-patched: identity file is empty:");
    expect(existsSync(blank.out)).toBe(false);
  });

  test("WHEN the identity file is outside the agent cache path THEN it exits 1 and the harness is not started", () => {
    const stray = join(temp(), "CORE_IDENTITY.md");
    writeFileSync(stray, "# identity\n");
    const other = identityFor("other");
    for (const file of [stray, other]) {
      const { result, out } = run({ AGENT_NAME: "lena", AGENT_IDENTITY_FILE: file });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("is not the identity file of this agent");
      expect(existsSync(out)).toBe(false);
    }
  });

  test("WHEN REASONIXIA_BIN holds a quote or percent sign THEN it exits 1 and nothing is started", () => {
    const identity = identityFor("lena");
    for (const bin of ["a%b", 'a"b']) {
      const { result, out } = run({ AGENT_NAME: "lena", AGENT_IDENTITY_FILE: identity, REASONIXIA_BIN: bin });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("REASONIXIA_BIN must not contain");
      expect(existsSync(out)).toBe(false);
    }
  });
});
