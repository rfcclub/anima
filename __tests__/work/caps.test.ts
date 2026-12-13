/**
 * castle-work-loop, WL-9: one session stays bounded. A work carries no session-count or total-time allowance
 * (rfcclub/anima#776); budget is granted to the agent instead. Pure config tests; no database file is touched.
 */

import { test, expect, describe } from "bun:test";
import { loadWorkConfig, parseStoredCaps, hasLegacyAllowance, DEFAULT_CAPS, DEFAULT_BUDGET } from "../../src/work/config";

describe("loadWorkConfig", () => {
  test("materialises the pinned author, provider, model, the one-session bounds and the default agent grant", () => {
    const c = loadWorkConfig({});
    expect(c.author).toBe("finn");
    expect(c.provider).toBe("agnes");
    expect(c.model).toBe("agnes-3.0-flash");
    expect(c.caps).toEqual({ maxStalledRounds: 3, maxIterationsPerSession: 5, sessionWallMs: 10 * 60_000 });
    expect(c.budget).toEqual(DEFAULT_BUDGET);
    expect(c.budget.defaultGrantMs).toBe(5 * 60 * 60_000);
    expect(c.caps).toEqual(DEFAULT_CAPS);
  });

  test("keeps explicit valid overrides and leaves the other defaults", () => {
    const c = loadWorkConfig({ caps: { maxStalledRounds: 2 }, budget: { autoGrantMax: 5 } });
    expect(c.caps.maxStalledRounds).toBe(2);
    expect(c.caps.maxIterationsPerSession).toBe(5);
    expect(c.budget.autoGrantMax).toBe(5);
  });

  test.each([
    ["zero", 0],
    ["negative", -1],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a string", "5" as unknown as number],
    ["null", null as unknown as number],
    ["a fraction", 2.5],
  ])("rejects a bound that is %s", (_name, bad) => {
    expect(() => loadWorkConfig({ caps: { maxStalledRounds: bad } })).toThrow(RangeError);
  });

  test.each(["maxIterationsPerSession", "sessionWallMs"] as const)("rejects a non-positive %s", (key) => {
    expect(() => loadWorkConfig({ caps: { [key]: 0 } })).toThrow(RangeError);
    expect(() => loadWorkConfig({ caps: { [key]: Number.NaN } })).toThrow(RangeError);
  });

  test("rejects an unknown cap name instead of ignoring it", () => {
    expect(() => loadWorkConfig({ caps: { maxSession: 9 } as never })).toThrow(RangeError);
  });

  test("rejects an empty author, provider or model", () => {
    expect(() => loadWorkConfig({ author: "" })).toThrow(RangeError);
    expect(() => loadWorkConfig({ provider: " " })).toThrow(RangeError);
    expect(() => loadWorkConfig({ model: "" })).toThrow(RangeError);
  });

  test("a per-session wall limit above the timer maximum is rejected", () => {
    expect(() => loadWorkConfig({ caps: { sessionWallMs: 2_147_483_648 } })).toThrow(RangeError);
  });

  test("the legacy per-work allowance names are accepted and ignored, never enforced (rfcclub/anima#776)", () => {
    const c = loadWorkConfig({ caps: { maxSessions: 9, workWallMs: 999, maxContinuations: 4 } as never });
    expect(c.caps).toEqual(DEFAULT_CAPS);
  });

  test("a request ceiling above the default grant is rejected", () => {
    expect(() => loadWorkConfig({ budget: { ceilingMs: 6 * 60 * 60_000 } })).toThrow(RangeError);
  });
});

describe("parseStoredCaps", () => {
  test("round-trips a materialised record", () => {
    expect(parseStoredCaps(JSON.stringify(DEFAULT_CAPS))).toEqual(DEFAULT_CAPS);
  });

  test("a stored record that lacks a key is rejected, not defaulted", () => {
    expect(() => parseStoredCaps(JSON.stringify({ maxStalledRounds: 3 }))).toThrow(RangeError);
  });

  test("a stored record with a bad value or bad JSON is rejected", () => {
    expect(() => parseStoredCaps(JSON.stringify({ ...DEFAULT_CAPS, sessionWallMs: -5 }))).toThrow(RangeError);
    expect(() => parseStoredCaps("{not json")).toThrow(RangeError);
  });

  test("a legacy stored record reads without its per-work allowance and keeps the one-session bounds", () => {
    const legacy = { maxSessions: 3, maxContinuations: 2, maxStalledRounds: 3, maxIterationsPerSession: 5,
      sessionWallMs: 600_000, workWallMs: 1_800_000 };
    expect(parseStoredCaps(JSON.stringify(legacy))).toEqual({
      maxStalledRounds: 3, maxIterationsPerSession: 5, sessionWallMs: 600_000,
    });
    expect(hasLegacyAllowance(JSON.stringify(legacy))).toBe(true);
    expect(hasLegacyAllowance(JSON.stringify(DEFAULT_CAPS))).toBe(false);
  });

  test("the no-progress cap defaults and is read from legacy persisted caps", () => {
    expect(loadWorkConfig().caps.maxStalledRounds).toBe(3);
    const legacy = { maxIterationsPerSession: 5, sessionWallMs: 600_000 };
    expect(parseStoredCaps(JSON.stringify(legacy)).maxStalledRounds).toBe(3);
  });

  test.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects invalid no-progress cap %s", (value) => {
    expect(() => loadWorkConfig({ caps: { maxStalledRounds: value } } as never)).toThrow(RangeError);
  });
});
