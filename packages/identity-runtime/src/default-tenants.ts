import {
  HttpAnimaTenantContinuityClient,
  type AnimaContinuityFetcher,
} from "./anima-continuity-client.ts";
import { createDirectRecallPolicy } from "./bruno-recall-policy.ts";
import { sharedKnowledgeDispatcherForContinuityRecipient } from "../../../src/shared-knowledge/composition.ts";
import type {
  TenantMeshRegistrationPort,
  TenantRuntimeTenant,
} from "./tenant-runtime.ts";
import { StaticServiceContinuity } from "./service-continuity.ts";

/**
 * A non-model service installation admitted by explicit owner configuration.
 * Absent from the option means the service is not registered at all.
 */
export interface ServiceTenantDefinition {
  agentId: string;
  platform?: string;
}

export interface DefaultTenantDefinitionsOptions {
  animaOrigin: string;
  mesh?: TenantMeshRegistrationPort;
  eliPlatform?: string;
  brunoPlatform?: string;
  /**
   * Every other roster agent that is a tenant (bruno and eli have their own entries below).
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
      "eli",
      {
        continuity: new HttpAnimaTenantContinuityClient(options.animaOrigin, "eli", fetcher, options.animaApiToken),
        mesh: options.mesh,
        platform: options.eliPlatform,
      },
    ],
    [
      "bruno",
      {
        continuity: new HttpAnimaTenantContinuityClient(options.animaOrigin, "bruno", fetcher, options.animaApiToken),
        mesh: options.mesh,
        platform: options.brunoPlatform,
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
    ...(options.agentIds ?? ["abel"])
      .filter((agentId) => agentId !== "eli" && agentId !== "bruno")
      .map((agentId): [string, TenantRuntimeTenant] => [
        agentId,
        {
          continuity: new HttpAnimaTenantContinuityClient(options.animaOrigin, agentId, fetcher, options.animaApiToken),
          mesh: options.mesh,
          platform: options.agentPlatform,
        },
      ]),
  ]);
  // Service tenants are added after the roster entries so an explicitly configured service name can
  // never be silently re-admitted as a model agent.
  for (const service of options.serviceTenants ?? []) {
    tenants.set(service.agentId, {
      kind: "service",
      continuity: new StaticServiceContinuity(service.agentId),
      mesh: options.mesh,
      platform: service.platform,
    });
  }
  return tenants;
}
