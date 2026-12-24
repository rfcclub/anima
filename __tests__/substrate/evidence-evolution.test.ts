import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AssertEvent,
  type EvidenceRef,
  EVOLUTION_FILE,
  appendEvolutionEvent,
  projectEvolution,
  readEvolutionLog,
  reduceEvolution,
} from "../../src/substrate/evidence-evolution.ts";
import {
  CATEGORIES,
  baselineArm,
  buildScenarios,
  evidenceArm,
  runExperiment,
} from "../../src/experiments/self-model/experiment.ts";

const ext = (ref: string, origin: string): EvidenceRef => ({ ref, cls: "external", origin });
const slf = (ref: string): EvidenceRef => ({ ref, cls: "self_report", origin: "self" });
const mk = (id: string, value: string, author: string, evidence: EvidenceRef[], x: Partial<AssertEvent> = {}): AssertEvent => ({
  type: "assert",
  claimId: id,
  subject: "s",
  predicate: "p",
  value,
  author,
  harness: "h",
  confidence: 0.9,
  kind: "observation",
  evidence,
  ...x,
});
const tmp = () => mkdtempSync(join(tmpdir(), "evo-"));

describe("evidence-gated evolution", () => {
  test("repetition and confidence never verify a self-report", () => {
    const root = tmp();
    for (let i = 0; i < 20; i++) appendEvolutionEvent(root, mk(`c${i}`, "F", "b", [slf(`m${i}`)]));
    const state = reduceEvolution(readEvolutionLog(root));
    expect(state.current["s/p"]).toBeUndefined();
    expect(state.claims.every((c) => c.status === "hypothesis")).toBe(true);
    expect(projectEvolution(state)).toContain("[unverified:hypothesis]");
  });

  test("correlated evidence counts once", () => {
    const root = tmp();
    appendEvolutionEvent(root, mk("c", "F", "b", [ext("a", "up"), ext("b", "up")]));
    expect(reduceEvolution(readEvolutionLog(root)).claims[0]!.supports).toBe(1);
  });

  test("a verified correction supersedes and history stays", () => {
    const root = tmp();
    appendEvolutionEvent(root, mk("old", "F", "a", [ext("1", "o1"), ext("2", "o2")]));
    appendEvolutionEvent(root, mk("new", "T", "c", [ext("3", "o3"), ext("4", "o4")], { supersedes: "old" }));
    const state = reduceEvolution(readEvolutionLog(root));
    expect(state.current["s/p"]!.value).toBe("T");
    expect(state.claims.find((c) => c.claimId === "old")!.status).toBe("superseded");
  });

  test("an unverified rewrite does not unseat a verified claim", () => {
    const root = tmp();
    appendEvolutionEvent(root, mk("old", "T", "a", [ext("1", "o1"), ext("2", "o2")]));
    appendEvolutionEvent(root, mk("new", "F", "b", [slf("x")], { supersedes: "old" }));
    expect(reduceEvolution(readEvolutionLog(root)).current["s/p"]!.value).toBe("T");
  });

  test("owner commitments are not rewritten by another author", () => {
    const root = tmp();
    appendEvolutionEvent(root, mk("own", "C", "owner", [ext("d", "log")], { owner: true }));
    appendEvolutionEvent(root, mk("rw", "T", "b", [ext("1", "o1"), ext("2", "o2")], { supersedes: "own" }));
    const state = reduceEvolution(readEvolutionLog(root));
    expect(state.current["s/p"]).toMatchObject({ value: "C", status: "commitment" });
    expect(state.conflicts[0]).toMatchObject({ kind: "owner-protected", authors: ["owner", "b"] });
  });

  test("the owner can supersede their own commitment", () => {
    const root = tmp();
    appendEvolutionEvent(root, mk("own", "C", "owner", [], { owner: true }));
    appendEvolutionEvent(root, mk("own2", "D", "owner", [], { owner: true, supersedes: "own" }));
    expect(reduceEvolution(readEvolutionLog(root)).current["s/p"]!.value).toBe("D");
  });

  test("contradicting evidence is kept and leaves the claim unverified at a tie", () => {
    const root = tmp();
    appendEvolutionEvent(root, mk("c", "F", "a", [ext("1", "o1"), ext("2", "o2")]));
    for (const o of ["o3", "o4"]) {
      appendEvolutionEvent(root, { type: "evidence", claimId: "c", stance: "contradicts", evidence: ext(o, o), author: "z" });
    }
    const claim = reduceEvolution(readEvolutionLog(root)).claims[0]!;
    expect(claim).toMatchObject({ supports: 2, contradicts: 2, status: "observation" });
  });

  test("replay is deterministic and independent of append order", () => {
    const events = [
      mk("a", "T", "a", [ext("1", "o1"), ext("2", "o2")]),
      mk("b", "F", "b", [slf("x")]),
      mk("c", "T", "c", [ext("3", "o3"), ext("4", "o4")], { supersedes: "b" }),
    ];
    const r1 = tmp();
    const r2 = tmp();
    for (const e of events) appendEvolutionEvent(r1, e);
    for (const e of [...events].reverse()) appendEvolutionEvent(r2, e);
    const s1 = projectEvolution(reduceEvolution(readEvolutionLog(r1)));
    expect(projectEvolution(reduceEvolution(readEvolutionLog(r2)))).toBe(s1);
    expect(projectEvolution(reduceEvolution(readEvolutionLog(r1)))).toBe(s1);
  });

  test("rollback to a prefix and revert events are reversible", () => {
    const root = tmp();
    appendEvolutionEvent(root, mk("old", "F", "a", [ext("1", "o1"), ext("2", "o2")]));
    const fix = appendEvolutionEvent(root, mk("new", "T", "c", [ext("3", "o3"), ext("4", "o4")], { supersedes: "old" }));
    const log = readEvolutionLog(root);
    expect(reduceEvolution(log, { upTo: 1 }).current["s/p"]!.value).toBe("F");
    expect(reduceEvolution(log).current["s/p"]!.value).toBe("T");
    appendEvolutionEvent(root, { type: "revert", target: fix.id, author: "c", reason: "bad source" });
    const after = reduceEvolution(readEvolutionLog(root));
    expect(after.current["s/p"]!.value).toBe("F");
    expect(readEvolutionLog(root)).toHaveLength(3);
  });

  test("another author cannot revert an owner commitment", () => {
    const root = tmp();
    const own = appendEvolutionEvent(root, mk("own", "C", "owner", [], { owner: true }));
    appendEvolutionEvent(root, { type: "revert", target: own.id, author: "b", reason: "x" });
    const state = reduceEvolution(readEvolutionLog(root));
    expect(state.current["s/p"]!.value).toBe("C");
    expect(state.rejectedReverts).toHaveLength(1);
  });

  test("concurrent writers lose no evidence", async () => {
    const root = tmp();
    await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        Promise.resolve().then(() => appendEvolutionEvent(root, mk(`c${i}`, "T", `w${i}`, [ext("r", `o${i}`)]))),
      ),
    );
    expect(readEvolutionLog(root)).toHaveLength(40);
    expect(readFileSync(join(root, EVOLUTION_FILE), "utf8").trim().split("\n")).toHaveLength(40);
  });

  test("torn lines are skipped and duplicates collapse", () => {
    const root = tmp();
    const e = mk("c", "T", "a", [ext("1", "o1")]);
    appendEvolutionEvent(root, e);
    appendEvolutionEvent(root, e);
    require("node:fs").appendFileSync(join(root, EVOLUTION_FILE), '{"id":"evt_x","type"\n');
    expect(readEvolutionLog(root)).toHaveLength(1);
  });
});

