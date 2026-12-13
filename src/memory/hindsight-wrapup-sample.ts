import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { wrapupDocumentId } from "./hindsight-wrapup";

/**
 * The 20-session comparison that decides whether raw transcript retention is still needed
 * (rfcclub/anima#674).
 *
 * The wrap-up writer already landed; what decides the next step is a measurement. This module is
 * the record of that measurement, not the measurement itself: it holds the counts per session, so
 * the share of owner corrections and of decisions that reach the wrap-up can be recomputed from the
 * table rather than trusted from a prose summary. Nothing here turns transcript retention off:
 * `formatRetentionDecision` only states a decision an agent already made, with the numbers behind it.
 *
 * The rows are a JSON-lines file, one row per session. A second row for the same session replaces
 * the first: like the wrap-up document, the session is the identity, so re-reading a session updates
 * its row instead of counting it twice.
 */

/** The sample size the issue names before anything is turned off. */
export const WRAPUP_SAMPLE_SIZE = 20;

/** Transcript retention stays on for at least this long before the comparison decides. */
export const EXPERIMENT_MIN_DAYS = 14;

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A `YYYY-MM-DD` day the calendar actually has. `Date.parse` is not enough on its own: Bun reads
 * `2026-02-31` as 3 March rather than refusing it, so a typo would be stored as a different day and
 * move the 14-day window. Round-tripping the parsed day back to text refuses that.
 */
function calendarDay(value: unknown, field: string): string {
  if (typeof value !== "string" || !DATE.test(value)) {
    throw new Error(`wrap-up sample: ${field} must be a YYYY-MM-DD date, got ${String(value)}`);
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) {
    throw new Error(`wrap-up sample: ${field} must be a day the calendar has, got ${value}`);
  }
  return value;
}

/** A wrap-up write that may not exist is not a wrap-up the comparison can count. */
const OUTCOMES = new Set<WrapupSampleRow["wrapupOutcome"]>(["ok", "queued", "error"]);

/** What the transcript retain cost: tokens are what the bank reports; usd is what a ledger records. */
const COST_UNITS = new Set<WrapupSampleRow["retainCostUnit"]>(["tokens", "usd"]);

export interface WrapupSampleRow {
  sessionId: string;
  /** The day the session was read, `YYYY-MM-DD`: the window is measured from these. */
  sampledAt: string;
  ownerCorrectionsInTranscript: number;
  ownerCorrectionsInWrapup: number;
  decisionsInTranscript: number;
  decisionsInWrapup: number;
  retainCost: number;
  retainCostUnit: "tokens" | "usd";
  /** `ok` is a stored wrap-up; `queued` and `error` are not, so neither is compared as one. */
  wrapupOutcome: "ok" | "queued" | "error";
}

function wholeNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(`wrap-up sample: ${field} must be a whole number, got ${String(value)}`);
  }
  return value;
}

function nonNegative(value: unknown, field: string): number {
  const n = wholeNumber(value, field);
  if (n < 0) throw new Error(`wrap-up sample: ${field} must not be negative, got ${n}`);
  return n;
}

/**
 * One row, checked. The counts are kept as recorded; a wrap-up that states more than the session
 * held is refused rather than stored, because it is a transcription error and a share computed from
 * it would be wrong in the direction that flatters the wrap-up.
 */
