import { profiles } from "./continuity-profiles";
import {
  HttpAnimaTenantContinuityClient,
  type AnimaContinuityFetcher,
} from "./anima-continuity-client.ts";
import { createDirectRecallPolicy } from "./bruno-recall-policy.ts";
import { sharedKnowledgeDispatcherForContinuityRecipient } from "../../../src/shared-knowledge/composition.ts";
import {
  assertServiceAdmission,
  type ServiceTenantAdmission,
  type TenantMeshRegistrationPort,
  type TenantRuntimeTenant,
} from "./tenant-runtime.ts";
import { isMeshSenderClass } from "./mesh-enrollment.ts";
import { StaticServiceContinuity } from "./service-continuity.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { load as parseYaml } from "js-yaml";
import { mappedSubstrateLoader } from "../../../src/identity-runtime/substrate-load.ts";

/** Scopes an agent tenant may read on demand when its substrate map declares them. */
export const DEFAULT_SUBSTRATE_READ_SCOPES: readonly string[] = ["identity_core", "current_state"];

/**
 * The substrate loader and read grant for one agent, from `<mapRoot>/<agent>/substrate.map.yaml`.
 * A missing, malformed or mismatched map yields nothing, so the tenant keeps the default deny.
 */
function substrateWiring(
  mapRoot: string | undefined,
  agentId: string,
): Pick<TenantRuntimeTenant, "substrateLoader" | "substrateReadScopes"> {
  if (!mapRoot || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(agentId)) return {};
  const mapPath = join(mapRoot, agentId, "substrate.map.yaml");
  if (!existsSync(mapPath)) return {};
  try {
    const mapContent = readFileSync(mapPath, "utf-8");
    const map = parseYaml(mapContent) as { agent_id?: unknown; scopes?: Record<string, unknown> } | null;
    if (!map || map.agent_id !== agentId) return {};
    const scopes = DEFAULT_SUBSTRATE_READ_SCOPES.filter((scope) => map.scopes && scope in map.scopes);
    if (scopes.length === 0) return {};
    return { substrateLoader: mappedSubstrateLoader({ mapContent }), substrateReadScopes: scopes };
  } catch {
    return {};
  }
}

/**
 * A non-model service installation admitted by explicit owner configuration.
 * Absent from the option means the service is not registered at all.
 *
 * `clientId`, `surfaceId` and `installation` are the admission itself: together with the
 * authenticated principal they are the whole proof that a join is this service, since a service has
 * no identity file to compile and no way to mint a second installation.
 */
export interface ServiceTenantDefinition {
  agentId: string;
  /** The authenticated service principal the listener must establish for this tenant. */
  principalId: string;
  clientId: string;
  /** The one surface this service joins as; it decides the Mesh installation id. */
  surfaceId: string;
  installation: ServiceTenantAdmission["installation"];
  /** Mesh trust class; absent keeps the service external. Only `"colony-agent"` is accepted. */
  senderClass?: ServiceTenantAdmission["senderClass"];
  platform?: string;
}

export interface DefaultTenantDefinitionsOptions {
  animaOrigin: string;
  mesh?: TenantMeshRegistrationPort;
  watchedPlatform?: string;
  staticPlatform?: string;
  /**
   * Every other roster agent that is a tenant (the specialized profiles have their own entries below).
   * Their identity is compiled from their substrate map by ANIMA, memory stays in ANIMA.
   */
  agentIds?: readonly string[];
  /** ANIMA's `ANIMA_API_TOKEN`, when the core listener requires one for continuity. */
  animaApiToken?: string;
  /** Platform reported for those agents in the mesh. */
  agentPlatform?: string;
  /**
   * Non-model service tenants. Absent or empty keeps the default (agent-only) map unchanged, so
   * deploying the service kind admits nothing by itself.
   */
  serviceTenants?: readonly ServiceTenantDefinition[];
  fetcher?: AnimaContinuityFetcher;
  /**
   * Directory holding `<agent>/substrate.map.yaml`. An agent with a valid map there gets on-demand
   * substrate loading; every other tenant keeps `substrateReadScopes = []` and stays default-deny.
   */
  substrateMapRoot?: string;
}

/**
 * The initial registered tenant set for the shared identity runtime.
 * More tenants must be explicitly added here; request bodies never admit an
 * arbitrary agent ID.
 */
