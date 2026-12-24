import { profiles, platformFor } from "./continuity-profiles";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { openOptionalMesh } from "./optional-mesh.ts";
import { createDefaultTenantDefinitions, parseServiceTenants } from "./default-tenants.ts";
import { loadEnvKeys } from "./load-env-keys.ts";
import { loadMeshEnrollmentConfig } from "./mesh-enrollment.ts";
import { installRuntimeShutdown } from "./lifecycle.ts";
import { readRosterAgentIds, resolveColonyPath } from "./roster.ts";
import { startTenantIdentityRuntimeHttp } from "./tenant-http.ts";
import { defaultListenerHost, listenerScheme, resolveListenerTls } from "./listener-transport.ts";
import { parseServicePrincipals, servicePrincipalTenantSecurity } from "./tenant-security.ts";
import { TenantIdentityRuntime } from "./tenant-runtime.ts";

// The direct recall classifier (Jev via TypeSafe) needs this key; a service manager
// may give the process no environment. Load just that one key from the env file — names only in the log.
const loadedKeys = loadEnvKeys(
  Bun.env.IDENTITY_RUNTIME_ENV_FILE ?? join(homedir(), ".anima", "anima.env"),
  ["TYPESAFE_API_KEY"],
);
console.log("identity-runtime env keys loaded: " + (loadedKeys.join(", ") || "none"));

const dbPath = Bun.env.IDENTITY_RUNTIME_DB
  ?? join(homedir(), ".anima", "identity-runtime", "identity-runtime.db");
mkdirSync(dirname(dbPath), { recursive: true });

const colonyPath = resolveColonyPath({ explicit: Bun.env.IDENTITY_RUNTIME_COLONY_JSON });
const rosterAgentIds = colonyPath ? readRosterAgentIds(colonyPath) : [];
console.log(`identity-runtime roster: ${rosterAgentIds.length} agents from ${colonyPath ?? "(no colony.json found; using configured profiles)"}`);

/**
 * Non-model service tenants as a JSON array of explicit admissions:
 * `[{"agentId":"...","clientId":"...","installation":{"harness":"...","cwd":"...","machine":"..."}}]`.
 * Absent means none, so deploying this code admits no service installation until an operator names
 * one with its client and installation. A bare name is refused: a name alone proves nothing.
 */
const serviceTenants = parseServiceTenants(Bun.env.IDENTITY_RUNTIME_SERVICE_TENANTS);
console.log(`identity-runtime service tenants: ${serviceTenants.length ? serviceTenants.map((service) => service.agentId).join(", ") : "none"}`);

/**
 * Service principals and their credentials, separate from the tenants they may join. A service
 * tenant is only reachable from the principal configured for it; a service with no principal here
 * cannot join at all. Tokens stay in memory and are never logged.
 */
const servicePrincipals = parseServicePrincipals(Bun.env.IDENTITY_RUNTIME_SERVICE_PRINCIPALS);
console.log(`identity-runtime service principals: ${servicePrincipals.size ? [...servicePrincipals.keys()].join(", ") : "none"}`);

const mesh = await openOptionalMesh(Bun.env.IDENTITY_RUNTIME_MESH_DB);
// Colony Mesh admission is off unless IDENTITY_RUNTIME_MESH_URL, _KEY_FILE and _KID are all set.
if (!mesh && Bun.env.IDENTITY_RUNTIME_MESH_URL && Bun.env.IDENTITY_RUNTIME_MESH_KEY_FILE && Bun.env.IDENTITY_RUNTIME_MESH_KID) {
  console.warn("identity-runtime mesh enrollment unavailable: optional Mesh integration is not installed");
}
const meshEnrollment = mesh ? loadMeshEnrollmentConfig(Bun.env) ?? undefined : undefined;
console.log("identity-runtime mesh enrollment: " + (meshEnrollment ? "on" : "off"));
const runtime = new TenantIdentityRuntime({
  dbPath,
  meshEnrollment,
  tenants: createDefaultTenantDefinitions({
    animaOrigin: Bun.env.ANIMA_CONTINUITY_URL ?? "http://127.0.0.1:3700",
    // Only needed when the core listener was started with ANIMA_API_TOKEN.
    animaApiToken: Bun.env.ANIMA_API_TOKEN,
    mesh,
    watchedPlatform: platformFor(profiles.watched, Bun.env),
    staticPlatform: platformFor(profiles.static, Bun.env),
    agentIds: rosterAgentIds,
    agentPlatform: Bun.env.IDENTITY_RUNTIME_AGENT_PLATFORM ?? "macos",
    serviceTenants,
    substrateMapRoot: Bun.env.IDENTITY_RUNTIME_SUBSTRATE_MAP_ROOT
      ?? Bun.env.ANIMA_ROOMS_DIR
      ?? join(homedir(), ".anima", "rooms"),
  }),
});
const serviceSecurity = servicePrincipalTenantSecurity(servicePrincipals, {
  requiredPrincipals: serviceTenants.map((service) => ({ principalId: service.principalId })),
});
/** TLS material is operator configuration; absent means plaintext. */
const listenerTls = resolveListenerTls(Bun.env);
const server = startTenantIdentityRuntimeHttp(
  runtime,
  Bun.env.IDENTITY_RUNTIME_HOST ?? defaultListenerHost(serviceSecurity),
  Number(Bun.env.IDENTITY_RUNTIME_PORT ?? "13541"),
  // With no configured principal this boundary authenticates nobody, which is correct: a service
  // join is then refused instead of being admitted on request-supplied metadata alone.
  serviceSecurity,
  listenerTls,
);
installRuntimeShutdown({ runtime, server, closeResources: () => mesh?.close() });
console.log(
  "identity-runtime listening on " + listenerScheme(listenerTls) + "://" + server.hostname + ":" + server.port,
);
