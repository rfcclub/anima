/**
 * Work-lane telemetry (rfcclub/anima#715).
 *
 * One local record per ended work session and one per ended work, written while the lane runs, and a windowed
 * report that aggregates them per adapter, per author and per model. Records hold counts and enumerated facts only:
 * no prompt text, model output, file contents or secret values, and nothing leaves the machine.
 *
 * `testsRun` and `testsPassed` stay in the schema and are always `null`: test run and pass counts are not measured
 * (rfcclub/anima#817). `null` means "not measured", never zero; do not read it as "no tests ran".
 *
 * Recording never moves a session: the recorder catches every failure, logs it and returns, so a broken cost
 * database or a misconfigured tree read leaves the session's result exactly as it was.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ConsumerLog } from "../mesh-jobs/consumer";
import { resolveCostDbPath } from "../cost/logger";
import { createPricer, type PricingConfig } from "../cost/pricing";
import { parseRange } from "../cost/reporter";
import type { SessionRecord, SessionTelemetry, WorkOutcomeTelemetry, WorkRecord, WorkStore } from "./store";
import type { TreeRead } from "./stops";

/**
 * What the cost ledger knows about one session: the calls it made and what they used. `complete` says whether every
 * linked call reported complete usage; when it did not, the token and cost totals are `null` rather than a subtotal
 * that would pass for the whole (the ledger marks such calls `partial` / `unknown`). Latency and the call count are
 * measured either way.
 */
export interface SessionCost {
  complete: boolean;
  modelMs: number;
  modelCalls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costUsd: number | null;
}

/**
 * Reads one session's cost-ledger rows (`provider_calls` joined to `token_usage` by `work_id` and `session_no`).
 * A missing, locked or unmigrated ledger is `null`: an unobserved fact, never a guess.
 */
export function sessionCostReader(
  path: string = resolveCostDbPath(process.env),
  loadPricing?: () => PricingConfig,
): (workId: string, sessionNo: number) => SessionCost | null {
  return (workId, sessionNo) => {
    if (path === ":memory:" || !existsSync(path)) return null;
    const db = new Database(path, { readonly: true });
    try {
      const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
        .map((t) => t.name);
      if (!tables.includes("provider_calls") || !tables.includes("token_usage")) return null;
      // The ledger's `coverage` is what decides whether a call's usage is known at all. A call counts as fully
      // measured only when it is `complete` *and* its detail rows carry every count: a call marked complete whose
      // usage row is missing, or holds a NULL count, still has usage nobody observed, so it is incomplete too.
      const parents = db
        .query(
          `SELECT COUNT(*) AS calls, COALESCE(SUM(p.latency_ms), 0) AS modelMs,
                  COALESCE(SUM(CASE WHEN p.coverage <> 'complete'
                    OR NOT EXISTS (SELECT 1 FROM token_usage u WHERE u.call_id = p.call_id)
                    OR EXISTS (SELECT 1 FROM token_usage u WHERE u.call_id = p.call_id
                               AND (u.input_tokens IS NULL OR u.output_tokens IS NULL
                                    OR u.cache_read_tokens IS NULL OR u.cache_write_tokens IS NULL))
                    THEN 1 ELSE 0 END), 0) AS incomplete
           FROM provider_calls p
           WHERE p.work_id = ? AND p.session_no = ?`,
        )
        .get(workId, sessionNo) as { calls: number; modelMs: number; incomplete: number } | null;
      if (!parents || parents.calls === 0) return null;
      if (parents.incomplete !== 0) {
        // Nothing is summed at all here: a subtotal of the calls that did report would pass for the session's own
        // total in a mixed session. Latency and the call count are measured either way, so they stay.
        return {
          complete: false, modelMs: parents.modelMs, modelCalls: parents.calls,
          inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null,
        };
      }
      const rows = db
        .query(
          `SELECT u.provider, u.model, u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_write_tokens
           FROM provider_calls p LEFT JOIN token_usage u ON u.call_id = p.call_id
           WHERE p.work_id = ? AND p.session_no = ?`,
        )
        .all(workId, sessionNo) as Array<{
          provider: string | null; model: string | null; input_tokens: number | null; output_tokens: number | null;
          cache_read_tokens: number | null; cache_write_tokens: number | null;
        }>;
      const pricer = createPricer(loadPricing);
      let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cost = 0;
      for (const r of rows) {
        const i = r.input_tokens ?? 0, o = r.output_tokens ?? 0, cr = r.cache_read_tokens ?? 0, cw = r.cache_write_tokens ?? 0;
        input += i; output += o; cacheRead += cr; cacheWrite += cw;
        cost += pricer.cost(i, o, cr, cw, r.provider ?? "unknown", r.model ?? "unknown");
      }
      return {
        complete: true, modelMs: parents.modelMs, modelCalls: parents.calls,
        inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite,
        costUsd: Math.round(cost * 10000) / 10000,
      };
    } catch {
      return null;
    } finally {
      db.close();
    }
  };
}

