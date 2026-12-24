import { expect, test } from "bun:test";
import { zstdCompressSync } from "node:zlib";
import { MAX_DECODED_BYTES, SpotlightWireError, decodeSpotlightBody } from "./spotlight-wire";

test("a small zstd body that expands past the decoded cap is rejected", () => {
  const bomb = zstdCompressSync(Buffer.alloc(MAX_DECODED_BYTES + 1024 * 1024));
  expect(bomb.length).toBeLessThan(10_000);
  expect(() => decodeSpotlightBody(bomb, "zstd")).toThrow(SpotlightWireError);
});

test("a zstd body within the cap decodes", () => {
  expect(decodeSpotlightBody(zstdCompressSync(Buffer.from('{"a":1}')), "zstd")).toBe('{"a":1}');
});
