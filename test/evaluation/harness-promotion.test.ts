/**
 * Offline harness evolution (rfcclub/anima#775): a validated module candidate moves through staged promotion
 * (shadow → approved limited rollout → active or rolled back) on recorded decisions only. Nothing here deploys
 * anything; the module apply is a fake effect port, and every transition is judged against an independent receipt
 * bound to the candidate and the policy and recorded by a trusted evaluator.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PromotionLedger,
  receiptDigest,
  type CandidateReceipt,
  type ModuleEffect,
  type PromotionPolicy,
  type PromotionProfile,
  type TrustedEvaluator,
  type TrustedReceiptRecord,
} from "../../src/evaluation/promotion";

const NOW = 1_000_000;
const POLICY: PromotionPolicy = { policyDigest: "policy-v1", receiptMaxAgeMs: 60_000 };
const PROFILES: PromotionProfile[] = [
  { name: "steady", provider: "agnes", model: "agnes-3.0-flash", approved: true },
  { name: "cheap", provider: "agnes", model: "agnes-3.0-mini", approved: true },
  { name: "draft", provider: "agnes", model: "agnes-0.9", approved: false },
];
const CANDIDATE = { moduleId: "harness", version: "1.2.0" };
const APPROVAL = { approvedBy: "operator", approvedAt: NOW };
const ISSUER = "eval-runner-1";

let dir: string;
let clock: number;
let applied: string[];
/** The evaluator's own store of the receipts it issued; the provenance the ledger checks against. */
let issued: Map<string, TrustedReceiptRecord>;

const evaluator: TrustedEvaluator = {
  name: ISSUER,
  issued: (receiptId) => issued.get(receiptId) ?? null,
};

type ReceiptFields = Omit<CandidateReceipt, "digest">;

/** The evaluator issues a receipt: its own record and the caller-visible receipt agree. */
function issue(over: Partial<ReceiptFields> = {}): CandidateReceipt {
  const base: ReceiptFields = {
    receiptId: "r1",
    moduleId: CANDIDATE.moduleId,
    version: CANDIDATE.version,
    policyDigest: POLICY.policyDigest,
    passed: true,
    issuedAt: NOW - 1_000,
    issuer: ISSUER,
    ...over,
  };
  const { receiptId, moduleId, version, policyDigest, passed, issuedAt } = base;
  issued.set(receiptId, { receiptId, moduleId, version, policyDigest, passed, issuedAt });
  return { ...base, digest: receiptDigest(base) };
}

/** A receipt whose digest is computed the usual way, unless the digest is overridden. */
function receipt(over: Partial<ReceiptFields> = {}, digest?: string): CandidateReceipt {
  const base: ReceiptFields = {
    receiptId: "r1",
    moduleId: CANDIDATE.moduleId,
    version: CANDIDATE.version,
    policyDigest: POLICY.policyDigest,
    passed: true,
    issuedAt: NOW - 1_000,
    issuer: ISSUER,
    ...over,
  };
  return { ...base, digest: digest ?? receiptDigest(base) };
}

interface PortOptions {
  /** Commit the external change, then lose the acknowledgement (throw) the first time this key is seen. */
  loseAckOnceFor?: string;
  /** Every committed external effect id, in commit order; a duplicate would show up twice. */
  committed: Set<string>;
}

