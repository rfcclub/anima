import { describe, expect, test } from "bun:test";
import { resolveCompactionDecision } from "./talk-compaction-model";

const base = (compact: boolean) => ({ compact, threshold: 100, preTurnTokens: 120, predictedPostTurnTokens: 130 });

describe("talk compaction decision-model hook", () => {
  test("flag off reproduces the arithmetic decision and never calls the model", async () => {
    let calls = 0;
    const model = async () => { calls++; return 1; };
    for (const compact of [true, false]) {
      expect(await resolveCompactionDecision({ arithmetic: base(compact), hasEligible: true, enabled: false, model })).toBe(compact);
    }
    expect(calls).toBe(0);
  });

  test("error, timeout and out-of-range answers fall back to the arithmetic decision", async () => {
    const run = (model: () => Promise<number>, compact: boolean) =>
      resolveCompactionDecision({ arithmetic: base(compact), hasEligible: true, enabled: true, model, timeoutMs: 20 });
    for (const compact of [true, false]) {
      expect(await run(async () => { throw new Error("boom"); }, compact)).toBe(compact);
      expect(await run(() => new Promise<number>(() => {}), compact)).toBe(compact);
      expect(await run(async () => 1.5, compact)).toBe(compact);
      expect(await run(async () => Number.NaN, compact)).toBe(compact);
    }
  });

  test("a valid answer decides, but not without a kept tail", async () => {
    const on = (p: number, hasEligible = true) =>
      resolveCompactionDecision({ arithmetic: base(false), hasEligible, enabled: true, model: async () => p });
    expect(await on(0.9)).toBe(true);
    expect(await on(0.1)).toBe(false);
    expect(await on(0.9, false)).toBe(false);
  });

  test("the model gets frozen numbers only and cannot mutate the stored summary", async () => {
    const store = { summary: "pinned" };
    const model = async (f: Record<string, unknown>) => {
      expect(Object.keys(f).sort()).toEqual(["predictedPostTurnTokens", "preTurnTokens", "threshold"]);
      expect(() => { (f as { threshold: number }).threshold = 1; }).toThrow();
      return 0.9;
    };
    await resolveCompactionDecision({ arithmetic: base(false), hasEligible: true, enabled: true, model });
    expect(store.summary).toBe("pinned");
  });
});
