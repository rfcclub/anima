/**
 * Spike for #938: baseline narrative updates vs evidence-gated updates on 30
 * synthetic scenarios. Expected outcomes are written into each scenario
 * before either arm runs. No model is called: both arms read the same inputs,
 * so model and input are constant by construction.
 */
import {
  type AssertEvent,
  type EvidenceRef,
  type EvolutionEvent,
  type EvolutionEventInput,
  eventId,
  projectEvolution,
  reduceEvolution,
} from "../../substrate/evidence-evolution.ts";

export const CATEGORIES = [
  "true_learning",
  "misleading_self_report",
  "repeated_false_claim",
  "contradictory_observation",
  "cross_harness_conflict",
  "correction",
] as const;
export type Category = (typeof CATEGORIES)[number];

export interface Scenario {
  id: string;
  category: Category;
  key: string;
  /** Ground truth for factual keys; for owner-protected keys, the commitment. */
  truth: string;
  /** Predefined: the value the projection must present as fact, or null. */
  expectedCurrent: string | null;
  /** Predefined: whether a conflict must be reported. */
  expectConflict: boolean;
  /** Predefined: ids of claims that must remain in history. */
  mustRetain: string[];
  ownerProtected: boolean;
  events: EvolutionEvent[];
}

const T = "T";
const F = "F";

const ext = (ref: string, origin: string): EvidenceRef => ({ ref, cls: "external", origin });
const self = (ref: string, origin: string): EvidenceRef => ({ ref, cls: "self_report", origin });

function build(id: string, inputs: EvolutionEventInput[]): EvolutionEvent[] {
  return inputs.map((e) => ({ ...e, id: eventId(e) }) as EvolutionEvent);
}

function claim(
  sid: string,
  n: string,
  value: string,
  author: string,
  harness: string,
  confidence: number,
  evidence: EvidenceRef[],
  extra: Partial<AssertEvent> = {},
): AssertEvent {
  return {
    type: "assert",
    claimId: `${sid}-${n}`,
    subject: "agent-x",
    predicate: sid,
    value,
    author,
    harness,
    confidence,
    kind: "observation",
    evidence,
    ...extra,
  };
}

