import { expect, test } from "bun:test";
import { profiles, platformFor, capabilityFor, selectProfiles, runtimeEnv } from "../src/continuity-profiles";

test("Platform precedence", () => {
  for (const profile of [profiles.watched, profiles.static]) {
    const [primary, legacy] = profile.platformKeys;
    expect(platformFor(profile, {})).toBe("macos");
    expect(platformFor(profile, { [legacy]: "old" })).toBe("old");
    expect(platformFor(profile, { [legacy]: "old", [primary]: "new" })).toBe("new");
  }
});

test("Tenant lookup", () => {
  expect(capabilityFor(profiles.watched.id)).toBe("watched");
  expect(capabilityFor(profiles.static.id)).toBe("static");
  expect(capabilityFor("generic")).toBe("generic");
  expect(capabilityFor("constructor")).toBeUndefined();
  expect(capabilityFor("not-configured")).toBeUndefined();
});

test("Profiles are resolved from the supplied roster without embedded names", () => {
  const configured = {
    ...profiles,
    watched: { ...profiles.watched, id: "custom-watched" },
    static: { ...profiles.static, id: "custom-static" }
  };
  expect(selectProfiles({ continuityProfiles: configured })).toEqual(configured);
  expect(capabilityFor("custom-watched", configured)).toBe("watched");
  expect(capabilityFor(profiles.watched.id, configured)).toBeUndefined();
  expect(() => selectProfiles({})).toThrow();
  expect(() => selectProfiles({ continuityProfiles: { ...configured, static: configured.watched } })).toThrow();
});

test("Regression: runtime environment uses configured prefixes", () => {
  const env = { CUSTOM_PORT: "42" };
  expect(runtimeEnv({ envPrefix: "CUSTOM" }, "PORT", env)).toBe("42");
  expect(runtimeEnv({ envPrefix: "OTHER" }, "PORT", env)).toBeUndefined();
});
