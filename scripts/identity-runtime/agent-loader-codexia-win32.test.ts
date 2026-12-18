import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 as win32Path } from "node:path";
import {
  LauncherError,
  assertIdentityPathMatchesEnv,
  assertNoProfileOverride,
  buildCodexArgs,
  profileName,
  profilePath,
  readContext,
  renderProfile,
  resolveCodexBinary,
  splitWindowsPath,
  MAX_CONTEXT_CHARS,
  validateContext,
  writeProfile,
} from "./launchers/win32/codex/codexia.ts";

const LAUNCH_DIR = join(import.meta.dir, "launchers", "win32", "codex");
const CODEXIA_CMD = join(LAUNCH_DIR, "codexia.cmd");
const CODEXIA_TS = join(LAUNCH_DIR, "codexia.ts");

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "codexia-win32-"));
  tempDirs.push(dir);
  return dir;
}

function identityFile(text: string): string {
  const path = join(temp(), "CORE_IDENTITY.md");
  writeFileSync(path, text);
  return path;
}

describe("profileName", () => {
  test("WHEN the agent is a plain roster name THEN the profile is namespaced to codexia", () => {
    expect(profileName("coda")).toBe("codexia-coda");
    expect(profileName("2b")).toBe("codexia-2b");
    expect(profileName("a_b-c9")).toBe("codexia-a_b-c9");
  });

  test("WHEN the agent holds a character Codex rejects in -p THEN it fails closed instead of writing an unusable file", () => {
    for (const agent of ["../escape", "a b", "a.b", "a\\b", ""]) {
      expect(() => profileName(agent)).toThrow(LauncherError);
    }
  });
});

describe("profilePath", () => {
  test("WHEN CODEX_HOME is set THEN the profile layer sits inside it", () => {
    const env = { CODEX_HOME: "C:\\codex-home", USERPROFILE: "C:\\Users\\agent" };
    expect(profilePath("codexia-coda", env, win32Path)).toBe(
      "C:\\codex-home\\codexia-coda.config.toml",
    );
  });

  test("WHEN CODEX_HOME is unset THEN the profile layer sits under the user's .codex directory", () => {
    const env = { USERPROFILE: "C:\\Users\\agent" };
    expect(profilePath("codexia-aria", env, win32Path)).toBe(
      "C:\\Users\\agent\\.codex\\codexia-aria.config.toml",
    );
  });
});

describe("renderProfile", () => {
  test("WHEN the identity has Windows paths THEN they stay verbatim inside the TOML literal string", () => {
    const context = "see C:\\Users\\agent\\notes.md and D:\\repo\n";
    expect(renderProfile(context)).toBe(`developer_instructions = '''${context}'''\n`);
  });

  test("WHEN the identity keeps its trailing newline THEN the style line cannot swallow it", () => {
    // A closing delimiter placed on the same line absorbs one trailing newline; the projection
    // keeps its own, so the rendered line is exactly what the POSIX launcher passes.
    expect(renderProfile("a\n")).toContain("a\n'''");
  });
});

describe("validateContext", () => {
  test("WHEN the identity is empty THEN it fails closed", () => {
    expect(() => validateContext("", "c.md")).toThrow(/identity is empty/);
  });

  test("WHEN the identity contains the TOML literal delimiter THEN it fails closed before anything starts", () => {
    expect(() => validateContext("has ''' inside", "c.md")).toThrow(/literal delimiter/);
  });

  test("WHEN the identity has one or two apostrophes THEN it is accepted, only the delimiter is refused", () => {
    for (const context of ["it's fine", "x''", "''start", "end'", "'"]) {
      expect(() => validateContext(context, "c.md")).not.toThrow();
    }
  });

  test("WHEN the projection is large THEN it is still accepted, because no command-line budget applies", () => {
    // The whole point of the profile transport: the fleet's projections are 18k-37k characters,
    // above what a Windows command line allows, and none of that size reaches argv now.
    for (const size of [18_221, 34_093, 36_875, 200_000]) {
      expect(() => validateContext("x".repeat(size), "c.md")).not.toThrow();
    }
  });
});