export function parseSampleRow(input: unknown): WrapupSampleRow {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("wrap-up sample: a row must be an object");
  }
  const raw = input as Record<string, unknown>;

  const sessionId = raw["sessionId"];
  if (typeof sessionId !== "string") {
    throw new Error(`wrap-up sample: sessionId must be a session id, got ${String(sessionId)}`);
  }
  // The sample names the same session its wrap-up is keyed on, so it is validated by that rule
  // rather than a second copy of it: a session no wrap-up could be keyed on cannot be sampled.
  try {
    wrapupDocumentId(sessionId);
  } catch {
    throw new Error(`wrap-up sample: sessionId must be a session id, got ${sessionId}`);
  }
  const sampledAt = calendarDay(raw["sampledAt"], "sampledAt");

  const ownerCorrectionsInTranscript = nonNegative(raw["ownerCorrectionsInTranscript"], "ownerCorrectionsInTranscript");
  const ownerCorrectionsInWrapup = nonNegative(raw["ownerCorrectionsInWrapup"], "ownerCorrectionsInWrapup");
  const decisionsInTranscript = nonNegative(raw["decisionsInTranscript"], "decisionsInTranscript");
  const decisionsInWrapup = nonNegative(raw["decisionsInWrapup"], "decisionsInWrapup");

  if (ownerCorrectionsInWrapup > ownerCorrectionsInTranscript) {
    throw new Error(
      `wrap-up sample: owner corrections in the wrap-up (${ownerCorrectionsInWrapup}) exceed those in the transcript (${ownerCorrectionsInTranscript})`,
    );
  }
  if (decisionsInWrapup > decisionsInTranscript) {
    throw new Error(
      `wrap-up sample: decisions in the wrap-up (${decisionsInWrapup}) exceed those in the transcript (${decisionsInTranscript})`,
    );
  }

  const retainCost = raw["retainCost"];
  if (typeof retainCost !== "number" || !Number.isFinite(retainCost) || retainCost < 0) {
    throw new Error(`wrap-up sample: retainCost must be a number of zero or more, got ${String(retainCost)}`);
  }
  const retainCostUnit = raw["retainCostUnit"];
  if (typeof retainCostUnit !== "string" || !COST_UNITS.has(retainCostUnit as WrapupSampleRow["retainCostUnit"])) {
    throw new Error(`wrap-up sample: retainCostUnit must be one of ${[...COST_UNITS].join(", ")}, got ${String(retainCostUnit)}`);
  }

  const wrapupOutcome = raw["wrapupOutcome"];
  if (typeof wrapupOutcome !== "string" || !OUTCOMES.has(wrapupOutcome as WrapupSampleRow["wrapupOutcome"])) {
    throw new Error(`wrap-up sample: wrapupOutcome must be one of ${[...OUTCOMES].join(", ")}, got ${String(wrapupOutcome)}`);
  }

  return {
    sessionId,
    sampledAt,
    ownerCorrectionsInTranscript,
    ownerCorrectionsInWrapup,
    decisionsInTranscript,
    decisionsInWrapup,
    retainCost,
    retainCostUnit: retainCostUnit as WrapupSampleRow["retainCostUnit"],
    wrapupOutcome: wrapupOutcome as WrapupSampleRow["wrapupOutcome"],
  };
}

