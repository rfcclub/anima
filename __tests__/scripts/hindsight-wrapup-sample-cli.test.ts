import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "..", "..", "scripts", "hindsight-wrapup-sample.ts");

function run(args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "wrapup-sample-home-"));
  return spawnSync("bun", [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: dir, TMPDIR: dir },
  });
}

function sampleFile(body = ""): string {
  const dir = mkdtempSync(join(tmpdir(), "wrapup-sample-"));
  const path = join(dir, "sample.jsonl");
  writeFileSync(path, body);
  return path;
}

function recordArgs(path: string, sessionId: string, extra: string[] = []): string[] {
  return [
    "record",
    "--sample", path,
    "--session", sessionId,
    "--sampled-at", "2026-12-01",
    "--owner-corrections-in-transcript", "2",
    "--owner-corrections-in-wrapup", "1",
    "--decisions-in-transcript", "4",
    "--decisions-in-wrapup", "3",
    "--retain-cost", "1200",
    "--wrapup-outcome", "ok",
    ...extra,
  ];
}

describe("hindsight-wrapup-sample CLI", () => {
  test("prints usage and exits 2 with no action", () => {
    const result = run([]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("record");
    expect(result.stderr).toContain("decide");
  });

  test("records one row per session and replaces it on a second reading", () => {
    const path = sampleFile();
    const first = run(recordArgs(path, "sess-1"));
    expect(first.status).toBe(0);
    const second = run(recordArgs(path, "sess-1", ["--owner-corrections-in-wrapup", "2"]));
    expect(second.status).toBe(0);

    const lines = readFileSync(path, "utf-8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ sessionId: "sess-1", ownerCorrectionsInWrapup: 2 });
  });

  test("an invalid row is a structured error with exit 1, not a stack trace", () => {
    const path = sampleFile();
    const result = run([
      "record",
      "--sample", path,
      "--session", "sess-1",
      "--sampled-at", "2026-12-01",
      "--owner-corrections-in-transcript", "1",
      "--owner-corrections-in-wrapup", "5",
      "--decisions-in-transcript", "1",
      "--decisions-in-wrapup", "1",
      "--retain-cost", "10",
      "--wrapup-outcome", "ok",
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain("    at ");
    expect(JSON.parse(result.stdout.trim())).toMatchObject({ outcome: "error" });
    expect(JSON.parse(result.stdout.trim()).reason).toContain("owner corrections");
  });

  test("a missing --sample or an unknown flag is refused rather than guessed", () => {
    const missing = run(["record", "--session", "sess-1"]);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain("--sample");

    const unknown = run([...recordArgs(sampleFile(), "sess-1"), "--made-up", "x"]);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain("made-up");
  });

  test("reports the counts and the table, so the sample can be recounted from the output", () => {
    const path = sampleFile();
    run(recordArgs(path, "sess-a", ["--sampled-at", "2026-12-01"]));
    run(recordArgs(path, "sess-b", ["--sampled-at", "2026-12-02"]));

    const report = run(["report", "--sample", path]);
    expect(report.status).toBe(0);
    const parsed = JSON.parse(report.stdout.trim());
    expect(parsed.summary.sessions).toBe(2);
    expect(parsed.summary.ownerCorrections).toMatchObject({ inTranscript: 4, inWrapup: 2 });
    expect(parsed.table).toContain("sess-a");
    expect(parsed.table).toContain("ownerCorrectionsInTranscript");
    expect(parsed.assessment.ready).toBe(false);
    expect(parsed.assessment.missing).toBe(18);
  });

  test("a decision is refused before the experiment is ready, and printed once it is", () => {
    const path = sampleFile();
    run(recordArgs(path, "sess-a"));
    const early = run(["decide", "--sample", path, "--decision", "off", "--date", "2026-12-15"]);
    expect(early.status).toBe(1);
    expect(early.stderr).toContain("not ready");

    // 20 rows all read on one day is the count without the 14-day window: the CLI must refuse it
    // too, because it passes the rows' own assessment rather than trusting the totals.
    const oneDay = sampleFile(fullSampleJsonl("2026-12-01"));
    const tooShort = run(["decide", "--sample", oneDay, "--decision", "off", "--date", "2026-12-15"]);
    expect(tooShort.status).toBe(1);
    expect(tooShort.stderr).toContain("not ready");

    const ready = sampleFile(fullSampleJsonl());
    const decided = run(["decide", "--sample", ready, "--decision", "off", "--date", "2026-12-15"]);
    expect(decided.status).toBe(0);
    expect(decided.stdout).toContain("turned off");
    expect(decided.stdout).toContain("reversible");
  });

  test("an action named after a prototype property is usage, not a stack trace", () => {
    // `in` followed the prototype chain, so `toString` passed as an action and its "flag list" was
    // a function: validation threw an uncaught TypeError instead of printing usage.
    for (const action of ["toString", "constructor", "hasOwnProperty"]) {
      const result = run([action, "--sample", sampleFile()]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("usage");
      expect(result.stderr).not.toContain("    at ");
      expect(result.stdout).toBe("");
    }
  });

  test("an empty or non-decimal count is refused rather than stored as a number", () => {
    // `Number("")` is 0: an unset shell variable must not become a recorded count of zero.
    for (const [flag, value] of [
      ["--owner-corrections-in-transcript", ""],
      ["--owner-corrections-in-wrapup", ""],
      ["--decisions-in-transcript", "0x10"],
      ["--decisions-in-wrapup", "1e2"],
      ["--retain-cost", ""],
      ["--retain-cost", "1,200"],
    ] as const) {
      const result = run(recordArgs(sampleFile(), "sess-1", [flag, value]));
      expect(result.status).toBe(1);
      expect(result.stderr).not.toContain("    at ");
      expect(JSON.parse(result.stdout.trim())).toMatchObject({ outcome: "error" });
    }
    // The file was never created by any of those runs.
    const path = sampleFile();
    const bad = run(recordArgs(path, "sess-1", ["--owner-corrections-in-transcript", ""]));
    expect(bad.status).toBe(1);
    expect(readFileSync(path, "utf-8")).toBe("");
  });

  test("report and decide refuse a sample path that does not exist instead of reporting zero", () => {
    const dir = mkdtempSync(join(tmpdir(), "wrapup-sample-"));
    const missing = join(dir, "typo.jsonl");
    const report = run(["report", "--sample", missing]);
    expect(report.status).toBe(1);
    expect(report.stderr).toContain("typo.jsonl");

    const decide = run(["decide", "--sample", missing, "--decision", "keep", "--date", "2026-12-15"]);
    expect(decide.status).toBe(1);
    expect(decide.stderr).toContain("typo.jsonl");
  });

  test("a date the calendar does not have is refused, not shifted to the next month", () => {
    const path = sampleFile();
    // Bun parses `2026-02-31` as 3 March; stored as-is it would move the 14-day window.
    const recorded = run(recordArgs(path, "sess-1", ["--sampled-at", "2026-02-31"]));
    expect(recorded.status).toBe(1);
    expect(recorded.stderr).toContain("sampledAt");
    expect(readFileSync(path, "utf-8")).toBe("");

    const ready = sampleFile(fullSampleJsonl());
    const decided = run(["decide", "--sample", ready, "--decision", "off", "--date", "2026-02-31"]);
    expect(decided.status).toBe(1);
    expect(decided.stderr).toContain("2026-02-31");
  });

  test("a record in another retain cost unit is refused, so the sample stays reportable", () => {
    const path = sampleFile();
    expect(run(recordArgs(path, "sess-a")).status).toBe(0);
    const mixed = run(recordArgs(path, "sess-b", ["--retain-cost-unit", "usd"]));
    expect(mixed.status).toBe(1);
    expect(mixed.stderr).toContain("unit");
    // The sample still reports, because the second unit never reached it.
    const report = run(["report", "--sample", path]);
    expect(report.status).toBe(0);
    expect(JSON.parse(report.stdout.trim()).summary.sessions).toBe(1);
  });

  test("report on an empty sample says so instead of failing", () => {
    const path = sampleFile();
    const report = run(["report", "--sample", path]);
    expect(report.status).toBe(0);
    expect(JSON.parse(report.stdout.trim()).summary.sessions).toBe(0);
  });
});

/** 20 sessions over 14 days, every wrap-up landed: the shape the experiment asks for. */
function fullSampleJsonl(fixedDay?: string): string {
  return Array.from({ length: 20 }, (_unused, i) =>
    JSON.stringify({
      sessionId: `sess-${i}`,
      sampledAt: fixedDay ?? `2026-12-${String(i < 14 ? i + 1 : 14).padStart(2, "0")}`,
      ownerCorrectionsInTranscript: 2,
      ownerCorrectionsInWrapup: 2,
      decisionsInTranscript: 2,
      decisionsInWrapup: 2,
      retainCost: 1000,
      retainCostUnit: "tokens",
      wrapupOutcome: "ok",
    }),
  ).join("\n") + "\n";
}
