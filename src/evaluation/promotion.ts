/**
 * Offline harness evolution (rfcclub/anima#775): staged promotion of a validated module candidate.
 *
 * A candidate never deploys itself. It is *submitted* with an independent evaluation receipt bound to the
 * candidate version and to the promotion policy; only then may an operator move it through
 * `candidate → shadow (dry run) → rollout (approved limited rollout) → active`, or roll an active/rollout module back
 * to the known-good version. Every transition is recorded as an audit row, refusals included, and the module apply
 * itself is a separate, idempotent effect delivery so a crash between the decision and the effect delivers once.
 *
 * Like the work lane's quarantine/recovery (#738), the decision and the effect live in one SQLite store: a
 * transition is a transaction, and an effect that has not been delivered yet survives a restart as a pending
 * outbox row. Each accepted decision takes a durable sequence number, and effects drain in that order, so two
 * decisions made in the same millisecond still apply in the order they were decided. A rollback supersedes a
 * pending activation it reverses, so a restore can never be applied before the activation it replaces.
 *
 * The apply port is called at least once with a stable `decisionId`; the port uses that id as its idempotency key,
 * so a crash after the port committed its external change but before the ledger marked the row done repeats the
 * call, never the external effect.
 *
 * A receipt is only accepted when it is both self-consistent (its digest covers its fields) and recorded by a
 * trusted evaluator: the ledger consults a `TrustedEvaluator` for the receipt id and refuses an untrusted issuer or
 * a receipt the evaluator never issued. That is the provenance boundary; the digest alone proves only consistency.
 *
 * The incumbent state (the version in use, the checkpoint, admissions) is kept apart from the candidate decision,
 * so a module whose candidate was activated or rolled back can start a fresh promotion cycle.
 *
 * Nothing here touches the trust root, tool permissions or a live provider: profile routing only selects among
 * configured, approved provider/model profiles, and admissions are monotonic against a shared account ledger.
 */

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";

export type PromotionStage = "candidate" | "shadow" | "rollout" | "active" | "rolled-back";

/** The stages that may route a work: a limited rollout or an active module. */
const ROUTABLE: ReadonlySet<PromotionStage> = new Set(["rollout", "active"]);

/** Terminal candidate stages: a new candidate may be submitted for the module. */
const RESTARTABLE: ReadonlySet<PromotionStage> = new Set(["candidate", "active", "rolled-back"]);

/** How far ahead of the ledger clock a receipt may be dated before it is refused as stale. */
const RECEIPT_CLOCK_SKEW_MS = 5_000;

export interface PromotionPolicy {
  /** Identifies the policy the receipt was issued under; a receipt for another policy is refused. */
  policyDigest: string;
  /** How long a receipt stays usable; re-checked at every later transition, not only at submit. */
  receiptMaxAgeMs: number;
}

/** One record of what offline evaluation observed for one candidate version. */
export interface CandidateReceipt {
  receiptId: string;
  moduleId: string;
  version: string;
  policyDigest: string;
  passed: boolean;
  issuedAt: number;
  /** The evaluator that issued the receipt; the ledger only trusts the configured evaluator's name. */
  issuer: string;
  /** SHA-256 over the fields above; a digest that does not cover them is refused. */
  digest: string;
}

/** What the trusted evaluator itself recorded for one receipt id. */
export interface TrustedReceiptRecord {
  receiptId: string;
  moduleId: string;
  version: string;
  policyDigest: string;
  passed: boolean;
  issuedAt: number;
}

/**
 * The provenance boundary: the evaluator's own store of receipts it issued. A caller-provided receipt is only
 * honoured when this store has the same record, so a forged or replayed receipt is refused.
 */
export interface TrustedEvaluator {
  /** The evaluator this ledger trusts; a receipt naming another issuer is refused. */
  name: string;
  /** The record this evaluator issued under `receiptId`, or null when it never issued one. */
  issued(receiptId: string): TrustedReceiptRecord | null;
}

/** A configured provider/model profile the ledger may route a work to. */
export interface PromotionProfile {
  name: string;
  provider: string;
  model: string;
  /** Only an approved profile may host a work. */
  approved: boolean;
}

export interface PromotionApproval {
  /** The operator who made the decision; an empty name is not an approval. */
  approvedBy: string;
  approvedAt: number;
}

export interface PromotionInput {
  moduleId: string;
  version: string;
}

