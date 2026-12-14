import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cwdFromTranscript,
  gitProjectName,
  parseRetainFailures,
  projectFromTranscript,
  reportDiagnostics,
  type ReportDeps,
  type SessionLookup,
} from "./hindsight-session-recovery";

/** The plugin's row shape: `event`, `session_id` and a `ts` in epoch milliseconds. */
const pluginRow = (sessionId: string, ts: number, extra: Record<string, unknown> = {}) =>
  `${JSON.stringify({ event: "retain_failed", session_id: sessionId, ts, error: "ECONNREFUSED", ...extra })}\n`;

function deps(diagnostics: string, transcripts: Record<string, string> = {}): ReportDeps {
  return {
    readDiagnostics: () => diagnostics,
    lookupSession: (sessionId: string): SessionLookup => {
      const transcript = transcripts[sessionId];
      return {
        path: transcript === undefined ? undefined : `/transcripts/${sessionId}.jsonl`,
        sizeBytes: transcript === undefined ? undefined : Buffer.byteLength(transcript),
        bank: undefined,
        cwd: transcript === undefined ? undefined : cwdFromTranscript(transcript),
      };
    },
  };
}

test("HR-1: a failed session is reported with its failure time and surviving transcript, and nothing is sent", () => {
  const lines = reportDiagnostics(deps(pluginRow("session-a", 1_700_000_000_000), { "session-a": "user: hi\n" }));
  expect(lines).toEqual([
    "hindsight diagnostic: 2023-11-14T22:13:20.000Z session-a: project unknown (not guessed from the working directory); transcript present (9 bytes): not replayed by this script",
    "hindsight diagnostic: 1 failed write-back across 1 session; nothing was sent",
  ]);
});

test("HR-2: the plugin's `ts` timestamp field is recognized", () => {
  const report = parseRetainFailures(pluginRow("session-a", 1_700_000_000_000));
  expect(report.problems).toEqual([]);
  expect(report.failures).toEqual([{ sessionId: "session-a", at: 1_700_000_000_000, harness: undefined, cwd: undefined, project: undefined }]);
});

test("HR-3: a row with no timestamp is kept and reported as such, not dropped", () => {
  const report = parseRetainFailures(`${JSON.stringify({ event: "retain_failed", session_id: "session-a" })}\n`);
  expect(report.problems).toEqual([]);
  expect(report.failures).toEqual([{ sessionId: "session-a", at: undefined, harness: undefined, cwd: undefined, project: undefined }]);

  const lines = reportDiagnostics(deps(`${JSON.stringify({ event: "retain_failed", session_id: "session-a" })}\n`));
  expect(lines[0]).toContain("no timestamp session-a");
});

test("HR-4: an unparseable timestamp is reported as a problem instead of becoming the epoch", () => {
  const report = parseRetainFailures(pluginRow("session-a", 1_700_000_000_000, { ts: "not-a-date" }));
  expect(report.problems).toEqual([`diagnostics line 1: unusable timestamp "not-a-date" for session session-a`]);
  expect(report.failures).toEqual([{ sessionId: "session-a", at: undefined, harness: undefined, cwd: undefined, project: undefined }]);
});

test("HR-5: every failure instance of the same session is listed, so a later failure is not settled by an earlier one", () => {
  const diagnostics = pluginRow("session-a", 1_700_000_000_000) + pluginRow("session-a", 1_700_000_001_000);
  const lines = reportDiagnostics(deps(diagnostics, { "session-a": "turns\n" }));
  expect(lines.filter((line) => line.includes("session-a"))).toEqual([
    expect.stringContaining("2023-11-14T22:13:20.000Z session-a"),
    expect.stringContaining("2023-11-14T22:13:21.000Z session-a"),
  ]);
  expect(lines.at(-1)).toBe("hindsight diagnostic: 2 failed write-backs across 1 session; nothing was sent");
});

