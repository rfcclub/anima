import type { AgentMemoryEntry, AgentMemoryStore, MemoryScope } from "./contract";
import type { HindsightLog } from "./hindsight-adapter";
import { HindsightRetainStateStore, MEMORY_SCOPES, retainMemoryEntry } from "./hindsight-primary";

const PAGE_SIZE = 200;

interface NeuronLike {
  id: string;
  type?: string;
  content: string;
  scope?: string | null;
  tags?: string[] | string | null;
  confidence?: number | null;
  source?: string | null;
  createdAt?: string;
  created_at?: string;
  updatedAt?: string;
  updated_at?: string;
  metadata?: Record<string, unknown> | string | null;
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

function parseTagsField(raw: NeuronLike["tags"]): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch { /* ignore malformed tags JSON */ }
  }
  return [];
}

function parseMetadataField(raw: NeuronLike["metadata"]): Record<string, unknown> | undefined {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* ignore malformed metadata JSON */ }
  }
  return undefined;
}

function isHindsightSyncedRow(raw: NeuronLike, metadata?: Record<string, unknown>): boolean {
  if (typeof raw.type === "string" && raw.type.toLowerCase() === "hindsight-sync") return true;
  if (typeof raw.source === "string" && raw.source.toLowerCase().startsWith("hindsight")) return true;
  if (typeof metadata?.hindsight_id === "string" && metadata.hindsight_id.length > 0) return true;
  return false;
}

function resolveMemoryScope(raw: NeuronLike, metadata?: Record<string, unknown>): MemoryScope | null {
  for (const candidate of [raw.scope, metadata?.scope, raw.type]) {
    if (typeof candidate === "string" && MEMORY_SCOPES.has(candidate as MemoryScope)) {
      return candidate as MemoryScope;
    }
  }
  return null;
}

function normalizeEntry(raw: NeuronLike, fallbackAgent: string): AgentMemoryEntry | null {
  const id = typeof raw.id === "string" ? raw.id : String(raw.id ?? "");
  const content = typeof raw.content === "string" ? raw.content.trim() : "";
  if (!id || !content) return null;
  const metadata = parseMetadataField(raw.metadata);
  if (isHindsightSyncedRow(raw, metadata)) return null;
  const scope = resolveMemoryScope(raw, metadata);
  if (!scope) return null;
  const createdAt = raw.createdAt ?? raw.created_at ?? new Date().toISOString();
  const updatedAt = raw.updatedAt ?? raw.updated_at;
  return {
    id,
    content,
    scope,
    tags: parseTagsField(raw.tags),
    confidence: typeof raw.confidence === "number" && Number.isFinite(raw.confidence) ? raw.confidence : 0.8,
    source: typeof raw.source === "string" && raw.source ? raw.source : fallbackAgent,
    createdAt,
    ...(updatedAt ? { updatedAt } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

/**
 * Collects active memory-bearing entries from an agent's store (`AnimaEntityStore`, `DedicatedEpisodicStore`,
 * or any store exposing `listActiveEntries`), excluding `hindsight-sync`, hindsight-sourced, and non-memory neurons.
 */
export async function collectActiveEntries(
  store: ListableStore,
  agent = "agent",
): Promise<AgentMemoryEntry[]> {
  if (typeof store.listActiveEntries === "function") {
    return (await store.listActiveEntries()).filter(
      (entry) =>
        Boolean(entry.id && entry.content.trim()) &&
        !entry.source.toLowerCase().startsWith("hindsight") &&
        MEMORY_SCOPES.has(entry.scope),
    );
  }

  const out: AgentMemoryEntry[] = [];
  const seen = new Set<string>();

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
