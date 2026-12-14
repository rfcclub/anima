#!/usr/bin/env bun
/**
 * Record and read the 20-session comparison that decides whether transcript retention is still
 * needed (rfcclub/anima#674).
 *
 * Run:
 *   bun scripts/hindsight-wrapup-sample.ts record --sample <sample.jsonl> --session <id> \
 *     --sampled-at <YYYY-MM-DD> --owner-corrections-in-transcript <n> --owner-corrections-in-wrapup <n> \
 *     --decisions-in-transcript <n> --decisions-in-wrapup <n> --retain-cost <n> \
 *     [--retain-cost-unit tokens|usd] --wrapup-outcome ok|queued|error
 *   bun scripts/hindsight-wrapup-sample.ts report --sample <sample.jsonl>
 *   bun scripts/hindsight-wrapup-sample.ts decide --sample <sample.jsonl> --decision off|keep --date <YYYY-MM-DD>
 *
 * `record` prints the row it stored. `report` prints the counts, the table and whether the experiment
 * is ready yet. `decide` prints the one `Decisions made and why` line, and refuses a decision the
 * experiment does not support. Nothing here changes a config: turning transcript retention off is a
 * separate, owner-visible edit to `retainSessions`.
 */
import {
  appendSampleRow,
  assessWrapupSample,
  formatRetentionDecision,
  parseSampleRow,
  readSampleRows,
  renderSampleTable,
  summariseWrapupSample,
  type WrapupSampleRow,
} from "../src/memory/hindsight-wrapup-sample";

const USAGE = [
  "usage: hindsight-wrapup-sample.ts <record|report|decide> --sample <sample.jsonl> [options]",
  "",
  "  record  --session <id> --sampled-at <YYYY-MM-DD>",
  "          --owner-corrections-in-transcript <n> --owner-corrections-in-wrapup <n>",
  "          --decisions-in-transcript <n> --decisions-in-wrapup <n>",
  "          --retain-cost <n> [--retain-cost-unit tokens|usd] --wrapup-outcome ok|queued|error",
  "  report  prints the counts, the table and whether the experiment is ready",
  "  decide  --decision off|keep --date <YYYY-MM-DD>",
].join("\n");

/** Value of `--name`, or undefined; the last occurrence wins like every other CLI here. */
function arg(name: string): string | undefined {
  const i = process.argv.lastIndexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Every `--flag` the caller passed, so an unknown one is refused instead of silently ignored. */
function flags(): string[] {
  return process.argv.slice(2).filter((a) => a.startsWith("--")).map((a) => a.slice(2));
}

const KNOWN: Record<string, string[]> = {
  record: [
    "sample", "session", "sampled-at", "owner-corrections-in-transcript", "owner-corrections-in-wrapup",
    "decisions-in-transcript", "decisions-in-wrapup", "retain-cost", "retain-cost-unit", "wrapup-outcome",
  ],
  report: ["sample"],
  decide: ["sample", "decision", "date"],
};

const action = process.argv[2];
// `Object.hasOwn`, not `in`: `in` follows the prototype chain, so `toString` or `constructor` would
// pass as an action and then have no flag list to check against.
if (!action || !Object.hasOwn(KNOWN, action)) {
  console.error(USAGE);
  process.exit(2);
}

const allowed = KNOWN[action]!;
const unknown = flags().filter((flag) => !allowed.includes(flag));
if (unknown.length > 0) {
  console.error(`unknown flag${unknown.length === 1 ? "" : "s"} for ${action}: ${unknown.map((f) => `--${f}`).join(", ")}`);
  console.error(USAGE);
  process.exit(2);
}

const sample = arg("sample");
if (!sample) {
  console.error(`--sample <sample.jsonl> is required`);
  console.error(USAGE);
  process.exit(2);
}

/**
 * A count flag as a number; a missing or non-numeric one is the caller's mistake, reported by
 * `parseSampleRow`. The text must be the number: `Number("")` is `0` and `Number("0x10")` is `16`,
 * so an unset shell variable or a hex spelling would otherwise be stored as a count nobody entered.
 */
function countArg(name: string): unknown {
  const raw = arg(name);
  if (raw === undefined) return undefined;
  if (!/^-?\d+$/.test(raw.trim())) return raw;
  return Number(raw.trim());
}

/** A cost flag as a number: it may have a fraction, but it must still be the number it says it is. */
function costArg(name: string): unknown {
  const raw = arg(name);
  if (raw === undefined) return undefined;
  if (!/^-?\d+(\.\d+)?$/.test(raw.trim())) return raw;
  return Number(raw.trim());
}

/** One JSON outcome per run: a failure is a reason and exit 1, never an unwound stack trace. */
function fail(stage: string, error: unknown): never {
  const reason = error instanceof Error ? error.message : String(error);
  console.log(JSON.stringify({ outcome: "error", stage, reason }));
  console.error(reason);
  process.exit(1);
}

/**
 * The sample as recorded. Only `record` creates it: a missing file is a mistyped `--sample` path,
 * which would otherwise print a 0-session report instead of naming the file that is not there.
 */
function rows(): WrapupSampleRow[] {
  try {
    return readSampleRows(sample!);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      fail("read", new Error(`no sample at ${sample}: record a row before reporting on it`));
    }
    fail("read", error);
  }
}

