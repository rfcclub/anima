import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix as posixPath, win32 as win32Path } from "node:path";
import { defaultLaunchDir } from "./agent-loader.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const LAUNCH_DIR = join(import.meta.dir, "launchers", "win32");
const CLAUDIA = join(LAUNCH_DIR, "claude", "claudia.cmd");

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "launcher-win32-"));
  tempDirs.push(dir);
  return dir;
}

describe("defaultLaunchDir", () => {
  test("WHEN AGENT_LOADER_LAUNCH_DIR is set THEN it wins on every platform", () => {
    const env = { AGENT_LOADER_LAUNCH_DIR: "custom-dir" };
    expect(defaultLaunchDir("win32", "home", "repo", env)).toBe("custom-dir");
    expect(defaultLaunchDir("linux", "home", "repo", env)).toBe("custom-dir");
  });

  test("WHEN on Windows without an override THEN the in-repo launcher directory is used", () => {
    expect(defaultLaunchDir("win32", "H:\\home", "D:\\repo", {}, win32Path)).toBe(
      "D:\\repo\\scripts\\identity-runtime\\launchers\\win32",
    );
  });

  test("WHEN on the main host without an override THEN the home scripts directory is unchanged", () => {
    expect(defaultLaunchDir("darwin", "/srv/h", "/repo", {}, posixPath)).toBe("/srv/h/scripts");
    expect(defaultLaunchDir("linux", "/srv/h", "/repo", {}, posixPath)).toBe("/srv/h/scripts");
  });

  test("the in-repo Windows directory is where the default points", () => {
    const dir = defaultLaunchDir("win32", "home", REPO_ROOT, {}, posixPath);
    expect(dir).toBe(posixPath.join(REPO_ROOT, "scripts", "identity-runtime", "launchers", "win32"));
  });
});

describe("claudia.cmd (static, any platform)", () => {
  const text = readFileSync(CLAUDIA, "utf8");

  test("the launcher exists where the loader looks for claude on Windows", () => {
    expect(existsSync(CLAUDIA)).toBe(true);
  });

  test("it uses CRLF line endings so cmd.exe labels resolve", () => {
    expect(text.includes("\r\n")).toBe(true);
    expect(/[^\r]\n/.test(text)).toBe(false);
  });

  test("it fails closed on a missing, unreadable or empty identity and passes the identity to claude", () => {
    expect(text).toContain("AGENT_NAME");
    expect(text).toContain("AGENT_IDENTITY_FILE");
    expect((text.match(/exit \/b 1/g) ?? []).length).toBeGreaterThanOrEqual(4);
    expect(text).toContain("--append-system-prompt-file");
    // Existence alone is not readability: the identity must actually be read before the harness starts.
    expect(text).toMatch(/type "%AGENT_IDENTITY_FILE%" >nul 2>&1\r\nif errorlevel 1 goto :unreadable/);
  });

  test("it contains no key, token, endpoint or absolute user path", () => {
    expect(text).not.toMatch(/(sk-|ghp_|github_pat_|xpl_|tp-|cb_)[A-Za-z0-9]/);
    expect(text).not.toMatch(/https?:\/\//);
    expect(text).not.toMatch(/[A-Za-z]:\\Users\\/i);
  });
});

// cmd.exe is only available on Windows, so the runtime cases run there and are skipped elsewhere.
describe.skipIf(process.platform !== "win32")("claudia.cmd (runs on Windows with a stub harness)", () => {
  function run(env: Record<string, string | undefined>, args: string[] = []) {
    const dir = temp();
    const out = join(dir, "stub-out.txt");
    const stub = join(dir, "stub-claude.cmd");
    writeFileSync(stub, `@echo off\r\necho %* > "%STUB_OUT%"\r\necho name=%AGENT_NAME% >> "%STUB_OUT%"\r\nexit /b 7\r\n`);
    const base: Record<string, string | undefined> = {
      ...process.env,
      CLAUDIA_BIN: stub,
      STUB_OUT: out,
      AGENT_NAME: undefined,
      AGENT_IDENTITY_FILE: undefined,
    };
    const result = spawnSync("cmd.exe", ["/d", "/c", CLAUDIA, ...args], {
      env: { ...base, ...env } as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
    return { result, out, dir };
  }

  test("WHEN the identity is present THEN the stub harness gets the identity file, the extra arguments, and its exit code passes through", () => {
    const dir = temp();
    const identity = join(dir, "CORE_IDENTITY.md");
    writeFileSync(identity, "# identity\n");
    const { result, out } = run({ AGENT_NAME: "aria", AGENT_IDENTITY_FILE: identity }, ["--resume"]);
    expect(result.status).toBe(7);
    const seen = readFileSync(out, "utf8");
    expect(seen).toContain("--append-system-prompt-file");
    expect(seen).toContain(identity);
    expect(seen).toContain("--resume");
    expect(seen).toContain("name=aria");
  });

  test("WHEN AGENT_NAME is unset THEN it exits 1 and the harness is not started", () => {
    const dir = temp();
    const identity = join(dir, "CORE_IDENTITY.md");
    writeFileSync(identity, "# identity\n");
    const { result, out } = run({ AGENT_IDENTITY_FILE: identity });
    expect(result.status).toBe(1);
    expect(existsSync(out)).toBe(false);
  });

  test("WHEN the identity file is missing or empty THEN it exits 1 and the harness is not started", () => {
    const dir = temp();
    const empty = join(dir, "empty.md");
    writeFileSync(empty, "");
    const missing = run({ AGENT_NAME: "aria", AGENT_IDENTITY_FILE: join(dir, "nope.md") });
    expect(missing.result.status).toBe(1);
    expect(existsSync(missing.out)).toBe(false);
    const blank = run({ AGENT_NAME: "aria", AGENT_IDENTITY_FILE: empty });
    expect(blank.result.status).toBe(1);
    expect(existsSync(blank.out)).toBe(false);
  });
});
