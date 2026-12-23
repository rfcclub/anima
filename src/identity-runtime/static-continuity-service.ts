import { profiles } from "../../packages/identity-runtime/src/continuity-profiles";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { AgentLoader } from "../agents/loader";
import { defaultContinuityDbPath } from "../memory/continuity-adapter";
import { createAgentMemoryStore } from "../memory/store-registry";
import { RuntimeEventStore } from "./contract/runtime-events.ts";
import { readStaticCoreIdentityProjection, type StaticCoreIdentityPaths } from "./static-core-identity-compiler";
import { AnimaContinuityService, type AnimaContinuityServiceOptions } from "./continuity-service";
import type { RuntimeProjection } from "./contract/runtime-projection.ts";
import { idempotentRemember } from "./idempotent-remember";
import { proposalInboxForContinuity, remoteConsolidate } from "./remote-consolidation";
import type { ProposalInbox } from "../memory/proposal-inbox";
import { sharedKnowledgeCatalogForContinuityRecipient } from "../shared-knowledge/composition";
import { ProjectionGrantStore } from "./projection-grant-store";

function staticCoreIdentityPaths(): StaticCoreIdentityPaths {
  return {
    substrateRoot: Bun.env[profiles.static.rootKey] ?? `${homedir()}/substrate`,
    identityRuntimeRoot: Bun.env[profiles.static.runtimeKey],
  };
}

export interface CreateStaticContinuityServiceOptions {
  roomsDir: string;
  continuityDbPath?: string;
  proposalInboxDbPath?: string;
  proposalInbox?: ProposalInbox;
  readRoom?: AnimaContinuityServiceOptions["readRoom"];
  commitRoom?: AnimaContinuityServiceOptions["commitRoom"];
  /** Test seam; defaults to the real ~/substrate paths. */
  coreIdentityPaths?: StaticCoreIdentityPaths;
}

export async function createStaticContinuityService(
  options: CreateStaticContinuityServiceOptions,
): Promise<AnimaContinuityService> {
  const agent = await new AgentLoader({ roomsDir: options.roomsDir }).load(profiles.static.id);
  const rawStore = await createAgentMemoryStore(agent.config, agent.roomDir);
  if (!rawStore) throw new Error("Configured canonical memory store is unavailable");

  const dbPath = options.continuityDbPath ?? defaultContinuityDbPath(agent.name);
  const grantStore = new ProjectionGrantStore(dbPath);
  const events = new RuntimeEventStore(dbPath);
  const proposalInbox = proposalInboxForContinuity(agent.name, options);

  const stateHash = () => hash(`${agent.name}:${events.revision(agent.name)}`);
  return new AnimaContinuityService({
    identity: agent.name,
    readRoom: options.readRoom,
    commitRoom: options.commitRoom,
    grantStore,
    compileProjection: async () => appendSharedKnowledgeCatalog(
      await readStaticCoreIdentityProjection(options.coreIdentityPaths ?? staticCoreIdentityPaths()),
    ),
    canonicalStateHash: stateHash,
    claimCurrentState: (candidate) => {
      const revision = events.revision(agent.name);
      if (candidate !== hash(`${agent.name}:${revision}`) || !events.advanceRevision(agent.name, revision)) {
        return undefined;
      }
      return { rollback: () => { events.rollbackRevision(agent.name, revision); } };
    },
    remember: idempotentRemember(rawStore),
    recall: async ({ query }, scopes) => rawStore.recall(query, { scopes: [...scopes] }),
    consolidate: remoteConsolidate({ agentId: agent.name, store: rawStore, inbox: proposalInbox }),
  });
}

/**
 * The projection is a static compiled artifact, so it cannot carry a
 * generated section by itself. The shared-knowledge catalog is volatile, so it
 * is appended after the artifact and never folded into its static hash.
 */
function appendSharedKnowledgeCatalog(projection: RuntimeProjection): RuntimeProjection {
  let catalog = "";
  // Fail-closed: a joining runtime receives no catalog unless the owner
  // explicitly shares it with `ANIMA_SHARED_KNOWLEDGE_SHARE=1`.
  try { catalog = sharedKnowledgeCatalogForContinuityRecipient(); } catch { catalog = ""; }
  if (!catalog.trim()) return projection;
  return { ...projection, prompt: `${projection.prompt}\n\n${catalog}` };
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
