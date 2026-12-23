import { profiles } from "../../identity-runtime/src/continuity-profiles.ts";
import type { AgentMemoryEntry } from "../../../src/memory/contract.ts";
import type {
  RemoteContinuityPort,
  RemoteRememberResult,
  TenantMeshRegistrationPort,
} from "../../identity-runtime/src/index.ts";
import {
  TenantIdentityRuntime,
  type TenantIdentityRuntimeOptions,
} from "../../identity-runtime/src/tenant-runtime.ts";

export type MeshRegistrationPort = TenantMeshRegistrationPort;

export interface StaticRuntimeOptions {
  dbPath: string;
  continuity: RemoteContinuityPort;
  agentId?: string;
  now?: () => number;
  idGenerator?: () => string;
  leaseTtlMs?: number;
  mesh?: MeshRegistrationPort;
  platform?: string;
}

export interface JoinStaticInput {
  clientId: string;
  surfaceId: string;
  message: string;
  cartridgeOverride?: string | null;
  hostContext?: string[];
}

export interface StaticJoinResponse {
  projection: string;
  projectionId: string;
  stateHash: string;
  leaseId: string;
  expiresAt: number;
  writeScopes: string[];
  declaredSubstrateScopes: string[];
  scopeDeclarationStatus: "unimplemented" | "implemented" | "none";
  capabilityToken: string;
}

export interface StaticRememberInput {
  leaseId: string;
  clientId: string;
  capabilityToken: string;
  stateHash: string;
  idempotencyKey: string;
  entry: Omit<AgentMemoryEntry, "id" | "createdAt">;
}

/**
 * Compatibility facade for the configured tenant's former standalone incarnation runtime.
 * The configured tenant's direct-recall policy now lives in identity-runtime and is selected
 * only by the shared tenant runtime.
 */
export class StaticRuntime {
  private readonly agentId: string;
  private readonly runtime: TenantIdentityRuntime;

  constructor(options: StaticRuntimeOptions) {
    this.agentId = options.agentId ?? profiles.static.id;
    const runtimeOptions: TenantIdentityRuntimeOptions = {
      dbPath: options.dbPath,
      tenants: new Map([
        [
          this.agentId,
          {
            continuity: options.continuity,
            mesh: options.mesh,
            platform: options.platform,
          },
        ],
      ]),
      now: options.now,
      idGenerator: options.idGenerator,
      leaseTtlMs: options.leaseTtlMs,
    };
    this.runtime = new TenantIdentityRuntime(runtimeOptions);
  }

  async join(input: JoinStaticInput): Promise<StaticJoinResponse> {
    const joined = await this.runtime.join(this.agentId, input);
    return { ...joined, capabilityToken: joined.sessionToken };
  }

  remember(input: StaticRememberInput): Promise<RemoteRememberResult> {
    return this.runtime.remember({
      ...input,
      sessionToken: input.capabilityToken,
    });
  }

  close(): void {
    this.runtime.close();
  }
}
