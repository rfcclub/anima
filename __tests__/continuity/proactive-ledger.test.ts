import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_TEXT,
  ProactiveLedger,
  boundText,
  occurrenceKeyFor,
  type CandidateInput,
} from "../../src/continuity/proactive-ledger";
import {
  admitClaim,
  admitFencedWrite,
  admitSettlement,
  countsAsSilentRest,
  nextCandidateState,
  recoveryDecision,
  recoveryRewritesCandidate,
} from "../../src/continuity/proactive-candidate-rules";

const NOW = 1_000_000;
let dir: string;
let dbPath: string;
let ledger: ProactiveLedger;

function input(overrides: Partial<CandidateInput> = {}): CandidateInput {
  return {
    agentId: "eli",
    channel: "chat:room-1",
    triggerKind: "unanswered-question",
    ownerGeneration: 3,
    candidateRevision: 1,
    sourceVersion: 7,
    preparedSummary: "Offer to follow up on the unanswered question",
    whyNow: "the question has been open for a day",
    origin: { kind: "message", ref: "msg-42" },
    decisionNeeded: "whether to ask the owner first",
    now: NOW,
    ...overrides,
  };
}

function create(overrides: Partial<CandidateInput> = {}): string {
  const res = ledger.createOrGet(input(overrides));
  if (!res.ok) throw new Error(`create failed: ${res.reason}`);
  return res.candidate.occurrenceKey;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-proactive-ledger-"));
  dbPath = join(dir, "proactive.db");
  ledger = new ProactiveLedger(dbPath);
});

