import { describe, expect, test } from "bun:test";
import { loadWorkConfig, resolveAuthorAdapter } from "../../src/work/config";

describe("resolveAuthorAdapter", () => {
  const extras = [{ agent: "x", meshId: "m-x", adapter: "low" as const }, { agent: "y", meshId: "m-y" }];

  test("an extra author's own adapter wins over the host default", () => {
    const config = loadWorkConfig({ externalAdapter: "off" });
    expect(resolveAuthorAdapter(config, "x", extras)).toBe("low");
  });

  test("an author without an adapter, the primary author and unknown authors use the host default", () => {
    const config = loadWorkConfig({ externalAdapter: "off" });
    expect(resolveAuthorAdapter(config, "y", extras)).toBe("off");
    expect(resolveAuthorAdapter(config, config.author, extras)).toBe("off");
    expect(resolveAuthorAdapter(config, "nobody", extras)).toBe("off");
  });
});
