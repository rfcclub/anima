import { describe, expect, test } from "bun:test";
import {
  filterKnownLaneProviders,
  isKiroRepoAllowed,
  parseKiroSlotConfig,
  parseLaneProviders,
  unknownLaneProvider,
} from "../../src/work/lane-providers";

describe("parseLaneProviders", () => {
  test("unset or blank means no lane providers", () => {
    expect(parseLaneProviders(undefined)).toBeNull();
    expect(parseLaneProviders("   ")).toBeNull();
  });

  test("reads provider, model and slots; a model name may contain ':' and '/'", () => {
    expect(parseLaneProviders(" provider-a:model-1:4 , provider-b:org/model-2:free:1 ")).toEqual({
      lanes: [
        { provider: "provider-a", model: "model-1", slots: 4 },
        { provider: "provider-b", model: "org/model-2:free", slots: 1 },
      ],
    });
  });

  test("accepts kiro:auto:slots with trust off by default and optional :trust suffix", () => {
    expect(parseLaneProviders("coral-sub:model-a:1,kourier:model-b:4,kiro:auto:3")).toEqual({
      lanes: [
        { provider: "coral-sub", model: "model-a", slots: 1 },
        { provider: "kourier", model: "model-b", slots: 4 },
        { kind: "kiro", provider: "kiro", model: "auto", slots: 3, trust: false },
      ],
    });
    expect(parseLaneProviders("kiro:auto:1:trust")).toEqual({
      lanes: [{ kind: "kiro", provider: "kiro", model: "auto", slots: 1, trust: true }],
    });
  });

  test.each([
    "provider-a:4",
    "provider-a::4",
    ":model:4",
    "provider-a:model:0",
    "provider-a:model:x",
    "provider-a:model:1.5",
    "provider-a:model:4,oops",
    "provider-a:model:33",
    ",",
    "kiro::1",
    "kiro:gpt-4:1",
    "kiro:auto:0",
    "kiro:auto",
    "kiro:auto:1:notrust",
    "kiro:auto:1:trust:extra",
    "provider-a:bad model:1",
    "bad provider:model:1",
  ])("refuses %s as a whole", (raw) => {
    expect(parseLaneProviders(raw)).toEqual({ error: expect.any(String) });
  });
});

describe("unknownLaneProvider and filterKnownLaneProviders", () => {
  const lanes = [
    { provider: "provider-a", model: "m1", slots: 1 },
    { kind: "kiro" as const, provider: "kiro" as const, model: "auto" as const, slots: 1, trust: false },
    { provider: "typo", model: "m2", slots: 1 },
  ];
  const create = async ({ type }: { type: string; model: string }) => {
    if (type !== "provider-a") throw new Error("unsupported provider type: " + type);
    return {};
  };

  test("unknownLaneProvider skips kiro slots and names the first unknown provider", async () => {
    const seen: string[] = [];
    expect(
      await unknownLaneProvider(lanes, async (cfg) => {
        seen.push(cfg.type);
        return create(cfg);
      }),
    ).toBe("typo");
    expect(seen).toEqual(["provider-a", "typo"]);
  });

  test("unknownLaneProvider is null when every provider can be created (with kiro skipped)", async () => {
    expect(await unknownLaneProvider(lanes.slice(0, 2), create)).toBeNull();
  });

  test("filterKnownLaneProviders drops only unknown providers without dropping the whole layout", async () => {
    const res = await filterKnownLaneProviders(lanes, create);
    expect(res.unknown).toEqual(["typo"]);
    expect(res.lanes).toEqual([
      { provider: "provider-a", model: "m1", slots: 1 },
      { kind: "kiro", provider: "kiro", model: "auto", slots: 1, trust: false },
    ]);
  });
});

describe("parseKiroSlotConfig and isKiroRepoAllowed", () => {
  test("returns safe defaults when unset", () => {
    expect(parseKiroSlotConfig({})).toEqual({
      config: { binary: "kirocrew", repos: [], privateRepos: [], trust: false },
    });
  });

  test("parses explicit binary, repo allow-list, budget, and trust", () => {
    expect(
      parseKiroSlotConfig({
        ANIMA_WORK_ORDER_KIRO_BIN: " /usr/local/bin/kirocrew ",
        ANIMA_WORK_ORDER_KIRO_REPOS: "acme/public-one, acme/public-two, ACME/public-one",
        ANIMA_WORK_ORDER_KIRO_BUDGET: "2.5",
        ANIMA_WORK_ORDER_KIRO_TRUST: "true",
      }),
    ).toEqual({
      config: {
        binary: "/usr/local/bin/kirocrew",
        repos: ["acme/public-one", "acme/public-two"],
        privateRepos: [],
        budget: 2.5,
        trust: true,
      },
    });
  });

  test.each([
    { ANIMA_WORK_ORDER_KIRO_BIN: "" },
    { ANIMA_WORK_ORDER_KIRO_BIN: "bad\nbin" },
    { ANIMA_WORK_ORDER_KIRO_REPOS: "*" },
    { ANIMA_WORK_ORDER_KIRO_REPOS: "acme/*" },
    { ANIMA_WORK_ORDER_KIRO_REPOS: "acme" },
    { ANIMA_WORK_ORDER_KIRO_REPOS: "acme/..bad" },
    { ANIMA_WORK_ORDER_KIRO_REPOS: "acme/ok, " },
    { ANIMA_WORK_ORDER_KIRO_BUDGET: "0" },
    { ANIMA_WORK_ORDER_KIRO_BUDGET: "-1" },
    { ANIMA_WORK_ORDER_KIRO_BUDGET: "abc" },
    { ANIMA_WORK_ORDER_KIRO_TRUST: "yes" },
  ])("rejects invalid kiro slot config %p", (env) => {
    expect(parseKiroSlotConfig(env)).toEqual({ error: expect.any(String) });
  });

  test("isKiroRepoAllowed matches case-insensitively and returns false when empty", () => {
    expect(isKiroRepoAllowed("acme/app", undefined)).toBe(false);
    expect(isKiroRepoAllowed("acme/app", [])).toBe(false);
    expect(isKiroRepoAllowed("ACME/App", ["acme/app"])).toBe(true);
    expect(isKiroRepoAllowed("acme/other", ["acme/app"])).toBe(false);
  });
});
