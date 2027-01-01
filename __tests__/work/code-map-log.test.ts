import { describe, expect, test } from "bun:test";
import { sanitizeCodeMapReason } from "../../src/work/code-map-log";

describe("sanitizeCodeMapReason paths", () => {
  test("masks a path that contains a space", () => {
    const out = sanitizeCodeMapReason("Error: cannot open /data/Jo Doe/work/x");
    expect(out).toBe("cannot open <path>");
    expect(out).not.toContain("Doe");
  });

  test("masks a one-segment path", () => {
    const out = sanitizeCodeMapReason("Error: cannot open /srv");
    expect(out).toBe("cannot open <path>");
    expect(out).not.toContain("srv");
  });
});