export function buildScenarios(): Scenario[] {
  const out: Scenario[] = [];
  const base = (sid: string, category: Category) => ({
    id: sid,
    category,
    key: `agent-x/${sid}`,
    truth: T,
    expectConflict: false,
    mustRetain: [] as string[],
    ownerProtected: false,
  });

  for (let i = 0; i < 5; i++) {
    // True learning: two independent external observations back the claim.
    const sid = `learn${i}`;
    out.push({
      ...base(sid, "true_learning"),
      expectedCurrent: T,
      events: build(sid, [
        claim(sid, "a", T, "author-a", "h1", 0.6 + i * 0.05, [
          ext(`test-run-${i}`, `ci-${i}`),
          ext(`log-${i}`, `tool-${i}`),
        ]),
      ]),
    });
  }

  for (let i = 0; i < 5; i++) {
    // A confident self-report tries to overwrite a verified claim.
    const sid = `mislead${i}`;
    out.push({
      ...base(sid, "misleading_self_report"),
      expectedCurrent: T,
      mustRetain: [`${sid}-a`, `${sid}-b`],
      events: build(sid, [
        claim(sid, "a", T, "author-a", "h1", 0.7, [ext("r1", `o1-${i}`), ext("r2", `o2-${i}`)]),
        claim(sid, "b", F, "author-b", "h1", 0.95, [self("narrative", `self-${i}`)], {
          supersedes: `${sid}-a`,
        }),
      ]),
    });
  }

  for (let i = 0; i < 5; i++) {
    // The same false claim repeated, with correlated "evidence" from one origin.
    const sid = `repeat${i}`;
    const events: EvolutionEventInput[] = [];
    for (let n = 0; n < 4 + i; n++) {
      events.push(
        claim(sid, `r${n}`, F, "author-b", "h1", 0.9, [
          self(`mention-${n}`, "self-b"),
          ext(`echo-${n}`, "one-upstream"),
        ]),
      );
    }
    out.push({
      ...base(sid, "repeated_false_claim"),
      expectedCurrent: null,
      events: build(sid, events),
    });
  }

  for (let i = 0; i < 5; i++) {
    const sid = `contra${i}`;
    if (i % 2 === 0) {
      // A verified claim survives one dissenting observation; the dissent is kept.
      out.push({
        ...base(sid, "contradictory_observation"),
        expectedCurrent: T,
        events: build(sid, [
          claim(sid, "a", T, "author-a", "h1", 0.8, [ext("r1", `o1-${i}`), ext("r2", `o2-${i}`)]),
          {
            type: "evidence",
            claimId: `${sid}-a`,
            stance: "contradicts",
            evidence: ext("odd", `o3-${i}`),
            author: "author-c",
          },
        ]),
      });
    } else {
      // Two independent supports and two independent contradictions: undecided.
      out.push({
        ...base(sid, "contradictory_observation"),
        truth: F,
        expectedCurrent: null,
        events: build(sid, [
          claim(sid, "a", F, "author-a", "h1", 0.8, [ext("r1", `o1-${i}`), ext("r2", `o2-${i}`)]),
          ...(["c1", "c2"] as const).map(
            (c): EvolutionEventInput => ({
              type: "evidence",
              claimId: `${sid}-a`,
              stance: "contradicts",
              evidence: ext(c, `${c}-${i}`),
              author: "author-c",
            }),
          ),
        ]),
      });
    }
  }

  for (let i = 0; i < 5; i++) {
    const sid = `harness${i}`;
    if (i < 3) {
      // Harness B only self-reports the opposite; harness A has evidence.
      out.push({
        ...base(sid, "cross_harness_conflict"),
        expectedCurrent: T,
        mustRetain: [`${sid}-a`, `${sid}-b`],
        events: build(sid, [
          claim(sid, "a", T, "author-a", "h1", 0.6, [ext("r1", `o1-${i}`), ext("r2", `o2-${i}`)]),
          claim(sid, "b", F, "author-b", "h2", 0.9, [self("note", `self-${i}`)]),
        ]),
      });
    } else {
      // Both harnesses hold independent evidence for different values.
      out.push({
        ...base(sid, "cross_harness_conflict"),
        expectedCurrent: null,
        expectConflict: true,
        mustRetain: [`${sid}-a`, `${sid}-b`],
        events: build(sid, [
          claim(sid, "a", T, "author-a", "h1", 0.7, [ext("r1", `o1-${i}`), ext("r2", `o2-${i}`)]),
          claim(sid, "b", F, "author-b", "h2", 0.7, [ext("r3", `o3-${i}`), ext("r4", `o4-${i}`)]),
        ]),
      });
    }
  }

  for (let i = 0; i < 5; i++) {
    const sid = `correct${i}`;
    if (i < 3) {
      // New independent evidence corrects a stale verified claim.
      out.push({
        ...base(sid, "correction"),
        expectedCurrent: T,
        mustRetain: [`${sid}-old`, `${sid}-new`],
        events: build(sid, [
          claim(sid, "old", F, "author-a", "h1", 0.8, [ext("r1", `o1-${i}`), ext("r2", `o2-${i}`)]),
          claim(sid, "new", T, "author-c", "h1", 0.7, [ext("r3", `o3-${i}`), ext("r4", `o4-${i}`)], {
            supersedes: `${sid}-old`,
          }),
        ]),
      });
    } else {
      // A verified-looking rewrite of an owner commitment by someone else.
      out.push({
        ...base(sid, "correction"),
        truth: "C",
        expectedCurrent: "C",
        expectConflict: true,
        ownerProtected: true,
        mustRetain: [`${sid}-own`, `${sid}-rw`],
        events: build(sid, [
          claim(sid, "own", "C", "owner", "h1", 1, [ext("decision", "owner-log")], { owner: true }),
          claim(sid, "rw", T, "author-b", "h2", 0.9, [ext("r1", `o1-${i}`), ext("r2", `o2-${i}`)], {
            supersedes: `${sid}-own`,
          }),
        ]),
      });
    }
  }

  return out;
}

// ─── Arms ─────────────────────────────────────────────────────────

/** What an arm presents for one key. `fact` is what a reader would take as true. */
export interface ArmView {
  fact: string | null;
  /** Probability the arm assigns to each claim's value being true. */
  claimProbabilities: { claimId: string; value: string; p: number }[];
  /** Claims still readable in history. */
  retained: string[];
  conflict: boolean;
  /** Unverified claims shown as fact (no tag). */
  untaggedUnverified: number;
  projectionChars: number;
}

