import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXPERIMENT_MIN_DAYS,
  WRAPUP_SAMPLE_SIZE,
  appendSampleRow,
  assessWrapupSample,
  formatRetentionDecision,
  parseSampleRow,
  readSampleRows,
  renderSampleTable,
  summariseWrapupSample,
  type WrapupSampleRow,
} from "../../src/memory/hindsight-wrapup-sample";

const row = (over: Partial<WrapupSampleRow> = {}): WrapupSampleRow => ({
  sessionId: "sess-1",
  sampledAt: "2026-12-01",
  ownerCorrectionsInTranscript: 2,
  ownerCorrectionsInWrapup: 1,
  decisionsInTranscript: 4,
  decisionsInWrapup: 3,
  retainCost: 1200,
  retainCostUnit: "tokens",
  wrapupOutcome: "ok",
  ...over,
});

/** A sample that satisfies the experiment: 20 sessions spread over 14 days. */
function fullSample(): WrapupSampleRow[] {
  return Array.from({ length: WRAPUP_SAMPLE_SIZE }, (_unused, i) =>
    row({
      sessionId: `sess-${i}`,
      sampledAt: `2026-12-${String(i < 14 ? i + 1 : 14).padStart(2, "0")}`,
      ownerCorrectionsInTranscript: 2,
      ownerCorrectionsInWrapup: i === 0 ? 0 : 2,
      decisionsInTranscript: 2,
      decisionsInWrapup: 2,
    }),
  );
}

