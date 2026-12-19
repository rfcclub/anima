import { MEMORY_SCOPES, isMemoryScope } from "./scope";
import type {
  AgentMemoryEntry,
  AgentMemoryStore,
  BootstrapOptions,
  MemoryScope,
  RecallOptions,
  RecentFilterOptions,
} from "./contract";

/** Scopes no cartridge may ever write, regardless of declared policy. */
export const LOCKED_SCOPES: readonly MemoryScope[] = ["identity", "private", "heartwood"];

/** True when `scope` is one of `LOCKED_SCOPES`. */
export function isLockedScope(scope: unknown): scope is MemoryScope {
  return typeof scope === "string" && (LOCKED_SCOPES as readonly string[]).includes(scope);
}

/** Keys a legacy writer may have stamped a scope into the metadata blob with. */
const SCOPE_MARKERS = ["_scope", "scope"] as const;

/** The three places a stored record can carry its scope. */
export interface ScopeCandidate {
  /** The `neurons.scope` column; null on legacy rows. */
  scope?: unknown;
  /** The `neurons.type` column, which older rows used as their scope. */
  type?: unknown;
  /** The metadata blob, where older writers stamped `_scope`. */
  metadata?: unknown;
}

/**
 * The locked scope a stored record belongs to, or `null` when an agent may
 * rewrite it.
 *
 * Reads the same three places `embedding-egress.ts` reads, in the same order of
 * authority: the `scope` column, the legacy `type`, then the metadata marker. The
 * two boundaries must agree — a row the egress guard refuses to send anywhere
 * because `metadata._scope` says `identity` cannot simultaneously be a row the
 * write guard lets an agent overwrite (#986).
 *
 * `metadata` may arrive as the JSON text an import payload carries, so it is
 * parsed before the marker scan.
 */
export function lockedScopeOf(candidate: ScopeCandidate): MemoryScope | null {
  if (isLockedScope(candidate.scope)) return candidate.scope;
  if (isLockedScope(candidate.type)) return candidate.type;
  let metadata = candidate.metadata;
  if (typeof metadata === "string") {
    try {
      metadata = JSON.parse(metadata);
    } catch {
      return null;
    }
  }
  if (metadata && typeof metadata === "object") {
    for (const marker of SCOPE_MARKERS) {
      const value = (metadata as Record<string, unknown>)[marker];
      if (isLockedScope(value)) return value;
    }
  }
  return null;
}

/**
 * Minimal read the write guard needs: one stored record, by id.
 * Both backends that expose `getNeuron` report `scope` with the same
 * `scope || type || "fact"` fallback their read paths use, so a guard cannot
 * read `undefined` and silently never fire (#986).
 */
export interface ScopeReadable {
  getNeuron?(id: string): { scope?: unknown; type?: unknown; metadata?: unknown } | null;
}

/** The locked scope a stored record belongs to, or `null` when agents may write it. */
export function lockedScopeFor(store: ScopeReadable, id: string): MemoryScope | null {
  const record = store.getNeuron?.(id);
  return record ? lockedScopeOf(record) : null;
}

/** Default writable set when a cartridge declares no memory policy. */
export const DEFAULT_WRITE_SCOPES: readonly MemoryScope[] = [
  "scent", "scar", "decision", "episode", "observation", "fact", "project",
];

export interface ScopedStorePolicy {
  /** Absent when no cartridge is active: locked scopes and scope validation still apply. */
  cartridge?: string;
  writeScopes?: MemoryScope[];
}

export interface ScopeViolation {
  cartridge: string;
  scope: MemoryScope;
  timestamp: string;
}

export class MemoryScopeViolationError extends Error {
  constructor(
    public readonly scope: MemoryScope,
    public readonly cartridge?: string,
  ) {
    super(
      cartridge
        ? `memory scope "${scope}" is not writable while cartridge "${cartridge}" is active`
        : `memory scope "${scope}" is locked and cannot be written by an agent`,
    );
    this.name = "MemoryScopeViolationError";
  }
}

/** Thrown when a write carries a scope value that is not one of the contract's scopes. */
export class InvalidMemoryScopeError extends Error {
  constructor(public readonly value: unknown) {
    super(`memory scope "${String(value)}" is not a known scope`);
    this.name = "InvalidMemoryScopeError";
  }
}

/**
 * Decorator enforcing cartridge write policy at the memory layer.
 * Reads pass through untouched; writes are scope-checked, provenance-tagged, and audited.
 */
export class ScopedMemoryStore implements AgentMemoryStore {
  private readonly allowed: Set<MemoryScope>;
  private readonly audit: ScopeViolation[] = [];
  /**
   * Reads pass through untouched. The bounded `recent()` port is only
   * advertised when the wrapped store has it, so a caller's capability check
   * stays accurate instead of silently widening to an unfiltered bootstrap.
   */
  recent?: (options: RecentFilterOptions) => Promise<AgentMemoryEntry[]>;

