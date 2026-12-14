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
  /**
   * Persist `entry` at most once for `tag`, atomically.
   *
   * `findByTag` followed by `remember` is a check-then-write: two writers paused at the wrong
   * moment both see "absent" and both persist. Callers that must land an entry exactly once (the
   * cross-session summary) use this instead when the store offers it: the lookup and the insert
   * happen in one transaction, so a writer that lost its lease cannot duplicate the entry — it
   * observes the winner's entry and reports `wrote: false`.
   *
   * `tag` is also added to the entry's tags when the entry is written, so a later `findByTag`
   * finds it. Stores that cannot make the write atomic omit this method; callers fall back to
   * `findByTag` + `remember`, which is best-effort.
   *
   * `refused: true` means the store deliberately declined to persist the content (for instance a
   * garbage filter) and nothing was written: the entry is a no-op stand-in, not the caller's
   * content. A caller that must know its content landed — the cross-session summary — must not
   * treat a refusal as "already present", or it would mark the work done and never retry it
   * (#631 review). `wrote: false` without `refused` still means "a peer already wrote it".
   */
  rememberOnce?(
    tag: string,
    entry: Omit<AgentMemoryEntry, "id" | "createdAt">,
  ): Promise<{ entry: AgentMemoryEntry; wrote: boolean; refused?: boolean }>;
}