function open(port: PortOptions = { committed: new Set() }): PromotionLedger {
  return new PromotionLedger({
    dbPath: join(dir, "promotion.db"),
    policy: POLICY,
    knownGood: { version: "1.1.0" },
    evaluator,
    profiles: PROFILES,
    now: () => clock,
    apply: (effect: ModuleEffect) => {
      // The decision id is the port's durable idempotency key: the same decision never commits twice.
      port.committed.add(effect.decisionId);
      applied.push(effect.key);
      if (port.loseAckOnceFor === effect.key) {
        port.loseAckOnceFor = undefined;
        throw new Error("crash after the external commit");
      }
    },
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "promotion-"));
  clock = NOW;
  applied = [];
  issued = new Map();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("a promotion needs an independent, fresh receipt bound to the candidate and the policy", () => {
  test("an absent receipt refuses promotion and says so", () => {
    const ledger = open();
    try {
      const result = ledger.submit(CANDIDATE, null);
      expect(result).toEqual({ ok: false, reason: "receipt-missing" });
      expect(ledger.promotion(CANDIDATE.moduleId)).toBeNull();
      expect(ledger.audit().at(-1)).toMatchObject({ kind: "submitted", outcome: "refused", reason: "receipt-missing" });
    } finally { ledger.close(); }
  });

  test("a stale receipt is refused at submit and again at every later transition", () => {
    const ledger = open();
    try {
      expect(ledger.submit(CANDIDATE, issue({ issuedAt: NOW - POLICY.receiptMaxAgeMs - 1 })))
        .toEqual({ ok: false, reason: "receipt-stale" });

      expect(ledger.submit(CANDIDATE, issue()).ok).toBe(true);
      expect(ledger.advance(CANDIDATE.moduleId, "shadow", null).ok).toBe(true);
      // Fresh at shadow time, stale by the time the operator asks for rollout.
      clock = NOW + POLICY.receiptMaxAgeMs + 1;
      expect(ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL)).toEqual({ ok: false, reason: "receipt-stale" });
      expect(ledger.promotion(CANDIDATE.moduleId)?.stage).toBe("shadow");
    } finally { ledger.close(); }
  });

  test("a future-dated or non-finite receipt is refused instead of staying fresh forever", () => {
    const ledger = open();
    try {
      // `now - issuedAt` would be negative, so without this check the receipt never expires.
      expect(ledger.submit(CANDIDATE, issue({ issuedAt: NOW + POLICY.receiptMaxAgeMs * 10 })))
        .toEqual({ ok: false, reason: "receipt-stale" });
      expect(ledger.submit(CANDIDATE, issue({ receiptId: "r-nan", issuedAt: Number.NaN })))
        .toEqual({ ok: false, reason: "receipt-stale" });
      expect(ledger.submit(CANDIDATE, issue({ receiptId: "r-inf", issuedAt: Number.POSITIVE_INFINITY })))
        .toEqual({ ok: false, reason: "receipt-stale" });
      expect(ledger.promotion(CANDIDATE.moduleId)).toBeNull();
    } finally { ledger.close(); }
  });

  test("a receipt issued slightly ahead of the ledger clock is still accepted", () => {
    const ledger = open();
    try {
      // A small skew between the evaluator's clock and the ledger's is ordinary; it is not a forged timestamp.
      expect(ledger.submit(CANDIDATE, issue({ issuedAt: NOW + 500 }))).toEqual({ ok: true, stage: "candidate" });
    } finally { ledger.close(); }
  });

  test.each([
    ["another module version", receipt({ version: "9.9.9" })],
    ["another policy", receipt({ policyDigest: "policy-v2" })],
    ["a failed evaluation", receipt({ passed: false })],
  ])("a receipt bound to %s is refused", (_name, bad) => {
    const ledger = open();
    try {
      expect(ledger.submit(CANDIDATE, bad)).toEqual({ ok: false, reason: "receipt-binding" });
    } finally { ledger.close(); }
  });

  test("a receipt whose digest does not cover its fields is refused", () => {
    const ledger = open();
    try {
      expect(ledger.submit(CANDIDATE, receipt({}, "0".repeat(64))))
        .toEqual({ ok: false, reason: "receipt-unverified" });
    } finally { ledger.close(); }
  });

  test("a self-consistent receipt the trusted evaluator never issued is refused", () => {
    const ledger = open();
    try {
      // The digest covers every field, so integrity alone would accept it; provenance does not.
      expect(ledger.submit(CANDIDATE, receipt())).toEqual({ ok: false, reason: "receipt-untrusted" });
      expect(ledger.promotion(CANDIDATE.moduleId)).toBeNull();
    } finally { ledger.close(); }
  });

  test("a receipt naming another issuer is refused even when that issuer's record matches", () => {
    const ledger = open();
    try {
      const forged = receipt({ issuer: "rogue-evaluator" });
      issued.set(forged.receiptId, {
        receiptId: forged.receiptId, moduleId: forged.moduleId, version: forged.version,
        policyDigest: forged.policyDigest, passed: forged.passed, issuedAt: forged.issuedAt,
      });
      expect(ledger.submit(CANDIDATE, forged)).toEqual({ ok: false, reason: "receipt-untrusted" });
    } finally { ledger.close(); }
  });

  test("an issued receipt is accepted and the tampered copy of it is not", () => {
    const ledger = open();
    try {
      expect(ledger.submit(CANDIDATE, issue()).ok).toBe(true);

      // The caller hands back a receipt whose field was edited after issue: integrity catches it.
      const genuine = issue({ receiptId: "r2", version: "1.3.0" });
      const tampered = { ...genuine, version: "9.9.9", digest: receiptDigest({ ...genuine, version: "9.9.9" }) };
      expect(ledger.submit({ moduleId: CANDIDATE.moduleId, version: "9.9.9" }, tampered))
        .toEqual({ ok: false, reason: "receipt-untrusted" });
    } finally { ledger.close(); }
  });

  test("a receipt that trusted the evaluator at submit is re-judged against it at rollout", () => {
    const ledger = open();
    try {
      expect(ledger.submit(CANDIDATE, issue()).ok).toBe(true);
      expect(ledger.advance(CANDIDATE.moduleId, "shadow", null).ok).toBe(true);
      // The evaluator withdraws the record for this receipt id.
      issued.delete("r1");
      expect(ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL)).toEqual({ ok: false, reason: "receipt-untrusted" });
      expect(ledger.promotion(CANDIDATE.moduleId)?.stage).toBe("shadow");
    } finally { ledger.close(); }
  });
});

