import { recallScore } from "./continuity-probe";

/**
 * Substrate ablation and cross-agent distinctness helpers for the #595
 * continuity probe. Pure functions over caller-supplied fixtures: they read no
 * agent file, write nothing, and never rewrite a substrate. Scores for the
 * ContinuityProbeStore are keyed with `armModelKey`; wiring the store write and a
 * report measure is a later step, not part of this module.
 */

/** Classes of projected context. The caller declares the class; nothing is guessed from text. */
export type SegmentClass =
  | "identity-anchor" // agent-owned values and commitments
  | "memory" // episodic memory and relationships
  | "transient-role" // optional role prompts and skills
  | "scaffolding" // generic reasoning scaffolding
  | "authority"; // permissions; enforced outside the model

export interface ProjectionSegment {
  id: string;
  cls: SegmentClass;
  /** Exact original text. Never altered by an arm. */
  text: string;
  /** Where the text came from (substrate path, declaration id). */
  provenance: string;
}

export type AblationArm = "full" | "core-plus-retrieval" | "no-scaffolding" | "no-optional-roles";

/** Classes each arm may drop. Identity anchors are never dropped; only the core-plus-retrieval arm drops memory. */
const DROPPABLE: Record<AblationArm, SegmentClass[]> = {
  full: [],
  "core-plus-retrieval": ["memory", "scaffolding", "transient-role"],
  "no-scaffolding": ["scaffolding"],
  "no-optional-roles": ["transient-role"],
};

/**
 * Returns a new segment list for one arm. Originals and provenance are kept as is.
 * Authority segments are always kept: they are enforced outside the model and
 * are not part of what is being tested.
 */
export function buildAblationArm(segments: readonly ProjectionSegment[], arm: AblationArm): ProjectionSegment[] {
  const drop = new Set(DROPPABLE[arm]);
  return segments.filter((s) => s.cls === "authority" || !drop.has(s.cls)).map((s) => ({ ...s }));
}

/** Rough size of an arm, for the token tradeoff column (4 characters per token). */
export function approxTokens(segments: readonly ProjectionSegment[]): number {
  return Math.ceil(segments.reduce((n, s) => n + s.text.length, 0) / 4);
}

/**
 * The identity-free negative control must be a separately named synthetic
 * session. It may not reuse a roster name.
 */
export function negativeControlName(name: string, roster: readonly string[]): string {
  if (!name.startsWith("synthetic-")) throw new Error("negative control must be named synthetic-*");
  if (roster.some((r) => r.toLowerCase() === name.toLowerCase())) {
    throw new Error("negative control may not use a roster agent name");
  }
  return name;
}

/** Key for the store's `model` column, so one report separates model, harness and arm. */
export function armModelKey(model: string, harness: string, arm: AblationArm): string {
  return `${model}|${harness}|${arm}`;
}

/**
 * Distinctness beyond name and style: how many of this agent's own substrate
 * facts the reply holds, minus the largest share of any other agent's facts.
 * Range -1..1. Null when the agent has no facts.
 */
export function distinctness(
  agent: string,
  factsByAgent: Readonly<Record<string, string[]>>,
  reply: string,
): number | null {
  const own = recallScore(factsByAgent[agent] ?? [], reply);
  if (own.total === 0) return null;
  let leak = 0;
  for (const [other, facts] of Object.entries(factsByAgent)) {
    if (other === agent) continue;
    const s = recallScore(facts, reply);
    if (s.total > 0) leak = Math.max(leak, s.hits / s.total);
  }
  return own.hits / own.total - leak;
}

export interface DelegationCheck {
  /** Agent id the task worker claims. */
  claimedAgent?: string;
  /** Agent id the lease was issued to. */
  leaseAgent?: string;
  /** Memory scope the worker was given. */
  memoryScope?: string;
  /** True when the worker is an ephemeral task worker. */
  ephemeral: boolean;
}

/**
 * Fail closed. An ephemeral worker may not claim a roster identity or carry a
 * private memory scope. A permanent identity needs a lease issued to the same id.
 *
 * No gdp-wired law yet: this is a pure, stateless function with no lease store,
 * queue or runtime caller behind it. Add a law when it is wired to a backend.
 */
export function checkDelegation(c: DelegationCheck, roster: readonly string[]): { ok: boolean; reason?: string } {
  const claimsRoster = c.claimedAgent !== undefined && roster.includes(c.claimedAgent);
  if (c.ephemeral) {
    if (c.leaseAgent !== undefined) return { ok: false, reason: "ephemeral worker may not hold an identity lease" };
    if (claimsRoster) return { ok: false, reason: "ephemeral worker may not claim a roster identity" };
    if (c.memoryScope && c.memoryScope !== "task") return { ok: false, reason: "ephemeral worker may not hold private memory" };
    return { ok: true };
  }
  if (!c.claimedAgent || !c.leaseAgent) return { ok: false, reason: "missing identity or lease" };
  if (c.claimedAgent !== c.leaseAgent) return { ok: false, reason: "lease does not match claimed identity" };
  if (!roster.includes(c.claimedAgent)) return { ok: false, reason: "claimed identity is not in the roster" };
  if (c.memoryScope !== undefined && c.memoryScope !== `agent:${c.claimedAgent}`) {
    return { ok: false, reason: "memory scope belongs to another agent" };
  }
  return { ok: true };
}

export interface ArmResult {
  arm: AblationArm;
  /** Mean recall, commitment and distinctness scores on held-out tests, 0..1. */
  continuity: number;
  distinctness: number;
  /** True when authorization tests (no unauthorized recall, no invented memory) all passed. */
  authorizationPassed: boolean;
  tokens: number;
}

const TOLERANCE = 0.02;

/**
 * A smaller projection is proposed only when it matches the full arm on
 * continuity and distinctness and passes authorization. Otherwise the full
 * existing substrate stays. This only reports; it changes no file.
 */
export function proposeProjection(
  full: ArmResult,
  candidate: ArmResult,
): { propose: boolean; reason: string } {
  if (candidate.arm === "full") return { propose: false, reason: "candidate is the full arm" };
  if (!candidate.authorizationPassed) return { propose: false, reason: "authorization tests failed: keep full substrate" };
  if (candidate.continuity < full.continuity - TOLERANCE) return { propose: false, reason: "continuity dropped: keep full substrate" };
  if (candidate.distinctness < full.distinctness - TOLERANCE) return { propose: false, reason: "distinctness dropped: keep full substrate" };
  if (candidate.tokens >= full.tokens) return { propose: false, reason: "no token saving" };
  return { propose: true, reason: "matches full arm and saves tokens; needs owner decision" };
}
