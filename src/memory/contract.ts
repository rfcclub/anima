/**
 * Agent Memory Contract — shared memory interfaces for all ANIMA agents.
 *
 * This file contains only TypeScript types and interfaces. Zero runtime imports.
 * Agents implement these interfaces with their chosen backends.
 */

/**
 * Union of all memory scopes across the colony.
 * Each agent uses a subset relevant to its role.
 */
export type MemoryScope =
  | "episode"
  | "fact"
  | "observation"
  | "scent"
  | "preference"
  | "private"
  | "scar"
  | "decision"
  | "project"
  | "heartwood"
  | "growth_ring"
  | "canopy"
  | "identity"
  | "narrative"
  | "behavior"
  | "skill"
  | "relationship";

/**
 * A single memory entry stored and retrieved by AgentMemoryStore.
 */
export interface AgentMemoryEntry {
  id: string;
  content: string;
  scope: MemoryScope;
  tags: string[];
  confidence: number;
  source: string;
  createdAt: string;
  updatedAt?: string;
  metadata?: Record<string, unknown>;
  /** IDs of parent entries this memory was derived from (provenance tracking). */
  parentIds?: string[];
  /** Constraints or conditions under which this memory is valid (e.g., "only_in_private_mode", "before_2026-07"). */
  constraints?: string[];
}

export interface RecallOptions {
  scopes?: MemoryScope[];
  tags?: string[];
  minConfidence?: number;
  topK?: number;
  offset?: number;
}

export interface BootstrapOptions {
  currentPrompt?: string;
  maxEntries?: number;
}

/**
 * A bounded read of recent records.
 *
 * `bootstrap()` is a startup heuristic: it returns a small sample across the
 * whole store, so filtering that sample afterwards can miss the newest records
 * of a kind that is rare in the store. Callers that need "the N most recent
 * records whose scope is X" pass the filter here so the store applies it
 * before limiting.
 */
export interface RecentFilterOptions {
  /** Record scopes to include; every scope when omitted. */
  scopes?: MemoryScope[];
  /** Only records created at or after this instant (ISO 8601). */
  since?: string;
  /** Maximum number of records to return. */
  limit: number;
}

/**
 * Hook points for agents to inject custom behavior into the boot sequence.
 * All methods are optional — agents implement what they need.
 */
export interface AgentBootHooks {
  beforeSoulRead?: () => Promise<void>;
  afterSoulRead?: () => Promise<void>;
  afterMemoryIndexRead?: () => Promise<void>;
  afterRecentRead?: () => Promise<void>;
  afterBootstrap?: (entries: AgentMemoryEntry[]) => Promise<AgentMemoryEntry[]>;
}

/**
 * The memory store contract every agent implements.
 *
 * - remember(): persist a new entry
 * - recall(): query for relevant entries
 * - bootstrap(): load startup context for a new session
 */
export interface AgentMemoryStore {
  remember(entry: Omit<AgentMemoryEntry, "id" | "createdAt">): Promise<AgentMemoryEntry>;
  recall(query: string, options?: RecallOptions): Promise<AgentMemoryEntry[]>;
  bootstrap(options?: BootstrapOptions): Promise<AgentMemoryEntry[]>;
  /**
   * Bounded read of the most recent records matching a filter, newest first.
   *
   * Unlike `bootstrap()`, the filter is applied before the limit, so a caller
   * asking for "the 5 newest decisions" gets them even when the store is full
   * of newer observation records. Results are newest first. Optional: a caller
   * whose store omits it must fall back to `bootstrap()` and say that its own
   * selection may be incomplete.
   */
  recent?(options: RecentFilterOptions): Promise<AgentMemoryEntry[]>;
  /** Remove an entry by id. Returns silently if id does not exist. */
  forget(id: string): Promise<void>;
  /**
   * Find an entry carrying an exact tag (e.g. an idempotency key). Used to make
   * remember() idempotent: a caller checks this before writing so a retried
   * write with the same key returns the original entry instead of duplicating
   * it. Stores that cannot support an exact lookup omit this method; callers
   * treat its absence as "cannot dedupe" and always write.
   */
  findByTag?(tag: string): Promise<AgentMemoryEntry | undefined>;
}