  constructor(
    private readonly inner: AgentMemoryStore,
    private readonly policy: ScopedStorePolicy,
  ) {
    // Without a cartridge no policy is declared, so every non-locked scope stays writable.
    const declared = policy.writeScopes ?? (policy.cartridge ? DEFAULT_WRITE_SCOPES : MEMORY_SCOPES);
    this.allowed = new Set(declared.filter((s) => !LOCKED_SCOPES.includes(s)));
    if (inner.recent) {
      this.recent = (options) => inner.recent!(options);
    }
  }

  violations(): ScopeViolation[] {
    return [...this.audit];
  }

  async remember(entry: Omit<AgentMemoryEntry, "id" | "createdAt">): Promise<AgentMemoryEntry> {
    // The scope arrives from a tool argument, so validate it instead of trusting the cast.
    if (!isMemoryScope(entry.scope)) throw new InvalidMemoryScopeError(entry.scope);
    if (!this.allowed.has(entry.scope)) {
      this.audit.push({
        cartridge: this.policy.cartridge ?? "none",
        scope: entry.scope,
        timestamp: new Date().toISOString(),
      });
      throw new MemoryScopeViolationError(entry.scope, this.policy.cartridge);
    }
    const cartridge = this.policy.cartridge;
    return this.inner.remember(
      cartridge ? { ...entry, metadata: { ...entry.metadata, cartridge } } : entry,
    );
  }

  recall(query: string, options?: RecallOptions): Promise<AgentMemoryEntry[]> {
    return this.inner.recall(query, options);
  }

  bootstrap(options?: BootstrapOptions): Promise<AgentMemoryEntry[]> {
    return this.inner.bootstrap(options);
  }

  /**
   * Delete by id, refusing a locked scope.
   *
   * A deletion is a write to the record it removes, so the locked set holds
   * here as well as on `remember` (#986). Only the locked set is consulted, not
   * the cartridge's `writeScopes`: that policy answers "what may this agent
   * author", which is a different question from "may this agent destroy a
   * record the owner wrote".
   *
   * A store that cannot report the record's scope (no `getNeuron`, or an id it
   * does not hold) falls through unchanged: "nothing to remove" is the
   * contract's answer for an unknown id and stays that way.
   */
  async forget(id: string): Promise<void> {
    const scope = lockedScopeFor(this.underlying() as ScopeReadable, id);
    if (scope) throw new MemoryScopeViolationError(scope);
    return this.inner.forget(id);
  }

  /**
   * The store this decorator wraps, unwrapped all the way down.
   *
   * `getNeuron` is not on the `AgentMemoryStore` contract, so it lives on the
   * backend. A decorator stacked on another decorator has to reach past itself:
   * asking `this.inner` for `getNeuron` finds nothing, and a guard that finds
   * nothing lets the write through.
   */
  underlying(): AgentMemoryStore {
    return this.inner instanceof ScopedMemoryStore ? this.inner.underlying() : this.inner;
  }
}

/**
 * Guard a store with the write policy of the cartridge that is active, if any.
 *
 * With a cartridge the decorated store keeps the narrow cartridge policy; with
 * none the raw store is returned unchanged, so a session without a cartridge
 * keeps every capability its backend offers (stats, listing, scratchpad, …).
 * The locked scopes and the scope-value check still hold for the tool write
 * path, because the agent-write boundary (`anima_remember`) applies the default
 * policy itself when the store it was handed is not already guarded. `forget` is
 * refused for a locked record here too, when it reaches the store through this
 * decorator. `update`, `import` and `invalidate` are not contract ports, so the
 * decorator cannot see them: those three are guarded in the handlers
 * `handleAnimaMemoryTool` owns (#986).
 */
export function guardMemoryStore(
  store: AgentMemoryStore | undefined,
  active?: { name: string; memory?: { writeScopes: MemoryScope[] } },
): AgentMemoryStore | undefined {
  if (!store || !active) return store;
  return new ScopedMemoryStore(store, {
    cartridge: active.name,
    writeScopes: active.memory?.writeScopes,
  });
}

/**
 * The store agent writes must go through. An already-guarded store keeps its
 * cartridge policy; anything else (a raw `agent.memoryStore`, as the CLI `talk`
 * path supplies) gets the default no-cartridge policy, so a valid-but-locked
 * scope is refused by `anima_remember` too, not only inside `AgentSession`.
 * This covers the store's own mutating ports (`remember`, and `forget` for a
 * locked record). The ports that are not on the contract — `update`, `import`,
 * `invalidate` — cannot be reached through this wrapper and are guarded in the
 * handlers that own them (#986).
 */
export function guardAgentWrites(store: AgentMemoryStore): AgentMemoryStore {
  return store instanceof ScopedMemoryStore ? store : new ScopedMemoryStore(store, {});
}