/** Every row in the file, checked; a blank line or a repeated session is refused, not skipped. */
export function readSampleRows(path: string): WrapupSampleRow[] {
  const text = readFileSync(path, "utf-8");
  const lines = text.split("\n");
  // A trailing newline is the file's shape, not a blank row; anything else is a broken record.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const rows: WrapupSampleRow[] = [];
  const seen = new Set<string>();
  for (const [i, line] of lines.entries()) {
    if (line.trim() === "") throw new Error(`wrap-up sample: blank line ${i + 1} in ${path}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`wrap-up sample: line ${i + 1} is not JSON`);
    }
    const row = parseSampleRow(parsed);
    if (seen.has(row.sessionId)) {
      throw new Error(`wrap-up sample: session ${row.sessionId} is recorded twice; appendSampleRow replaces a row instead`);
    }
    seen.add(row.sessionId);
    rows.push(row);
  }
  return rows;
}

/**
 * Record one session's reading. The row is validated first, then written; a session already in the
 * file has its row replaced, so re-reading a session updates the table instead of adding a second
 * count of it. The rewrite goes to a temporary file in the same directory and is renamed over the
 * sample, so the file is JSON lines at every moment and a run interrupted mid-write leaves the
 * previous rows readable.
 */
export function appendSampleRow(path: string, row: WrapupSampleRow): WrapupSampleRow[] {
  const checked = parseSampleRow(row);
  let existing: WrapupSampleRow[];
  try {
    existing = readSampleRows(path);
  } catch (error) {
    // A missing file is an empty record; a broken one must not be silently replaced.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") existing = [];
    else throw error;
  }
  const kept = existing.filter((r) => r.sessionId !== checked.sessionId);
  kept.push(checked);
  // The sample is one total, so it is one unit: a row in a second unit would leave `report` and
  // `decide` unable to read the file at all. Replacing the only row may change the unit.
  const units = new Set(kept.map((r) => r.retainCostUnit));
  if (units.size > 1) {
    throw new Error(
      `wrap-up sample: the sample is recorded in ${[...units].join(", ")}; a row in another unit would make its total no total`,
    );
  }
  if (existing.length === 0) {
    appendFileSync(path, JSON.stringify(checked) + "\n", "utf-8");
    return kept;
  }
  // Rewrite beside the file and rename over it: an append cannot replace the earlier row for the
  // same session, and a truncate-then-write would lose every row if the run died in between.
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, kept.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf-8");
  renameSync(tmp, path);
  return kept;
}

export interface CountShare {
  inTranscript: number;
  inWrapup: number;
  /** `inWrapup / inTranscript`, or null when the sessions held nothing to compare. */
  share: number | null;
}

export interface WrapupSampleSummary {
  sessions: number;
  /** Sessions whose wrap-up is `ok`: only those are compared as a wrap-up that exists. */
  landed: number;
  excluded: { queued: number; error: number };
  ownerCorrections: CountShare;
  decisions: CountShare;
  retainCost: { total: number; perSession: number; unit: "tokens" | "usd" };
}

function shareOf(inWrapup: number, inTranscript: number): number | null {
  return inTranscript === 0 ? null : inWrapup / inTranscript;
}

/**
 * The counts, not a summary of them: every total here is recomputable from `renderSampleTable`, and
 * a share stays null rather than reading as zero when the sessions held nothing to compare. A
 * wrap-up that is `queued` or `error` is not counted as one — comparing a document that may not
 * exist as if it were a miss would decide the experiment on a failed write.
 */
export function summariseWrapupSample(rows: WrapupSampleRow[]): WrapupSampleSummary {
  const units = new Set(rows.map((r) => r.retainCostUnit));
  if (units.size > 1) {
    throw new Error(`wrap-up sample: the rows mix retainCost units (${[...units].join(", ")}); a total in two units is no total`);
  }

  const landed = rows.filter((r) => r.wrapupOutcome === "ok");
  const total = (pick: (row: WrapupSampleRow) => number) => landed.reduce((sum, r) => sum + pick(r), 0);
  const ownerCorrections = {
    inTranscript: total((r) => r.ownerCorrectionsInTranscript),
    inWrapup: total((r) => r.ownerCorrectionsInWrapup),
  };
  const decisions = {
    inTranscript: total((r) => r.decisionsInTranscript),
    inWrapup: total((r) => r.decisionsInWrapup),
  };
  // The cost is what every sampled session's transcript retain cost, landed wrap-up or not: turning
  // transcripts off saves it for all of them.
  const costTotal = rows.reduce((sum, r) => sum + r.retainCost, 0);
  const unit = units.size === 1 ? [...units][0]! : "tokens";

  return {
    sessions: rows.length,
    landed: landed.length,
    excluded: {
      queued: rows.filter((r) => r.wrapupOutcome === "queued").length,
      error: rows.filter((r) => r.wrapupOutcome === "error").length,
    },
    ownerCorrections: { ...ownerCorrections, share: shareOf(ownerCorrections.inWrapup, ownerCorrections.inTranscript) },
    decisions: { ...decisions, share: shareOf(decisions.inWrapup, decisions.inTranscript) },
    retainCost: {
      total: Math.round(costTotal * 1e6) / 1e6,
      perSession: rows.length === 0 ? 0 : Math.round((costTotal / rows.length) * 1e6) / 1e6,
      unit,
    },
  };
}

export interface SampleAssessment {
  ready: boolean;
  sessions: number;
  landed: number;
  /** Calendar days covered by the rows, counted inclusively: 14 rows on 14 days is a 14-day window. */
  windowDays: number;
  /** Sessions still needed before the sample size is met. */
  missing: number;
  reason?: "fewer-sessions" | "fewer-landed" | "window-too-short";
}

/**
 * Whether the experiment exists yet: the sample size, enough wrap-ups that actually landed, and a
 * window of the 14 days it was meant to run over. 20 sessions read on one day is not that
 * experiment, so the window is checked as well as the count.
 */
export function assessWrapupSample(rows: WrapupSampleRow[]): SampleAssessment {
  const landedRows = rows.filter((r) => r.wrapupOutcome === "ok");
  const landed = landedRows.length;
  // The window is measured over the rows the comparison actually uses: `summariseWrapupSample`
  // compares only the landed wrap-ups, so a `queued` or `error` row must not stretch the window on
  // its own. Otherwise one failed wrap-up sampled weeks later would call a one-day sample ready.
  const days = landedRows.map((r) => Date.parse(r.sampledAt));
  // Inclusive: a row on 1 December and one on 14 December cover 14 calendar days, which is the
  // window the experiment names. A difference alone would call that 13 and demand a 15th day.
  const windowDays = days.length === 0 ? 0 : Math.floor((Math.max(...days) - Math.min(...days)) / 86_400_000) + 1;
  const missing = Math.max(0, WRAPUP_SAMPLE_SIZE - rows.length);

  if (rows.length < WRAPUP_SAMPLE_SIZE) return { ready: false, sessions: rows.length, landed, windowDays, missing, reason: "fewer-sessions" };
  if (landed < WRAPUP_SAMPLE_SIZE) return { ready: false, sessions: rows.length, landed, windowDays, missing: 0, reason: "fewer-landed" };
  if (windowDays < EXPERIMENT_MIN_DAYS) return { ready: false, sessions: rows.length, landed, windowDays, missing: 0, reason: "window-too-short" };
  return { ready: true, sessions: rows.length, landed, windowDays, missing: 0 };
}

const TABLE_COLUMNS = [
  "sessionId",
  "sampledAt",
  "ownerCorrectionsInTranscript",
  "ownerCorrectionsInWrapup",
  "decisionsInTranscript",
  "decisionsInWrapup",
  "retainCost",
  "retainCostUnit",
  "wrapupOutcome",
] as const;

/** The recorded table, so a reader can recount every total in the summary. */
export function renderSampleTable(rows: WrapupSampleRow[]): string {
  const header = `| ${TABLE_COLUMNS.join(" | ")} |`;
  const separator = `| ${TABLE_COLUMNS.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => `| ${TABLE_COLUMNS.map((column) => String(row[column])).join(" | ")} |`);
  return [`${header}`, separator, ...body].join("\n");
}

/** Percent with one decimal, for a share that exists; "unknown" rather than a fake 0%. */
function percent(share: number | null): string {
  return share === null ? "unknown" : `${Math.round(share * 1000) / 10}%`;
}

export interface RetentionDecisionInput {
  /** `off` turns transcript retention off for the banks; `keep` leaves it on. */
  decision: "off" | "keep";
  /** The day the decision was made, `YYYY-MM-DD`. */
  date: string;
  summary: WrapupSampleSummary;
  /**
   * The readiness of the sample the summary was computed from. The summary alone cannot show the
   * 14-day window, so it is required: a decision must not be handed a window no row supports.
   */
  assessment: SampleAssessment;
}

/**
 * One line for the `Decisions made and why` section: the decision, the date, the counts behind it and
 * what turning transcripts off loses. It refuses an experiment that is not ready and a date that is
 * not one, so a decision cannot be recorded before its evidence exists or without saying when it was
 * made. It states what is lost and that the change is reversible; it does not itself change a config.
 */
export function formatRetentionDecision(input: RetentionDecisionInput): string {
  calendarDay(input.date, "the decision date");
  if (input.decision !== "off" && input.decision !== "keep") {
    throw new Error(`wrap-up sample: the decision must be "off" or "keep", got ${String(input.decision)}`);
  }
  // Required, so a caller cannot hand in the summary alone: the counts say twenty sessions landed,
  // not that they span the 14 days, and a window inferred from them would be a fabricated one.
  const assessment: SampleAssessment | undefined = input.assessment;
  if (assessment === undefined) {
    throw new Error("wrap-up sample: the decision needs the assessment of the rows it was computed from, not only the summary");
  }
  if (!assessment.ready) {
    throw new Error(`wrap-up sample: the experiment is not ready (${assessment.reason}); a decision needs its counts`);
  }

  const { ownerCorrections: corrections, decisions, retainCost } = input.summary;
  const costs = `${retainCost.total} ${retainCost.unit} over ${input.summary.sessions} sessions (${retainCost.perSession} ${retainCost.unit} each)`;
  const action =
    input.decision === "off"
      ? `turned off transcript retention (\`retainSessions: false\`) for the banks I work in; git ingest, pages and the memory tools keep working`
      : "kept transcript retention on";
  return [
    `- ${input.date}: ${action}.`,
    `  - Owner corrections reaching the wrap-up: ${corrections.inWrapup} of ${corrections.inTranscript} (${percent(corrections.share)}); decisions: ${decisions.inWrapup} of ${decisions.inTranscript} (${percent(decisions.share)}).`,
    `  - Retain cost behind that: ${costs}; ${input.summary.landed} of ${input.summary.sessions} wrap-ups landed, ${input.summary.excluded.queued} queued and ${input.summary.excluded.error} failed and so not counted.`,
    "  - Lost by turning transcripts off: dialogue-only decisions and owner corrections that were not written down, and sessions that ended abruptly and never reached a wrap-up.",
    "  - The change is reversible: setting `retainSessions` back on restores transcript retention.",
  ].join("\n");
}