afterEach(() => {
  ledger.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("occurrence identity and scope (#1342)", () => {
  test("the occurrence key is semantic: a lease or claim id never changes it", () => {
    const scope = {
      agentId: "eli",
      channel: "chat:room-1",
      triggerKind: "unanswered-question",
      origin: { kind: "message" as const, ref: "msg-42" },
      slot: "2026-12-25",
    };
    const first = occurrenceKeyFor(scope);
    const second = occurrenceKeyFor({ ...scope });
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    // A different scope, origin or semantic slot is a different occurrence.
    expect(occurrenceKeyFor({ ...scope, agentId: "lena" })).not.toBe(first);
    expect(occurrenceKeyFor({ ...scope, channel: "chat:room-2" })).not.toBe(first);
    expect(occurrenceKeyFor({ ...scope, triggerKind: "follow-up" })).not.toBe(first);
    expect(occurrenceKeyFor({ ...scope, origin: { kind: "job", ref: "msg-42" } })).not.toBe(first);
    expect(occurrenceKeyFor({ ...scope, slot: "2026-12-26" })).not.toBe(first);
  });

  test("create-or-get keeps the first record and refuses the same key with a different scope", () => {
    const first = ledger.createOrGet(input({ occurrenceKey: "occ-1" }));
    expect(first.ok && first.created).toBe(true);
    const again = ledger.createOrGet(input({ occurrenceKey: "occ-1", candidateRevision: 2, now: NOW + 5 }));
    expect(again.ok).toBe(true);
    if (again.ok) {
      expect(again.created).toBe(false);
      // The stored record keeps the immutable scope and the original revision.
      expect(again.candidate.candidateRevision).toBe(1);
      expect(again.candidate.createdAt).toBe(NOW);
    }
    const clash = ledger.createOrGet(input({ occurrenceKey: "occ-1", agentId: "lena" }));
    expect(clash).toEqual({ ok: false, reason: "scope-conflict" });
    expect(ledger.createOrGet(input({ occurrenceKey: "occ-1", channel: "chat:room-2" }))).toEqual({ ok: false, reason: "scope-conflict" });
    expect(ledger.createOrGet(input({ occurrenceKey: "occ-1", triggerKind: "follow-up" }))).toEqual({ ok: false, reason: "scope-conflict" });
    // The row is still the first one and holds a single scope.
    expect(ledger.get("occ-1")?.agentId).toBe("eli");
  });

  test("payloads are bounded and credential-shaped text is refused", () => {
    expect(boundText("  short  ", "whyNow")).toBe("short");
    expect(boundText("x".repeat(MAX_TEXT + 50), "whyNow")).toHaveLength(MAX_TEXT);
    expect(() => boundText("Bearer abcdefgh1234", "preparedSummary")).toThrow(/credential-shaped/);
    expect(() => boundText("api_key: abcdef1234", "whyNow")).toThrow(/credential-shaped/);
    expect(() => ledger.createOrGet(input({ preparedSummary: "sk-abcdefgh12345678" }))).toThrow(/credential-shaped/);
    // Nothing was written by the refused create.
    expect(ledger.get("occ-1")).toBeNull();
  });

  test("the schema is created idempotently", () => {
    expect(ledger.schemaObjects()).toEqual(expect.arrayContaining([
      "proactive_candidates",
      "proactive_claims",
      "idx_proactive_active_claim",
      "idx_proactive_terminal",
    ]));
    const reopened = new ProactiveLedger(dbPath);
    try {
      expect(reopened.schemaObjects()).toContain("idx_proactive_active_claim");
    } finally {
      reopened.close();
    }
  });
});

describe("claims and fencing (#1342)", () => {
  test("at most one active claim per occurrence and claim type", () => {
    const key = create();
    const first = ledger.claim(key, "preparation", { now: NOW, leaseMs: 1000 });
    expect(first.ok).toBe(true);
    expect(ledger.claim(key, "preparation", { now: NOW + 1, leaseMs: 1000 })).toEqual({ ok: false, reason: "already-claimed" });
    // A delivery claim is separate from the preparation claim and has its own generation counter.
    const delivery = ledger.claim(key, "delivery", { now: NOW + 1, leaseMs: 1000 });
    expect(delivery.ok).toBe(true);
    if (first.ok && delivery.ok) {
      expect(first.claim.generation).toBe(1);
      expect(delivery.claim.generation).toBe(1);
    }
    expect(ledger.get(key)?.preparationGeneration).toBe(1);
    expect(ledger.get(key)?.deliveryGeneration).toBe(1);
  });

  test("concurrent claims of one type yield exactly one active claim", async () => {
    const key = create();
    const attempts = Array.from({ length: 8 }, (_, i) =>
      Promise.resolve().then(() => ledger.claim(key, "preparation", { now: NOW + i, leaseMs: 1000 })));
    const results = await Promise.all(attempts);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.reason === "already-claimed")).toHaveLength(7);
    expect(ledger.claimHistory(key, "preparation")).toHaveLength(1);
  });

  test("parallel connections claiming one type yield exactly one active claim and no thrown constraint error", async () => {
    const key = create({ occurrenceKey: "occ-parallel" });
    // Separate processes with their own SQLite connections race on the partial unique index: the loser must get
    // ClaimResult (already-claimed), never a thrown UNIQUE constraint failure.
    const script = join(dir, "claim-child.ts");
    writeFileSync(script, [
      `import { ProactiveLedger } from ${JSON.stringify(join(import.meta.dir, "..", "..", "src", "continuity", "proactive-ledger"))};`,
      `const [dbPath, occurrenceKey] = process.argv.slice(2);`,
      `const child = new ProactiveLedger(dbPath!);`,
      `const res = child.claim(occurrenceKey!, "preparation", { now: ${NOW}, leaseMs: 1000 });`,
      `child.close();`,
      `console.log(JSON.stringify(res.ok ? { ok: true, generation: res.claim.generation } : { ok: false, reason: res.reason }));`,
    ].join("\n"));
    const procs = Array.from({ length: 6 }, () =>
      Bun.spawn([process.execPath, script, dbPath, key], { stdout: "pipe", stderr: "pipe" }));
    const outputs = await Promise.all(procs.map(async (proc) => {
      const out = await new Response(proc.stdout).text();
      const err = await new Response(proc.stderr).text();
      await proc.exited;
      return { out: out.trim(), err };
    }));
    const results = outputs.map((o) => JSON.parse(o.out) as { ok: boolean; reason?: string; generation?: number });
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.reason === "already-claimed")).toHaveLength(5);
    for (const o of outputs) expect(o.err).toBe("");
    expect(ledger.claimHistory(key, "preparation")).toHaveLength(1);
    expect(ledger.get(key)?.preparationGeneration).toBe(1);
  });

  test("a stale claimant after lease expiry cannot write", () => {
    const key = create();
    const first = ledger.claim(key, "preparation", { now: NOW, leaseMs: 1000 });
    if (!first.ok) throw new Error("claim failed");
    // The lease expires and a new claimant takes the occurrence.
    expect(ledger.recoverExpired(NOW + 1000)).toEqual([
      { occurrenceKey: key, claimType: "preparation", generation: 1, action: "released" },
    ]);
    const second = ledger.claim(key, "preparation", { now: NOW + 1001, leaseMs: 1000 });
    if (!second.ok) throw new Error("reclaim failed");
    expect(second.claim.generation).toBe(2);

    // The old claimant wakes up and tries to settle or hold with generation 1.
    expect(ledger.settlePreparation(key, 1, "silent", NOW + 1002)).toEqual({ ok: false, reason: "stale-claim" });
    expect(ledger.hold(key, 1, NOW + 1002)).toEqual({ ok: false, reason: "stale-claim" });
    expect(ledger.get(key)?.state).toBe("pending");
    // The current claimant still writes.
    expect(ledger.settlePreparation(key, 2, "silent", NOW + 1003).ok).toBe(true);
    expect(ledger.get(key)?.state).toBe("silent");
  });

  test("a held record can be revalidated by its own claim and holds no delivery claim", () => {
    const key = create();
    const claim = ledger.claim(key, "preparation", { now: NOW, leaseMs: 1000 });
    if (!claim.ok) throw new Error("claim failed");
    const held = ledger.hold(key, claim.claim.generation, NOW + 10);
    expect(held.ok && held.candidate.state).toBe("held");
    expect(ledger.claim(key, "delivery", { now: NOW + 11, leaseMs: 1000 })).toEqual({ ok: false, reason: "held" });
    // The hold keeps the preparation claim active, so the same claimant revalidates it.
    expect(ledger.activeClaim(key, "preparation")?.status).toBe("active");
    const back = ledger.revalidate(key, claim.claim.generation, NOW + 12);
    expect(back.ok && back.candidate.state).toBe("pending");
    expect(ledger.revalidate(key, claim.claim.generation, NOW + 13)).toEqual({ ok: false, reason: "illegal-transition" });
  });

  test("malformed transitions are refused and change nothing", () => {
    const key = create();
    expect(ledger.settlePreparation(key, 1, "silent", NOW)).toEqual({ ok: false, reason: "stale-claim" });
    expect(ledger.revalidate(key, 1, NOW)).toEqual({ ok: false, reason: "stale-claim" });
    const claim = ledger.claim(key, "preparation", { now: NOW, leaseMs: 1000 });
    if (!claim.ok) throw new Error("claim failed");
    // A preparation claim never settles as delivered or unknown.
    expect(ledger.settlePreparation(key, 1, "delivered" as never, NOW + 1)).toEqual({ ok: false, reason: "illegal-transition" });
    expect(ledger.settlePreparation(key, 1, "unknown" as never, NOW + 1)).toEqual({ ok: false, reason: "illegal-transition" });
    // A delivery claim cannot settle before it was marked dispatched.
    const delivery = ledger.claim(key, "delivery", { now: NOW + 2, leaseMs: 1000 });
    expect(delivery.ok).toBe(true);
    expect(ledger.settleDelivery(key, 1, "delivered", NOW + 3)).toEqual({ ok: false, reason: "illegal-transition" });
    expect(ledger.get(key)?.state).toBe("pending");
  });

  test("a terminal record admits no new claim and no new send", () => {
    const key = create();
    const claim = ledger.claim(key, "preparation", { now: NOW, leaseMs: 1000 });
    if (!claim.ok) throw new Error("claim failed");
    expect(ledger.settlePreparation(key, 1, "would_deliver", NOW + 5).ok).toBe(true);
    expect(ledger.claim(key, "preparation", { now: NOW + 6, leaseMs: 1000 })).toEqual({ ok: false, reason: "terminal" });
    expect(ledger.claim(key, "delivery", { now: NOW + 6, leaseMs: 1000 })).toEqual({ ok: false, reason: "terminal" });
    expect(ledger.settlePreparation(key, 1, "delivered" as never, NOW + 7)).toEqual({ ok: false, reason: "terminal" });
    expect(ledger.get(key)?.state).toBe("would_deliver");
    expect(ledger.get(key)?.outcome).toBe("would_deliver");
    expect(ledger.get(key)?.terminalAt).toBe(NOW + 5);
  });

  test("a crash between claim and outcome write leaves the claim active until lease expiry", () => {
    const key = create();
    const claim = ledger.claim(key, "preparation", { now: NOW, leaseMs: 1000 });
    expect(claim.ok).toBe(true);
    // Restart before the lease expires: the claim is still active, nothing is reclaimed, nothing new claims.
    ledger.close();
    ledger = new ProactiveLedger(dbPath);
    expect(ledger.recoverExpired(NOW + 999)).toEqual([]);
    expect(ledger.claim(key, "preparation", { now: NOW + 999, leaseMs: 1000 })).toEqual({ ok: false, reason: "already-claimed" });
    // After expiry the crashed preparation is reclaimable with a fresh generation.
    expect(ledger.recoverExpired(NOW + 1000)).toHaveLength(1);
    const reclaimed = ledger.claim(key, "preparation", { now: NOW + 1001, leaseMs: 1000 });
    expect(reclaimed.ok && reclaimed.claim.generation).toBe(2);
  });

  test("restart recovery: a possibly dispatched delivery becomes unknown and is never retried", () => {
    const key = create();
    const delivery = ledger.claim(key, "delivery", { now: NOW, leaseMs: 1000 });
    if (!delivery.ok) throw new Error("claim failed");
    expect(ledger.markDispatched(key, delivery.claim.generation, NOW + 10).ok).toBe(true);
    // The process crashes before writing the outcome.
    ledger.close();
    ledger = new ProactiveLedger(dbPath);
    expect(ledger.recoverExpired(NOW + 1000)).toEqual([
      { occurrenceKey: key, claimType: "delivery", generation: 1, action: "unknown" },
    ]);
    const candidate = ledger.get(key);
    expect(candidate?.state).toBe("unknown");
    expect(candidate?.outcome).toBe("unknown");
    expect(ledger.claim(key, "delivery", { now: NOW + 1001, leaseMs: 1000 })).toEqual({ ok: false, reason: "terminal" });
    expect(ledger.claim(key, "preparation", { now: NOW + 1001, leaseMs: 1000 })).toEqual({ ok: false, reason: "terminal" });
  });

  test("restart recovery never overwrites a terminal record left with a stale active claim", () => {
    // Both claims active, the delivery dispatched, the preparation settled as would_deliver before the crash: the
    // dispatched delivery claim survives the crash and expires on an already-terminal occurrence.
    const key = create();
    expect(ledger.claim(key, "preparation", { now: NOW, leaseMs: 1000 }).ok).toBe(true);
    expect(ledger.claim(key, "delivery", { now: NOW, leaseMs: 1000 }).ok).toBe(true);
    expect(ledger.markDispatched(key, 1, NOW + 10).ok).toBe(true);
    expect(ledger.settlePreparation(key, 1, "would_deliver", NOW + 20).ok).toBe(true);
    const before = ledger.get(key)!;
    expect(before.state).toBe("would_deliver");
    expect(before.outcome).toBe("would_deliver");
    expect(before.terminalAt).toBe(NOW + 20);

    // The leftover delivery claim is closed as unknown, but the terminal record keeps its state, outcome and time.
    expect(ledger.recoverExpired(NOW + 1000)).toEqual([
      { occurrenceKey: key, claimType: "delivery", generation: 1, action: "unknown" },
    ]);
    const after = ledger.get(key)!;
    expect(after.state).toBe("would_deliver");
    expect(after.outcome).toBe("would_deliver");
    expect(after.terminalAt).toBe(NOW + 20);
    expect(ledger.activeClaim(key, "delivery")).toBeNull();
  });

  test("restart recovery never overwrites a silent terminal record", () => {
    const key = create();
    expect(ledger.claim(key, "preparation", { now: NOW, leaseMs: 1000 }).ok).toBe(true);
    expect(ledger.claim(key, "delivery", { now: NOW, leaseMs: 1000 }).ok).toBe(true);
    expect(ledger.markDispatched(key, 1, NOW + 10).ok).toBe(true);
    expect(ledger.settlePreparation(key, 1, "silent", NOW + 20).ok).toBe(true);
    ledger.recoverExpired(NOW + 1000);
    const after = ledger.get(key)!;
    expect(after.state).toBe("silent");
    expect(after.outcome).toBe("silent");
    expect(after.terminalAt).toBe(NOW + 20);
  });

  test("restart recovery: an undispatched expired delivery is released, not unknown", () => {
    const key = create();
    expect(ledger.claim(key, "delivery", { now: NOW, leaseMs: 1000 }).ok).toBe(true);
    expect(ledger.recoverExpired(NOW + 1000)).toEqual([
      { occurrenceKey: key, claimType: "delivery", generation: 1, action: "released" },
    ]);
    expect(ledger.get(key)?.state).toBe("pending");
    const retry = ledger.claim(key, "delivery", { now: NOW + 1001, leaseMs: 1000 });
    expect(retry.ok && retry.claim.generation).toBe(2);
  });

  test("a dispatched delivery settles delivered or unknown, and only then is terminal", () => {
    const key = create();
    expect(ledger.claim(key, "delivery", { now: NOW, leaseMs: 1000 }).ok).toBe(true);
    expect(ledger.markDispatched(key, 1, NOW + 5).ok).toBe(true);
    expect(ledger.markDispatched(key, 1, NOW + 6).ok).toBe(true);
    const settled = ledger.settleDelivery(key, 1, "delivered", NOW + 7);
    expect(settled.ok && settled.candidate.state).toBe("delivered");
    expect(ledger.claim(key, "delivery", { now: NOW + 8, leaseMs: 1000 })).toEqual({ ok: false, reason: "terminal" });
  });
});

