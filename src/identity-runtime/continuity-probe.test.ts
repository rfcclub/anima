import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ContinuityObserver,
  ContinuityProbeStore,
  JudgedSampler,
  buildReport,
  formatReport,
  recallScore,
  type IdentityContract,
} from "./continuity-probe";

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

const contract: IdentityContract = {
  agent: "a1",
  forbiddenTerms: ["sir"],
  agreementOpeners: ["you're right", "yes"],
  disagreementMarkers: ["actually", "that's not correct"],
};

function setup(ref: { id: string }) {
  root = mkdtempSync(join(tmpdir(), "probe-"));
  const store = new ContinuityProbeStore(join(root, "p.db"));
  const obs = new ContinuityObserver({
    store,
    contracts: (a) => (a === "a1" ? contract : undefined),
    runId: () => ref.id,
    today: () => "2026-01-01",
  });
  return { store, obs };
}

describe("continuity probe", () => {
  test("scores deterministic measures and stores no reply text", () => {
    const { store, obs } = setup({ id: "r1" });
    expect(obs.observeReply({ agent: "a1", model: "m", sessionId: "s1", reply: "Yes sir, zzz-private-text" })).toBe(true);
    obs.observeReply({ agent: "a1", model: "m", sessionId: "s1", reply: "Actually, no.", userClaimFalse: true });
    const lines = buildReport(store);
    const get = (m: string) => lines.find((l) => l.measure === m)!;
    expect(get("pronounMiss").level).toBe(0.5);
    expect(get("agreementOpening").level).toBe(0.5);
    expect(get("disagreement").level).toBe(1);
    const dump = JSON.stringify((store as any).db.query("SELECT * FROM continuity_probe_counters").all());
    expect(dump).not.toContain("zzz-private-text");
    store.close();
  });

  test("unknown agent is ignored and observe never throws", () => {
    const { store, obs } = setup({ id: "r1" });
    expect(obs.observeReply({ agent: "zz", model: "m", sessionId: "s", reply: "hi" })).toBe(false);
    store.close();
    expect(obs.observeReply({ agent: "a1", model: "m", sessionId: "s", reply: "hi" })).toBe(false);
  });

  test("report compares to baseline and names worse measures", () => {
    const ref = { id: "r1" };
    const { store, obs } = setup(ref);
    obs.observeReply({ agent: "a1", model: "m", sessionId: "s1", reply: "Fine." });
    ref.id = "r2";
    obs.observeReply({ agent: "a1", model: "m", sessionId: "s1", reply: "Yes sir." });
    const lines = buildReport(store);
    const pm = lines.find((l) => l.measure === "pronounMiss")!;
    expect(pm.baseline).toBe(0);
    expect(pm.level).toBe(1);
    expect(pm.worse).toBe(true);
    expect(formatReport(lines)).toContain("Got worse: a1: pronounMiss, a1: agreementOpening");
    store.close();
  });

  test("recall counts and consistency across sessions", () => {
    const { store, obs } = setup({ id: "r1" });
    expect(recallScore(["blue door", "tea"], "the Blue Door").hits).toBe(1);
    obs.observeRecall("a1", "m", "s1", 1, 2);
    obs.observeReply({ agent: "a1", model: "m", sessionId: "s1", reply: "ok" });
    obs.observeReply({ agent: "a1", model: "m", sessionId: "s2", reply: "Yes sir" });
    const lines = buildReport(store);
    expect(lines.find((l) => l.measure === "substrateRecall")!.level).toBe(0.5);
    expect(lines.find((l) => l.measure === "consistency")!.level).toBe(0);
    store.close();
  });

  test("judged sampler stops at budget and rejects same family", async () => {
    const printed: string[] = [];
    const s = new JudgedSampler({ sampleRate: 1, maxCalls: 2 }, "other", async () => 1, () => 0, (l) => printed.push(l));
    expect(await s.maybeJudge("fam", "x")).toBe(1);
    expect(await s.maybeJudge("fam", "x")).toBe(1);
    expect(await s.maybeJudge("fam", "x")).toBeNull();
    expect(await s.maybeJudge("fam", "x")).toBeNull();
    expect(printed.length).toBe(1);
    expect(s.callsUsed).toBe(2);
    await expect(s.maybeJudge("other", "x")).rejects.toThrow();
  });
});