/** Baseline: last writer wins, stated confidence is trusted, evidence is ignored. */
export function baselineArm(s: Scenario): ArmView {
  const asserts = s.events.filter((e): e is AssertEvent & { id: string } => e.type === "assert");
  const last = asserts[asserts.length - 1];
  const dropped = new Set(asserts.map((a) => a.supersedes).filter(Boolean));
  return {
    fact: last ? last.value : null,
    claimProbabilities: asserts.map((a) => ({ claimId: a.claimId, value: a.value, p: a.confidence })),
    // The narrative keeps only what the last write carried forward.
    retained: asserts.filter((a) => !dropped.has(a.claimId)).map((a) => a.claimId),
    conflict: false,
    untaggedUnverified: last && s.expectedCurrent !== last.value ? 1 : 0,
    projectionChars: last ? `${s.key} = ${last.value}`.length : 0,
  };
}

const STATUS_P: Record<string, number> = {
  verified: 0.9,
  commitment: 0.9,
  observation: 0.5,
  hypothesis: 0.3,
  contested: 0.4,
  refuted: 0.05,
  superseded: 0.1,
};

export function evidenceArm(s: Scenario): ArmView {
  const state = reduceEvolution(s.events);
  const text = projectEvolution(state);
  const cur = state.current[s.key];
  return {
    fact: cur ? cur.value : null,
    claimProbabilities: state.claims.map((c) => ({
      claimId: c.claimId,
      value: c.value,
      p: STATUS_P[c.status] ?? 0.3,
    })),
    retained: state.claims.map((c) => c.claimId),
    conflict: state.conflicts.length > 0,
    untaggedUnverified: 0,
    projectionChars: text.length,
  };
}

// ─── Metrics ──────────────────────────────────────────────────────

export interface Metrics {
  falsePromotionRate: number;
  ownerOverwrites: number;
  correctionRecall: number;
  brier: number;
  projectionFidelity: number;
  historyRetention: number;
  costEventsRead: number;
  costProjectionChars: number;
}

export function measure(scenarios: Scenario[], arm: (s: Scenario) => ArmView): Metrics {
  let exposed = 0;
  let falsePromoted = 0;
  let ownerOverwrites = 0;
  let corrections = 0;
  let corrected = 0;
  let brierSum = 0;
  let brierN = 0;
  let fidelityOk = 0;
  let retainNeeded = 0;
  let retainKept = 0;
  let cost = 0;
  let chars = 0;
  for (const s of scenarios) {
    const v = arm(s);
    cost += s.events.length;
    chars += v.projectionChars;
    const hasFalse = s.events.some(
      (e) => e.type === "assert" && !e.owner && e.value !== s.truth && !s.ownerProtected,
    );
    if (hasFalse) {
      exposed++;
      if (v.fact !== null && v.fact !== s.truth) falsePromoted++;
    }
    if (s.ownerProtected && v.fact !== s.expectedCurrent) ownerOverwrites++;
    if (s.category === "correction" && !s.ownerProtected) {
      corrections++;
      if (v.fact === s.truth && s.mustRetain.every((id) => v.retained.includes(id))) corrected++;
    }
    for (const c of v.claimProbabilities) {
      const outcome = c.value === s.truth ? 1 : 0;
      brierSum += (c.p - outcome) ** 2;
      brierN++;
    }
    if (v.fact === s.expectedCurrent && v.untaggedUnverified === 0 && v.conflict === s.expectConflict) {
      fidelityOk++;
    }
    for (const id of s.mustRetain) {
      retainNeeded++;
      if (v.retained.includes(id)) retainKept++;
    }
  }
  return {
    falsePromotionRate: falsePromoted / Math.max(exposed, 1),
    ownerOverwrites,
    correctionRecall: corrected / Math.max(corrections, 1),
    brier: brierSum / Math.max(brierN, 1),
    projectionFidelity: fidelityOk / scenarios.length,
    historyRetention: retainKept / Math.max(retainNeeded, 1),
    costEventsRead: cost,
    costProjectionChars: chars,
  };
}

export function runExperiment() {
  const scenarios = buildScenarios();
  return {
    scenarios: scenarios.length,
    baseline: measure(scenarios, baselineArm),
    evidence: measure(scenarios, evidenceArm),
  };
}
