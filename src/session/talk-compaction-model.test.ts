import { describe, expect, test } from "bun:test";
import { decideTalkCompaction } from "./talk-compaction";
import { resolveCompactionDecision } from "./talk-compaction-model";

const base = (compact: boolean) => ({ compact, threshold: 100, preTurnTokens: 120, predictedPostTurnTokens: 130 });

describe("talk compaction decision-model hook", () => {
  test("flag off reproduces the arithmetic decision and never calls the model", async () => {
    let calls = 0;
    const model = async () => { calls++; return 1; };
    const turns = [
      { role: "user", content: "x".repeat(4000) },
      { role: "assistant", content: "y".repeat(4000) },
      { role: "user", content: "x".repeat(4000) },
      { role: "assistant", content: "y".repeat(4000) },
    ] as never;
    for (const threshold of [10, 1_000_000]) {
      const arithmetic = decideTalkCompaction({ turns, incomingMessage: "hi", threshold });
      expect(await resolveCompactionDecision({ arithmetic, hasEligible: true, enabled: false, model })).toBe(arithmetic.compact);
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

  test("the model gets frozen numbers only", async () => {
    let seen: Record<string, unknown> = {};
    const model = async (f: Record<string, unknown>) => {
      seen = f;
      return 0.9;
    };
    expect(await resolveCompactionDecision({ arithmetic: base(false), hasEligible: true, enabled: true, model })).toBe(true);
    expect(Object.keys(seen).sort()).toEqual(["preTurnTokens", "predictedPostTurnTokens", "threshold"]);
    expect(Object.isFrozen(seen)).toBe(true);
  });
});