export interface PromotionState {
  moduleId: string;
  version: string;
  stage: PromotionStage;
  /** The version a pinned work and the ledger consider live: the candidate once active, the known-good after rollback. */
  activeVersion: string | null;
  checkpointId: string | null;
}

/** One applied module effect, ready for the caller's apply port. */
export interface ModuleEffect {
  /**
   * `<moduleId>:<version>:<stage>`: what was applied, for the caller's bookkeeping. It is *not* unique over the
   * ledger's life - a second cycle that restores the same known-good version enqueues the same key again - so the
   * apply port must key its idempotency on `decisionId`, never on this key.
   */
  key: string;
  /**
   * The decision that produced this effect. It is the apply port's durable idempotency key: a redelivery after a
   * crash carries the same id, so the port must not commit its external change twice for one decision.
   */
  decisionId: string;
  moduleId: string;
  version: string;
  stage: PromotionStage;
}

export interface PromotionAuditEntry {
  kind: "submitted" | "advanced" | "rolled-back" | "pinned" | "routed" | "effect-delivered" | "effect-superseded";
  outcome: "accepted" | "refused";
  moduleId: string | null;
  version: string | null;
  from: PromotionStage | null;
  to: PromotionStage | null;
  reason: string | null;
  /** The operator whose approval backed an accepted `rollout`/`active`/`rolled-back` decision, else null. */
  approvedBy: string | null;
  /** The provider/model profile an accepted or refused route selected, else null. */
  profile: string | null;
  at: number;
}

export type PromotionFailure =
  | "receipt-missing" | "receipt-unverified" | "receipt-binding" | "receipt-stale" | "receipt-untrusted"
  | "not-found" | "stage-order" | "approval-required" | "checkpoint-required" | "promotion-in-flight"
  | "not-routed" | "work-pinned" | "profile-unknown" | "profile-not-approved";

export type SubmitResult = { ok: true; stage: PromotionStage } | { ok: false; reason: PromotionFailure };
export type AdvanceResult = { ok: true; stage: PromotionStage } | { ok: false; reason: PromotionFailure };
export type RollbackResult = { ok: true; stage: PromotionStage; activeVersion: string | null } | { ok: false; reason: PromotionFailure };
export type PinResult = { ok: true; version: string } | { ok: false; reason: PromotionFailure };
export type RouteResult = { ok: true; profile: PromotionProfile } | { ok: false; reason: PromotionFailure };

export interface PromotionLedgerOptions {
  dbPath: string;
  policy: PromotionPolicy;
  /** The version to restore on rollback; it is never the candidate being rolled back. */
  knownGood: { version: string };
  /** The evaluator whose receipts the ledger trusts; a receipt from any other issuer is refused. */
  evaluator: TrustedEvaluator;
  profiles: readonly PromotionProfile[];
  /** The module apply port; called only by `deliverEffects`, never by a decision. */
  apply: (effect: ModuleEffect) => void;
  now?: () => number;
}

