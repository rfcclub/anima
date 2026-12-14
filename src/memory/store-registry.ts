// ---------------------------------------------------------------------------
// Memory Store Registry — maps agent names to their AgentMemoryStore backend
// ---------------------------------------------------------------------------
// An agent whose room config sets `memory.dedicatedStore` gets a single
// DedicatedEpisodicStore on that backend database — no per-agent memory.db and
// no fallback. Bruno keeps its neural-graph adapter; all other colony agents
// fall back to AnimaEntityStore with a per-agent SQLite database.
// ---------------------------------------------------------------------------

import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { RoomConfig } from "../config/types";
import type { AgentMemoryStore } from "./contract";
import {
  DedicatedEpisodicStore,
  expandHomePath,
} from "./dedicated-episodic-store";
import { BrunoEntityAdapter } from "./bruno-entity-adapter";
import { AnimaEntityStore } from "./anima-entity-store";
import { MemoryHealthRegistry } from "./health-registry";
import { ContinuityAdapter, defaultContinuityDbPath } from "./continuity-adapter";
import { LeaseStore, DomainRevisions } from "@anima/continuity-core";
import {
  wrapStoreWithHindsightPrimary,
  type HindsightRetainStateStore,
} from "./hindsight-primary";
import type { HindsightLog } from "./hindsight-adapter";
import type { MemoryAdapter } from "./adapter";

// ── Agent classifications ────────────────────────────────────────────────────

/** Agents whose memory is backed by Bruno's neural graph (bruno-entity). */
const BRUNO_ENTITY_AGENTS = new Set(["bruno"]);

// ── Per-agent DB path resolution ──────────────────────────────────────────────

/**
 * Resolve the per-agent memory database path.
 * Core agents get dedicated DBs alongside existing custom backends.
 * All other agents use a shared DB for now, migrating to per-agent later.
 */
function perAgentMemoryDb(agentName: string): string {
  return join(homedir(), ".anima", "agents", agentName, "memory.db");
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

function perAgentRetainStatePath(agentName: string, dbPath?: string): string {
  if (dbPath) return join(dirname(dbPath), "hindsight-retain-state.json");
  return join(homedir(), ".anima", "agents", agentName, "hindsight-retain-state.json");
}

const defaultHindsightLog: HindsightLog = (level, msg, fields) => {
  (level === "info" ? console.info : console.warn)(JSON.stringify({ msg, ...fields }));
};

function maybeWrapHindsightPrimary(
  store: AgentMemoryStore,
  config: RoomConfig,
  dbPath?: string,
  hindsightOptions?: HindsightPrimaryRegistryOptions,
): AgentMemoryStore {
  const memory = config.memory;
  if (memory?.hindsightPrimary !== true || !memory.hindsightBank) return store;
  const agentName = config.identity.name;
  return wrapStoreWithHindsightPrimary(store, {
    agent: agentName,
    bank: memory.hindsightBank,
    timeoutMs: memory.hindsightTimeoutMs,
    statePath: hindsightOptions?.statePath ?? perAgentRetainStatePath(agentName, dbPath),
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
 * Core agents (2B, Bruno) get custom backends wired to their respective
 * memory services. All other agents use AnimaEntityStore as the standard
 * fallback with a shared SQLite database.
 *
 * @returns The AgentMemoryStore instance, or undefined if the agent has no
 *          cross-session memory configured.
 */
export async function createAgentMemoryStore(
  config: RoomConfig,
  _roomDir: string,
  hindsightOptions?: HindsightPrimaryRegistryOptions,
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
    return maybeWrapHindsightPrimary(store, config, dbPath, hindsightOptions);
  }

  // ── Bruno — BrunoEntityAdapter ───────────────────────────────────────────
  if (BRUNO_ENTITY_AGENTS.has(agentName)) {
    const store = new BrunoEntityAdapter({ agentName });
    MemoryHealthRegistry.getInstance().register(agentName, store);
    return maybeWrapHindsightPrimary(store, config, undefined, hindsightOptions);
  }

  // Colony agents with type: shared or crossSessionBootstrap get a per-agent AnimaEntityStore
  const useEntityStore =
    config.memory?.type === "shared" || config.memory?.crossSessionBootstrap;
  if (!useEntityStore) {
    return undefined;
  }

  // ── Standard fallback — AnimaEntityStore with per-agent DB ──────────────
  const dbPath = perAgentMemoryDb(agentName);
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

  return maybeWrapHindsightPrimary(store, config, dbPath, hindsightOptions);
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
): Promise<ContinuityAdapter | undefined> {
  const rawStore = await createAgentMemoryStore(config, roomDir);
  if (!rawStore) return undefined;

  const dbPath = dbPathOverride ?? defaultContinuityDbPath(config.identity.name);
  const leaseStore = new LeaseStore(dbPath);
  const domainRevisions = new DomainRevisions(dbPath);

  return new ContinuityAdapter(rawStore, leaseStore, domainRevisions, dbPath);
}