describe("readContext", () => {
  test("WHEN the file ends with a newline THEN the newline is kept", () => {
    expect(readContext(identityFile("# identity\nsecond\n"))).toBe("# identity\nsecond\n");
  });

  test("WHEN the file is missing THEN it fails closed with the path", () => {
    const missing = join(temp(), "nope.md");
    expect(() => readContext(missing)).toThrow(/unreadable context/);
  });

  test("an empty file is read as empty so the caller can refuse it with the right reason", () => {
    const path = identityFile("");
    expect(readContext(path)).toBe("");
    expect(() => validateContext(readContext(path), path)).toThrow(/identity is empty/);
  });
});

describe("writeProfile", () => {
  test("WHEN the profile directory does not exist THEN it is created and the layer written", () => {
    const target = join(temp(), "nested", "codexia-coda.config.toml");
    writeProfile(target, renderProfile("# identity\n"));
    expect(readFileSync(target, "utf8")).toBe("developer_instructions = '''# identity\n'''\n");
  });

  test("WHEN the layer is rewritten THEN the old content is replaced, not appended", () => {
    const target = join(temp(), "codexia-coda.config.toml");
    writeProfile(target, renderProfile("first\n"));
    writeProfile(target, renderProfile("second\n"));
    expect(readFileSync(target, "utf8")).toContain("second");
    expect(readFileSync(target, "utf8")).not.toContain("first");
  });

  test("WHEN the write succeeds THEN no temporary file is left behind", () => {
    const dir = temp();
    const target = join(dir, "codexia-coda.config.toml");
    writeProfile(target, renderProfile("x"));
    expect(readdirNames(dir)).toEqual(["codexia-coda.config.toml"]);
  });

  test("WHEN the path cannot be written THEN it fails closed with the path in the message", () => {
    // A directory in place of the file makes the rename fail after the temp write.
    const dir = temp();
    const target = join(dir, "codexia-coda.config.toml");
    mkdirAt(target);
    expect(() => writeProfile(target, renderProfile("x"))).toThrow(/cannot write the profile layer/);
  });
});

describe("buildCodexArgs", () => {
  test("WHEN host arguments are given THEN the profile is selected first and every argument follows untouched", () => {
    expect(buildCodexArgs("codexia-coda", ["--foo", "bar baz"])).toEqual([
      "-p",
      "codexia-coda",
      "--foo",
      "bar baz",
    ]);
  });

  test("WHEN there are no host arguments THEN only the profile selector is passed", () => {
    expect(buildCodexArgs("codexia-coda", [])).toEqual(["-p", "codexia-coda"]);
  });

  test("only the profile name travels on the command line, never the projection", () => {
    const args = buildCodexArgs("codexia-coda", ["--foo"]);
    expect(args.join(" ")).not.toContain("developer_instructions");
  });
});

describe("assertNoProfileOverride", () => {
  test("WHEN the arguments do not select a profile THEN they pass", () => {
    expect(() => assertNoProfileOverride(["--foo", "-C", "D:\\repo"])).not.toThrow();
    expect(() => assertNoProfileOverride([])).not.toThrow();
  });

  test("WHEN the arguments select another profile THEN it fails closed rather than silently replacing the identity", () => {
    for (const args of [
      ["-p", "work"],
      ["--profile", "work"],
      ["--profile=work"],
      ["-pwork"],
      ["-p=work"],
      ["-c", "profile=work"],
      ["--config", 'profile="work"'],
      ["--config=profile=work"],
      ["-cprofile=work"],
    ]) {
      expect(() => assertNoProfileOverride(args)).toThrow(/already select a profile/);
    }
  });

  test("WHEN a config override sets something other than the profile THEN it passes", () => {
    expect(() => assertNoProfileOverride(["-c", "model=x"])).not.toThrow();
    expect(() => assertNoProfileOverride(["--config", 'sandbox_mode="read-only"'])).not.toThrow();
    expect(() => assertNoProfileOverride(["--config=model_provider=x"])).not.toThrow();
  });

  test("WHEN the profile flag sits after -- THEN it is a harness argument and passes", () => {
    expect(() => assertNoProfileOverride(["--", "-p", "work"])).not.toThrow();
  });
});