/** SHA-256 over the receipt's own fields. Exported so a producer and the ledger agree on one encoding. */
export function receiptDigest(receipt: Omit<CandidateReceipt, "digest">): string {
  const canonical = JSON.stringify([
    receipt.receiptId,
    receipt.moduleId,
    receipt.version,
    receipt.policyDigest,
    receipt.passed,
    receipt.issuedAt,
    receipt.issuer,
  ]);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function defined<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

export class PromotionLedger {
  private readonly db: Database;
  private readonly policy: PromotionPolicy;
  private readonly knownGoodVersion: string;
  private readonly evaluator: TrustedEvaluator;
  private readonly profiles: Map<string, PromotionProfile>;
  private readonly apply: (effect: ModuleEffect) => void;
  private readonly now: () => number;

  constructor(options: PromotionLedgerOptions) {
    if (options.dbPath !== ":memory:") mkdirSync(dirname(options.dbPath), { recursive: true });
    this.db = new Database(options.dbPath, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 3000");
    this.policy = options.policy;
    this.knownGoodVersion = options.knownGood.version;
    this.evaluator = options.evaluator;
    this.profiles = new Map(options.profiles.map((profile) => [profile.name, profile]));
    this.apply = options.apply;
    this.now = options.now ?? Date.now;
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    // The candidate decision only; the incumbent version in use is kept in module_incumbents so a module can run
    // one candidate at a time and then start a fresh cycle after activation or rollback.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS promotions (
        module_id TEXT PRIMARY KEY,
        version TEXT NOT NULL,
        stage TEXT NOT NULL,
        policy_digest TEXT NOT NULL,
        receipt_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS module_incumbents (
        module_id TEXT PRIMARY KEY,
        active_version TEXT,
        checkpoint_id TEXT,
        updated_at INTEGER NOT NULL
      )
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS promotion_audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        outcome TEXT NOT NULL,
        module_id TEXT,
        version TEXT,
        from_stage TEXT,
        to_stage TEXT,
        reason TEXT,
        approved_by TEXT,
        profile TEXT
      )
    `);
    // A store written before the audit named the approver and the routed profile gains the columns in place.
    const auditColumns = new Set(
      (this.db.query("PRAGMA table_info(promotion_audit)").all() as Array<{ name: string }>).map((column) => column.name),
    );
    if (!auditColumns.has("approved_by")) this.db.run("ALTER TABLE promotion_audit ADD COLUMN approved_by TEXT");
    if (!auditColumns.has("profile")) this.db.run("ALTER TABLE promotion_audit ADD COLUMN profile TEXT");
    // A decision and its effect are separate writes: an effect not yet delivered is a pending row after a restart.
    // One row per decision (`seq`), not one per module/version/stage: restoring the same known-good version twice
    // is two decisions and therefore two effects.
    const effectColumns = this.db.query("PRAGMA table_info(promotion_effects)").all() as Array<{ name: string }>;
    if (effectColumns.length > 0 && !effectColumns.some((column) => column.name === "seq")) {
      // Schema from an earlier build of this unreleased feature; it carries no state worth keeping.
      this.db.run("DROP TABLE promotion_effects");
    }
    this.db.run(`
      CREATE TABLE IF NOT EXISTS promotion_effects (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        effect_key TEXT NOT NULL,
        module_id TEXT NOT NULL,
        version TEXT NOT NULL,
        stage TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        claimed_at INTEGER,
        done_at INTEGER,
        decision_seq INTEGER NOT NULL,
        decision_id TEXT NOT NULL
      )
    `);
    // A `claimed` row is a drain in progress, not durable evidence that the drain is still alive. This store is
    // single-writer (one live ledger per file), so opening it re-arms a claim left by the process that died between
    // the claim and the `done` write; see `deliverEffects` for the boundary this claim does and does not cover.
    this.db.run("UPDATE promotion_effects SET status = 'pending', claimed_at = NULL WHERE status = 'claimed'");
    this.db.run(`CREATE TABLE IF NOT EXISTS promotion_counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS work_pins (
        work_id TEXT PRIMARY KEY,
        module_id TEXT NOT NULL,
        version TEXT NOT NULL,
        pinned_at INTEGER NOT NULL
      )
    `);
    // Admissions against a shared account are monotonic: a rollback never refunds what a work already spent.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS admissions (
        account TEXT NOT NULL,
        work_id TEXT NOT NULL,
        units INTEGER NOT NULL,
        PRIMARY KEY (account, work_id)
      )
    `);
  }

  private transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  private record(
    entry: Omit<PromotionAuditEntry, "at" | "approvedBy" | "profile"> &
      Partial<Pick<PromotionAuditEntry, "approvedBy" | "profile">>,
  ): void {
    this.db.run(
      `INSERT INTO promotion_audit
         (at, kind, outcome, module_id, version, from_stage, to_stage, reason, approved_by, profile)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        this.now(), entry.kind, entry.outcome, entry.moduleId, entry.version, entry.from, entry.to, entry.reason,
        entry.approvedBy ?? null, entry.profile ?? null,
      ],
    );
  }

  /** The next durable decision sequence: effects drain in this order, whatever the wall clock says. */
  private nextDecision(): { seq: number; id: string } {
    this.db.run(
      `INSERT INTO promotion_counters (name, value) VALUES ('decision', 1)
       ON CONFLICT(name) DO UPDATE SET value = value + 1`,
    );
    const row = this.db.query("SELECT value FROM promotion_counters WHERE name = 'decision'").get() as { value: number };
    return { seq: row.value, id: `decision-${row.value}` };
  }

  private row(moduleId: string): {
    version: string; stage: PromotionStage; receipt: CandidateReceipt;
  } | null {
    const row = this.db.query("SELECT * FROM promotions WHERE module_id = ?").get(moduleId) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      version: row.version as string,
      stage: row.stage as PromotionStage,
      receipt: JSON.parse(row.receipt_json as string) as CandidateReceipt,
    };
  }

  /** The incumbent (version in use, checkpoint) kept apart from the candidate decision. */
  private incumbent(moduleId: string): { activeVersion: string | null; checkpointId: string | null } {
    const row = this.db.query("SELECT * FROM module_incumbents WHERE module_id = ?").get(moduleId) as Record<string, unknown> | null;
    return {
      activeVersion: (row?.active_version as string | null) ?? null,
      checkpointId: (row?.checkpoint_id as string | null) ?? null,
    };
  }

  private setIncumbent(moduleId: string, activeVersion: string | null, checkpointId: string | null): void {
    this.db.run(
      `INSERT INTO module_incumbents (module_id, active_version, checkpoint_id, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(module_id) DO UPDATE SET
         active_version = excluded.active_version,
         checkpoint_id = excluded.checkpoint_id,
         updated_at = excluded.updated_at`,
      [moduleId, activeVersion, checkpointId, this.now()],
    );
  }

  /**
   * Why a receipt cannot back a promotion right now, or null when it can. The digest proves the receipt matches
   * its own fields; the trusted evaluator proves the receipt exists and was issued for exactly those fields.
   */
  private receiptProblem(candidate: PromotionInput, receipt: CandidateReceipt | null): PromotionFailure | null {
    if (!receipt) return "receipt-missing";
    if (receipt.digest !== receiptDigest(receipt)) return "receipt-unverified";
    // A timestamp that is not a finite number is malformed, not merely old: judge it before comparing records.
    if (!Number.isFinite(receipt.issuedAt)) return "receipt-stale";
    if (receipt.moduleId !== candidate.moduleId || receipt.version !== candidate.version ||
        receipt.policyDigest !== this.policy.policyDigest || receipt.passed !== true) {
      return "receipt-binding";
    }
    if (receipt.issuer !== this.evaluator.name) return "receipt-untrusted";
    const issued = this.evaluator.issued(receipt.receiptId);
    if (!issued ||
        issued.receiptId !== receipt.receiptId || issued.moduleId !== receipt.moduleId ||
        issued.version !== receipt.version || issued.policyDigest !== receipt.policyDigest ||
        issued.passed !== receipt.passed || issued.issuedAt !== receipt.issuedAt) {
      return "receipt-untrusted";
    }
    // A receipt dated in the future is not fresh: `now - issuedAt` would be negative and the age check would
    // never expire it. A small clock skew between the evaluator and the ledger is ordinary, a far-future
    // timestamp is not.
    if (receipt.issuedAt > this.now() + RECEIPT_CLOCK_SKEW_MS) return "receipt-stale";
    if (this.now() - receipt.issuedAt > this.policy.receiptMaxAgeMs) return "receipt-stale";
    return null;
  }

  /**
   * Submit a validated candidate with its receipt. No stage beyond `candidate` is reachable here. A module whose
   * last candidate is active or rolled back may start a new cycle; one mid-flight (shadow/rollout) may not.
   */
  submit(candidate: PromotionInput, receipt: CandidateReceipt | null): SubmitResult {
    return this.transaction((): SubmitResult => {
      const problem = this.receiptProblem(candidate, receipt);
      if (problem) {
        this.record({
          kind: "submitted", outcome: "refused", moduleId: candidate.moduleId, version: candidate.version,
          from: null, to: null, reason: problem,
        });
        return { ok: false, reason: problem };
      }
      const existing = this.row(candidate.moduleId);
      if (existing && !RESTARTABLE.has(existing.stage)) {
        this.record({
          kind: "submitted", outcome: "refused", moduleId: candidate.moduleId, version: candidate.version,
          from: existing.stage, to: null, reason: "promotion-in-flight",
        });
        return { ok: false, reason: "promotion-in-flight" };
      }
      this.db.run(
        `INSERT INTO promotions (module_id, version, stage, policy_digest, receipt_json, updated_at)
         VALUES (?, ?, 'candidate', ?, ?, ?)
         ON CONFLICT(module_id) DO UPDATE SET
           version = excluded.version, stage = 'candidate', policy_digest = excluded.policy_digest,
           receipt_json = excluded.receipt_json, updated_at = excluded.updated_at`,
        [candidate.moduleId, candidate.version, this.policy.policyDigest, JSON.stringify(receipt), this.now()],
      );
      this.record({
        kind: "submitted", outcome: "accepted", moduleId: candidate.moduleId, version: candidate.version,
        from: null, to: "candidate", reason: null,
      });
      return { ok: true, stage: "candidate" };
    });
  }

  private approvalMissing(approval: PromotionApproval | null): boolean {
    return !approval || typeof approval.approvedBy !== "string" || approval.approvedBy.trim() === "";
  }

  /** Move a candidate forward one explicit stage. `rollout` and `active` require an operator approval. */
  advance(moduleId: string, to: "shadow" | "rollout" | "active", approval: PromotionApproval | null): AdvanceResult {
    return this.transaction((): AdvanceResult => {
      const current = this.row(moduleId);
      const refuse = (reason: PromotionFailure, from: PromotionStage | null, version: string | null): AdvanceResult => {
        this.record({ kind: "advanced", outcome: "refused", moduleId, version, from, to, reason });
        return { ok: false, reason };
      };
      if (!current) return refuse("not-found", null, null);

      const expected: Record<typeof to, PromotionStage> = { shadow: "candidate", rollout: "shadow", active: "rollout" };
      if (current.stage !== expected[to]) return refuse("stage-order", current.stage, current.version);
      // The receipt is re-judged here, not trusted from submit time: a stale receipt refuses a later stage too.
      const problem = this.receiptProblem({ moduleId, version: current.version }, current.receipt);
      if (problem) return refuse(problem, current.stage, current.version);
      if (to !== "shadow" && this.approvalMissing(approval)) return refuse("approval-required", current.stage, current.version);

      this.db.run(
        "UPDATE promotions SET stage = ?, updated_at = ? WHERE module_id = ?",
        [to, this.now(), moduleId],
      );
      if (to === "active") {
        this.setIncumbent(moduleId, current.version, this.incumbent(moduleId).checkpointId);
        this.enqueueEffect(moduleId, current.version, "active");
      }
      this.record({
        kind: "advanced", outcome: "accepted", moduleId, version: current.version,
        from: current.stage, to, reason: null, approvedBy: approval?.approvedBy ?? null,
      });
      return { ok: true, stage: to };
    });
  }

  /** Restore the known-good version. Keeps the checkpoint and every admission; only the module version changes. */
  rollback(
    moduleId: string, approval: PromotionApproval | null, input: { checkpointId?: string | null },
  ): RollbackResult {
    return this.transaction((): RollbackResult => {
      const current = this.row(moduleId);
      const refuse = (reason: PromotionFailure, from: PromotionStage | null, version: string | null): RollbackResult => {
        this.record({ kind: "rolled-back", outcome: "refused", moduleId, version, from, to: null, reason });
        return { ok: false, reason };
      };
      if (!current) return refuse("not-found", null, null);
      if (!ROUTABLE.has(current.stage)) return refuse("stage-order", current.stage, current.version);
      // The candidate receipt is deliberately not re-judged here. Rollback is the recovery path out of a bad
      // version: if the receipt has expired or been withdrawn, promotion cannot advance any further, so gating the
      // restore on it would trap the bad version live. What rollback needs is the operator's approval, the
      // checkpoint to restore on, and a routable stage.
      if (this.approvalMissing(approval)) return refuse("approval-required", current.stage, current.version);
      const checkpointId = input.checkpointId;
      if (typeof checkpointId !== "string" || checkpointId.trim() === "") {
        return refuse("checkpoint-required", current.stage, current.version);
      }
      this.db.run(
        "UPDATE promotions SET stage = 'rolled-back', updated_at = ? WHERE module_id = ?",
        [this.now(), moduleId],
      );
      // The incumbent goes back to the known-good version; the checkpoint it was running on is kept.
      this.setIncumbent(moduleId, this.knownGoodVersion, checkpointId);
      this.enqueueEffect(moduleId, this.knownGoodVersion, "rolled-back");
      // A not-yet-delivered activation this rollback reverses must never be applied. Its restore still drains
      // after it in decision order, so an activation can never land after the rollback that superseded it.
      this.supersedePendingActivations(moduleId);
      this.record({
        kind: "rolled-back", outcome: "accepted", moduleId, version: current.version,
        from: current.stage, to: "rolled-back", reason: null, approvedBy: approval?.approvedBy ?? null,
      });
      return { ok: true, stage: "rolled-back", activeVersion: this.knownGoodVersion };
    });
  }

  /** Pin a work to one module version. A work already pinned keeps the version it started on. */
  pin(workId: string, moduleId: string): PinResult {
    return this.transaction((): PinResult => {
      const existing = this.db.query("SELECT * FROM work_pins WHERE work_id = ?").get(workId) as Record<string, unknown> | null;
      if (existing) {
        if (existing.module_id === moduleId) return { ok: true, version: existing.version as string };
        this.record({
          kind: "pinned", outcome: "refused", moduleId, version: null,
          from: null, to: null, reason: "work-pinned",
        });
        return { ok: false, reason: "work-pinned" };
      }
      const current = this.row(moduleId);
      if (!current || !ROUTABLE.has(current.stage)) {
        this.record({
          kind: "pinned", outcome: "refused", moduleId, version: current?.version ?? null,
          from: current?.stage ?? null, to: null, reason: "not-routed",
        });
        return { ok: false, reason: "not-routed" };
      }
      this.db.run(
        "INSERT INTO work_pins (work_id, module_id, version, pinned_at) VALUES (?, ?, ?, ?)",
        [workId, moduleId, current.version, this.now()],
      );
      this.record({
        kind: "pinned", outcome: "accepted", moduleId, version: current.version,
        from: null, to: null, reason: null,
      });
      return { ok: true, version: current.version };
    });
  }

  /** The module version a work is pinned to, or null before its first pin. */
  pinnedVersion(workId: string): string | null {
    const row = this.db.query("SELECT version FROM work_pins WHERE work_id = ?").get(workId) as { version: string } | null;
    return row?.version ?? null;
  }

  /** Route only to a configured profile the policy marked approved. Every route is audited, accepted ones too. */
  route(profileName: string): RouteResult {
    return this.transaction((): RouteResult => {
      const profile = this.profiles.get(profileName);
      const refuse = (reason: PromotionFailure): RouteResult => {
        this.record({
          kind: "routed", outcome: "refused", moduleId: null, version: null, from: null, to: null, reason,
          profile: profileName,
        });
        return { ok: false, reason };
      };
      if (!profile) return refuse("profile-unknown");
      if (!profile.approved) return refuse("profile-not-approved");
      this.record({
        kind: "routed", outcome: "accepted", moduleId: null, version: null, from: null, to: null, reason: null,
        profile: profileName,
      });
      return { ok: true, profile };
    });
  }

  /** Count a work's admission against the shared account. Monotonic: a rollback never refunds it. */
  admit(account: string, workId: string, units: number): void {
    this.db.run(
      `INSERT INTO admissions (account, work_id, units) VALUES (?, ?, ?)
       ON CONFLICT(account, work_id) DO UPDATE SET units = MAX(admissions.units, excluded.units)`,
      [account, workId, units],
    );
  }

  /** What a work has been admitted for on this account, or null when it was never admitted. */
  admitted(account: string, workId: string): number | null {
    const row = this.db.query("SELECT units FROM admissions WHERE account = ? AND work_id = ?").get(account, workId) as { units: number } | null;
    return row?.units ?? null;
  }

  /**
   * Enqueue the effect of one accepted decision, stamped with that decision's durable sequence and id. Every
   * decision gets its own row, so restoring the same known-good version in two rollback cycles enqueues two
   * effects, each with its own idempotency key.
   */
  private enqueueEffect(moduleId: string, version: string, stage: PromotionStage): void {
    const decision = this.nextDecision();
    this.db.run(
      `INSERT INTO promotion_effects
         (effect_key, module_id, version, stage, status, created_at, decision_seq, decision_id)
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
      [`${moduleId}:${version}:${stage}`, moduleId, version, stage, this.now(), decision.seq, decision.id],
    );
  }

  /** Fence a pending activation that a rollback reverses, so the stale activation can never be applied. */
  private supersedePendingActivations(moduleId: string): void {
    const pending = this.db
      .query("SELECT seq, effect_key, version FROM promotion_effects WHERE module_id = ? AND stage = 'active' AND status = 'pending'")
      .all(moduleId) as Array<{ seq: number; effect_key: string; version: string }>;
    for (const row of pending) {
      this.db.run("UPDATE promotion_effects SET status = 'superseded', done_at = ? WHERE seq = ?", [this.now(), row.seq]);
      this.record({
        kind: "effect-superseded", outcome: "accepted", moduleId, version: row.version,
        from: null, to: "active", reason: "rolled-back",
      });
    }
  }

  /**
   * Deliver pending module effects in durable decision order (not wall-clock order). Each row is *claimed* by a
   * conditional `pending → claimed` update before `apply` runs, so two overlapping drains cannot both apply one
   * effect: the loser sees the row already claimed and moves on. The claim is committed before the side effect, so a
   * crash between the claim and the `done` write leaves the row `claimed`; opening the ledger re-arms it and the
   * next drain re-delivers it with the same `decisionId`, which the port uses as its idempotency key. The port is
   * therefore called at least once, never with a different id.
   *
   * The store is single-writer: a claim fences overlapping drains, not a second *live* process, because opening the
   * store re-arms claims (a durable owner/lease would need a monotonic clock the ledger does not have). Run one
   * ledger per database file.
   *
   * A throw from `apply` releases the claim and stops the drain: the failed row is pending again for the next
   * drain, and every later row stays pending too.
   */
  deliverEffects(): { delivered: string[] } {
    const delivered: string[] = [];
    for (;;) {
      const pending = this.db
        .query("SELECT * FROM promotion_effects WHERE status = 'pending' ORDER BY decision_seq, seq LIMIT 1")
        .get() as Record<string, unknown> | null;
      if (!pending) break;
      const seq = pending.seq as number;
      const claim = this.db.run(
        "UPDATE promotion_effects SET status = 'claimed', claimed_at = ? WHERE seq = ? AND status = 'pending'",
        [this.now(), seq],
      );
      if (claim.changes === 0) continue;
      const effect: ModuleEffect = {
        key: pending.effect_key as string,
        decisionId: pending.decision_id as string,
        moduleId: pending.module_id as string,
        version: pending.version as string,
        stage: pending.stage as PromotionStage,
      };
      try {
        this.apply(effect);
      } catch (error) {
        // The port may have committed or not: release the claim so a later drain retries the same decision id,
        // which the port treats as idempotent. Every later row stays pending because the drain stops here.
        this.db.run(
          "UPDATE promotion_effects SET status = 'pending', claimed_at = NULL WHERE seq = ? AND status = 'claimed'",
          [seq],
        );
        throw error;
      }
      // The done-mark and its audit row commit together: a crash between them would otherwise leave a delivered
      // effect with no delivery record, and a throwing audit insert would fail a drain whose effect is done.
      this.transaction(() => {
        this.db.run(
          "UPDATE promotion_effects SET status = 'done', done_at = ? WHERE seq = ? AND status = 'claimed'",
          [this.now(), seq],
        );
        this.record({
          kind: "effect-delivered", outcome: "accepted", moduleId: effect.moduleId, version: effect.version,
          from: null, to: effect.stage, reason: null,
        });
      });
      delivered.push(effect.key);
    }
    return { delivered };
  }

  promotion(moduleId: string): PromotionState | null {
    const row = this.row(moduleId);
    if (!row) return null;
    const incumbent = this.incumbent(moduleId);
    return {
      moduleId,
      version: row.version,
      stage: row.stage,
      activeVersion: incumbent.activeVersion,
      checkpointId: incumbent.checkpointId,
    };
  }

  /** Every recorded decision, oldest first. Refusals are kept so a refused promotion is auditable too. */
  audit(): PromotionAuditEntry[] {
    const rows = this.db.query("SELECT * FROM promotion_audit ORDER BY seq").all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      kind: row.kind as PromotionAuditEntry["kind"],
      outcome: row.outcome as PromotionAuditEntry["outcome"],
      moduleId: defined(row.module_id as string | null) ? (row.module_id as string) : null,
      version: defined(row.version as string | null) ? (row.version as string) : null,
      from: defined(row.from_stage as string | null) ? (row.from_stage as PromotionStage) : null,
      to: defined(row.to_stage as string | null) ? (row.to_stage as PromotionStage) : null,
      reason: defined(row.reason as string | null) ? (row.reason as string) : null,
      approvedBy: defined(row.approved_by as string | null) ? (row.approved_by as string) : null,
      profile: defined(row.profile as string | null) ? (row.profile as string) : null,
      at: row.at as number,
    }));
  }
}
