import type { AgentMemoryEntry, AgentMemoryStore, MemoryScope } from "./contract";
import type { HindsightLog } from "./hindsight-adapter";
import { HindsightRetainStateStore, retainMemoryEntry } from "./hindsight-primary";

const PAGE_SIZE = 200;

interface NeuronLike {
  id: string;
  content: string;
  scope?: string;
  tags?: string[];
  confidence?: number;
  source?: string;
  createdAt?: string;
  created_at?: string;
  updatedAt?: string;
  updated_at?: string;
  metadata?: Record<string, unknown>;
}

interface ListableStore extends Partial<AgentMemoryStore> {
  listActiveEntries?: () => Promise<AgentMemoryEntry[]> | AgentMemoryEntry[];
  listNeurons?: (type?: string, limit?: number, offset?: number) => NeuronLike[];
  listAll?: (scope?: string, limit?: number, offset?: number) => unknown[];
}

export interface BackfillHindsightOptions {
  bank: string;
  agent: string;
  entries?: readonly AgentMemoryEntry[];
  store?: ListableStore;
  stateStore: HindsightRetainStateStore;
  /** Dry-run by default: nothing is retained unless `apply` is true. */
  apply?: boolean;
  configPath?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  log?: HindsightLog;
}

export interface BackfillHindsightReport {
  bank: string;
  agent: string;
  scanned: number;
  alreadyRetained: number;
  pending: number;
  retained: number;
  failed: number;
  applied: boolean;
}

function normalizeEntry(raw: NeuronLike, fallbackAgent: string): AgentMemoryEntry | null {
  const id = typeof raw.id === "string" ? raw.id : String(raw.id ?? "");
  const content = typeof raw.content === "string" ? raw.content.trim() : "";
  if (!id || !content) return null;
  const createdAt = raw.createdAt ?? raw.created_at ?? new Date().toISOString();
  const updatedAt = raw.updatedAt ?? raw.updated_at;
  return {
    id,
    content,
    scope: (raw.scope ?? "fact") as MemoryScope,
    tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
    confidence: typeof raw.confidence === "number" && Number.isFinite(raw.confidence) ? raw.confidence : 0.8,
    source: typeof raw.source === "string" && raw.source ? raw.source : fallbackAgent,
    createdAt,
    ...(updatedAt ? { updatedAt } : {}),
    ...(raw.metadata ? { metadata: raw.metadata } : {}),
  };
}

/**
 * Collects active memories from an agent's store (`AnimaEntityStore`, `DedicatedEpisodicStore`,
 * or any store exposing `listActiveEntries`).
 */
export async function collectActiveEntries(
  store: ListableStore,
  agent = "agent",
): Promise<AgentMemoryEntry[]> {
  if (typeof store.listActiveEntries === "function") {
    return await store.listActiveEntries();
  }

  const out: AgentMemoryEntry[] = [];
  const seen = new Set<string>();

  if (typeof store.listNeurons === "function") {
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const page = store.listNeurons(undefined, PAGE_SIZE, offset);
      for (const item of page) {
        const entry = normalizeEntry(item, agent);
        if (entry && !seen.has(entry.id)) {
          seen.add(entry.id);
          out.push(entry);
        }
      }
      if (page.length < PAGE_SIZE) break;
    }
    return out;
  }

  if (typeof store.listAll === "function") {
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const page = store.listAll(undefined, PAGE_SIZE, offset) as NeuronLike[];
      for (const item of page) {
        const entry = normalizeEntry(item, agent);
        if (entry && !seen.has(entry.id)) {
          seen.add(entry.id);
          out.push(entry);
        }
      }
      if (page.length < PAGE_SIZE) break;
    }
    return out;
  }

  throw new Error("store does not support listing active memories for backfill");
}

/**
 * One-time idempotent backfill of active local memories into an agent's Hindsight bank.
 * Dry-run by default (`apply: false`); with `apply: true`, skips memories already marked retained
 * so a second run retains nothing.
 */
export async function backfillHindsightMemories(
  options: BackfillHindsightOptions,
): Promise<BackfillHindsightReport> {
  if (!options.bank) throw new Error("hindsight backfill requires a non-empty bank");
  const apply = options.apply === true;
  const entries = options.entries
    ? [...options.entries]
    : options.store
      ? await collectActiveEntries(options.store, options.agent)
      : [];

  let alreadyRetained = 0;
  const pendingEntries: AgentMemoryEntry[] = [];
  for (const entry of entries) {
    if (!entry.id || !entry.content.trim()) continue;
    if (options.stateStore.isRetained(entry.id, options.bank)) {
      alreadyRetained++;
    } else {
      pendingEntries.push(entry);
    }
  }

  if (!apply) {
    return {
      bank: options.bank,
      agent: options.agent,
      scanned: entries.length,
      alreadyRetained,
      pending: pendingEntries.length,
      retained: 0,
      failed: 0,
      applied: false,
    };
  }

  let retained = 0;
  let failed = 0;
  for (const entry of pendingEntries) {
    const res = await retainMemoryEntry({
      agent: options.agent,
      bank: options.bank,
      entry,
      configPath: options.configPath,
      timeoutMs: options.timeoutMs,
      fetchFn: options.fetchFn,
      log: options.log,
    });
    if (res.outcome === "ok") {
      options.stateStore.markRetained(entry.id, options.bank);
      retained++;
    } else {
      options.stateStore.recordFailure(entry, options.bank, res.reason ?? res.outcome);
      failed++;
    }
  }

  return {
    bank: options.bank,
    agent: options.agent,
    scanned: entries.length,
    alreadyRetained,
    pending: pendingEntries.length,
    retained,
    failed,
    applied: true,
  };
}
