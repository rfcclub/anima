import { describe, expect, test } from "bun:test";
import { zstdCompressSync } from "node:zlib";
import { MAX_DECODED_BYTES, SpotlightWireError, decodeSpotlightBody } from "../../src/tools/output-shaping/spotlight-wire";

describe("spotlight wire body bounds", () => {
  test("rejects a small zstd body that expands past the decoded limit", () => {
    const bomb = zstdCompressSync(Buffer.alloc(MAX_DECODED_BYTES * 4));
    expect(bomb.length).toBeLessThan(1024 * 1024);
    expect(() => decodeSpotlightBody(bomb, "zstd")).toThrow(SpotlightWireError);
  });

  test("accepts a zstd body within the limit", () => {
    const body = zstdCompressSync(Buffer.from('{"a":1}'));
    expect(decodeSpotlightBody(body, "zstd")).toBe('{"a":1}');
  });
});