export interface SessionTelemetryInput {
  work: WorkRecord;
  session: SessionRecord;
  adapter: string;
  kind: "start-work" | "revise";
  /** The model the session ran; defaults to the work's pinned model. */
  model?: string;
}

export interface SessionTelemetryDeps {
  store: Pick<WorkStore, "getSessionTelemetry" | "recordSessionTelemetry">;
  /** Injectable so a test can make it throw; the default reads the cost ledger. */
  readCost?: (workId: string, sessionNo: number) => SessionCost | null;
  /** Read-only git on the work tree, for the commits and files the session added. */
  read?: TreeRead;
  /** The commit the work branched from; `null` when the host has no trusted record of it. */
  baseSha?: (work: WorkRecord) => string | null;
  /**
   * The commit a session started from: the trusted stop head of the session before it, so each session counts only
   * its own commits and files (rfcclub/anima#715). `{ ok: true, sha: null }` means the work's own base; `{ ok: false }`
   * means that boundary cannot be trusted, and the session records no tree facts rather than the whole work's.
   */
  sessionStart?: (workId: string, sessionNo: number) => { ok: true; sha: string | null } | { ok: false };
  log?: ConsumerLog;
}

/**
 * Records one ended session, once. A session already recorded is left alone (a repeat is a no-op), and a failure
 * to record is logged and swallowed: the session's own outcome never depends on telemetry.
 */