describe("staged promotion is explicit and operator-approved", () => {
  test("shadow runs dry, rollout and active need an operator approval", () => {
    const ledger = open();
    try {
      expect(ledger.submit(CANDIDATE, issue()).ok).toBe(true);
      expect(ledger.promotion(CANDIDATE.moduleId)?.stage).toBe("candidate");
      expect(ledger.advance(CANDIDATE.moduleId, "shadow", null)).toMatchObject({ ok: true });
      expect(ledger.promotion(CANDIDATE.moduleId)?.stage).toBe("shadow");
      expect(ledger.advance(CANDIDATE.moduleId, "rollout", null)).toEqual({ ok: false, reason: "approval-required" });
      expect(ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL).ok).toBe(true);
      expect(ledger.advance(CANDIDATE.moduleId, "active", null)).toEqual({ ok: false, reason: "approval-required" });
      expect(ledger.advance(CANDIDATE.moduleId, "active", APPROVAL).ok).toBe(true);
      expect(ledger.promotion(CANDIDATE.moduleId)?.stage).toBe("active");
      // The apply effect leaves the ledger as a pending outbox row until it is delivered.
      expect(applied).toEqual([]);
      expect(ledger.deliverEffects()).toEqual({ delivered: [`${CANDIDATE.moduleId}:${CANDIDATE.version}:active`] });
      expect(applied).toEqual([`${CANDIDATE.moduleId}:${CANDIDATE.version}:active`]);
    } finally { ledger.close(); }
  });

  test("a skipped stage is refused and so is rolling back a candidate", () => {
    const ledger = open();
    try {
      expect(ledger.submit(CANDIDATE, issue()).ok).toBe(true);
      expect(ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL)).toEqual({ ok: false, reason: "stage-order" });
      expect(ledger.rollback(CANDIDATE.moduleId, APPROVAL, { checkpointId: "cp-1" }))
        .toEqual({ ok: false, reason: "stage-order" });
      expect(ledger.promotion(CANDIDATE.moduleId)?.stage).toBe("candidate");
    } finally { ledger.close(); }
  });

  test("the audit names the operator whose approval backed each decision", () => {
    const ledger = open();
    try {
      ledger.submit(CANDIDATE, issue());
      ledger.advance(CANDIDATE.moduleId, "shadow", null);
      ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL);
      ledger.advance(CANDIDATE.moduleId, "active", { approvedBy: "release-manager", approvedAt: NOW });
      ledger.rollback(CANDIDATE.moduleId, APPROVAL, { checkpointId: "cp-1" });

      const byDecision = ledger.audit().filter((entry) => entry.outcome === "accepted");
      // A dry run needs no approval, so it names none.
      expect(byDecision.find((entry) => entry.to === "shadow")?.approvedBy).toBeNull();
      expect(byDecision.find((entry) => entry.to === "rollout")?.approvedBy).toBe("operator");
      expect(byDecision.find((entry) => entry.to === "active")?.approvedBy).toBe("release-manager");
      expect(byDecision.find((entry) => entry.kind === "rolled-back")?.approvedBy).toBe("operator");
      // Routing is a decision over a profile, not an operator decision.
      expect(ledger.audit().every((entry) => entry.approvedBy === null || entry.kind !== "routed")).toBe(true);
    } finally { ledger.close(); }
  });

  test("every decision is audited, refused ones included", () => {
    const ledger = open();
    try {
      ledger.submit(CANDIDATE, null);
      ledger.submit(CANDIDATE, issue());
      ledger.advance(CANDIDATE.moduleId, "shadow", null);
      ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL);
      const kinds = ledger.audit().map((entry) => `${entry.kind}:${entry.outcome}:${entry.to ?? ""}`);
      expect(kinds).toEqual([
        "submitted:refused:",
        "submitted:accepted:candidate",
        "advanced:accepted:shadow",
        "advanced:accepted:rollout",
      ]);
    } finally { ledger.close(); }
  });
});

