import { describe, expect, test } from "bun:test";
import { parseLaneProviders, unknownLaneProvider } from "../../src/work/lane-providers";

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

  test.each(["provider-a:4", "provider-a::4", ":model:4", "provider-a:model:0", "provider-a:model:x", "provider-a:model:1.5", "provider-a:model:4,oops", "provider-a:model:33", ","])(
    "refuses %s as a whole",
    (raw) => {
      expect(parseLaneProviders(raw)).toEqual({ error: expect.any(String) });
    },
  );
});

describe("unknownLaneProvider", () => {
  const lanes = [{ provider: "provider-a", model: "m1", slots: 1 }, { provider: "typo", model: "m2", slots: 1 }];
  const create = async ({ type }: { type: string; model: string }) => {
    if (type !== "provider-a") throw new Error("unsupported provider type: " + type);
    return {};
  };

  test("names the first provider the host cannot create", async () => {
    expect(await unknownLaneProvider(lanes, create)).toBe("typo");
  });

  test("is null when every provider can be created", async () => {
    expect(await unknownLaneProvider(lanes.slice(0, 1), create)).toBeNull();
  });
});
