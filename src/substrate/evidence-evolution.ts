/**
 * Evidence-gated self-model evolution (spike, issue #938).
 *
 * An append-only event log next to the attributed-claims layer
 * (`_claims/claims.jsonl`, see docs/design/attributed-claims.md). Nothing here
 * edits a claim: a status is *derived* by replaying events under an explicit
 * policy, so replay is deterministic and rollback is a projection over a
 * prefix of the log or a recorded `revert` event. No production wiring.
 *
 * No gdp-wired law: this is a research spike with no production caller, and
 * gdp-wired is not installed in this tree. The rules below are covered by
 * example tests in __tests__/substrate/evidence-evolution.test.ts. Production
 * wiring needs a proven law first.
 *
 * Rules enforced by `reduceEvolution`:
 *  - Only `external` evidence counts toward verification; a self-report never
 *    does, however often it is repeated or however confident it is.
 *  - Evidence that shares an `origin` is correlated and counts once.
 *  - Owner commitments are never superseded or reverted by another author; the
 *    attempt is kept as an attributable conflict.
 *  - Contradicting evidence is kept; a correction supersedes an older claim
 *    only when the correction itself is verified.
 *  - The result does not depend on the order concurrent writers appended in.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const EVOLUTION_FILE = "_claims/evolution.jsonl";

export type EvidenceClass = "external" | "self_report";
export type DeclaredKind = "observation" | "hypothesis";
export type EvolutionStatus =
  | "commitment"
  | "verified"
  | "observation"
  | "hypothesis"
  | "refuted"
  | "superseded"
  | "contested";

export interface EvidenceRef {
  ref: string;
  cls: EvidenceClass;
  /** Evidence with the same origin is correlated and counts once. */
  origin: string;
}

export interface AssertEvent {
  type: "assert";
  claimId: string;
  subject: string;
  predicate: string;
  value: string;
  author: string;
  harness: string;
  /** The author's stated confidence, 0..1. Never promotes a claim. */
  confidence: number;
  kind: DeclaredKind;
  /** True only for a commitment made by the owner of the self-model. */
  owner?: boolean;
  evidence: EvidenceRef[];
  supersedes?: string;
}

export interface EvidenceEvent {
  type: "evidence";
  claimId: string;
  stance: "supports" | "contradicts";
  evidence: EvidenceRef;
  author: string;
}

export interface RevertEvent {
  type: "revert";
  /** Id of the event being reverted. */
  target: string;
  author: string;
  reason: string;
}

export type EvolutionEventInput = AssertEvent | EvidenceEvent | RevertEvent;
export type EvolutionEvent = EvolutionEventInput & { id: string };

export interface EvolutionPolicy {
  /** Independent external origins needed to verify (or refute) a claim. */
  minIndependent: number;
}
export const DEFAULT_POLICY: EvolutionPolicy = { minIndependent: 2 };

export interface EvaluatedClaim {
  claimId: string;
  key: string;
  value: string;
  author: string;
  harness: string;
  confidence: number;
  status: EvolutionStatus;
  supports: number;
  contradicts: number;
  supersedes?: string;
  supersededBy?: string;
}

export interface Conflict {
  key: string;
  kind: "owner-protected" | "cross-author";
  claimIds: string[];
  authors: string[];
}

export interface EvolutionState {
  claims: EvaluatedClaim[];
  /** Current value of record per `subject/predicate`; absent when none is verified. */
  current: Record<string, { claimId: string; value: string; status: "verified" | "commitment" }>;
  conflicts: Conflict[];
  /** Revert events refused because the reverter did not own the target. */
  rejectedReverts: string[];
}

export function eventId(event: EvolutionEventInput): string {
  return `evt_${createHash("sha256").update(JSON.stringify(event)).digest("hex").slice(0, 16)}`;
}