describe("a work is pinned to one module version and routed to an approved profile", () => {
  test("the pin is set once per work and survives a restart", () => {
    const ledger = open();
    try {
      ledger.submit(CANDIDATE, issue());
      ledger.advance(CANDIDATE.moduleId, "shadow", null);
      ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL);
      expect(ledger.pin("w1", CANDIDATE.moduleId)).toMatchObject({ ok: true, version: CANDIDATE.version });
      expect(ledger.pin("w1", CANDIDATE.moduleId)).toMatchObject({ ok: true, version: CANDIDATE.version });
    } finally { ledger.close(); }

    const reopened = open();
    try {
      expect(reopened.pinnedVersion("w1")).toBe(CANDIDATE.version);
      // Another promotion of another version must never join a work already pinned.
      expect(reopened.pin("w1", "harness-next")).toEqual({ ok: false, reason: "work-pinned" });
      expect(reopened.audit().at(-1)).toMatchObject({ kind: "pinned", outcome: "refused", reason: "work-pinned" });
    } finally { reopened.close(); }
  });

  test("a candidate is pinned only once it is in limited rollout", () => {
    const ledger = open();
    try {
      ledger.submit(CANDIDATE, issue());
      expect(ledger.pin("w1", CANDIDATE.moduleId)).toEqual({ ok: false, reason: "not-routed" });
      expect(ledger.pinnedVersion("w1")).toBeNull();
    } finally { ledger.close(); }
  });

  test("routing takes an approved profile and refuses an unapproved one", () => {
    const ledger = open();
    try {
      expect(ledger.route("steady")).toEqual({ ok: true, profile: PROFILES[0]! });
      expect(ledger.route("draft")).toEqual({ ok: false, reason: "profile-not-approved" });
      expect(ledger.route("absent")).toEqual({ ok: false, reason: "profile-unknown" });
    } finally { ledger.close(); }
  });

  test("an accepted route is audited too, with the profile it selected", () => {
    const ledger = open();
    try {
      ledger.route("steady");
      expect(ledger.audit().at(-1)).toMatchObject({
        kind: "routed", outcome: "accepted", profile: "steady", reason: null,
      });
      ledger.route("draft");
      expect(ledger.audit().at(-1)).toMatchObject({ kind: "routed", outcome: "refused", profile: "draft" });
    } finally { ledger.close(); }
  });
});

