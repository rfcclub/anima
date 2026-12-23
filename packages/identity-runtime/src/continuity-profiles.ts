import { readFileSync } from "node:fs";
import roster from "../../../data/colony.json";
import { isTenantId } from "./roster";

type Profiles = typeof roster.continuityProfiles;

function validateShape(template: unknown, value: unknown): void {
  if (Array.isArray(template)) {
    if (!Array.isArray(value) || value.length < template.length) throw new Error("Missing continuity configuration list");
    for (const item of value) validateShape(template[0], item);
  } else if (template && typeof template === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Missing continuity configuration");
    for (const [key, expected] of Object.entries(template)) {
      if (!Object.hasOwn(value, key)) throw new Error("Missing continuity setting: " + key);
      validateShape(expected, Reflect.get(value, key));
    }
  } else if (typeof value !== "string" || !value.trim()) {
    throw new Error("Invalid continuity setting");
  }
}

export function selectProfiles(input: unknown): Profiles {
  const value = (input as { continuityProfiles?: Profiles } | null)?.continuityProfiles;
  if (!value) throw new Error("Missing continuityProfiles in roster");
  validateShape(roster.continuityProfiles, value);
  const ids = [value.watched.id, value.static.id, ...value.fallbackRoster];
  if (!ids.every(isTenantId) || ids.includes("generic") || new Set(ids).size !== ids.length) {
    throw new Error("Invalid continuity tenant identities");
  }
  return value;
}

const rosterPath = process.env.IDENTITY_RUNTIME_COLONY_JSON;
export const profiles = selectProfiles(rosterPath ? JSON.parse(readFileSync(rosterPath, "utf8")) : roster);

export function platformFor(profile: { platformKeys: string[] }, env: Record<string, string | undefined>) {
  const [primary, legacy] = profile.platformKeys;
  return env[primary] ?? env[legacy] ?? "macos";
}

export function capabilityFor(tenant: string, configured: Profiles = profiles) {
  if (tenant === configured.watched.id) return "watched";
  if (tenant === configured.static.id) return "static";
  if (tenant === "generic") return "generic";
  return undefined;
}

export function runtimeEnv(
  profile: { envPrefix: string },
  field: "DB" | "MESH_DB" | "PLATFORM" | "HOST" | "PORT",
  env: Record<string, string | undefined> = Bun.env,
) {
  return env[`${profile.envPrefix}_${field}`];
}