export function createSessionTelemetryRecorder(
  deps: SessionTelemetryDeps,
): (input: SessionTelemetryInput) => SessionTelemetry | null {
  const log: ConsumerLog = deps.log ?? (() => {});
  return (input) => {
    try {
      const existing = deps.store.getSessionTelemetry(input.session.sessionId);
      if (existing) return existing;
      const started = Date.parse(input.session.startedAt);
      const ended = input.session.endedAt ? Date.parse(input.session.endedAt) : Date.now();
      const wallMs = Number.isFinite(started) && Number.isFinite(ended) ? Math.max(0, ended - started) : 0;
      const diff = treeDiff(deps, input.work, input.session.no);
      const record: SessionTelemetry = {
        sessionId: input.session.sessionId,
        workId: input.work.workId,
        no: input.session.no,
        author: input.work.author,
        adapter: input.adapter,
        model: input.model ?? input.work.model,
        kind: input.kind,
        at: input.session.endedAt ?? new Date().toISOString(),
        wallMs,
        modelMs: null, modelCalls: null, inputTokens: null, outputTokens: null,
        cacheReadTokens: null, cacheWriteTokens: null, costUsd: null,
        iterations: input.session.iterations,
        stopCause: input.session.stopCause ?? "unknown",
        commits: diff?.commits ?? null,
        filesChanged: diff?.files ?? null,
        // Not measured (rfcclub/anima#817): null means "not measured", never zero.
        testsRun: null,
        testsPassed: null,
        // Set when the pull request is recorded (`WorkStore.recordPullRequest`), which happens after the session ends.
        openedPr: false,
        updatedPr: false,
      };
      const cost = input.session.endedAt ? safeCost(deps, input.work.workId, input.session.no, log) : null;
      if (cost) {
        // Latency and calls are measured even when the usage is not; tokens and cost stay null when the ledger is
        // incomplete, so a subtotal is never recorded as the session's own total.
        record.modelMs = cost.modelMs;
        record.modelCalls = cost.modelCalls;
        record.inputTokens = cost.inputTokens;
        record.outputTokens = cost.outputTokens;
        record.cacheReadTokens = cost.cacheReadTokens;
        record.cacheWriteTokens = cost.cacheWriteTokens;
        record.costUsd = cost.costUsd;
      }
      if (!deps.store.recordSessionTelemetry(record)) throw new Error("the telemetry record was not written");
      return record;
    } catch (error) {
      log("error", "work session telemetry could not be written", {
        workId: input.work.workId, no: input.session.no, error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };
}

function safeCost(
  deps: SessionTelemetryDeps, workId: string, sessionNo: number, log: ConsumerLog,
): SessionCost | null {
  if (!deps.readCost) return null;
  try {
    return deps.readCost(workId, sessionNo);
  } catch (error) {
    log("error", "work session cost could not be read", {
      workId, no: sessionNo, error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Commits and changed paths this session added, from its own starting point to the current head; names are counted,
 * never stored. The starting point is the trusted stop head of the previous session, so the first session's work is
 * never re-charged to every later one; when that boundary cannot be trusted the diff is unknown, not cumulative.
 */
function treeDiff(
  deps: SessionTelemetryDeps, work: WorkRecord, sessionNo: number,
): { commits: number | null; files: number } | null {
  if (!deps.read) return null;
  let base: string | null;
  try {
    const boundary = deps.sessionStart?.(work.workId, sessionNo);
    if (boundary && !boundary.ok) return null;
    base = boundary?.sha ?? deps.baseSha?.(work) ?? null;
  } catch {
    return null;
  }
  if (!base) return null;
  const tree = join(work.root, "tree");
  try {
    const commits = Number(deps.read(tree, ["rev-list", "--count", `${base}..HEAD`]).trim());
    const numstat = deps.read(tree, ["diff", "--numstat", `${base}..HEAD`]);
    return {
      commits: Number.isSafeInteger(commits) && commits >= 0 ? commits : null,
      files: numstat.split("\n").filter((line) => line.trim().length > 0).length,
    };
  } catch {
    return null;
  }
}

// ---- the lane report ------------------------------------------------------------

export interface LaneAggregate {
  key: string;
  sessions: number;
  works: number;
  wallMs: number;
  /** Model time and call count; `null` when any session in the group did not record them. */
  modelMs: number | null;
  modelCalls: number | null;
  /**
   * Usage totals for the group; `null` when any session in it had usage the ledger could not state (no ledger row, or
   * a `partial` / `unknown` call). A subtotal of the measured sessions must never read as the group's own total, so an
   * incomplete group states no total at all rather than a definite number that is too low.
   */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costUsd: number | null;
  /** Sessions in the group whose usage the ledger could not state; non-zero exactly when the totals above are null. */
  unknownCostSessions: number;
  /** Share of the group's sessions that ended at the deadline, 0 when the group has none. */
  deadlineShare: number;
  stopCauses: Record<string, number>;
}

export interface LaneOutcomeSummary {
  accepted: number;
  blocked: number;
  closed: number;
  /** Sessions per work that ended at a pull request, over the accepted works; null when none was accepted. */
  sessionsPerAcceptedWork: number | null;
  /** Mean time from approval to the first pull request, over the works that recorded one. */
  meanApprovalToPrMs: number | null;
  /** Mean time from approval to the merge, over the accepted works. */
  meanApprovalToMergeMs: number | null;
  meanReviewRounds: number | null;
}

export interface LaneReport {
  window: { since?: string; until?: string };
  perAdapter: LaneAggregate[];
  perAuthor: LaneAggregate[];
  perModel: LaneAggregate[];
  outcomes: LaneOutcomeSummary;
}

const EMPTY_OUTCOMES: LaneOutcomeSummary = {
  accepted: 0, blocked: 0, closed: 0, sessionsPerAcceptedWork: null, meanApprovalToPrMs: null, meanApprovalToMergeMs: null,
  meanReviewRounds: null,
};

/** Aggregates stored records over a window. Pure: the same records always give the same report. */
export function buildLaneReport(
  sessions: SessionTelemetry[],
  outcomes: WorkOutcomeTelemetry[],
  window: { since?: string; until?: string } = {},
): LaneReport {
  return {
    window: { ...(window.since ? { since: window.since } : {}), ...(window.until ? { until: window.until } : {}) },
    perAdapter: aggregate(sessions, (r) => r.adapter),
    perAuthor: aggregate(sessions, (r) => r.author),
    perModel: aggregate(sessions, (r) => r.model),
    outcomes: summarise(outcomes),
  };
}

function aggregate(sessions: SessionTelemetry[], keyOf: (r: SessionTelemetry) => string): LaneAggregate[] {
  const groups = new Map<string, { rows: SessionTelemetry[] }>();
  for (const row of sessions) {
    const key = keyOf(row) || "unknown";
    const group = groups.get(key) ?? { rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
  return [...groups.entries()].map(([key, { rows }]): LaneAggregate => {
    const stopCauses: Record<string, number> = {};
    let wallMs = 0, modelMs = 0, modelCalls = 0, modelUnknown = false;
    let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cost = 0, unknownCostSessions = 0;
    for (const r of rows) {
      // Every row counts in the denominator. A row whose cause was never observed is the enumerated `unknown`, so it
      // is a non-deadline row rather than a missing key that would inflate the deadline share.
      const cause = r.stopCause || "unknown";
      stopCauses[cause] = (stopCauses[cause] ?? 0) + 1;
      wallMs += r.wallMs;
      if (r.modelMs === null || r.modelCalls === null) modelUnknown = true;
      else { modelMs += r.modelMs; modelCalls += r.modelCalls; }
      input += r.inputTokens ?? 0;
      output += r.outputTokens ?? 0;
      cacheRead += r.cacheReadTokens ?? 0;
      cacheWrite += r.cacheWriteTokens ?? 0;
      cost += r.costUsd ?? 0;
      // `null` is an unobserved cost (a missing ledger, or a call whose usage was not complete), not a measured zero.
      if (r.costUsd === null) unknownCostSessions++;
    }
    // An incomplete group has no total: the sums below cover only the sessions that reported usage, so they are
    // withheld rather than presented as the group's own.
    const known = unknownCostSessions === 0;
    return {
      key, sessions: rows.length, works: new Set(rows.map((r) => r.workId)).size, wallMs, modelMs: modelUnknown ? null : modelMs, modelCalls: modelUnknown ? null : modelCalls,
      inputTokens: known ? input : null, outputTokens: known ? output : null,
      cacheReadTokens: known ? cacheRead : null, cacheWriteTokens: known ? cacheWrite : null,
      costUsd: known ? Math.round(cost * 10000) / 10000 : null, unknownCostSessions,
      deadlineShare: rows.length === 0 ? 0 : Math.round(((stopCauses.deadline ?? 0) / rows.length) * 10000) / 10000,
      stopCauses,
    };
  }).sort((a, b) => b.sessions - a.sessions || a.key.localeCompare(b.key));
}

function summarise(outcomes: WorkOutcomeTelemetry[]): LaneOutcomeSummary {
  if (outcomes.length === 0) return { ...EMPTY_OUTCOMES };
  const accepted = outcomes.filter((o) => o.state === "accepted");
  const mean = (values: number[]): number | null =>
    values.length === 0 ? null : Math.round(values.reduce((sum, v) => sum + v, 0) / values.length);
  return {
    accepted: accepted.length,
    blocked: outcomes.filter((o) => o.state === "blocked").length,
    closed: outcomes.filter((o) => o.state === "closed").length,
    sessionsPerAcceptedWork: accepted.length === 0
      ? null
      : Math.round((accepted.reduce((sum, o) => sum + o.sessions, 0) / accepted.length) * 100) / 100,
    meanApprovalToPrMs: mean(outcomes.map((o) => o.approvalToPrMs).filter((v): v is number => v !== null)),
    meanApprovalToMergeMs: mean(accepted.map((o) => o.approvalToMergeMs).filter((v): v is number => v !== null)),
    meanReviewRounds: mean(accepted.map((o) => o.reviewRounds)),
  };
}

/**
 * Reads the stored records from the work database, opened read-only, and aggregates them over `range`. A missing
 * database or a store written before the telemetry tables existed is an empty report, never an error.
 */
export function readLaneReport(
  dbPath: string,
  range: { since?: string; until?: string } = {},
): LaneReport {
  const window = parseRange(range);
  if (dbPath === ":memory:" || !existsSync(dbPath)) return buildLaneReport([], [], window);
  const db = new Database(dbPath, { readonly: true });
  try {
    const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
      .map((t) => t.name);
    if (!tables.includes("work_session_telemetry") || !tables.includes("work_outcomes")) {
      return buildLaneReport([], [], window);
    }
    const where: string[] = [];
    const params: string[] = [];
    if (window.since) { where.push("at >= ?"); params.push(window.since); }
    if (window.until) { where.push("at < ?"); params.push(window.until); }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const sessions = (db.query(`SELECT * FROM work_session_telemetry ${clause} ORDER BY at, session_id`).all(...params) as Array<Record<string, unknown>>)
      .map(toSessionRow);
    const outcomes = (db.query(`SELECT * FROM work_outcomes ${clause} ORDER BY at, work_id`).all(...params) as Array<Record<string, unknown>>)
      .map(toOutcomeRow);
    return buildLaneReport(sessions, outcomes, window);
  } finally {
    db.close();
  }
}

const nullable = (v: unknown): number | null => (typeof v === "number" ? v : null);

function toSessionRow(r: Record<string, unknown>): SessionTelemetry {
  return {
    sessionId: r.session_id as string, workId: r.work_id as string, no: r.no as number, author: r.author as string,
    adapter: r.adapter as string, model: r.model as string, kind: r.kind as SessionTelemetry["kind"], at: r.at as string,
    wallMs: r.wall_ms as number, modelMs: nullable(r.model_ms), modelCalls: nullable(r.model_calls),
    inputTokens: nullable(r.input_tokens), outputTokens: nullable(r.output_tokens),
    cacheReadTokens: nullable(r.cache_read_tokens), cacheWriteTokens: nullable(r.cache_write_tokens),
    costUsd: nullable(r.cost_usd), iterations: r.iterations as number, stopCause: r.stop_cause as string,
    commits: nullable(r.commits), filesChanged: nullable(r.files_changed), testsRun: nullable(r.tests_run),
    testsPassed: nullable(r.tests_passed), openedPr: r.opened_pr === 1, updatedPr: r.updated_pr === 1,
  };
}

function toOutcomeRow(r: Record<string, unknown>): WorkOutcomeTelemetry {
  return {
    workId: r.work_id as string, author: r.author as string, state: r.state as WorkOutcomeTelemetry["state"],
    reason: (r.reason as string | null) ?? null, at: r.at as string, sessions: r.sessions as number,
    wallMs: r.wall_ms as number, costUsd: nullable(r.cost_usd), approvalToPrMs: nullable(r.approval_to_pr_ms),
    approvalToMergeMs: nullable(r.approval_to_merge_ms), reviewRounds: r.review_rounds as number,
  };
}

/** `cost unknown (1 session without a complete ledger)` — a labelled subtotal, never a definite total. */
function unknownText(unknown: number, what: string, because: string): string {
  return `${what} unknown (${unknown} session${unknown === 1 ? "" : "s"} without ${because})`;
}

/**
 * A group's cost as text. A group with any session the ledger could not price is never shown as a definite dollar
 * figure: the measured part is the sum of the others, so it is labelled rather than passed off as the group's total.
 */
function costText(row: LaneAggregate): string {
  const unknown = row.unknownCostSessions;
  return row.costUsd === null ? unknownText(unknown, "cost", "a complete ledger") : `$${row.costUsd.toFixed(4)}`;
}

/**
 * A group's token counts as text, on the same rule as its cost: the sum over the sessions that reported usage is a
 * subtotal, so a group with any session that did not is labelled instead of shown as a definite count.
 */
function tokenText(row: LaneAggregate): string {
  const unknown = row.unknownCostSessions;
  return row.inputTokens === null || row.outputTokens === null
    ? unknownText(unknown, "tokens", "complete usage")
    : `${row.inputTokens} in / ${row.outputTokens} out tokens`;
}

/** The report as plain text, for the CLI and for a scheduled note to the owner. */
export function formatLaneReport(report: LaneReport): string {
  const window = report.window.since || report.window.until
    ? `${report.window.since ?? "start"} .. ${report.window.until ?? "now"}`
    : "all recorded sessions";
  const lines = [`work lane telemetry (${window})`];
  const section = (title: string, rows: LaneAggregate[]): void => {
    lines.push("", `${title}:`);
    if (rows.length === 0) { lines.push("  (no sessions)"); return; }
    for (const row of rows) {
      lines.push(
        `  ${row.key}: ${row.sessions} session(s) on ${row.works} work(s), wall ${Math.round(row.wallMs / 1000)}s, ` +
        (row.modelMs === null || row.modelCalls === null
          ? "model time unknown, "
          : `model ${Math.round(row.modelMs / 1000)}s in ${row.modelCalls} call(s), `) +
        `${tokenText(row)}, ${costText(row)}, ` +
        `deadline ${Math.round(row.deadlineShare * 100)}%`,
      );
    }
  };
  section("by adapter", report.perAdapter);
  section("by author", report.perAuthor);
  section("by model", report.perModel);
  const o = report.outcomes;
  lines.push("", "outcomes:", `  ${o.accepted} accepted, ${o.blocked} blocked, ${o.closed} closed`);
  if (o.sessionsPerAcceptedWork !== null) lines.push(`  sessions per accepted work: ${o.sessionsPerAcceptedWork}`);
  if (o.meanApprovalToPrMs !== null) lines.push(`  approval to pull request: ${Math.round(o.meanApprovalToPrMs / 1000)}s`);
  if (o.meanApprovalToMergeMs !== null) lines.push(`  approval to merge: ${Math.round(o.meanApprovalToMergeMs / 1000)}s`);
  if (o.meanReviewRounds !== null) lines.push(`  review rounds per accepted work: ${o.meanReviewRounds}`);
  return `${lines.join("\n")}\n`;
}