describe("rollback restores the known-good version without resetting work state", () => {
  test("rollback keeps the checkpoint, admissions and the single apply effect", () => {
    const ledger = open();
    try {
      ledger.submit(CANDIDATE, issue());
      ledger.advance(CANDIDATE.moduleId, "shadow", null);
      ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL);
      ledger.advance(CANDIDATE.moduleId, "active", APPROVAL);
      ledger.admit("agnes", "w1", 3);
      ledger.deliverEffects();
      applied.length = 0;

      expect(ledger.rollback(CANDIDATE.moduleId, APPROVAL, { checkpointId: "cp-7" }))
        .toMatchObject({ ok: true, stage: "rolled-back", activeVersion: "1.1.0" });
      expect(ledger.promotion(CANDIDATE.moduleId)).toMatchObject({
        stage: "rolled-back",
        activeVersion: "1.1.0",
        checkpointId: "cp-7",
      });
      // The work's admission against the shared account is not refunded by a rollback.
      expect(ledger.admitted("agnes", "w1")).toBe(3);
    } finally { ledger.close(); }

    // A crash after the rollback record and before the module apply: the restart delivers the restore exactly once.
    const reopened = open();
    try {
      expect(reopened.deliverEffects()).toEqual({ delivered: [`${CANDIDATE.moduleId}:1.1.0:rolled-back`] });
      expect(applied).toEqual([`${CANDIDATE.moduleId}:1.1.0:rolled-back`]);
      expect(reopened.deliverEffects()).toEqual({ delivered: [] });
      expect(applied).toHaveLength(1);
      expect(reopened.admitted("agnes", "w1")).toBe(3);
      expect(reopened.promotion(CANDIDATE.moduleId)?.checkpointId).toBe("cp-7");
    } finally { reopened.close(); }
  });

  test("a stale or withdrawn candidate receipt does not trap a bad version: rollback still restores", () => {
    const ledger = open();
    try {
      ledger.submit(CANDIDATE, issue());
      ledger.advance(CANDIDATE.moduleId, "shadow", null);
      ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL);
      // The receipt expires and the evaluator withdraws it. Rollback is the recovery path, so it must not need
      // the very receipt whose absence makes the candidate unpromotable.
      clock = NOW + POLICY.receiptMaxAgeMs + 1;
      issued.delete("r1");
      expect(ledger.rollback(CANDIDATE.moduleId, APPROVAL, { checkpointId: "cp-1" }))
        .toMatchObject({ ok: true, stage: "rolled-back", activeVersion: "1.1.0" });
      expect(ledger.promotion(CANDIDATE.moduleId)).toMatchObject({
        stage: "rolled-back", activeVersion: "1.1.0", checkpointId: "cp-1",
      });
      expect(ledger.deliverEffects()).toEqual({ delivered: [`${CANDIDATE.moduleId}:1.1.0:rolled-back`] });
      expect(applied).toEqual([`${CANDIDATE.moduleId}:1.1.0:rolled-back`]);
    } finally { ledger.close(); }
  });

  test("a rollback still needs an operator approval and a checkpoint", () => {
    const ledger = open();
    try {
      ledger.submit(CANDIDATE, issue());
      ledger.advance(CANDIDATE.moduleId, "shadow", null);
      ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL);
      expect(ledger.rollback(CANDIDATE.moduleId, null, { checkpointId: "cp-1" }))
        .toEqual({ ok: false, reason: "approval-required" });
      expect(ledger.rollback(CANDIDATE.moduleId, { approvedBy: "  ", approvedAt: NOW }, { checkpointId: "cp-1" }))
        .toEqual({ ok: false, reason: "approval-required" });
      expect(ledger.rollback(CANDIDATE.moduleId, APPROVAL, {}))
        .toEqual({ ok: false, reason: "checkpoint-required" });
      expect(ledger.promotion(CANDIDATE.moduleId)?.stage).toBe("rollout");
      // A refused rollback did not move the stage, so the audit must not claim it did.
      expect(ledger.audit().at(-1)).toMatchObject({ kind: "rolled-back", outcome: "refused", to: null });
    } finally { ledger.close(); }
  });
});