export function createDefaultTenantDefinitions(
  options: DefaultTenantDefinitionsOptions,
): ReadonlyMap<string, TenantRuntimeTenant> {
  const fetcher = options.fetcher ?? fetch;
  const tenants = new Map<string, TenantRuntimeTenant>([
    [
      profiles.watched.id,
      {
        continuity: new HttpAnimaTenantContinuityClient(options.animaOrigin, profiles.watched.id, fetcher, options.animaApiToken),
        mesh: options.mesh,
        platform: options.watchedPlatform,
        ...substrateWiring(options.substrateMapRoot, profiles.watched.id),
      },
    ],
    [
      profiles.static.id,
      {
        continuity: new HttpAnimaTenantContinuityClient(options.animaOrigin, profiles.static.id, fetcher, options.animaApiToken),
        mesh: options.mesh,
        platform: options.staticPlatform,
        ...substrateWiring(options.substrateMapRoot, profiles.static.id),
        recallPolicy: createDirectRecallPolicy({
          // A tenant is reached over the identity runtime's HTTP listener, which
          // binds every interface by default: its caller is a joining runtime, not
          // this machine. The shared-knowledge dispatcher therefore crosses the
          // same fail-closed boundary as the continuity readers -- an empty index
          // and an unshared one both yield no `rag` result, so the placeholder is
          // never surfaced as memory and passages stay local unless the owner set
          // `ANIMA_SHARED_KNOWLEDGE_SHARE=1`.
          dispatchers: { rag: sharedKnowledgeDispatcherForContinuityRecipient() },
        }),
      },
    ],
    ...(options.agentIds ?? profiles.fallbackRoster)
      .filter((agentId) => agentId !== profiles.watched.id && agentId !== profiles.static.id)
      .map((agentId): [string, TenantRuntimeTenant] => [
        agentId,
        {
          continuity: new HttpAnimaTenantContinuityClient(options.animaOrigin, agentId, fetcher, options.animaApiToken),
          mesh: options.mesh,
          platform: options.agentPlatform,
          ...substrateWiring(options.substrateMapRoot, agentId),
        },
      ]),
  ]);
  // Service tenants are added after the roster entries so an explicitly configured service name can
  // never be silently re-admitted as a model agent. An overlap is a refusal, not an override: the
  // operator must not be able to turn a compiled agent into a service by naming it here.
  for (const service of options.serviceTenants ?? []) {
    if (tenants.has(service.agentId)) {
      throw new Error("service tenant may not reuse an agent tenant: " + service.agentId);
    }
    // A bare name admits nothing: the client and installation are the service's whole proof.
    assertServiceAdmission({
      principalId: service.principalId,
      clientId: service.clientId,
      surfaceId: service.surfaceId,
      installation: service.installation,
      senderClass: service.senderClass,
    });
    tenants.set(service.agentId, {
      kind: "service",
      continuity: new StaticServiceContinuity(service.agentId),
      mesh: options.mesh,
      platform: service.platform,
      serviceAdmission: {
        principalId: service.principalId,
        clientId: service.clientId,
        surfaceId: service.surfaceId,
        installation: service.installation,
        ...(service.senderClass !== undefined ? { senderClass: service.senderClass } : {}),
      },
    });
  }
  return tenants;
}

/**
 * Service admission is operator configuration, so a malformed value is a startup failure rather
 * than a silently empty allowlist: an operator who wrote a service must learn it was not admitted.
 */
export function parseServiceTenants(value: string | undefined): ServiceTenantDefinition[] {
  if (!value || !value.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    // An operator upgrading from the earlier name-only setting pastes names here. A migration
    // hint is part of the refusal: startup stops, so they must learn what replaced the setting
    // (see "Migrating service tenant configuration" in docs/identity-runtime-operations.md).
    if (!value.trim().startsWith("[")) {
      throw new Error(
        "IDENTITY_RUNTIME_SERVICE_TENANTS was a comma-separated list of names and is now a JSON "
          + "array of explicit service admissions; see \"Migrating service tenant configuration\" "
          + "in docs/identity-runtime-operations.md",
      );
    }
    throw new Error("IDENTITY_RUNTIME_SERVICE_TENANTS must be a JSON array of explicit service admissions");
  }
  if (!Array.isArray(parsed)) {
    throw new Error("IDENTITY_RUNTIME_SERVICE_TENANTS must be a JSON array of explicit service admissions");
  }
  return parsed.map((entry) => {
    const record = entry as Partial<ServiceTenantDefinition> | null;
    const installation = record?.installation;
    if (typeof record?.agentId !== "string" || typeof record.principalId !== "string"
      || typeof record.clientId !== "string" || typeof record.surfaceId !== "string"
      || typeof installation?.harness !== "string" || typeof installation.cwd !== "string"
      || typeof installation.machine !== "string") {
      throw new Error("IDENTITY_RUNTIME_SERVICE_TENANTS entries need agentId, principalId, clientId, surfaceId and installation");
    }
    if (record.senderClass !== undefined && !isMeshSenderClass(record.senderClass)) {
      throw new Error("IDENTITY_RUNTIME_SERVICE_TENANTS senderClass must be \"colony-agent\" when present");
    }
    return {
      agentId: record.agentId,
      principalId: record.principalId,
      clientId: record.clientId,
      surfaceId: record.surfaceId,
      installation: { harness: installation.harness, cwd: installation.cwd, machine: installation.machine },
      ...(record.senderClass !== undefined ? { senderClass: record.senderClass } : {}),
      ...(typeof record.platform === "string" ? { platform: record.platform } : {}),
    };
  });
}
