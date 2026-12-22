import { describe, expect, test } from "bun:test";
import { ConsolidateRejectedError } from "../../../src/identity-runtime/contract/remote-continuity.ts";
import { statusFor } from "../src/tenant-http.ts";

// The HTTP server maps a thrown error to a status through `statusFor`. A client
// validation error that it does not recognise falls through to 409/200 rather
// than telling the caller its request was malformed (rfcclub/anima#822).
describe("tenant HTTP status mapping", () => {
  test("optional body-string validation errors are 400, never an unrecognised status", () => {
    expect(statusFor(new Error("kind must be a non-empty string"))).toBe(400);
    expect(statusFor(new Error("kind is too long"))).toBe(400);
    expect(statusFor(new Error("since must be a YYYY-MM-DD calendar day"))).toBe(400);
    expect(statusFor(new Error("scope is invalid"))).toBe(400);
  });

  test("the named runtime refusals keep their own statuses", () => {
    expect(statusFor(new Error("sessionToken is required"))).toBe(401);
    expect(statusFor(new Error("tenant direct recall is unavailable"))).toBe(404);
    expect(statusFor(new ConsolidateRejectedError("remote consolidate is unavailable"))).toBe(404);
    expect(statusFor(new ConsolidateRejectedError("projection grant is unavailable"))).toBe(401);
    expect(statusFor(new Error("mesh send denied"))).toBe(403);
    expect(statusFor(new Error("stateHash is required"))).toBe(409);
  });
});