describe("the effect outbox applies in decision order and never repeats an external effect", () => {
  test("an activation and the rollback that reverses it, queued at one timestamp, apply only the restore", () => {
    const ledger = open();
    try {
      ledger.submit(CANDIDATE, issue());
      ledger.advance(CANDIDATE.moduleId, "shadow", null);
      ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL);
      ledger.advance(CANDIDATE.moduleId, "active", APPROVAL);
      ledger.rollback(CANDIDATE.moduleId, APPROVAL, { checkpointId: "cp-9" });
      // Both decisions carry the same (fixed) millisecond; only the durable decision order separates them.

      expect(ledger.deliverEffects()).toEqual({ delivered: [`${CANDIDATE.moduleId}:1.1.0:rolled-back`] });
      // The superseded activation is never applied, so the restore is not preceded by it.
      expect(applied).toEqual([`${CANDIDATE.moduleId}:1.1.0:rolled-back`]);
      expect(ledger.promotion(CANDIDATE.moduleId)?.stage).toBe("rolled-back");
      expect(ledger.audit().some((entry) => entry.kind === "effect-superseded")).toBe(true);
      // A drained activation is never resurrected by a second drain.
      expect(ledger.deliverEffects()).toEqual({ delivered: [] });
    } finally { ledger.close(); }
  });

  test("two modules decided in one millisecond drain in decision order", () => {
    const ledger = open();
    try {
      ledger.submit(CANDIDATE, issue());
      ledger.advance(CANDIDATE.moduleId, "shadow", null);
      ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL);
      ledger.advance(CANDIDATE.moduleId, "active", APPROVAL);

      const second = { moduleId: "parser", version: "2.0.0" };
      ledger.submit(second, issue({ receiptId: "r-parser", moduleId: second.moduleId, version: second.version }));
      ledger.advance(second.moduleId, "shadow", null);
      ledger.advance(second.moduleId, "rollout", APPROVAL);

      expect(ledger.deliverEffects().delivered).toEqual([`${CANDIDATE.moduleId}:${CANDIDATE.version}:active`]);
      ledger.advance(second.moduleId, "active", APPROVAL);
      expect(ledger.deliverEffects().delivered).toEqual([`${second.moduleId}:${second.version}:active`]);
      expect(applied).toEqual([
        `${CANDIDATE.moduleId}:${CANDIDATE.version}:active`,
        `${second.moduleId}:${second.version}:active`,
      ]);
    } finally { ledger.close(); }
  });

  test("an overlapping drain claims a row before applying it, so one effect is applied once", () => {
    // The port re-enters the drain while the first call is still in progress, the way a second process on the
    // same database file would overlap with this one.
    let overlap: (() => void) | null = null;
    const appliedOnce: string[] = [];
    const ledger = new PromotionLedger({
      dbPath: join(dir, "promotion.db"),
      policy: POLICY,
      knownGood: { version: "1.1.0" },
      evaluator,
      profiles: PROFILES,
      now: () => clock,
      apply: (effect: ModuleEffect) => {
        appliedOnce.push(effect.key);
        const nested = overlap;
        overlap = null;
        nested?.();
      },
    });
    const second = new PromotionLedger({
      dbPath: join(dir, "promotion.db"),
      policy: POLICY,
      knownGood: { version: "1.1.0" },
      evaluator,
      profiles: PROFILES,
      now: () => clock,
      apply: (effect: ModuleEffect) => { appliedOnce.push(effect.key); },
    });
    try {
      ledger.submit(CANDIDATE, issue());
      ledger.advance(CANDIDATE.moduleId, "shadow", null);
      ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL);
      ledger.advance(CANDIDATE.moduleId, "active", APPROVAL);
      overlap = () => { second.deliverEffects(); };
      ledger.deliverEffects();
      expect(appliedOnce).toEqual([`${CANDIDATE.moduleId}:${CANDIDATE.version}:active`]);
      expect(ledger.deliverEffects()).toEqual({ delivered: [] });
    } finally {
      second.close();
      ledger.close();
    }
  });

  test("a second rollback to the same known-good version is delivered again, as a new decision", () => {
    const port: PortOptions = { committed: new Set() };
    const ledger = open(port);
    try {
      ledger.submit(CANDIDATE, issue());
      ledger.advance(CANDIDATE.moduleId, "shadow", null);
      ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL);
      ledger.advance(CANDIDATE.moduleId, "active", APPROVAL);
      expect(ledger.rollback(CANDIDATE.moduleId, APPROVAL, { checkpointId: "cp-1" }).ok).toBe(true);
      expect(ledger.deliverEffects().delivered).toEqual([`${CANDIDATE.moduleId}:1.1.0:rolled-back`]);

      // A second cycle rolls back to the same known-good version: that restore is a new decision, not a no-op.
      ledger.submit({ moduleId: CANDIDATE.moduleId, version: "1.4.0" }, issue({ receiptId: "r-1.4.0", version: "1.4.0" }));
      ledger.advance(CANDIDATE.moduleId, "shadow", null);
      ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL);
      ledger.advance(CANDIDATE.moduleId, "active", APPROVAL);
      expect(ledger.rollback(CANDIDATE.moduleId, APPROVAL, { checkpointId: "cp-2" }).ok).toBe(true);
      expect(ledger.deliverEffects().delivered).toEqual([`${CANDIDATE.moduleId}:1.1.0:rolled-back`]);
      // The same key is applied twice, under two different decision ids: the port's idempotency key is the decision.
      expect(port.committed.size).toBe(2);
    } finally { ledger.close(); }
  });

  test("a port that commits then loses its acknowledgement repeats the call, not the external effect", () => {
    const port: PortOptions = { committed: new Set(), loseAckOnceFor: `${CANDIDATE.moduleId}:${CANDIDATE.version}:active` };
    let ledger = open(port);
    try {
      ledger.submit(CANDIDATE, issue());
      ledger.advance(CANDIDATE.moduleId, "shadow", null);
      ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL);
      ledger.advance(CANDIDATE.moduleId, "active", APPROVAL);
      // The port commits the external change, then the process dies before the ledger records `done`.
      expect(() => ledger.deliverEffects()).toThrow("crash after the external commit");
      expect(port.committed.size).toBe(1);
    } finally { ledger.close(); }

    ledger = open(port);
    try {
      // Reopening re-calls the port with the same decision id; the port commits no second effect.
      expect(ledger.deliverEffects()).toEqual({ delivered: [`${CANDIDATE.moduleId}:${CANDIDATE.version}:active`] });
      expect(port.committed.size).toBe(1);
      expect(ledger.deliverEffects()).toEqual({ delivered: [] });
      expect(port.committed.size).toBe(1);
    } finally { ledger.close(); }
  });

  test("a delivered effect and its delivery audit row commit together", () => {
    const ledger = open();
    try {
      ledger.submit(CANDIDATE, issue());
      ledger.advance(CANDIDATE.moduleId, "shadow", null);
      ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL);
      ledger.advance(CANDIDATE.moduleId, "active", APPROVAL);
      expect(ledger.deliverEffects()).toEqual({ delivered: [`${CANDIDATE.moduleId}:${CANDIDATE.version}:active`] });
      // Exactly one delivery row, naming the delivered effect: the done-mark never lands without its audit.
      const delivered = ledger.audit().filter((entry) => entry.kind === "effect-delivered");
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({
        outcome: "accepted", moduleId: CANDIDATE.moduleId, version: CANDIDATE.version, to: "active",
      });
      expect(ledger.deliverEffects()).toEqual({ delivered: [] });
      expect(ledger.audit().filter((entry) => entry.kind === "effect-delivered")).toHaveLength(1);
    } finally { ledger.close(); }
  });
});