function sampleFile(rows: WrapupSampleRow[]): string {
  const dir = mkdtempSync(join(tmpdir(), "wrapup-sample-"));
  const path = join(dir, "sample.jsonl");
  writeFileSync(path, rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
  return path;
}

describe("parseSampleRow", () => {
  test("keeps the counts as they were recorded", () => {
    const parsed = parseSampleRow(row());
    expect(parsed.ownerCorrectionsInTranscript).toBe(2);
    expect(parsed.ownerCorrectionsInWrapup).toBe(1);
    expect(parsed.decisionsInWrapup).toBe(3);
    expect(parsed.retainCost).toBe(1200);
  });

  test("refuses a wrap-up that states more than the session held", () => {
    // A wrap-up cites decisions the session reached: more than were reached is a transcription
    // error, and a table with one is not recountable.
    expect(() => parseSampleRow(row({ decisionsInWrapup: 9, decisionsInTranscript: 4 }))).toThrow(/decisions/);
    expect(() => parseSampleRow(row({ ownerCorrectionsInWrapup: 3, ownerCorrectionsInTranscript: 2 }))).toThrow(
      /owner corrections/,
    );
  });

  test("refuses a count that is not a whole number", () => {
    expect(() => parseSampleRow(row({ decisionsInWrapup: 1.5 as unknown as number }))).toThrow(/whole number/);
    expect(() => parseSampleRow(row({ retainCost: -1 }))).toThrow(/retainCost/);
    expect(() => parseSampleRow(row({ retainCost: Number.NaN }))).toThrow(/retainCost/);
  });

  test("refuses a row with no unit for its retain cost and one with an outcome it does not know", () => {
    expect(() => parseSampleRow(row({ retainCostUnit: undefined as unknown as "tokens" }))).toThrow(/retainCostUnit/);
    expect(() => parseSampleRow(row({ wrapupOutcome: "maybe" as unknown as "ok" }))).toThrow(/wrapupOutcome/);
  });

  test("refuses a session id a wrap-up could not be keyed on, and a date that is not a date", () => {
    expect(() => parseSampleRow(row({ sessionId: "../../etc/passwd" }))).toThrow(/sessionId/);
    expect(() => parseSampleRow(row({ sampledAt: "1 Dec 2026" }))).toThrow(/sampledAt/);
  });
});

describe("appendSampleRow", () => {
  test("a row written twice for one session is stored once", () => {
    const path = sampleFile([]);
    appendSampleRow(path, row({ ownerCorrectionsInWrapup: 1 }));
    appendSampleRow(path, row({ ownerCorrectionsInWrapup: 2 }));
    const rows = readSampleRows(path);
    expect(rows).toHaveLength(1);
    // The later reading of the same session wins: the table states one row per session.
    expect(rows[0]!.ownerCorrectionsInWrapup).toBe(2);
  });

  test("keeps the file a run of JSON lines, so a recorded sample stays countable", () => {
    const path = sampleFile([]);
    appendSampleRow(path, row({ sessionId: "sess-a" }));
    appendSampleRow(path, row({ sessionId: "sess-b" }));
    const lines = readFileSync(path, "utf-8").trim().split("\n");
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
  });
});

describe("readSampleRows", () => {
  test("refuses a blank line and a duplicate session instead of counting it twice", () => {
    const dir = mkdtempSync(join(tmpdir(), "wrapup-sample-"));
    const blank = join(dir, "blank.jsonl");
    writeFileSync(blank, `${JSON.stringify(row())}\n\n`);
    expect(() => readSampleRows(blank)).toThrow(/blank line/);

    const dup = join(dir, "dup.jsonl");
    writeFileSync(dup, `${JSON.stringify(row())}\n${JSON.stringify(row())}\n`);
    expect(() => readSampleRows(dup)).toThrow(/twice/);
  });
});

describe("summariseWrapupSample", () => {
  test("states counts, not a summary, and gives the share that reached the wrap-up", () => {
    const summary = summariseWrapupSample(fullSample());
    expect(summary.sessions).toBe(20);
    expect(summary.landed).toBe(20);
    // Counts stay available beside the share: the point is to be able to recount them.
    expect(summary.ownerCorrections).toMatchObject({ inTranscript: 40, inWrapup: 38 });
    expect(summary.decisions).toMatchObject({ inTranscript: 40, inWrapup: 40 });
    expect(summary.ownerCorrections.share).toBeCloseTo(0.95, 5);
    expect(summary.decisions.share).toBe(1);
    expect(summary.retainCost).toMatchObject({ total: 24000, perSession: 1200, unit: "tokens" });
  });

  test("a wrap-up that never landed is not counted as one", () => {
    const rows = [
      row({ sessionId: "sess-ok" }),
      row({ sessionId: "sess-queued", wrapupOutcome: "queued", ownerCorrectionsInWrapup: 0, decisionsInWrapup: 0 }),
      row({ sessionId: "sess-error", wrapupOutcome: "error", ownerCorrectionsInWrapup: 0, decisionsInWrapup: 0 }),
    ];
    const summary = summariseWrapupSample(rows);
    expect(summary.sessions).toBe(3);
    expect(summary.landed).toBe(1);
    expect(summary.excluded).toEqual({ queued: 1, error: 1 });
    // Only the landed wrap-up is compared, so a write that may not exist never looks like a miss.
    expect(summary.ownerCorrections).toMatchObject({ inTranscript: 2, inWrapup: 1 });
    expect(summary.decisions).toMatchObject({ inTranscript: 4, inWrapup: 3 });
  });

  test("a share is unknown, not zero, when the sessions held nothing to compare", () => {
    const summary = summariseWrapupSample([
      row({ ownerCorrectionsInTranscript: 0, ownerCorrectionsInWrapup: 0, decisionsInTranscript: 0, decisionsInWrapup: 0 }),
    ]);
    expect(summary.ownerCorrections.share).toBeNull();
    expect(summary.decisions.share).toBeNull();
  });

  test("refuses a sample that mixes units, because a total in two units is no total", () => {
    expect(() =>
      summariseWrapupSample([row({ sessionId: "a" }), row({ sessionId: "b", retainCostUnit: "usd" })]),
    ).toThrow(/unit/);
  });
});

describe("assessWrapupSample", () => {
  test("the experiment is not ready before the sample size and the 14 days exist", () => {
    const short = assessWrapupSample(fullSample().slice(0, 19));
    expect(short.ready).toBe(false);
    expect(short.missing).toBe(1);

    // 20 sessions in one day is not the 14-day experiment the issue asks for.
    const oneDay = fullSample().map((r) => ({ ...r, sampledAt: "2026-12-01" }));
    const sameDay = assessWrapupSample(oneDay);
    expect(sameDay.ready).toBe(false);
    expect(sameDay.reason).toBe("window-too-short");
  });

  test("20 sessions over 14 days is ready", () => {
    const ready = assessWrapupSample(fullSample());
    expect(ready.ready).toBe(true);
    expect(ready.sessions).toBe(WRAPUP_SAMPLE_SIZE);
    expect(ready.windowDays).toBe(EXPERIMENT_MIN_DAYS);
  });

  test("a queued or failed wrap-up does not stand in for one that landed", () => {
    const rows = fullSample().map((r, i) => (i === 0 ? { ...r, wrapupOutcome: "error" as const } : r));
    const assessed = assessWrapupSample(rows);
    expect(assessed.ready).toBe(false);
    expect(assessed.reason).toBe("fewer-landed");
    expect(assessed.landed).toBe(19);
  });

  test("the window is measured over the landed rows the comparison uses, not the excluded ones", () => {
    // 20 wrap-ups that landed on one day plus one error row two weeks later: the comparison covers a
    // single day, so a window stretched by the failed row would call it ready on rows it never sees.
    const rows = fullSample().map((r) => ({ ...r, sampledAt: "2026-12-01" }));
    const withLateError = [...rows, row({ sessionId: "sess-late", sampledAt: "2026-12-14", wrapupOutcome: "error" })];
    const assessed = assessWrapupSample(withLateError);
    expect(assessed.landed).toBe(WRAPUP_SAMPLE_SIZE);
    expect(assessed.windowDays).toBe(1);
    expect(assessed.ready).toBe(false);
    expect(assessed.reason).toBe("window-too-short");

    // Landed rows that do span 14 days are still a 14-day window with a queued row on one end: the
    // last session is excluded, the first is not, so the window is unchanged.
    const spanning = fullSample().map((r, i) =>
      i === WRAPUP_SAMPLE_SIZE - 1 ? { ...r, wrapupOutcome: "queued" as const } : r,
    );
    const stillSpanning = assessWrapupSample(spanning);
    expect(stillSpanning.windowDays).toBe(EXPERIMENT_MIN_DAYS);
  });
});

describe("formatRetentionDecision", () => {
  test("names the decision, the date, the counts and the losses in one wrap-up line", () => {
    const rows = fullSample();
    const summary = summariseWrapupSample(rows);
    const text = formatRetentionDecision({
      decision: "off",
      date: "2026-12-15",
      summary,
      assessment: assessWrapupSample(rows),
    });
    expect(text).toContain("turned off");
    expect(text).toContain("2026-12-15");
    expect(text).toContain("40"); // the corrections that were in the transcripts
    expect(text).toContain("38");
    expect(text).toContain("24000 tokens");
    // What turning transcripts off loses is stated with the decision, never left to memory.
    expect(text).toContain("dialogue-only");
    expect(text).toContain("abruptly");
    expect(text.startsWith("- ")).toBe(true);
  });

  test("keeps transcript retention described as reversible", () => {
    const rows = fullSample();
    const summary = summariseWrapupSample(rows);
    expect(
      formatRetentionDecision({ decision: "keep", date: "2026-12-15", summary, assessment: assessWrapupSample(rows) }),
    ).toContain("reversible");
  });

  test("refuses a decision before the experiment is ready", () => {
    const rows = fullSample().slice(0, 5);
    const summary = summariseWrapupSample(rows);
    expect(() =>
      formatRetentionDecision({ decision: "off", date: "2026-12-15", summary, assessment: assessWrapupSample(rows) }),
    ).toThrow(/not ready/);
  });

  test("refuses a decision when the rows cover less than the 14-day window, even at 20 landed", () => {
    // Counts alone would call 20 sessions read on one afternoon "ready". The rows say otherwise, so
    // the assessment the caller passes in decides, not the summary's totals.
    const rows = fullSample().map((r) => ({ ...r, sampledAt: "2026-12-01" }));
    const summary = summariseWrapupSample(rows);
    expect(summary.sessions).toBe(WRAPUP_SAMPLE_SIZE);
    expect(() =>
      formatRetentionDecision({ decision: "off", date: "2026-12-15", summary, assessment: assessWrapupSample(rows) }),
    ).toThrow(/not ready/);
  });

  test("refuses a decision date that is not a date", () => {
    const rows = fullSample();
    const summary = summariseWrapupSample(rows);
    expect(() =>
      formatRetentionDecision({ decision: "keep", date: "yesterday", summary, assessment: assessWrapupSample(rows) }),
    ).toThrow(/date/);
  });
});

describe("renderSampleTable", () => {
  test("writes one table row per session with every documented field", () => {
    const table = renderSampleTable([row({ sessionId: "sess-a" }), row({ sessionId: "sess-b" })]);
    const lines = table.trim().split("\n");
    expect(lines).toHaveLength(4); // header, separator, two rows
    expect(lines[0]).toContain("ownerCorrectionsInTranscript");
    expect(lines[0]).toContain("wrapupOutcome");
    expect(table).toContain("sess-a");
    expect(table).toContain("sess-b");
  });
});

describe("dates that are not calendar days", () => {
  test("refuses a day the calendar does not have instead of shifting it", () => {
    // Bun parses `2026-02-31` as 3 March: stored as-is, the row would move the 14-day window.
    expect(() => parseSampleRow(row({ sampledAt: "2026-02-31" }))).toThrow(/sampledAt/);
    expect(() => parseSampleRow(row({ sampledAt: "2026-13-01" }))).toThrow(/sampledAt/);
    expect(() => parseSampleRow(row({ sampledAt: "2026-04-31" }))).toThrow(/sampledAt/);
    expect(parseSampleRow(row({ sampledAt: "2026-02-28" })).sampledAt).toBe("2026-02-28");
    expect(parseSampleRow(row({ sampledAt: "2028-02-29" })).sampledAt).toBe("2028-02-29");
  });

  test("the decision date is held to the same calendar", () => {
    const summary = summariseWrapupSample(fullSample());
    const assessment = assessWrapupSample(fullSample());
    expect(() => formatRetentionDecision({ decision: "off", date: "2026-02-31", summary, assessment })).toThrow(/date/);
  });
});

describe("appendSampleRow keeps the sample countable", () => {
  test("refuses a row whose retain cost unit differs from the sample's", () => {
    const path = sampleFile([]);
    appendSampleRow(path, row({ sessionId: "sess-a" }));
    // One total cannot be in two units, so the sample that would mix them is refused at the edge
    // rather than stored and then unreadable by report and decide.
    expect(() => appendSampleRow(path, row({ sessionId: "sess-b", retainCostUnit: "usd" }))).toThrow(/unit/);
    expect(readSampleRows(path)).toHaveLength(1);
  });

  test("a single row may be replaced with another unit, because the sample then still has one", () => {
    const path = sampleFile([]);
    appendSampleRow(path, row({ sessionId: "sess-a" }));
    const stored = appendSampleRow(path, row({ sessionId: "sess-a", retainCostUnit: "usd" }));
    expect(stored).toHaveLength(1);
    expect(readSampleRows(path)[0]!.retainCostUnit).toBe("usd");
  });

  test("a rewrite leaves no temporary file beside the sample", () => {
    const dir = mkdtempSync(join(tmpdir(), "wrapup-sample-"));
    const path = join(dir, "sample.jsonl");
    appendSampleRow(path, row({ sessionId: "sess-a" }));
    appendSampleRow(path, row({ sessionId: "sess-b" }));
    appendSampleRow(path, row({ sessionId: "sess-a", ownerCorrectionsInWrapup: 2 }));
    expect(readdirSync(dir)).toEqual(["sample.jsonl"]);
  });
});

describe("formatRetentionDecision needs the rows' assessment", () => {
  test("does not infer a 14-day window it was not given", () => {
    // Twenty landed rows read on one day carries no window: the summary alone cannot say, so a
    // caller that does not pass the assessment is refused rather than handed a fabricated ready.
    const rows = fullSample().map((r) => ({ ...r, sampledAt: "2026-12-01" }));
    const summary = summariseWrapupSample(rows);
    expect(() => formatRetentionDecision({ decision: "off", date: "2026-12-15", summary } as never)).toThrow();
    expect(() =>
      formatRetentionDecision({ decision: "off", date: "2026-12-15", summary, assessment: assessWrapupSample(rows) }),
    ).toThrow(/not ready/);
  });
});
