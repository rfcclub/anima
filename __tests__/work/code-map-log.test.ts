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

describe("sanitizeCodeMapReason edge cases", () => {
  test("masks a path before a CRLF line end", () => {
    expect(sanitizeCodeMapReason("Error: cannot open /srv\r\nnext")).toBe("cannot open <path>");
    expect(sanitizeCodeMapReason("Error: cannot open /srv\u2028next")).toBe("cannot open <path>");
  });

  test("keeps the cause after the path", () => {
    expect(sanitizeCodeMapReason("Error: cannot open /srv: permission denied")).toBe("cannot open <path>: permission denied");
  });

  test("masks a second path after a colon", () => {
    expect(sanitizeCodeMapReason("Error: cannot open /srv: copy from /home/jo/x failed")).toBe("cannot open <path>: copy from <path>");
  });

  test("masks a whole path that holds a colon", () => {
    expect(sanitizeCodeMapReason("Error: open /data/a:b/secret")).toBe("open <path>");
  });

  test("leaves a standalone slash alone", () => {
    expect(sanitizeCodeMapReason("Error: unexpected token / in x")).toBe("unexpected token / in x");
  });
});
