// ---------------------------------------------------------------------------
// Memory Store Registry — maps a room's `memory.backend` to its AgentMemoryStore
// ---------------------------------------------------------------------------
// An agent whose room config sets `memory.dedicatedStore` gets a single
// DedicatedEpisodicStore on that backend database — no per-agent memory.db and
// no fallback. Otherwise `memory.backend` picks the configured store.
// ---------------------------------------------------------------------------

import { memoryBackends } from "../config/memory-backends";
import { dirname, join } from "node:path";
import { animaPaths, type AnimaPaths } from "../core/paths";
import type { MemoryBackend, RoomConfig } from "../config/types";
import type { AgentMemoryStore } from "./contract";
import {
  DedicatedEpisodicStore,
  expandHomePath,
} from "./dedicated-episodic-store";
import { GraphMemoryAdapter } from "./graph-memory-adapter";
import { AnimaEntityStore } from "./anima-entity-store";
import { HttpMemoryAdapter } from "./http-memory-adapter";
import { MemoryHealthRegistry } from "./health-registry";
import { ContinuityAdapter, defaultContinuityDbPath } from "./continuity-adapter";
import { LeaseStore, DomainRevisions } from "@anima/continuity-core";
import {
  wrapStoreWithHindsightPrimary,
  type HindsightRetainStateStore,
} from "./hindsight-primary";
import type { HindsightLog } from "./hindsight-adapter";
import type { MemoryAdapter } from "./adapter";

// ── Backend resolution ───────────────────────────────────────────────────────

/**
 * The memory backend for a room. An explicit `memory.backend` wins. Without
 * one, a room that asks for shared memory or cross-session bootstrap gets the
 * entity store, and any other room has no cross-session store.
 */
export function resolveMemoryBackend(config: RoomConfig): MemoryBackend | undefined {
  const memory = config.memory;
  if (memory?.backend) return memory.backend;
  if (memory?.type === "shared" || memory?.crossSessionBootstrap) return "entity-store";
  return undefined;
}

// ── Factory ──────────────────────────────────────────────────────────────────

export interface HindsightPrimaryRegistryOptions {
  configPath?: string;
  statePath?: string;
  stateStore?: HindsightRetainStateStore;
  recallAdapter?: MemoryAdapter;
  fetchFn?: typeof fetch;
  log?: HindsightLog;
}

function perAgentRetainStatePath(paths: AnimaPaths, agentName: string, dbPath?: string): string {
  if (dbPath) return join(dirname(dbPath), "hindsight-retain-state.json");
  return paths.hindsightRetainState(agentName);
}

const defaultHindsightLog: HindsightLog = (level, msg, fields) => {
  (level === "info" ? console.info : console.warn)(JSON.stringify({ msg, ...fields }));
};

function maybeWrapHindsightPrimary(
  store: AgentMemoryStore,
  config: RoomConfig,
  dbPath: string | undefined,
  hindsightOptions: HindsightPrimaryRegistryOptions | undefined,
  paths: AnimaPaths,
): AgentMemoryStore {
  const memory = config.memory;
  if (memory?.hindsightPrimary !== true || !memory.hindsightBank) return store;
  const agentName = config.identity.name;
  return wrapStoreWithHindsightPrimary(store, {
    agent: agentName,
    bank: memory.hindsightBank,
    timeoutMs: memory.hindsightTimeoutMs,
    statePath: hindsightOptions?.statePath ?? perAgentRetainStatePath(paths, agentName, dbPath),
    configPath: hindsightOptions?.configPath,
    stateStore: hindsightOptions?.stateStore,
    recallAdapter: hindsightOptions?.recallAdapter,
    fetchFn: hindsightOptions?.fetchFn,
    log: hindsightOptions?.log ?? defaultHindsightLog,
  });
}

/**
 * Create the appropriate AgentMemoryStore for a given agent.
 *
 * The backend comes from `memory.backend` (see resolveMemoryBackend);
 * entity-store uses a per-agent SQLite database from AnimaPaths.
 *
 * @returns The AgentMemoryStore instance, or undefined if the agent has no
 *          cross-session memory configured.
 */