describe("splitWindowsPath", () => {
  test("WHEN a quoted entry holds a semicolon THEN it stays one directory", () => {
    expect(splitWindowsPath('"C:\\Tools;x\\bin";D:\\b')).toEqual(["C:\\Tools;x\\bin", "D:\\b"]);
  });

  test("WHEN a quote is unbalanced THEN it is literal and later entries stay separate", () => {
    expect(splitWindowsPath('C:\\a"b;D:\\c;E:\\d')).toEqual(['C:\\a"b', "D:\\c", "E:\\d"]);
  });
});

describe("resolveCodexBinary", () => {
  test("WHEN a quoted PATH entry holds a semicolon THEN the binary is found inside it", () => {
    const found = (c: string) => c === "C:\\Tools;x\\bin\\codex.exe";
    expect(resolveCodexBinary({}, '"C:\\Tools;x\\bin";D:\\b', found, win32Path)).toBe(
      "C:\\Tools;x\\bin\\codex.exe",
    );
  });

  const isFileIn = (found: Set<string>) => (candidate: string) => found.has(candidate);

  test("WHEN CODEXIA_BIN is set THEN it wins over everything on PATH", () => {
    // Both candidates exist, so "wins" is decided by preference and not by a missing file.
    const found = isFileIn(new Set(["C:\\bin\\codex.exe", "D:\\vendor\\codex.exe"]));
    expect(resolveCodexBinary({ CODEXIA_BIN: "D:\\vendor\\codex.exe" }, "C:\\bin", found, win32Path)).toBe(
      "D:\\vendor\\codex.exe",
    );
  });

  test("WHEN CODEXIA_BIN is set but missing THEN it fails closed instead of falling back", () => {
    const found = isFileIn(new Set(["C:\\bin\\codex.exe"]));
    expect(() => resolveCodexBinary({ CODEXIA_BIN: "C:\\gone\\codex.exe" }, "C:\\bin", found, win32Path)).toThrow(
      /codex binary is unavailable/,
    );
  });

  test("WHEN a native .exe sits on PATH THEN it is used", () => {
    const found = isFileIn(new Set(["C:\\bin\\codex.exe"]));
    expect(resolveCodexBinary({}, "C:\\bin", found, win32Path)).toBe("C:\\bin\\codex.exe");
  });

  test("WHEN PATH holds quoted entries THEN the quotes are stripped before probing", () => {
    const found = isFileIn(new Set(["C:\\Program Files\\codex\\codex.exe"]));
    expect(resolveCodexBinary({}, '"C:\\Program Files\\codex"', found, win32Path)).toBe(
      "C:\\Program Files\\codex\\codex.exe",
    );
  });

  test("WHEN a quoted PATH entry contains a semicolon THEN it stays one directory (#1040)", () => {
    const found = isFileIn(new Set(["C:\\Tools;x\\bin\\codex.exe"]));
    expect(
      resolveCodexBinary({}, 'C:\\empty;"C:\\Tools;x\\bin";D:\\other', found, win32Path),
    ).toBe("C:\\Tools;x\\bin\\codex.exe");
  });

  test("WHEN only a .cmd shim is on PATH THEN it is never spawned, because every argv would pass cmd.exe", () => {
    // The npm install on the Windows host puts codex.cmd on PATH and the real binary 8 levels
    // down. Spawning the shim would route the whole command line through cmd.exe, whose limit is
    // 8191 characters and which also re-parses quotes and %. The launcher refuses instead.
    const found = isFileIn(new Set(["C:\\npm\\codex.cmd", "C:\\npm\\codex.ps1"]));
    expect(() => resolveCodexBinary({}, "C:\\npm", found, win32Path)).toThrow(LauncherError);
    expect(() => resolveCodexBinary({}, "C:\\npm", found, win32Path)).toThrow(/cmd\.exe/);
  });

  test("WHEN the npm shim is on PATH THEN the vendored native binary next to it is used", () => {
    const npmPrefix = "C:\\Users\\agent\\AppData\\Roaming\\npm";
    const real = [
      npmPrefix,
      "node_modules",
      "@openai",
      "codex",
      "node_modules",
      "@openai",
      "codex-win32-x64",
      "vendor",
      "x86_64-pc-windows-msvc",
      "bin",
      "codex.exe",
    ].join("\\");
    const found = isFileIn(new Set([`${npmPrefix}\\codex.cmd`, real]));
    expect(resolveCodexBinary({}, npmPrefix, found, win32Path)).toBe(real);
  });

  test("WHEN the npm install put only the .ps1 shim on PATH THEN the native binary is still found", () => {
    // npm writes codex.cmd and codex.ps1 together, but a shim can be removed or blocked by policy;
    // either name means the same vendor package is next to it.
    const npmPrefix = "C:\\Users\\agent\\AppData\\Roaming\\npm";
    const real = [
      npmPrefix,
      "node_modules",
      "@openai",
      "codex",
      "node_modules",
      "@openai",
      "codex-win32-x64",
      "vendor",
      "x86_64-pc-windows-msvc",
      "bin",
      "codex.exe",
    ].join("\\");
    const found = isFileIn(new Set([`${npmPrefix}\\codex.ps1`, real]));
    expect(resolveCodexBinary({}, npmPrefix, found, win32Path)).toBe(real);
  });

  test("WHEN the shim is present but the vendor binary is missing THEN it fails closed and names both fixes", () => {
    const npmPrefix = "C:\\Users\\agent\\AppData\\Roaming\\npm";
    const found = isFileIn(new Set([`${npmPrefix}\\codex.cmd`, `${npmPrefix}\\codex.ps1`]));
    expect(() => resolveCodexBinary({}, npmPrefix, found, win32Path)).toThrow(/CODEXIA_BIN/);
  });

  test("WHEN nothing native is found THEN it fails closed and names both fixes", () => {
    const found = isFileIn(new Set());
    expect(() => resolveCodexBinary({}, "C:\\empty", found, win32Path)).toThrow(/CODEXIA_BIN/);
  });
});