test("HR-6: failures sharing a timestamp are all listed", () => {
  const diagnostics = pluginRow("session-a", 1_700_000_000_000) + pluginRow("session-b", 1_700_000_000_000);
  const lines = reportDiagnostics(deps(diagnostics, { "session-a": "a\n", "session-b": "b\n" }));
  expect(lines.filter((line) => line.includes("2023-11-14T22:13:20.000Z")).length).toBe(2);
});

test("HR-7: the originating project comes from the diagnostic row, so the bank is the session's own", () => {
  const diagnostics = pluginRow("session-a", 1_700_000_000_000, { cwd: "/work/orca" }) + pluginRow("session-b", 1_700_000_000_000, { project: "anima" });
  const lines = reportDiagnostics(deps(diagnostics, { "session-a": "a\n", "session-b": "b\n" }));
  expect(lines[0]).toContain("session-a: bank coding-agent::orca");
  expect(lines[1]).toContain("session-b: bank coding-agent::anima");
});

test("HR-8: a row without a project falls back to the transcript's cwd, and stays unknown when neither has one", () => {
  const diagnostics = pluginRow("session-a", 1_700_000_000_000) + pluginRow("session-b", 1_700_000_000_000);
  const lines = reportDiagnostics(
    deps(diagnostics, {
      "session-a": `${JSON.stringify({ type: "assistant", cwd: "/work/orca/" })}\n`,
      "session-b": "user: no metadata here\n",
    }),
  );
  expect(lines[0]).toContain("session-a: bank coding-agent::orca");
  expect(lines[1]).toContain("session-b: project unknown (not guessed from the working directory)");
});

test("HR-9: a session whose transcript is gone is reported as unrecoverable rather than replayed", () => {
  const lines = reportDiagnostics(deps(pluginRow("session-gone", 1_700_000_000_000)));
  expect(lines[0]).toContain("session-gone: project unknown");
  expect(lines[0]).toContain("transcript gone: nothing left to retry");
});

test("HR-10: nothing is sent, whatever the diagnostics say", () => {
  // The report deps carry no retain/send callback at all: the shape makes a replay impossible.
  const reportDeps = deps(pluginRow("session-a", 1_700_000_000_000), { "session-a": "turns\n" });
  expect(Object.keys(reportDeps).sort()).toEqual(["lookupSession", "readDiagnostics"]);
});

test("HR-11: no retain_failed events means one quiet line, not silence about the file", () => {
  expect(reportDiagnostics(deps(""))).toEqual(["hindsight diagnostic: no retain_failed events"]);
  expect(reportDiagnostics(deps(`${JSON.stringify({ event: "other" })}\n`))).toEqual([
    "hindsight diagnostic: no retain_failed events",
  ]);
});

test("HR-12: a row that is not JSON, or a retain_failed with no usable session id, is reported loudly", () => {
  const report = parseRetainFailures(`not json\n${JSON.stringify({ event: "retain_failed" })}\n../escape\n`);
  expect(report.problems).toEqual([
    "diagnostics line 1: not JSON, skipped",
    "diagnostics line 2: a retain_failed row with no usable session id, skipped",
    "diagnostics line 3: not JSON, skipped",
  ]);
  expect(report.failures).toEqual([]);
});

test("HR-13: timestamps in seconds, numeric strings and ISO strings all normalize to epoch milliseconds", () => {
  const text =
    pluginRow("seconds", 1_700_000_000) +
    `${JSON.stringify({ event: "retain_failed", session_id: "numeric-string", ts: "1700000000000" })}\n` +
    `${JSON.stringify({ event: "retain_failed", session_id: "iso", ts: "2023-11-14T22:13:20.000Z" })}\n`;
  const report = parseRetainFailures(text);
  expect(report.problems).toEqual([]);
  expect(report.failures.map((failure) => failure.at)).toEqual([1_700_000_000_000, 1_700_000_000_000, 1_700_000_000_000]);
});