describe("outcomes and retention (#1342)", () => {
  test("failed, refused and budget_blocked are distinct from chosen rest", () => {
    for (const outcome of ["suppressed", "silent", "refused", "failed", "budget_blocked", "would_deliver"] as const) {
      const key = create({ occurrenceKey: `occ-${outcome}` });
      expect(ledger.claim(key, "preparation", { now: NOW, leaseMs: 1000 }).ok).toBe(true);
      const settled = ledger.settlePreparation(key, 1, outcome, NOW + 5);
      expect(settled.ok && settled.candidate.outcome).toBe(outcome);
    }
    // Only the silent outcome counts as chosen rest.
    expect(countsAsSilentRest(3)).toBe(1);
    expect(countsAsSilentRest(4)).toBe(0);
    expect(countsAsSilentRest(5)).toBe(0);
    expect(countsAsSilentRest(6)).toBe(0);
    expect(countsAsSilentRest(7)).toBe(0);
  });

  test("a would-deliver record can never turn into an actual delivery", () => {
    const key = create();
    expect(ledger.claim(key, "preparation", { now: NOW, leaseMs: 1000 }).ok).toBe(true);
    expect(ledger.settlePreparation(key, 1, "would_deliver", NOW + 5).ok).toBe(true);
    expect(ledger.markDispatched(key, 1, NOW + 6)).toEqual({ ok: false, reason: "terminal" });
    expect(ledger.settleDelivery(key, 1, "delivered", NOW + 6)).toEqual({ ok: false, reason: "terminal" });
    expect(ledger.get(key)?.state).toBe("would_deliver");
  });

  test("retention drops terminal occurrences past the age limit and the terminal row cap", () => {
    const aged = new ProactiveLedger(dbPath, { retentionMs: 1000, maxTerminalRows: 2 });
    try {
      for (let i = 0; i < 5; i += 1) {
        const key = create({ occurrenceKey: `occ-${i}` });
        expect(aged.claim(key, "preparation", { now: NOW + i, leaseMs: 10_000 }).ok).toBe(true);
        expect(aged.settlePreparation(key, 1, "silent", NOW + 100 + i).ok).toBe(true);
      }
      // Nothing pruned while all rows are inside the age limit but three exceed the cap of two.
      expect(aged.prune(NOW + 200)).toBe(3);
      expect(aged.get("occ-0")).toBeNull();
      expect(aged.get("occ-1")).toBeNull();
      expect(aged.get("occ-2")).toBeNull();
      expect(aged.get("occ-4")?.state).toBe("silent");
      // Past the retention age the remaining two are dropped as well.
      expect(aged.prune(NOW + 2000)).toBe(2);
      expect(aged.get("occ-4")).toBeNull();
    } finally {
      aged.close();
    }
  });

  test("prune leaves a non-terminal occurrence alone", () => {
    const key = create({ occurrenceKey: "occ-open" });
    expect(ledger.prune(NOW + 1_000_000_000)).toBe(0);
    expect(ledger.get(key)?.state).toBe("pending");
  });
});

