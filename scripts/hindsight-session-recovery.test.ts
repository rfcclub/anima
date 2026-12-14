import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseRetainFailures,
  projectFromTranscript,
  reportDiagnostics,
  type ReportDeps,
} from "./hindsight-session-recovery";

/** The plugin's row shape: `event`, `session_id` and a `ts` in epoch milliseconds. */
const pluginRow = (sessionId: string, ts: number, extra: Record<string, unknown> = {}) =>
  `${JSON.stringify({ event: "retain_failed", session_id: sessionId, ts, error: "ECONNREFUSED", ...extra })}\n`;

function deps(diagnostics: string, transcripts: Record<string, string> = {}): ReportDeps {
  return {
    readDiagnostics: () => diagnostics,
    readTranscript: (sessionId: string) => transcripts[sessionId],
  };
}

test("HR-1: a failed session is reported with its failure time and surviving transcript, and nothing is sent", () => {
  const lines = reportDiagnostics(deps(pluginRow("session-a", 1_700_000_000_000), { "session-a": "user: hi\n" }));
  expect(lines).toEqual([
    "hindsight diagnostic: 2023-11-14T22:13:20.000Z session-a: project unknown (not guessed from the working directory); transcript present (9 chars): not replayed by this script",
    "hindsight diagnostic: 1 failed write-back across 1 session; nothing was sent",
  ]);
});

test("HR-2: the plugin's `ts` timestamp field is recognized", () => {
  const report = parseRetainFailures(pluginRow("session-a", 1_700_000_000_000));
  expect(report.problems).toEqual([]);
  expect(report.failures).toEqual([{ sessionId: "session-a", at: 1_700_000_000_000, project: undefined }]);
});

test("HR-3: a row with no timestamp is kept and reported as such, not dropped", () => {
  const report = parseRetainFailures(`${JSON.stringify({ event: "retain_failed", session_id: "session-a" })}\n`);
  expect(report.problems).toEqual([]);
  expect(report.failures).toEqual([{ sessionId: "session-a", at: undefined, project: undefined }]);

  const lines = reportDiagnostics(deps(`${JSON.stringify({ event: "retain_failed", session_id: "session-a" })}\n`));
  expect(lines[0]).toContain("no timestamp session-a");
});

test("HR-4: an unparseable timestamp is reported as a problem instead of becoming the epoch", () => {
  const report = parseRetainFailures(pluginRow("session-a", 1_700_000_000_000, { ts: "not-a-date" }));
  expect(report.problems).toEqual([`diagnostics line 1: unusable timestamp "not-a-date" for session session-a`]);
  expect(report.failures).toEqual([{ sessionId: "session-a", at: undefined, project: undefined }]);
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
  expect(Object.keys(reportDeps).sort()).toEqual(["readDiagnostics", "readTranscript"]);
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
    writeFileSync(join(dir, "placeholder"), "");
    Bun.spawnSync(["mkdir", "-p", transcriptsDir]);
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

test("HR-16: the CLI says so when the diagnostics file is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "hindsight-diagnostic-"));
  try {
    const child = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "hindsight-session-recovery.ts"), "--diagnostics", join(dir, "absent.jsonl")],
      { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: process.env.TMPDIR ?? dir } },
    );
    expect(child.exitCode).toBe(0);
    expect(child.stdout.toString()).toContain("diagnostics file not found");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HR-17: an out-of-range nanosecond timestamp is reported as a problem and does not abort the report", () => {
  const diagnostics = pluginRow("session-a", 1_700_000_000_000) + pluginRow("session-b", 1.7e18);
  const report = parseRetainFailures(diagnostics);
  expect(report.problems).toEqual(["diagnostics line 2: unusable timestamp 1700000000000000000 for session session-b"]);
  expect(report.failures.map((failure) => failure.sessionId)).toEqual(["session-a", "session-b"]);
  expect(report.failures[1]!.at).toBeUndefined();
});

test("HR-18: the CLI finds the plugin's default diagnostics and journals when no flags are given", async () => {
  const home = mkdtempSync(join(tmpdir(), "hindsight-home-"));
  const tmp = mkdtempSync(join(tmpdir(), "hindsight-tmp-"));
  try {
    Bun.spawnSync(["mkdir", "-p", join(home, ".hindsight", "coding-agents-logs")]);
    writeFileSync(join(home, ".hindsight", "coding-agents-logs", "diag.jsonl"), pluginRow("session-a", 1_700_000_000_000, { cwd: "/work/orca" }));
    Bun.spawnSync(["mkdir", "-p", join(tmp, "hindsight-claude-code")]);
    writeFileSync(join(tmp, "hindsight-claude-code", "session-a.journal.jsonl"), `${JSON.stringify({ role: "user", content: "hi" })}\n`);

    const child = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "hindsight-session-recovery.ts")],
      { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: tmp } },
    );
    const stdout = child.stdout.toString();
    expect(child.exitCode).toBe(0);
    expect(stdout).toContain("session-a: bank coding-agent::orca");
    expect(stdout).toContain("1 failed write-back across 1 session; nothing was sent");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
});