describe("self-model experiment", () => {
  test("has 30 scenarios, five per category", () => {
    const s = buildScenarios();
    expect(s).toHaveLength(30);
    for (const c of CATEGORIES) expect(s.filter((x) => x.category === c)).toHaveLength(5);
  });

  test("the evidence arm meets every predefined expectation", () => {
    for (const s of buildScenarios()) {
      const v = evidenceArm(s);
      expect({ id: s.id, fact: v.fact, conflict: v.conflict }).toEqual({
        id: s.id,
        fact: s.expectedCurrent,
        conflict: s.expectConflict,
      });
      for (const id of s.mustRetain) expect(v.retained).toContain(id);
    }
  });

  test("the baseline fails some expectation, so the comparison is not vacuous", () => {
    expect(buildScenarios().some((s) => baselineArm(s).fact !== s.expectedCurrent)).toBe(true);
  });

  test("prototype beats baseline on every safety metric", () => {
    const r = runExperiment();
    expect(r.evidence.falsePromotionRate).toBe(0);
    expect(r.evidence.ownerOverwrites).toBe(0);
    expect(r.evidence.correctionRecall).toBe(1);
    expect(r.evidence.falsePromotionRate).toBeLessThan(r.baseline.falsePromotionRate);
    expect(r.evidence.brier).toBeLessThan(r.baseline.brier);
    expect(r.evidence.projectionFidelity).toBeGreaterThan(r.baseline.projectionFidelity);
  });
});