test("HR-22: timestamp-less failures sort last in input order, after timed failures sorted oldest first", () => {
  const untimed = (sessionId: string) => `${JSON.stringify({ event: "retain_failed", session_id: sessionId })}\n`;
  const text =
    untimed("untimed-first") +
    pluginRow("later", 1_700_000_001_000) +
    untimed("untimed-second") +
    pluginRow("earlier", 1_700_000_000_000);
  const report = parseRetainFailures(text);
  expect(report.problems).toEqual([]);
  expect(report.failures.map((failure) => failure.sessionId)).toEqual([
    "earlier",
    "later",
    "untimed-first",
    "untimed-second",
  ]);
});

test("HR-14: projectFromTranscript reads a cwd from any JSON transcript row", () => {
  expect(projectFromTranscript("user: hi\n")).toBeUndefined();
  expect(projectFromTranscript(`${JSON.stringify({ cwd: "/work/orca" })}\n`)).toBe("orca");
  expect(projectFromTranscript(`{bad json}\n${JSON.stringify({ cwd: "/work/anima" })}\n`)).toBe("anima");
});

test("HR-15: the CLI prints the report for fixture files on disk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hindsight-diagnostic-"));
  try {
    const diagnosticsPath = join(dir, "diagnostics.jsonl");
    const transcriptsDir = join(dir, "transcripts");
    writeFileSync(diagnosticsPath, pluginRow("session-a", 1_700_000_000_000, { cwd: "/work/orca" }));
    mkdirSync(transcriptsDir);
    writeFileSync(join(transcriptsDir, "session-a.jsonl"), "user: hi\n");

    const child = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "hindsight-session-recovery.ts"), "--diagnostics", diagnosticsPath, "--transcripts", transcriptsDir],
      { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: process.env.TMPDIR ?? dir } },
    );
    const stdout = child.stdout.toString();
    expect(child.exitCode).toBe(0);
    expect(stdout).toContain("session-a: bank coding-agent::orca");
    expect(stdout).toContain("1 failed write-back across 1 session; nothing was sent");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HR-16: the CLI exits non-zero when the diagnostics file is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "hindsight-diagnostic-"));
  try {
    const child = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "hindsight-session-recovery.ts"), "--diagnostics", join(dir, "absent.jsonl")],
      { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: process.env.TMPDIR ?? dir } },
    );
    expect(child.exitCode).toBe(2);
    expect(child.stderr.toString()).toContain("diagnostics file not found");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HR-17: an out-of-range numeric timestamp becomes a problem line, not a whole-report abort", () => {
  const text = pluginRow("good", 1_700_000_000_000) + pluginRow("badts", 1.7e18);
  const report = parseRetainFailures(text);
  expect(report.problems).toEqual(["diagnostics line 2: unusable timestamp 1700000000000000000 for session badts"]);
  expect(report.failures.map((failure) => [failure.sessionId, failure.at])).toEqual([
    ["good", 1_700_000_000_000],
    ["badts", undefined],
  ]);

  const lines = reportDiagnostics(deps(text, { good: "turns\n", badts: "turns\n" }));
  expect(lines.some((line) => line.includes("2023-11-14T22:13:20.000Z good"))).toBe(true);
  expect(lines.some((line) => line.includes("no timestamp badts"))).toBe(true);
  expect(lines.at(-1)).toBe("hindsight diagnostic: 2 failed write-backs across 2 sessions; nothing was sent");
});

