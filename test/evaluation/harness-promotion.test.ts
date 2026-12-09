/**
 * Offline harness evolution (rfcclub/anima#775): a validated module candidate moves through staged promotion
 * (shadow → approved limited rollout → active or rolled back) on recorded decisions only. Nothing here deploys
 * anything; the module apply is a fake effect port, and every transition is judged against an independent receipt
 * bound to the candidate and the policy.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PromotionLedger,
  receiptDigest,
  type CandidateReceipt,
  type PromotionPolicy,
  type PromotionProfile,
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

let dir: string;
let clock: number;
let applied: string[];

/** A receipt whose digest is computed the way the ledger verifies it, unless the digest is overridden. */
function receipt(over: Partial<Omit<CandidateReceipt, "digest">> = {}, digest?: string): CandidateReceipt {
  const base = {
    receiptId: "r1",
    moduleId: CANDIDATE.moduleId,
    version: CANDIDATE.version,
    policyDigest: POLICY.policyDigest,
    passed: true,
    issuedAt: NOW - 1_000,
    ...over,
  };
  return { ...base, digest: digest ?? receiptDigest(base) };
}

function open(): PromotionLedger {
  return new PromotionLedger({
    dbPath: join(dir, "promotion.db"),
    policy: POLICY,
    knownGood: { version: "1.1.0" },
    profiles: PROFILES,
    now: () => clock,
    apply: (effect) => { applied.push(effect.key); },
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "promotion-"));
  clock = NOW;
  applied = [];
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
      expect(ledger.submit(CANDIDATE, receipt({ issuedAt: NOW - POLICY.receiptMaxAgeMs - 1 })))
        .toEqual({ ok: false, reason: "receipt-stale" });

      expect(ledger.submit(CANDIDATE, receipt()).ok).toBe(true);
      expect(ledger.advance(CANDIDATE.moduleId, "shadow", null).ok).toBe(true);
      // Fresh at shadow time, stale by the time the operator asks for rollout.
      clock = NOW + POLICY.receiptMaxAgeMs + 1;
      expect(ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL)).toEqual({ ok: false, reason: "receipt-stale" });
      expect(ledger.promotion(CANDIDATE.moduleId)?.stage).toBe("shadow");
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
});

describe("staged promotion is explicit and operator-approved", () => {
  test("shadow runs dry, rollout and active need an operator approval", () => {
    const ledger = open();
    try {
      expect(ledger.submit(CANDIDATE, receipt()).ok).toBe(true);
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
      expect(ledger.submit(CANDIDATE, receipt()).ok).toBe(true);
      expect(ledger.advance(CANDIDATE.moduleId, "rollout", APPROVAL)).toEqual({ ok: false, reason: "stage-order" });
      expect(ledger.rollback(CANDIDATE.moduleId, APPROVAL, { checkpointId: "cp-1" }))
        .toEqual({ ok: false, reason: "stage-order" });
      expect(ledger.promotion(CANDIDATE.moduleId)?.stage).toBe("candidate");
    } finally { ledger.close(); }
  });

  test("every decision is audited, refused ones included", () => {
    const ledger = open();
    try {
      ledger.submit(CANDIDATE, null);
      ledger.submit(CANDIDATE, receipt());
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
      ledger.submit(CANDIDATE, receipt());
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
      ledger.submit(CANDIDATE, receipt());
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
});

describe("rollback restores the known-good version without resetting work state", () => {
  test("rollback keeps the checkpoint, admissions and the single apply effect", () => {
    const ledger = open();
    try {
      ledger.submit(CANDIDATE, receipt());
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
});

describe("a restart at every transition keeps the decided state", () => {
  /** Close and reopen the ledger, as a host crash and restart would. */
  function restart(ledger: PromotionLedger): PromotionLedger {
    ledger.close();
    return open();
  }

  test.each(["submit", "shadow", "rollout", "active"] as const)("a crash after %s resumes exactly there", (stop) => {
    let ledger = open();
    ledger.submit(CANDIDATE, receipt());
    if (stop === "submit") {
      ledger = restart(ledger);
      expect(ledger.promotion(CANDIDATE.moduleId)?.stage).toBe("candidate");
      expect(ledger.submit(CANDIDATE, receipt()).ok).toBe(true);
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
      ledger.submit(CANDIDATE, receipt());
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