describe("validateContext size ceiling", () => {
  test("a projection above the ceiling is refused instead of being handed to codex", () => {
    // A pathology guard, not a Windows limit: the profile is a file, so nothing about it reaches
    // a command line. 1 MiB is ~30x the largest real projection measured on the fleet (36,875).
    expect(() => validateContext("x".repeat(MAX_CONTEXT_CHARS + 1), "c.md")).toThrow(/too large/);
  });

  test("a projection exactly at the ceiling is accepted", () => {
    expect(() => validateContext("x".repeat(MAX_CONTEXT_CHARS), "c.md")).not.toThrow();
  });

  test("every real fleet projection is far under the ceiling", () => {
    for (const size of [18_221, 34_093, 36_875]) {
      expect(size).toBeLessThan(MAX_CONTEXT_CHARS);
    }
  });
});

describe("codexia.cmd (static, any platform)", () => {
  const text = readFileSync(CODEXIA_CMD, "utf8");
  const script = readFileSync(CODEXIA_TS, "utf8");

  test("the launcher sits where the loader looks for codex on Windows", () => {
    expect(existsSync(CODEXIA_CMD)).toBe(true);
    expect(existsSync(CODEXIA_TS)).toBe(true);
  });

  test("the cmd launcher keeps CRLF line endings so cmd.exe resolves its labels", () => {
    expect(text.includes("\r\n")).toBe(true);
    expect(/[^\r]\n/.test(text)).toBe(false);
  });

  test("it fails closed on a missing, unreadable or empty identity", () => {
    expect(text).toContain("AGENT_NAME");
    expect(text).toContain("AGENT_IDENTITY_FILE");
    expect((text.match(/exit \/b 1/g) ?? []).length).toBeGreaterThanOrEqual(4);
    // Existence alone is not readability, and codexia.ts must not be started to find out.
    // The probe has its own label: a missing file and an unreadable one are different refusals.
    expect(text).toMatch(/type "%AGENT_IDENTITY_FILE%" >nul 2>&1\r\nif errorlevel 1 goto :unreadable/);
    expect(text).toMatch(/if not exist "%AGENT_IDENTITY_FILE%" goto :missing/);
    const echoLinesWithVar = text
      .split(/\r?\n/)
      .filter((line) => /^\s*echo\b/i.test(line) && line.includes("%AGENT_IDENTITY_FILE%"));
    expect(echoLinesWithVar).toHaveLength(3);
    for (const line of echoLinesWithVar) {
      expect(line).toContain('"%AGENT_IDENTITY_FILE%"');
      expect(line.replaceAll('"%AGENT_IDENTITY_FILE%"', "")).not.toContain("%AGENT_IDENTITY_FILE%");
    }
  });

  test("only the identity path travels on the cmd.exe command line, never the projection", () => {
    expect(text).toContain('bun "%~dp0codexia.ts" %*');
    // The .cmd must not build the override itself: that would put the projection on a cmd line.
    expect(text).not.toContain("developer_instructions");
    expect(text).not.toMatch(/set\s+\/p/);
  });

  test("the TOML builder lives in codexia.ts and spawns codex with an argv array", () => {
    expect(script).toContain("developer_instructions");
    expect(script).toContain("'''");
    expect(script).toContain("buildSpawnCommand");
    // The projection is written to a file, so no shell ever concatenates it.
    expect(script).not.toMatch(/shell:\s*true/);
    expect(script).not.toMatch(/from "node:child_process"/);
    expect(script).not.toMatch(/execSync|\bexecFile/);
  });

  test("it carries no key, token, endpoint or absolute user path", () => {
    for (const source of [text, script]) {
      expect(source).not.toMatch(/(sk-|ghp_|github_pat_|xpl_|tp-|cb_)[A-Za-z0-9]/);
      expect(source).not.toMatch(/https?:\/\//);
      expect(source).not.toMatch(/[A-Za-z]:\\Users\\/i);
      expect(source).not.toMatch(/\/Users\//);
    }
  });
});

// cmd.exe exists only on Windows, so the runtime cases run there and are skipped elsewhere.
describe.skipIf(process.platform !== "win32")("codexia.cmd (runs on Windows with a stub harness)", () => {
  function run(env: Record<string, string | undefined>, args: string[]) {
    const dir = temp();
    const out = join(dir, "stub-argv.out");
    const stub = join(dir, "codex-stub.cmd");
    // Records argv one per line and the identity size, then exits 7 to prove the code passes through.
    writeFileSync(
      stub,
      `@echo off\r\n:loop\r\nif "%~1"=="" goto :done\r\n(echo %~1) >> "%STUB_OUT%"\r\nshift\r\ngoto :loop\r\n:done\r\n(echo name=%AGENT_NAME%) >> "%STUB_OUT%"\r\nexit /b 7\r\n`,
    );
    const base: Record<string, string | undefined> = {
      ...process.env,
      CODEXIA_BIN: stub,
      CODEX_HOME: dir,
      STUB_OUT: out,
      AGENT_NAME: undefined,
      AGENT_IDENTITY_FILE: undefined,
    };
    const result = Bun.spawnSync(["cmd.exe", "/d", "/c", CODEXIA_CMD, ...args], {
      env: { ...base, ...env } as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    });
    return { result, out, dir };
  }

  test("WHEN the identity and arguments are present THEN the profile layer is written and the stub gets the selector, the arguments and the exit code", () => {
    const identity = identityFile("# identity\n");
    const { result, out, dir } = run({ AGENT_NAME: "coda", AGENT_IDENTITY_FILE: identity }, [identity, "--foo"]);
    expect(result.exitCode).toBe(7);
    const lines = readFileSync(out, "utf8").split(/\r?\n/).filter(Boolean);
    expect(lines[0]).toBe("-p");
    expect(lines[1]).toBe("codexia-coda");
    expect(lines).toContain("--foo");
    expect(lines).toContain("name=coda");
    expect(readFileSync(join(dir, "codexia-coda.config.toml"), "utf8")).toContain("# identity");
  });

  test("WHEN the projection is larger than any Windows command line THEN the launcher still starts the harness", () => {
    const big = "x".repeat(40_000);
    const identity = identityFile(big);
    const { result, out, dir } = run({ AGENT_NAME: "aria", AGENT_IDENTITY_FILE: identity }, [identity]);
    expect(result.exitCode).toBe(7);
    expect(readFileSync(join(dir, "codexia-aria.config.toml"), "utf8")).toContain(big);
    expect(readFileSync(out, "utf8")).toContain("-p");
  });

  test("WHEN AGENT_NAME is unset THEN it exits 1 and the harness is not started", () => {
    const identity = identityFile("# identity\n");
    const { result, out } = run({ AGENT_IDENTITY_FILE: identity }, [identity]);
    expect(result.exitCode).toBe(1);
    expect(existsSync(out)).toBe(false);
  });

  test("WHEN the identity file is missing or empty THEN it exits 1 and the harness is not started", () => {
    const empty = identityFile("");
    const missing = run({ AGENT_NAME: "coda", AGENT_IDENTITY_FILE: join(temp(), "nope.md") }, []);
    expect(missing.result.exitCode).toBe(1);
    expect(existsSync(missing.out)).toBe(false);
    const blank = run({ AGENT_NAME: "coda", AGENT_IDENTITY_FILE: empty }, [empty]);
    expect(blank.result.exitCode).toBe(1);
    expect(existsSync(blank.out)).toBe(false);
  });

  test("WHEN the projection holds the TOML delimiter THEN the launcher refuses it and the stub never starts", () => {
    const identity = identityFile("has ''' inside\n");
    const { result, out } = run({ AGENT_NAME: "coda", AGENT_IDENTITY_FILE: identity }, [identity]);
    expect(result.exitCode).toBe(1);
    expect(existsSync(out)).toBe(false);
  });

  test("WHEN the arguments already select a profile THEN the launcher refuses instead of replacing the identity", () => {
    const identity = identityFile("# identity\n");
    const { result, out } = run({ AGENT_NAME: "coda", AGENT_IDENTITY_FILE: identity }, [identity, "-p", "work"]);
    expect(result.exitCode).toBe(1);
    expect(existsSync(out)).toBe(false);
    expect(result.stderr.toString()).toContain("already select a profile");
  });
});

if (process.platform !== "win32") {
  console.log("skipped: codexia.cmd runtime cases (the win32 codex launcher needs cmd.exe)");
}

function readdirNames(dir: string): string[] {
  // Local helper so the test does not import fs twice under two names.
  const { readdirSync } = require("node:fs") as typeof import("node:fs");
  return readdirSync(dir).sort();
}

function mkdirAt(path: string): void {
  const { mkdirSync } = require("node:fs") as typeof import("node:fs");
  mkdirSync(path);
}

describe("validateContext: characters a TOML literal string cannot hold", () => {
  const path = "D:\\identity.md";
  test("WHEN the identity has a NUL, ESC, DEL or a lone CR THEN it fails closed", () => {
    for (const bad of ["a\u0000b", "a\u001bb", "a\u007fb", "a\rb"]) {
      expect(() => validateContext(bad, path)).toThrow(/cannot hold/);
    }
  });

  test("WHEN the identity has tabs, newlines, CRLF, backticks, quotes, backslashes and unicode THEN it passes and the profile parses back to it", () => {
    const context = "# Aria\n\tindented `code` and \"quotes\" and 'single' and C:\\path\\x and \u00e9 \u2726\r\nline\n";
    expect(() => validateContext(context, path)).not.toThrow();
    const parsed = Bun.TOML.parse(renderProfile(context)) as { developer_instructions: string };
    expect(parsed.developer_instructions.replace(/\r\n/g, "\n")).toBe(context.replace(/\r\n/g, "\n"));
  });
});

describe("assertIdentityPathMatchesEnv", () => {
  test("WHEN the argument and AGENT_IDENTITY_FILE name the same file (case, separators) THEN it passes", () => {
    expect(() => assertIdentityPathMatchesEnv("D:\\a\\Core.md", "d:/a/core.md")).not.toThrow();
    expect(() => assertIdentityPathMatchesEnv("D:\\a\\core.md", undefined)).not.toThrow();
  });

  test("WHEN they differ THEN it fails closed", () => {
    expect(() => assertIdentityPathMatchesEnv("D:\\a\\core.md", "D:\\b\\core.md")).toThrow(/not AGENT_IDENTITY_FILE/);
  });
});
