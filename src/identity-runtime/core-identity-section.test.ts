import { describe, expect, test } from "bun:test";
import {
  CORE_IDENTITY_HEADING,
  MAX_CORE_IDENTITY_CHARS,
  coreIdentitySection,
  withCoreIdentity,
} from "./core-identity-section";

describe("core identity section", () => {
  test("is bounded, self-contained and advertises the loader with the request shape the route decodes", () => {
    const section = coreIdentitySection("abel", { substrateLoading: true });

    expect(section.startsWith(CORE_IDENTITY_HEADING)).toBe(true);
    expect(section.length).toBeLessThanOrEqual(MAX_CORE_IDENTITY_CHARS);
    expect(section).toContain("POST /identity-runtime/substrate-load/abel");
    // The route reads leaseId, clientId, sessionToken, stateHash, and path —
    // a pointer naming grantId would be refused by the real decoder.
    expect(section).toContain("{leaseId, clientId, sessionToken, stateHash}");
    expect(section).toContain("{leaseId, clientId, sessionToken, stateHash, path}");
    expect(section).not.toContain("grantId");
    // It must never carry a real path of its own; virtual ids are the only names.
    expect(section).not.toMatch(/\/(?:home|Users|root)\//);
  });

  test("omits the loader pointer when this join cannot load substrate", () => {
    for (const section of [coreIdentitySection("abel"), coreIdentitySection("abel", { substrateLoading: false })]) {
      expect(section.startsWith(CORE_IDENTITY_HEADING)).toBe(true);
      expect(section).not.toContain("substrate-load");
      expect(section).not.toContain("leaseId");
    }
  });

  test("is prepended once, so compiling an already-composed projection does not duplicate it", () => {
    const once = withCoreIdentity("## Soul\n\nIdentity.", "abel");
    const twice = withCoreIdentity(once, "abel");

    expect(twice).toBe(once);
    expect(once.split(CORE_IDENTITY_HEADING).length - 1).toBe(1);
    expect(once).toContain("## Soul\n\nIdentity.");
  });
});