describe("pure state machine rules (#1342)", () => {
  test("transitions are monotonic: a terminal state never changes", () => {
    for (let state = 2; state <= 9; state += 1) {
      for (const event of ["hold", "revalidate", "suppressed", "silent", "refused", "failed", "budget_blocked", "would_deliver", "delivered", "unknown"] as const) {
        expect(nextCandidateState(state, event)).toBe(state);
      }
    }
  });

  test("a hold and revalidation move only between pending and held", () => {
    expect(nextCandidateState(0, "hold")).toBe(1);
    expect(nextCandidateState(1, "hold")).toBe(1);
    expect(nextCandidateState(1, "revalidate")).toBe(0);
    expect(nextCandidateState(0, "revalidate")).toBe(0);
  });

  test("a shadow would-deliver never turns into delivered", () => {
    expect(nextCandidateState(7, "delivered")).toBe(7);
    expect(nextCandidateState(0, "would_deliver")).toBe(7);
    expect(nextCandidateState(0, "delivered")).toBe(8);
  });

  test("claim admission and fenced writes", () => {
    expect(admitClaim(0, 0, 0)).toBe(1);
    expect(admitClaim(0, 0, 1)).toBe(1);
    expect(admitClaim(0, 1, 0)).toBe(0);
    expect(admitClaim(1, 0, 0)).toBe(1);
    expect(admitClaim(1, 0, 1)).toBe(0);
    expect(admitClaim(7, 0, 0)).toBe(0);
    expect(admitClaim(7, 0, 1)).toBe(0);
    expect(admitFencedWrite(2, 1, 1, 0)).toBe(0);
    expect(admitFencedWrite(2, 2, 1, 0)).toBe(1);
    expect(admitFencedWrite(2, 2, 0, 0)).toBe(0);
    expect(admitFencedWrite(2, 2, 1, 3)).toBe(0);
  });

  test("settlement and recovery decisions", () => {
    expect(admitSettlement(0, 0, 3)).toBe(1);
    expect(admitSettlement(0, 0, 8)).toBe(0);
    expect(admitSettlement(0, 0, 9)).toBe(0);
    expect(admitSettlement(1, 0, 8)).toBe(0);
    expect(admitSettlement(1, 1, 8)).toBe(1);
    expect(admitSettlement(1, 1, 9)).toBe(1);
    expect(admitSettlement(1, 1, 7)).toBe(0);
    expect(recoveryDecision(0, 0, 0)).toBe(0);
    expect(recoveryDecision(0, 0, 1)).toBe(1);
    expect(recoveryDecision(1, 1, 0)).toBe(2);
    expect(recoveryDecision(1, 0, 1)).toBe(1);
    expect(recoveryRewritesCandidate(0)).toBe(1);
    expect(recoveryRewritesCandidate(1)).toBe(1);
    expect(recoveryRewritesCandidate(2)).toBe(0);
    expect(recoveryRewritesCandidate(7)).toBe(0);
    expect(recoveryRewritesCandidate(9)).toBe(0);
  });
});

describe("candidate state machine laws (gdp-wired)", () => {
  const bin = join("node_modules", ".bin", "gdp-wired");
  const root = join(import.meta.dir, "..", "..");
  const check = (file: string) => {
    const run = Bun.spawnSync([bin, "check", "--no-propose", file], { cwd: root, stdout: "pipe", stderr: "pipe" });
    return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
  };
  const installed = existsSync(join(root, bin));

  test.skipIf(!installed)("the real state machine proves all 38 stated laws", () => {
    const res = check("src/continuity/proactive-candidate-rules.ts");
    expect(res.out).toContain("38 of 38 stated laws proven");
    expect(res.code).toBe(0);
  }, 120_000);

  test.skipIf(!installed)("negative control: a terminal change, a stale write, a lost unknown and a rewritten terminal record are refused", () => {
    const res = check("test/fixtures/gdp/proactive-candidate-broken.ts");
    expect(res.out).toContain("4 broken");
    expect(res.code).toBe(1);
  }, 120_000);
});