describe("a module can promote more than once", () => {
  test("a second candidate is refused while one is mid-flight and accepted once the first is active", () => {
    const ledger = open();
    try {
      ledger.submit(CANDIDATE, issue());
      ledger.advance(CANDIDATE.moduleId, "shadow", null);
      expect(ledger.submit({ moduleId: CANDIDATE.moduleId, version: "1.3.0" }, issue({ receiptId: "r-next", version: "1.3.0" })))
        .toEqual({ ok: false, reason: "promotion-in-flight" });

      expect(ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL).ok).toBe(true);
      expect(ledger.advance(CANDIDATE.moduleId, "active", APPROVAL).ok).toBe(true);
      expect(ledger.promotion(CANDIDATE.moduleId)).toMatchObject({ stage: "active", activeVersion: CANDIDATE.version });
    } finally { ledger.close(); }
  });

  test("two successive version cycles for one module, the second after a rollback", () => {
    const ledger = open();
    try {
      ledger.submit(CANDIDATE, issue());
      ledger.advance(CANDIDATE.moduleId, "shadow", null);
      ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL);
      ledger.advance(CANDIDATE.moduleId, "active", APPROVAL);
      expect(ledger.promotion(CANDIDATE.moduleId)?.activeVersion).toBe(CANDIDATE.version);
      ledger.rollback(CANDIDATE.moduleId, APPROVAL, { checkpointId: "cp-2" });
      expect(ledger.promotion(CANDIDATE.moduleId)?.activeVersion).toBe("1.1.0");

      // A fresh evaluated version of the same module starts a new cycle after the rollback.
      const next = { moduleId: CANDIDATE.moduleId, version: "1.3.0" };
      expect(ledger.submit(next, issue({ receiptId: "r-1.3.0", version: "1.3.0" }))).toEqual({ ok: true, stage: "candidate" });
      expect(ledger.advance(CANDIDATE.moduleId, "shadow", null).ok).toBe(true);
      expect(ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL).ok).toBe(true);
      expect(ledger.advance(CANDIDATE.moduleId, "active", APPROVAL).ok).toBe(true);
      expect(ledger.promotion(CANDIDATE.moduleId)).toMatchObject({
        version: "1.3.0", stage: "active", activeVersion: "1.3.0",
      });
      // The checkpoint the work was running on is not lost across the cycles.
      expect(ledger.promotion(CANDIDATE.moduleId)?.checkpointId).toBe("cp-2");
    } finally { ledger.close(); }
  });
});