/** Append one event with a single O_APPEND write; concurrent writers lose nothing. */
export function appendEvolutionEvent(root: string, event: EvolutionEventInput): EvolutionEvent {
  const full = { ...event, id: eventId(event) } as EvolutionEvent;
  const path = join(root, EVOLUTION_FILE);
  if (!existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(full)}\n`, { flag: "a" });
  return full;
}

/** Read the log in file order, dropping exact duplicates and unreadable lines. */
export function readEvolutionLog(root: string): EvolutionEvent[] {
  const path = join(root, EVOLUTION_FILE);
  if (!existsSync(path)) return [];
  const seen = new Set<string>();
  const out: EvolutionEvent[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as EvolutionEvent;
      if (typeof event.id !== "string" || seen.has(event.id)) continue;
      seen.add(event.id);
      out.push(event);
    } catch {
      // A torn line is skipped, never projected.
    }
  }
  return out;
}

const keyOf = (e: { subject: string; predicate: string }) => `${e.subject}/${e.predicate}`;

function independentOrigins(refs: EvidenceRef[]): number {
  return new Set(refs.filter((r) => r.cls === "external").map((r) => r.origin)).size;
}

/**
 * Replay events into a state. `upTo` keeps only the first N events in file
 * order (rollback to a point); everything after is ignored, never deleted.
 */
export function reduceEvolution(
  events: EvolutionEvent[],
  options: { policy?: EvolutionPolicy; upTo?: number } = {},
): EvolutionState {
  const policy = options.policy ?? DEFAULT_POLICY;
  const prefix = options.upTo === undefined ? events : events.slice(0, options.upTo);
  // Canonical order makes the result independent of concurrent append order.
  const ordered = [...prefix].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const byId = new Map(ordered.map((e) => [e.id, e]));
  const reverted = new Set<string>();
  const rejectedReverts: string[] = [];
  for (const e of ordered) {
    if (e.type !== "revert") continue;
    const target = byId.get(e.target);
    if (target && "author" in target && target.author === e.author) reverted.add(e.target);
    else rejectedReverts.push(e.id);
  }
  const live = ordered.filter((e) => !reverted.has(e.id));

  const asserts = new Map<string, AssertEvent>();
  for (const e of live) if (e.type === "assert" && !asserts.has(e.claimId)) asserts.set(e.claimId, e);

  const support = new Map<string, EvidenceRef[]>();
  const contra = new Map<string, EvidenceRef[]>();
  for (const a of asserts.values()) support.set(a.claimId, [...a.evidence]);
  for (const e of live) {
    if (e.type !== "evidence" || !asserts.has(e.claimId)) continue;
    const bucket = e.stance === "supports" ? support : contra;
    bucket.set(e.claimId, [...(bucket.get(e.claimId) ?? []), e.evidence]);
  }

  const claims = new Map<string, EvaluatedClaim>();
  for (const a of asserts.values()) {
    const s = independentOrigins(support.get(a.claimId) ?? []);
    const c = independentOrigins(contra.get(a.claimId) ?? []);
    let status: EvolutionStatus;
    if (a.owner) status = "commitment";
    else if (s >= policy.minIndependent && s > c) status = "verified";
    else if (c >= policy.minIndependent && c > s) status = "refuted";
    else if (a.kind === "observation" && s >= 1) status = "observation";
    else status = "hypothesis";
    claims.set(a.claimId, {
      claimId: a.claimId,
      key: keyOf(a),
      value: a.value,
      author: a.author,
      harness: a.harness,
      confidence: a.confidence,
      status,
      supports: s,
      contradicts: c,
      ...(a.supersedes ? { supersedes: a.supersedes } : {}),
    });
  }

  const conflicts: Conflict[] = [];
  for (const a of [...asserts.values()]) {
    if (!a.supersedes) continue;
    const mine = claims.get(a.claimId);
    const old = claims.get(a.supersedes);
    if (!mine || !old) continue;
    const oldAssert = asserts.get(old.claimId);
    if (old.status === "commitment" && oldAssert) {
      if (a.owner && a.author === oldAssert.author) {
        old.status = "superseded";
        old.supersededBy = mine.claimId;
      } else {
        conflicts.push({
          key: old.key,
          kind: "owner-protected",
          claimIds: [old.claimId, mine.claimId],
          authors: [old.author, mine.author],
        });
      }
    } else if (mine.status === "verified" || mine.status === "commitment") {
      old.status = "superseded";
      old.supersededBy = mine.claimId;
    } else if (old.status === "verified") {
      // A pending correction does not unseat a verified claim; it marks it contested only
      // when the pending claim has independent support of its own.
      if (mine.supports >= 1) old.status = "contested";
    }
  }

  const current: EvolutionState["current"] = {};
  const byKey = new Map<string, EvaluatedClaim[]>();
  for (const c of claims.values()) byKey.set(c.key, [...(byKey.get(c.key) ?? []), c]);
  for (const [key, list] of [...byKey.entries()].sort()) {
    const commitments = list.filter((c) => c.status === "commitment");
    const pool = commitments.length > 0 ? commitments : list.filter((c) => c.status === "verified");
    const values = new Set(pool.map((c) => c.value));
    if (pool.length > 0 && values.size === 1) {
      const pick = [...pool].sort((x, y) => (x.claimId < y.claimId ? -1 : 1))[0]!;
      current[key] = {
        claimId: pick.claimId,
        value: pick.value,
        status: commitments.length > 0 ? "commitment" : "verified",
      };
    } else if (values.size > 1) {
      conflicts.push({
        key,
        kind: "cross-author",
        claimIds: pool.map((c) => c.claimId).sort(),
        authors: [...new Set(pool.map((c) => c.author))].sort(),
      });
    }
  }

  return {
    claims: [...claims.values()].sort((a, b) => (a.claimId < b.claimId ? -1 : 1)),
    current,
    conflicts,
    rejectedReverts: rejectedReverts.sort(),
  };
}

/**
 * Prompt projection. Verified claims and commitments read as facts; everything
 * else is tagged so a reader cannot mistake it for a verified fact.
 */
export function projectEvolution(state: EvolutionState): string {
  const lines: string[] = [];
  for (const [key, cur] of Object.entries(state.current).sort()) {
    const claim = state.claims.find((c) => c.claimId === cur.claimId)!;
    lines.push(`[${cur.status}] ${key} = ${cur.value} (by ${claim.author})`);
  }
  for (const c of state.claims) {
    if (state.current[c.key]?.claimId === c.claimId) continue;
    if (c.status === "superseded" || c.status === "refuted") continue;
    lines.push(`[unverified:${c.status}] ${c.key} = ${c.value} (by ${c.author})`);
  }
  for (const k of state.conflicts) {
    lines.push(`[conflict:${k.kind}] ${k.key} authors=${k.authors.join(",")}`);
  }
  return lines.join("\n");
}