export async function createAgentMemoryStore(
  config: RoomConfig,
  _roomDir: string,
  hindsightOptions?: HindsightPrimaryRegistryOptions,
  paths: AnimaPaths = animaPaths(),
): Promise<AgentMemoryStore | undefined> {
  const agentName = config.identity.name;

  // ── Configured dedicated backend — the agent's only episodic store ───────
  const dedicated = config.memory?.dedicatedStore;
  if (dedicated) {
    // `agent` is the row owner inside the backend. A config typo must not
    // attribute this agent's memories to another agent's rows.
    if (dedicated.agent !== agentName) {
      throw new Error(
        `[store-registry] config routes ${agentName} to the dedicated store for ${dedicated.agent}`,
      );
    }
    const dbPath = expandHomePath(dedicated.dbPath);
    const store = new DedicatedEpisodicStore({
      dbPath,
      agentName: dedicated.agent,
    });
    MemoryHealthRegistry.getInstance().register(agentName, store);
    return maybeWrapHindsightPrimary(store, config, dbPath, hindsightOptions, paths);
  }

  const backend = resolveMemoryBackend(config);

  if (backend === memoryBackends.graph.id) {
    const store = new GraphMemoryAdapter({
      agentName,
      recallScript: config.memory?.entityScript,
      inboxWriterScript: config.memory?.substrateDir
        ? join(config.memory.substrateDir, "5_ENGINE", "inbox_writer.py")
        : undefined,
    });
    MemoryHealthRegistry.getInstance().register(agentName, store);
    return maybeWrapHindsightPrimary(store, config, undefined, hindsightOptions, paths);
  }

  if (backend === memoryBackends.http.id) {
    const store = new HttpMemoryAdapter(undefined, agentName);
    MemoryHealthRegistry.getInstance().register(agentName, store);
    return maybeWrapHindsightPrimary(store, config, undefined, hindsightOptions, paths);
  }

  // `module` and `custom` are served by the room's MemoryAdapter, not a store.
  if (backend !== "entity-store") {
    if (backend === undefined || backend === "module" || backend === "custom") return undefined;
    throw new Error(`unknown memory.backend: ${backend}`);
  }

  // ── Standard fallback — AnimaEntityStore with per-agent DB ──────────────
  const dbPath = paths.memoryDb(agentName);
  const store = new AnimaEntityStore(dbPath);

  // Await initialization — must complete before any method calls on the store.
  // SQLite file creation + CREATE TABLE IF NOT EXISTS + FTS + triggers run here.
  await store.initialize().catch((err) => {
    console.error(
      `[store-registry] AnimaEntityStore init failed for ${agentName}: ${err}`,
    );
    throw err;
  });

  // Register in health registry for /api/memory/health endpoint
  MemoryHealthRegistry.getInstance().register(agentName, store);

  return maybeWrapHindsightPrimary(store, config, dbPath, hindsightOptions, paths);
}

/**
 * Create a ContinuityPort for an agent — additive only. `createAgentMemoryStore`
 * is untouched and the raw-adapter bypass it hands out stays open and documented.
 *
 * Returns undefined if the agent has no cross-session memory configured, since
 * there is no raw adapter to serve as the ProposalPromoter's privileged writer.
 */
export async function createContinuityPort(
  config: RoomConfig,
  roomDir: string,
  dbPathOverride?: string,
  paths: AnimaPaths = animaPaths(),
): Promise<ContinuityAdapter | undefined> {
  const rawStore = await createAgentMemoryStore(config, roomDir, undefined, paths);
  if (!rawStore) return undefined;

  const dbPath = dbPathOverride ?? defaultContinuityDbPath(config.identity.name, paths);
  const leaseStore = new LeaseStore(dbPath);
  const domainRevisions = new DomainRevisions(dbPath);

  return new ContinuityAdapter(rawStore, leaseStore, domainRevisions, dbPath);
}