if (action === "record") {
  const sessionId = arg("session");
  if (!sessionId) {
    console.error("record needs --session <id>");
    console.error(USAGE);
    process.exit(2);
  }
  let row: WrapupSampleRow;
  try {
    row = parseSampleRow({
      sessionId,
      sampledAt: arg("sampled-at"),
      ownerCorrectionsInTranscript: countArg("owner-corrections-in-transcript"),
      ownerCorrectionsInWrapup: countArg("owner-corrections-in-wrapup"),
      decisionsInTranscript: countArg("decisions-in-transcript"),
      decisionsInWrapup: countArg("decisions-in-wrapup"),
      retainCost: costArg("retain-cost"),
      // Tokens are what the bank reports, so a caller that does not say otherwise means tokens.
      retainCostUnit: arg("retain-cost-unit") ?? "tokens",
      wrapupOutcome: arg("wrapup-outcome"),
    });
  } catch (error) {
    fail("record", error);
  }
  let stored: WrapupSampleRow[];
  try {
    stored = appendSampleRow(sample, row);
  } catch (error) {
    fail("record", error);
  }
  console.log(JSON.stringify({ outcome: "recorded", row, sessions: stored.length }));
} else if (action === "report") {
  const read = rows();
  console.log(JSON.stringify(buildReport(read), null, 2));
} else {
  const decision = arg("decision");
  if (decision !== "off" && decision !== "keep") {
    console.error(`decide needs --decision off|keep, got ${String(decision)}`);
    console.error(USAGE);
    process.exit(2);
  }
  let line: string;
  try {
    // The rows are read once: the window the experiment requires is only visible in them.
    const sampleRows = rows();
    line = formatRetentionDecision({
      decision,
      date: arg("date") ?? "",
      summary: summariseWrapupSample(sampleRows),
      assessment: assessWrapupSample(sampleRows),
    });
  } catch (error) {
    fail("decide", error);
  }
  console.log(line);
}

/** The counts, the table they came from and whether the sample yet is the experiment. */
function buildReport(input: WrapupSampleRow[]): Record<string, unknown> {
  let summary;
  try {
    summary = summariseWrapupSample(input);
  } catch (error) {
    // A sample that mixes units has no total; report it as the failure it is rather than as counts.
    fail("report", error);
  }
  return {
    outcome: "report",
    summary,
    assessment: assessWrapupSample(input),
    table: renderSampleTable(input),
    // The path is echoed so the output names the record it was computed from.
    sample: sample!,
  };
}
