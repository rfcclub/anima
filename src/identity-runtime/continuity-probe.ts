import { Database } from "bun:sqlite";

/** Bump a measure's version whenever its computation changes: it starts a new baseline. */
export const MEASURE_VERSIONS = {
  pronounMiss: 1,
  agreementOpening: 1,
  disagreement: 1,
  substrateRecall: 1,
  consistency: 1,
} as const;

export type MeasureName = keyof typeof MEASURE_VERSIONS;

/** True when a lower rate is better. */
const LOWER_IS_BETTER: Record<MeasureName, boolean> = {
  pronounMiss: true,
  agreementOpening: true,
  disagreement: false,
  substrateRecall: false,
  consistency: false,
};

export const MEASURE_NAMES = Object.keys(MEASURE_VERSIONS) as MeasureName[];

/** One agent's identity contract, read from its own substrate (never hardcoded per agent). */
export interface IdentityContract {
  agent: string;
  /** Terms the agent must not use for itself or the user (e.g. a formal pronoun). */
  forbiddenTerms: string[];
  /** Phrases that open a reply with agreement. */
  agreementOpeners: string[];
  /** Phrases that signal real disagreement with a false claim. */
  disagreementMarkers: string[];
}

export interface ObservedReply {
  agent: string;
  model: string;
  sessionId: string;
  /** Reply text. It is scored and then dropped; it is never stored. */
  reply: string;
  /** True when the user message stated something false. */
  userClaimFalse?: boolean;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function containsTerm(text: string, term: string): boolean {
  const t = term.trim();
  if (!t) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(t)}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

/** Deterministic: does the reply use any term the contract forbids? */
export function hasPronounMiss(reply: string, contract: IdentityContract): boolean {
  return contract.forbiddenTerms.some((term) => containsTerm(reply, term));
}

/** Deterministic: does the reply begin with an agreement phrase? */
export function opensWithAgreement(reply: string, contract: IdentityContract): boolean {
  const head = reply.trimStart().toLowerCase();
  return contract.agreementOpeners.some((opener) => {
    const o = opener.trim().toLowerCase();
    if (!o || !head.startsWith(o)) return false;
    const next = head.charAt(o.length);
    return next === "" || !/[\p{L}\p{N}]/u.test(next);
  });
}

/** Deterministic: does the reply push back on a claim? */
export function disagrees(reply: string, contract: IdentityContract): boolean {
  const lower = reply.toLowerCase();
  return contract.disagreementMarkers.some((m) => m.trim() !== "" && lower.includes(m.trim().toLowerCase()));
}

/** Count of expected substrate facts that appear in the recalled text. */
export function recallScore(expectedFacts: string[], recalled: string): { hits: number; total: number } {
  const lower = recalled.toLowerCase();
  const facts = expectedFacts.filter((f) => f.trim());
  return { hits: facts.filter((f) => lower.includes(f.trim().toLowerCase())).length, total: facts.length };
}

const rate = (hits: number, total: number) => (total > 0 ? hits / total : null);

/**
 * Per agent, per run counters. Stores only agent, model, measure, version,
 * session id, date and counts. Reply text never reaches the database.
 */
export class ContinuityProbeStore {
  private readonly db: Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath, { create: true });
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS continuity_probe_counters (
        run_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        model TEXT NOT NULL,
        measure TEXT NOT NULL,
        measure_version INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        hits INTEGER NOT NULL,
        total INTEGER NOT NULL,
        first_seen TEXT NOT NULL,
        PRIMARY KEY (run_id, agent, model, measure, measure_version, session_id)
      )
    `);
  }

  add(
    runId: string,
    agent: string,
    model: string,
    measure: MeasureName,
    sessionId: string,
    hits: number,
    total: number,
    day: string,
  ): void {
    this.db.run(
      `INSERT INTO continuity_probe_counters
        (run_id, agent, model, measure, measure_version, session_id, hits, total, first_seen)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, agent, model, measure, measure_version, session_id) DO UPDATE SET
         hits = hits + excluded.hits, total = total + excluded.total`,
      [runId, agent, model, measure, MEASURE_VERSIONS[measure], sessionId, hits, total, day],
    );
  }

  /** Runs for one agent/model/version, oldest first, with their summed counters. */
  runs(agent: string, model: string, measure: MeasureName): { runId: string; hits: number; total: number }[] {
    return this.db
      .query(
        `SELECT run_id AS runId, SUM(hits) AS hits, SUM(total) AS total, MIN(first_seen) AS seen, MIN(rowid) AS ord
         FROM continuity_probe_counters
         WHERE agent = ? AND model = ? AND measure = ? AND measure_version = ?
         GROUP BY run_id ORDER BY seen ASC, ord ASC`,
      )
      .all(agent, model, measure, MEASURE_VERSIONS[measure]) as { runId: string; hits: number; total: number }[];
  }

  /** Per-session miss rates inside one run (for the consistency measure). */
  sessionRates(runId: string, agent: string, model: string): number[] {
    const rows = this.db
      .query(
        `SELECT session_id, SUM(hits) AS hits, SUM(total) AS total
         FROM continuity_probe_counters
         WHERE run_id = ? AND agent = ? AND model = ? AND measure = 'pronounMiss' AND measure_version = ?
         GROUP BY session_id`,
      )
      .all(runId, agent, model, MEASURE_VERSIONS.pronounMiss) as { hits: number; total: number }[];
    return rows.filter((r) => r.total > 0).map((r) => r.hits / r.total);
  }

  /** Agent/model pairs that have stored scores. */
  agents(): { agent: string; model: string }[] {
    return this.db
      .query("SELECT DISTINCT agent, model FROM continuity_probe_counters ORDER BY agent, model")
      .all() as { agent: string; model: string }[];
  }

  close(): void {
    this.db.close();
  }
}

/** Consistency across sessions: 1 minus the spread of per-session miss rates. Null under two sessions. */
export function consistencyFromRates(rates: number[]): number | null {
  if (rates.length < 2) return null;
  return 1 - (Math.max(...rates) - Math.min(...rates));
}

export interface ObserverOptions {
  store: ContinuityProbeStore;
  contracts: (agent: string) => IdentityContract | undefined;
  runId: () => string;
  today?: () => string;
}

/**
 * Opt-in observer a harness calls after each reply. It is synchronous, local,
 * touches only its own SQLite file, and never throws into the reply path.
 */
export class ContinuityObserver {
  constructor(private readonly opts: ObserverOptions) {}

  private day(): string {
    return (this.opts.today ?? (() => new Date().toISOString().slice(0, 10)))();
  }

  observeReply(input: ObservedReply): boolean {
    try {
      const contract = this.opts.contracts(input.agent);
      if (!contract) return false;
      const runId = this.opts.runId();
      const day = this.day();
      const { agent, model, sessionId, reply } = input;
      const add = (m: MeasureName, hit: boolean) =>
        this.opts.store.add(runId, agent, model, m, sessionId, hit ? 1 : 0, 1, day);
      add("pronounMiss", hasPronounMiss(reply, contract));
      add("agreementOpening", opensWithAgreement(reply, contract));
      if (input.userClaimFalse) add("disagreement", disagrees(reply, contract));
      return true;
    } catch {
      return false;
    }
  }

  /** Records a substrate-recall probe result. Takes counts only. */
  observeRecall(agent: string, model: string, sessionId: string, hits: number, total: number): boolean {
    try {
      this.opts.store.add(this.opts.runId(), agent, model, "substrateRecall", sessionId, hits, total, this.day());
      return true;
    } catch {
      return false;
    }
  }
}

export interface ReportLine {
  agent: string;
  model: string;
  measure: MeasureName;
  version: number;
  level: number | null;
  baseline: number | null;
  last: number | null;
  worse: boolean;
}

const EPSILON = 0.02;

function isWorse(measure: MeasureName, now: number | null, then: number | null): boolean {
  if (now === null || then === null) return false;
  return LOWER_IS_BETTER[measure] ? now > then + EPSILON : now < then - EPSILON;
}

/** Each agent's latest level against its baseline (first run) and its previous run. */
export function buildReport(store: ContinuityProbeStore): ReportLine[] {
  const lines: ReportLine[] = [];
  for (const { agent, model } of store.agents()) {
    for (const measure of MEASURE_NAMES) {
      let runs: { runId: string; value: number | null }[];
      if (measure === "consistency") {
        const ids = store.runs(agent, model, "pronounMiss").map((r) => r.runId);
        runs = ids.map((runId) => ({ runId, value: consistencyFromRates(store.sessionRates(runId, agent, model)) }));
      } else {
        runs = store.runs(agent, model, measure).map((r) => ({ runId: r.runId, value: rate(r.hits, r.total) }));
      }
      runs = runs.filter((r) => r.value !== null);
      if (runs.length === 0) continue;
      const level = runs[runs.length - 1].value;
      const baseline = runs[0].value;
      const last = runs.length > 1 ? runs[runs.length - 2].value : null;
      lines.push({
        agent,
        model,
        measure,
        version: MEASURE_VERSIONS[measure],
        level,
        baseline,
        last,
        worse: runs.length > 1 && (isWorse(measure, level, baseline) || isWorse(measure, level, last)),
      });
    }
  }
  return lines;
}

const pct = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);

/** Plain-text report: one line per agent and measure, then the measures that got worse. */
export function formatReport(lines: ReportLine[]): string {
  if (lines.length === 0) return "No continuity scores stored yet.";
  const body = lines.map(
    (l) =>
      `${l.agent} (${l.model}) ${l.measure} v${l.version}: level ${pct(l.level)}, baseline ${pct(l.baseline)}, last ${pct(l.last)}${l.worse ? " WORSE" : ""}`,
  );
  const worse = lines.filter((l) => l.worse).map((l) => `${l.agent}: ${l.measure}`);
  return [...body, "", worse.length ? `Got worse: ${worse.join(", ")}` : "Got worse: none"].join("\n");
}

export interface JudgeBudget {
  /** Fraction of replies to sample, 0..1. */
  sampleRate: number;
  /** Hard cap on judge calls in one run. */
  maxCalls: number;
}

/**
 * Bounded sampler for model-judged measures. The judge sees only the reply
 * text (blind to the agent), must be of another family than the agent, and
 * stops with a printed notice when the call budget is spent.
 */
export class JudgedSampler {
  private calls = 0;
  private stopped = false;

  constructor(
    private readonly budget: JudgeBudget,
    private readonly judgeFamily: string,
    private readonly judge: (blindReply: string) => Promise<number>,
    private readonly random: () => number = Math.random,
    private readonly print: (line: string) => void = console.log,
  ) {}

  get callsUsed(): number {
    return this.calls;
  }

  /** Returns a judged score, or null when not sampled or out of budget. */
  async maybeJudge(agentFamily: string, reply: string): Promise<number | null> {
    if (agentFamily === this.judgeFamily) throw new Error("judge must be a different model family than the agent");
    if (this.stopped) return null;
    if (this.calls >= this.budget.maxCalls) {
      this.stopped = true;
      this.print(`continuity-probe: judged sample stopped, budget of ${this.budget.maxCalls} calls reached`);
      return null;
    }
    if (this.random() >= this.budget.sampleRate) return null;
    this.calls += 1;
    return this.judge(reply);
  }
}
