import { profiles } from "../../packages/identity-runtime/src/continuity-profiles";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { CartridgeLoader } from "../cartridge/loader";
import { CartridgeRegistry } from "../cartridge/registry";
import { AgentLoader } from "../agents/loader";
import { defaultContinuityDbPath } from "../memory/continuity-adapter";
import { createAgentMemoryStore } from "../memory/store-registry";
import { RuntimeEventStore } from "./contract/runtime-events.ts";
import { createAnimaProjectionCompiler } from "./anima-projection-compiler";
import { sharedKnowledgeCatalogForContinuityRecipient, sharedKnowledgeReaderForContinuityRecipient } from "../shared-knowledge/composition";
import { compileCoreIdentity, readCoreIdentityProjection, type CoreIdentityPaths } from "./core-identity-compiler";
import { startCoreIdentityWatcher } from "./core-identity-watcher";
import { AnimaContinuityService, type AnimaContinuityServiceOptions } from "./continuity-service";
import { combineDirectRecall, storeDirectRecall } from "./direct-recall";
import { idempotentRemember } from "./idempotent-remember";
import { proposalInboxForContinuity, remoteConsolidate } from "./remote-consolidation";
import type { ProposalInbox } from "../memory/proposal-inbox";
import { ProjectionGrantStore } from "./projection-grant-store";

function coreIdentityPaths(): CoreIdentityPaths {
  return {
    agoraRoot: Bun.env[profiles.watched.rootKey] ?? `${homedir()}/agora/familia/${profiles.watched.id}`,
    cacheDir: Bun.env[profiles.watched.cacheKey] ?? `${homedir()}/agora/familia/${profiles.watched.id}/identityCache`,
  };
}

export interface CreateWatchedContinuityServiceOptions {
  roomsDir: string;
  projectRoot?: string;
  continuityDbPath?: string;
  proposalInboxDbPath?: string;
  proposalInbox?: ProposalInbox;
  readRoom?: AnimaContinuityServiceOptions["readRoom"];
  commitRoom?: AnimaContinuityServiceOptions["commitRoom"];
}

export async function createWatchedContinuityService(
  options: CreateWatchedContinuityServiceOptions,
): Promise<AnimaContinuityService> {
  const agent = await new AgentLoader({ roomsDir: options.roomsDir }).load(profiles.watched.id);
  const rawStore = await createAgentMemoryStore(agent.config, agent.roomDir);
  if (!rawStore) throw new Error("Configured canonical memory store is unavailable");

  const dbPath = options.continuityDbPath ?? defaultContinuityDbPath(agent.name);
  const grantStore = new ProjectionGrantStore(dbPath);
  const events = new RuntimeEventStore(dbPath);
  const proposalInbox = proposalInboxForContinuity(agent.name, options);
  const compiler = createAnimaProjectionCompiler({
    agent,
    cartridgeRegistry: new CartridgeRegistry({ projectRoot: options.projectRoot ?? resolve(options.roomsDir, "..") }),
    cartridgeLoader: new CartridgeLoader(),
    // A continuity recipient carries no proof that it runs on this machine, so this
    // gate is fail-closed: the catalog is empty unless the owner sets
    // `ANIMA_SHARED_KNOWLEDGE_SHARE=1`. Local agents are told about shared
    // knowledge through their own provider prompt (`sharedKnowledgeCatalogText`).
    sharedKnowledgeCatalog: () => sharedKnowledgeCatalogForContinuityRecipient(),
  });

  startCoreIdentityWatcher(coreIdentityPaths(), { compile: compileCoreIdentity });

  const stateHash = () => hash(`${agent.name}:${events.revision(agent.name)}`);
  return new AnimaContinuityService({
    identity: agent.name,
    readRoom: options.readRoom,
    commitRoom: options.commitRoom,
    grantStore,
    compileProjection: (intent) => readCoreIdentityProjection(coreIdentityPaths()) as unknown as ReturnType<typeof compiler.compile>,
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
      storeDirectRecall(rawStore, profiles.watched.recallSource),
      sharedKnowledgeReaderForContinuityRecipient(),
    ),
    consolidate: remoteConsolidate({ agentId: agent.name, store: rawStore, inbox: proposalInbox }),
  });
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