describe("a restart at every transition keeps the decided state", () => {
  /** Close and reopen the ledger, as a host crash and restart would. */
  function restart(ledger: PromotionLedger): PromotionLedger {
    ledger.close();
    return open();
  }

  test.each(["submit", "shadow", "rollout", "active"] as const)("a crash after %s resumes exactly there", (stop) => {
    let ledger = open();
    ledger.submit(CANDIDATE, issue());
    if (stop === "submit") {
      ledger = restart(ledger);
      expect(ledger.promotion(CANDIDATE.moduleId)?.stage).toBe("candidate");
      expect(ledger.submit(CANDIDATE, issue()).ok).toBe(true);
    }
    if (stop !== "submit") {
      ledger.advance(CANDIDATE.moduleId, "shadow", null);
      ledger = restart(ledger);
      expect(ledger.promotion(CANDIDATE.moduleId)?.stage).toBe("shadow");
      expect(ledger.advance(CANDIDATE.moduleId, "shadow", null)).toEqual({ ok: false, reason: "stage-order" });
    }
    if (stop === "rollout" || stop === "active") {
      ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL);
      ledger = restart(ledger);
      expect(ledger.promotion(CANDIDATE.moduleId)?.stage).toBe("rollout");
    }
    if (stop === "active") {
      ledger.advance(CANDIDATE.moduleId, "active", APPROVAL);
      ledger = restart(ledger);
      expect(ledger.promotion(CANDIDATE.moduleId)).toMatchObject({ stage: "active", activeVersion: CANDIDATE.version });
      // The pending apply effect was decided before the crash, so the restart delivers it once.
      expect(ledger.deliverEffects()).toEqual({ delivered: [`${CANDIDATE.moduleId}:${CANDIDATE.version}:active`] });
      expect(ledger.deliverEffects()).toEqual({ delivered: [] });
      expect(applied).toEqual([`${CANDIDATE.moduleId}:${CANDIDATE.version}:active`]);
    }
    ledger.close();
  });

  test("a work never changes module version mid-work, even after a rollback", () => {
    const ledger = open();
    try {
      ledger.submit(CANDIDATE, issue());
      ledger.advance(CANDIDATE.moduleId, "shadow", null);
      ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL);
      ledger.pin("w1", CANDIDATE.moduleId);
      ledger.advance(CANDIDATE.moduleId, "active", APPROVAL);
      expect(ledger.pinnedVersion("w1")).toBe(CANDIDATE.version);
      ledger.rollback(CANDIDATE.moduleId, APPROVAL, { checkpointId: "cp-1" });
      // The ledger moves to the known-good version; the running work keeps the candidate it started on.
      expect(ledger.promotion(CANDIDATE.moduleId)?.activeVersion).toBe("1.1.0");
      expect(ledger.pinnedVersion("w1")).toBe(CANDIDATE.version);
      expect(ledger.pin("w2", CANDIDATE.moduleId)).toEqual({ ok: false, reason: "not-routed" });
    } finally { ledger.close(); }
  });
});
