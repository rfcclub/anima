/**
 * castle-work-loop, WL-9: finite persistent execution caps.
 * Pure config tests; no database file is touched.
 */

import { test, expect, describe } from "bun:test";
import { loadWorkConfig, parseStoredCaps, DEFAULT_CAPS } from "../../src/work/config";

describe("loadWorkConfig", () => {
  test("materialises the pinned author, provider, model and the default caps", () => {
    const c = loadWorkConfig({});
    expect(c.author).toBe("finn");
    expect(c.provider).toBe("agnes");
    expect(c.model).toBe("agnes-3.0-flash");
    expect(c.caps).toEqual({ maxSessions: 3, maxContinuations: 2, maxStalledRounds: 3, maxIterationsPerSession: 5, sessionWallMs: 10 * 60_000, workWallMs: 30 * 60_000 });
    expect(c.caps).toEqual(DEFAULT_CAPS);
  });

  test("keeps explicit valid overrides and leaves the other defaults", () => {
    const c = loadWorkConfig({ caps: { maxSessions: 2 } });
    expect(c.caps.maxSessions).toBe(2);
    expect(c.caps.maxIterationsPerSession).toBe(5);
  });

  test.each([
    ["zero", 0],
    ["negative", -1],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a string", "5" as unknown as number],
    ["null", null as unknown as number],
    ["a fraction", 2.5],
  ])("rejects a session limit that is %s", (_name, bad) => {
    expect(() => loadWorkConfig({ caps: { maxSessions: bad } })).toThrow(RangeError);
  });

  test.each(["maxIterationsPerSession", "sessionWallMs", "workWallMs"] as const)("rejects a non-positive %s", (key) => {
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

  test("a per-session wall limit above the per-work wall limit is allowed (#776)", () => {
    // workWallMs no longer bounds a work, so ordering the two has no meaning left (rfcclub/anima#776).
    const c = loadWorkConfig({ caps: { sessionWallMs: 40 * 60_000 } });
    expect(c.caps.sessionWallMs).toBe(40 * 60_000);
  });
});

describe("parseStoredCaps", () => {
  test("round-trips a materialised record", () => {
    expect(parseStoredCaps(JSON.stringify(DEFAULT_CAPS))).toEqual(DEFAULT_CAPS);
  });

  test("a stored record that lacks a key is rejected, not defaulted", () => {
    expect(() => parseStoredCaps(JSON.stringify({ maxSessions: 3 }))).toThrow(RangeError);
  });

  test("a stored record with a bad value or bad JSON is rejected", () => {
    expect(() => parseStoredCaps(JSON.stringify({ ...DEFAULT_CAPS, workWallMs: -5 }))).toThrow(RangeError);
    expect(() => parseStoredCaps("{not json")).toThrow(RangeError);
  });
});

describe("Slice 1 continuation caps", () => {
  test("Slice 1 defaults the continuation cap and reads legacy persisted caps", () => {
    expect(loadWorkConfig().caps).toMatchObject({ maxContinuations: 2 });
    const legacy = { maxSessions: 3, maxIterationsPerSession: 5, sessionWallMs: 600_000, workWallMs: 1_800_000 };
    expect(parseStoredCaps(JSON.stringify(legacy))).toEqual({ ...legacy, maxContinuations: 2, maxStalledRounds: 3 });
  });

  test("the no-progress cap defaults and is read from legacy persisted caps", () => {
    expect(loadWorkConfig().caps.maxStalledRounds).toBe(3);
    const legacy = { maxSessions: 3, maxContinuations: 2, maxIterationsPerSession: 5, sessionWallMs: 600_000, workWallMs: 1_800_000 };
    expect(parseStoredCaps(JSON.stringify(legacy)).maxStalledRounds).toBe(3);
  });

  test.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects invalid no-progress cap %s", (value) => {
    expect(() => loadWorkConfig({ caps: { maxStalledRounds: value } } as never)).toThrow(RangeError);
  });

  test.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("Slice 1 rejects invalid continuation cap %s", (value) => {
    expect(() => loadWorkConfig({ caps: { maxContinuations: value } } as never)).toThrow(RangeError);
  });
});