test("HR-18: the CLI defaults to the plugin's real diagnostics file and finds the failed sessions by bare invocation", async () => {
  const home = mkdtempSync(join(tmpdir(), "hindsight-home-"));
  try {
    const logsDir = join(home, ".hindsight", "coding-agents-logs");
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(join(logsDir, "diag.jsonl"), pluginRow("session-default", 1_700_000_000_000, { cwd: "/work/orca", harness: "claude-code" }));

    const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "hindsight-session-recovery.ts")], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        TMPDIR: process.env.TMPDIR ?? home,
        HINDSIGHT_DIAG_FILE: "",
        HINDSIGHT_DIAGNOSTICS: "",
        HINDSIGHT_TRANSCRIPTS_DIR: "",
      },
    });
    expect(child.exitCode).toBe(0);
    expect(child.stdout.toString()).toContain("session-default: bank coding-agent::orca");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("HR-19: gitProjectName resolves a linked worktree to the main repository name", () => {
  const dir = mkdtempSync(join(tmpdir(), "hindsight-worktree-"));
  try {
    const main = join(dir, "anima");
    const mainGit = join(main, ".git");
    mkdirSync(join(mainGit, "worktrees", "fix-691"), { recursive: true });
    writeFileSync(join(mainGit, "worktrees", "fix-691", "commondir"), "../..\n");
    writeFileSync(join(mainGit, "worktrees", "fix-691", "HEAD"), "ref: refs/heads/fix-691\n");

    const worktree = join(dir, "elsewhere", "fix-691");
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, ".git"), `gitdir: ${join(mainGit, "worktrees", "fix-691")}\n`);
    mkdirSync(join(worktree, "src"), { recursive: true });

    expect(gitProjectName(worktree)).toBe("anima");
    expect(gitProjectName(join(worktree, "src"))).toBe("anima");

    const lines = reportDiagnostics(deps(pluginRow("session-wt", 1_700_000_000_000, { cwd: worktree }), { "session-wt": "turns\n" }));
    expect(lines[0]).toContain("session-wt: bank coding-agent::anima");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HR-20: the CLI reads the plugin cursor — exact bank and real transcript path, without guessing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hindsight-cursor-"));
  try {
    const diagnosticsPath = join(dir, "diag.jsonl");
    const transcriptsDir = join(dir, "transcripts");
    const projectsDir = join(dir, "projects");
    mkdirSync(transcriptsDir);
    mkdirSync(projectsDir);
    const transcriptPath = join(projectsDir, "session-cursor.jsonl");
    writeFileSync(transcriptPath, `${JSON.stringify({ type: "user", cwd: "/private/tmp/anima-691-rev" })}\nhello\n`);
    writeFileSync(
      join(transcriptsDir, "session-cursor.retain.json"),
      `${JSON.stringify({ turns: 3, bank: "coding-agent::anima", paths: [transcriptPath] })}\n`,
    );
    writeFileSync(diagnosticsPath, pluginRow("session-cursor", 1_700_000_000_000, { harness: "claude-code" }));

    const child = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "hindsight-session-recovery.ts"), "--diagnostics", diagnosticsPath, "--transcripts", transcriptsDir],
      { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: process.env.TMPDIR ?? dir } },
    );
    const stdout = child.stdout.toString();
    expect(child.exitCode).toBe(0);
    // The cursor bank wins over the worktree cwd the transcript names.
    expect(stdout).toContain("session-cursor: bank coding-agent::anima");
    expect(stdout).toContain("transcript present");
    expect(stdout).not.toContain("transcript gone");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HR-21: the CLI finds the plugin's journal files by bare invocation (no cursor, no flags)", async () => {
  const home = mkdtempSync(join(tmpdir(), "hindsight-home-"));
  const tmp = mkdtempSync(join(tmpdir(), "hindsight-tmp-root-"));
  try {
    const logsDir = join(home, ".hindsight", "coding-agents-logs");
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(join(logsDir, "diag.jsonl"), pluginRow("session-a", 1_700_000_000_000, { cwd: "/work/orca" }));
    mkdirSync(join(tmp, "hindsight-claude-code"), { recursive: true });
    writeFileSync(join(tmp, "hindsight-claude-code", "session-a.journal.jsonl"), `${JSON.stringify({ role: "user", content: "hi" })}\n`);

    const child = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "hindsight-session-recovery.ts")],
      { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: tmp } },
    );
    const stdout = child.stdout.toString();
    expect(child.exitCode).toBe(0);
    expect(stdout).toContain("session-a: bank coding-agent::orca");
    expect(stdout).toContain("transcript present");
    expect(stdout).not.toContain("transcript gone");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
});
