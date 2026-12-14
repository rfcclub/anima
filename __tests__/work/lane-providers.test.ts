import { describe, expect, test } from "bun:test";
import { parseLaneProviders } from "../../src/work/lane-providers";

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
