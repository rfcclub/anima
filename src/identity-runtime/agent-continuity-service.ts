import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { CartridgeLoader } from "../cartridge/loader";
import { CartridgeRegistry } from "../cartridge/registry";
import { AgentLoader } from "../agents/loader";
import { defaultContinuityDbPath } from "../memory/continuity-adapter";
import { createAgentMemoryStore } from "../memory/store-registry";
import { RuntimeEventStore } from "./contract/runtime-events.ts";
import { createAnimaProjectionCompiler } from "./anima-projection-compiler";
import { sharedKnowledgeCatalogForContinuityRecipient, sharedKnowledgeReaderForContinuityRecipient } from "../shared-knowledge/composition";
import { AnimaContinuityService, type AnimaContinuityServiceOptions } from "./continuity-service";
import { combineDirectRecall, storeDirectRecall } from "./direct-recall";
import { idempotentRemember } from "./idempotent-remember";
import { proposalInboxForContinuity, remoteConsolidate } from "./remote-consolidation";
import type { ProposalInbox } from "../memory/proposal-inbox";
import { AgentSourceReloader } from "./agent-source-reload";
import { ProjectionGrantStore } from "./projection-grant-store";

export interface CreateAgentContinuityServiceOptions {
  /** Live roster id (`abel`, whom owner also calls Quin). */
  agentId: string;
  roomsDir: string;
  projectRoot?: string;
  continuityDbPath?: string;
  proposalInboxDbPath?: string;
  proposalInbox?: ProposalInbox;
  readRoom?: AnimaContinuityServiceOptions["readRoom"];
  commitRoom?: AnimaContinuityServiceOptions["commitRoom"];
}

/**
 * ANIMA composition root for an identity that has no bespoke static core file
 * (Bruno and Eli have their own). Compiles through the same
 * AnimaProjectionCompiler Town's identity-runtime opt-in uses and writes/reads
 * through the agent's own canonical store, which is never handed to the runtime process.
 */
export async function createAgentContinuityService(
  options: CreateAgentContinuityServiceOptions,
): Promise<AnimaContinuityService> {
  const agent = await new AgentLoader({ roomsDir: options.roomsDir }).load(options.agentId);
  const rawStore = await createAgentMemoryStore(agent.config, agent.roomDir);
  if (!rawStore) throw new Error(`${options.agentId} canonical memory store is unavailable`);

  const dbPath = options.continuityDbPath ?? defaultContinuityDbPath(agent.name);
  const grantStore = new ProjectionGrantStore(dbPath);
  const events = new RuntimeEventStore(dbPath);
  const proposalInbox = proposalInboxForContinuity(agent.name, options);
  const cartridgeRegistry = new CartridgeRegistry({ projectRoot: options.projectRoot ?? resolve(options.roomsDir, "..") });
  const cartridgeLoader = new CartridgeLoader();
  // rfcclub/anima#829: the loader reads the identity sources once, so a projection compiled from
  // that snapshot ignored every later edit until the whole server restarted. The reloader re-stats
  // the sources on each join and re-reads them only when one changed, for this agent alone.
  const sources = new AgentSourceReloader({
    initial: { agent, sourceFiles: agent.sourceFiles ?? [], stamps: agent.sourceStamps },
    load: async (previous) => {
      const reloaded = await new AgentLoader({ roomsDir: options.roomsDir })
        .load(options.agentId, { reuseFrom: previous });
      return { agent: reloaded, sourceFiles: reloaded.sourceFiles ?? [], stamps: reloaded.sourceStamps };
    },
    compilerFor: (loaded) => createAnimaProjectionCompiler({
      agent: loaded,
      cartridgeRegistry,
      cartridgeLoader,
      // A continuity recipient carries no proof that it runs on this machine, so this
      // gate is fail-closed: the catalog is empty unless the owner sets
      // `ANIMA_SHARED_KNOWLEDGE_SHARE=1`. Local agents are told about shared
      // knowledge through their own provider prompt (`sharedKnowledgeCatalogText`).
      sharedKnowledgeCatalog: () => sharedKnowledgeCatalogForContinuityRecipient(),
    }),
    // Names only: a reload line says which identity files were re-read, not where they live.
    log: (level, msg, fields) => console.error(JSON.stringify({
      level, ts: new Date().toISOString(), msg, agent: options.agentId, ...fields,
    })),
  });

  const stateHash = () => hash(`${agent.name}:${events.revision(agent.name)}`);
  return new AnimaContinuityService({
    identity: agent.name,
    readRoom: options.readRoom,
    commitRoom: options.commitRoom,
    grantStore,
    compileProjection: async (intent) => {
      const { agent: current, compiler } = await sources.current();
      return compiler.compile({
        identity: current.name,
        surfaceId: intent.surfaceId,
        mode: "plan",
        message: intent.message,
        cartridgeOverride: intent.cartridgeOverride,
        hostContext: intent.hostContext,
      });
    },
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
    // Fail-closed: a joining runtime receives no shared-knowledge passages unless
    // the owner explicitly shares them with `ANIMA_SHARED_KNOWLEDGE_SHARE=1`.
    directRecall: combineDirectRecall(
      storeDirectRecall(rawStore, `${agent.name}_memory`),
      sharedKnowledgeReaderForContinuityRecipient(),
    ),
    consolidate: remoteConsolidate({ agentId: agent.name, store: rawStore, inbox: proposalInbox }),
  });
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
