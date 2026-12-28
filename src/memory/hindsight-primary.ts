import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { MemoryAdapter, MemoryEntry } from "./adapter";
import type { AgentMemoryEntry, AgentMemoryStore, MemoryScope, RecallOptions } from "./contract";
import { HindsightRecallAdapter, type HindsightLog } from "./hindsight-adapter";

export const MEMORY_SCOPES: ReadonlySet<MemoryScope> = new Set<MemoryScope>([
  "episode",
  "fact",
  "observation",
  "scent",
  "preference",
  "private",
  "scar",
  "decision",
  "project",
  "heartwood",
  "growth_ring",
  "canopy",
  "identity",
  "narrative",
  "behavior",
  "skill",
  "relationship",
]);

const DEFAULT_CONFIG_PATH = join(homedir(), ".hindsight", "coding-agent.json");
const DEFAULT_RETAIN_TIMEOUT_MS = 6_000;
const CONCLUSION_MODE = "conclusion";
const FAILURE_STATUSES = new Set(["error", "failed", "failure", "rejected"]);
const QUEUED_STATUSES = new Set(["queued", "pending", "accepted", "processing", "running", "in_progress"]);

interface HindsightHttpConfig {
  apiUrl: string;
  apiToken: string;
}

interface RetainResponse {
  success?: boolean;
  status?: string;
  operation_id?: string;
  operationId?: string;
  items_count?: number;
  async?: boolean;
}

export interface RetainMemoryOptions {
  agent: string;
  bank: string;
  entry: AgentMemoryEntry;
  configPath?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  log?: HindsightLog;
}

export interface RetainMemoryResult {
  outcome: "ok" | "queued" | "error";
  reason?: string;
}

export interface FailedRetainRecord {
  id: string;
  bank: string;
  reason: string;
  attempts: number;
  failedAt: string;
  entry?: AgentMemoryEntry;
}

interface PersistedRetainState {
  retained: Record<string, { bank: string; retainedAt: string }>;
  failures: Record<string, FailedRetainRecord>;
}

export interface RetryFailedRetainsResult {
  attempted: number;
  succeeded: number;
  remaining: number;
}

export interface HindsightPrimaryStoreOptions {
  agent: string;
  bank: string;
  timeoutMs?: number;
  configPath?: string;
  statePath?: string;
  stateStore?: HindsightRetainStateStore;
  recallAdapter?: MemoryAdapter;
  fetchFn?: typeof fetch;
  log?: HindsightLog;
}

export interface HindsightPrimaryStoreExtras {
  readonly hindsightStateStore: HindsightRetainStateStore;
  retryFailedRetains(): Promise<RetryFailedRetainsResult>;
}

/** Deterministic Hindsight document_id derived from the memory's own id for idempotent retain. */
export function memoryDocumentId(id: string): string {
  return `memory:${id}`;
}

/**
 * Merges primary rows before secondary rows up to `topK`, removing duplicates by normalized content.
 */
export function mergePrimaryFirst<T extends { content: string }>(
  primary: readonly T[],
  secondary: readonly T[],
  topK: number,
): { merged: T[]; keptPrimary: number; keptSecondary: number } {
  const limit = Number.isFinite(topK) && topK > 0 ? Math.floor(topK) : 5;
  const seen = new Set<string>();
  const merged: T[] = [];
  let keptPrimary = 0;
  let keptSecondary = 0;

  for (const row of primary) {
    if (merged.length >= limit) break;
    const key = row.content.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(row);
    keptPrimary++;
  }
  for (const row of secondary) {
    if (merged.length >= limit) break;
    const key = row.content.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(row);
    keptSecondary++;
  }
  return { merged, keptPrimary, keptSecondary };
}

function stateKey(bank: string, id: string): string {
  return `${bank}\0${id}`;
}

/**
 * Tracks retained memory IDs (for idempotent backfill) and failed retains (for inspection and retry).
 * Persists atomically to JSON when `statePath` is provided; otherwise keeps state in memory.
 */
export class HindsightRetainStateStore {
  private state: PersistedRetainState;
  private saveSeq = 0;
  private readonly dirtyRetained = new Map<string, { bank: string; retainedAt: string }>();
  private readonly dirtyFailures = new Map<string, FailedRetainRecord>();
  private readonly clearedFailures = new Set<string>();

  constructor(private readonly statePath?: string) {
    this.state = this.load();
  }

  isRetained(id: string, bank: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.state.retained, stateKey(bank, id));
  }

  markRetained(id: string, bank: string): void {
    const key = stateKey(bank, id);
    const entry = { bank, retainedAt: new Date().toISOString() };
    this.state.retained[key] = entry;
    delete this.state.failures[key];
    this.dirtyRetained.set(key, entry);
    this.dirtyFailures.delete(key);
    this.clearedFailures.add(key);
    this.save();
  }

  recordFailure(entry: AgentMemoryEntry, bank: string, reason: string): FailedRetainRecord {
    const key = stateKey(bank, entry.id);
    const prev = this.state.failures[key];
    const record: FailedRetainRecord = {
      id: entry.id,
      bank,
      reason,
      attempts: (prev?.attempts ?? 0) + 1,
      failedAt: new Date().toISOString(),
      entry,
    };
    this.state.failures[key] = record;
    this.dirtyFailures.set(key, record);
    this.clearedFailures.delete(key);
    this.save();
    return record;
  }

  listFailures(bank?: string): FailedRetainRecord[] {
    return Object.values(this.state.failures).filter((r) => !bank || r.bank === bank);
  }

  clearFailure(id: string, bank: string): void {
    const key = stateKey(bank, id);
    delete this.state.failures[key];
    this.dirtyFailures.delete(key);
    this.clearedFailures.add(key);
    this.save();
  }

  private load(): PersistedRetainState {
    if (!this.statePath) return { retained: {}, failures: {} };
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, "utf-8")) as Partial<PersistedRetainState>;
      return {
        retained: parsed.retained && typeof parsed.retained === "object" ? { ...parsed.retained } : {},
        failures: parsed.failures && typeof parsed.failures === "object" ? { ...parsed.failures } : {},
      };
    } catch {
      return { retained: {}, failures: {} };
    }
  }

  private save(): void {
    if (!this.statePath) return;
    try {
      const disk = this.load();
      const mergedRetained: Record<string, { bank: string; retainedAt: string }> = {
        ...disk.retained,
        ...Object.fromEntries(this.dirtyRetained),
      };
      const mergedFailures: Record<string, FailedRetainRecord> = { ...disk.failures };
      for (const key of this.clearedFailures) delete mergedFailures[key];
      for (const key of Object.keys(mergedRetained)) delete mergedFailures[key];
      for (const [key, record] of this.dirtyFailures) {
        if (!Object.prototype.hasOwnProperty.call(mergedRetained, key)) {
          mergedFailures[key] = record;
        }
      }
      this.state = { retained: mergedRetained, failures: mergedFailures };
      mkdirSync(dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.${process.pid}.${Date.now()}.${++this.saveSeq}.${Math.random().toString(36).slice(2, 10)}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf-8");
      renameSync(tmp, this.statePath);
      this.dirtyRetained.clear();
      this.dirtyFailures.clear();
      this.clearedFailures.clear();
    } catch {
      // Persistence failure must never break a memory write or turn.
    }
  }
}

function readHindsightConfig(path: string): HindsightHttpConfig | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<HindsightHttpConfig>;
    if (typeof parsed.apiUrl === "string" && typeof parsed.apiToken === "string" && parsed.apiUrl && parsed.apiToken) {
      return { apiUrl: parsed.apiUrl, apiToken: parsed.apiToken };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Retains one memory entry idempotently into `bank` keyed by `document_id: memory:<id>`.
 * Never throws; logs metadata only (no memory content, query text, or token).
 */
export async function retainMemoryEntry(options: RetainMemoryOptions): Promise<RetainMemoryResult> {
  const started = Date.now();
  const done = (outcome: RetainMemoryResult["outcome"], reason?: string): RetainMemoryResult => {
    const level = outcome === "ok" ? "info" : "warn";
    (options.log ?? (() => {}))(level, "hindsight retain memory", {
      agent: options.agent,
      bank: options.bank,
      memoryId: options.entry.id,
      latencyMs: Date.now() - started,
      outcome,
      ...(reason ? { reason } : {}),
    });
    return { outcome, ...(reason ? { reason } : {}) };
  };

  if (!options.bank) return done("error", "no-bank");
  const content = options.entry.content.trim();
  if (!content) return done("error", "empty-content");

  const config = readHindsightConfig(options.configPath ?? DEFAULT_CONFIG_PATH);
  if (!config) return done("error", "config-unavailable");

  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_RETAIN_TIMEOUT_MS;
  const url = `${config.apiUrl.replace(/\/+$/, "")}/v1/default/banks/${encodeURIComponent(options.bank)}/memories`;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timer = undefined;
      controller.abort();
      reject(new DOMException("retain deadline exceeded", "AbortError"));
    }, timeoutMs);
  });

  try {
    const res = await Promise.race([
      (options.fetchFn ?? fetch)(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.apiToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          items: [
            {
              content,
              context: `agent memory:${options.entry.scope}`,
              document_id: memoryDocumentId(options.entry.id),
              timestamp: options.entry.createdAt,
              ...(options.entry.tags.length > 0 ? { tags: options.entry.tags } : {}),
              metadata: {
                ...(options.entry.metadata ?? {}),
                memory_id: options.entry.id,
                scope: options.entry.scope,
                agent: options.agent,
                source: options.entry.source,
              },
            },
          ],
          mode: CONCLUSION_MODE,
          async: false,
        }),
        signal: controller.signal,
      }),
      deadline,
    ]);
    if (!res.ok) return done("error", `status-${res.status}`);

    let body: RetainResponse | null = null;
    try {
      const text = (await Promise.race([res.text(), deadline])) as string;
      const parsed: unknown = text.trim() ? JSON.parse(text) : null;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as RetainResponse;
    } catch {
      // Unreadable body is treated as unconfirmed below.
    }

    const status = typeof body?.status === "string" ? body.status.toLowerCase() : "";
    if (FAILURE_STATUSES.has(status)) return done("error", `status-${status}`);
    if (body?.success === false) return done("error", "success-false");
    const operationId = body?.operation_id ?? body?.operationId;
    if (res.status === 202 || operationId || QUEUED_STATUSES.has(status) || body?.async === true) {
      return done("queued", "not-confirmed");
    }
    const stored = typeof body?.items_count === "number" ? body.items_count : Number.NaN;
    if (!Number.isFinite(stored)) return done("error", body ? "no-item-count" : "unreadable-body");
    return stored >= 1 ? done("ok") : done("error", "no-items");
  } catch (error) {
    const aborted = controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
    return done("error", aborted ? "timeout" : error instanceof Error ? error.name : "unknown");
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }
}

function resolveScopeFromEntry(entry: MemoryEntry): MemoryScope {
  const meta = entry.metadata;
  if (typeof meta?.scope === "string" && MEMORY_SCOPES.has(meta.scope as MemoryScope)) {
    return meta.scope as MemoryScope;
  }
  if (typeof meta?.context === "string" && meta.context.startsWith("agent memory:")) {
    const candidate = meta.context.slice("agent memory:".length).trim();
    if (MEMORY_SCOPES.has(candidate as MemoryScope)) return candidate as MemoryScope;
  }
  if (typeof meta?.type === "string" && MEMORY_SCOPES.has(meta.type as MemoryScope)) {
    return meta.type as MemoryScope;
  }
  if (MEMORY_SCOPES.has(entry.type as MemoryScope)) {
    return entry.type as MemoryScope;
  }
  return "fact";
}

function toAgentMemoryEntry(entry: MemoryEntry, index: number): AgentMemoryEntry {
  const tags = Array.isArray(entry.metadata?.tags) ? entry.metadata.tags.map(String) : [];
  return {
    id: entry.id ?? `hindsight-${index}`,
    content: entry.content,
    scope: resolveScopeFromEntry(entry),
    tags,
    confidence: 1,
    source: "hindsight",
    createdAt: entry.timestamp,
    ...(entry.metadata ? { metadata: entry.metadata } : {}),
  };
}

/**
 * Wraps an AgentMemoryStore so opted-in agents recall from Hindsight first (filling remaining
 * topK slots from the local store) and retain new writes idempotently without ever failing local writes.
 * Preserves store-specific methods (such as AnimaEntityStore.updateNeuron/getNeuron) via a Proxy.
 */
export function wrapStoreWithHindsightPrimary<T extends AgentMemoryStore>(
  inner: T,
  options: HindsightPrimaryStoreOptions,
): T & HindsightPrimaryStoreExtras {
  const log = options.log ?? (() => {});
  const stateStore = options.stateStore ?? new HindsightRetainStateStore(options.statePath);
  const recallAdapter: MemoryAdapter =
    options.recallAdapter ??
    new HindsightRecallAdapter({
      bank: options.bank,
      namespace: options.agent,
      timeoutMs: options.timeoutMs,
      configPath: options.configPath,
      fetchFn: options.fetchFn,
      log,
    });

  const recall = async (query: string, recallOpts?: RecallOptions): Promise<AgentMemoryEntry[]> => {
    const topK = recallOpts?.topK ?? 5;
    const requestedScopes = recallOpts?.scopes && recallOpts.scopes.length > 0 ? new Set(recallOpts.scopes) : undefined;
    const fetchTopK = requestedScopes ? Math.max(topK * 2, 10) : topK;
    const hindsightLeg = recallAdapter
      .recall(query, { topK: fetchTopK })
      .then((rows) => {
        let mapped = rows.map(toAgentMemoryEntry);
        if (requestedScopes) mapped = mapped.filter((r) => requestedScopes.has(r.scope));
        if (recallOpts?.minConfidence !== undefined && Number.isFinite(recallOpts.minConfidence)) {
          mapped = mapped.filter((r) => r.confidence >= recallOpts.minConfidence!);
        }
        return mapped;
      })
      .catch(() => [] as AgentMemoryEntry[]);
    const localRows = await inner.recall(query, recallOpts);
    const hindsightRows = await hindsightLeg;
    const { merged, keptPrimary, keptSecondary } = mergePrimaryFirst(hindsightRows, localRows, topK);
    log("info", "hindsight_primary_store_recall", {
      agent: options.agent,
      bank: options.bank,
      hindsightRows: hindsightRows.length,
      localRows: localRows.length,
      keptPrimary,
      keptSecondary,
    });
    return merged;
  };

  const retainSaved = async (saved: AgentMemoryEntry): Promise<void> => {
    const res = await retainMemoryEntry({
      agent: options.agent,
      bank: options.bank,
      entry: saved,
      configPath: options.configPath,
      timeoutMs: options.timeoutMs,
      fetchFn: options.fetchFn,
      log,
    });
    if (res.outcome === "ok") {
      stateStore.markRetained(saved.id, options.bank);
    } else {
      stateStore.recordFailure(saved, options.bank, res.reason ?? res.outcome);
    }
  };

  const remember = async (entry: Omit<AgentMemoryEntry, "id" | "createdAt">): Promise<AgentMemoryEntry> => {
    const saved = await inner.remember(entry);
    await retainSaved(saved);
    return saved;
  };

  type RememberOnceResult = { entry: AgentMemoryEntry; wrote: boolean; refused?: boolean };
  const rememberOnce = inner.rememberOnce
    ? async (
        tag: string,
        entry: Omit<AgentMemoryEntry, "id" | "createdAt">,
      ): Promise<RememberOnceResult> => {
        const result: RememberOnceResult = await inner.rememberOnce!(tag, entry);
        // A refused write persisted nothing: no retain request.
        if (result.refused) return result;
        // Replay of a confirmed retain sends nothing; otherwise retry with the same document ID.
        if (!stateStore.isRetained(result.entry.id, options.bank)) await retainSaved(result.entry);
        return result;
      }
    : undefined;

  const retryFailedRetains = async (): Promise<RetryFailedRetainsResult> => {
    const failures = stateStore.listFailures(options.bank);
    let succeeded = 0;
    for (const record of failures) {
      if (!record.entry) continue;
      const res = await retainMemoryEntry({
        agent: options.agent,
        bank: options.bank,
        entry: record.entry,
        configPath: options.configPath,
        timeoutMs: options.timeoutMs,
        fetchFn: options.fetchFn,
        log,
      });
      if (res.outcome === "ok") {
        stateStore.markRetained(record.id, options.bank);
        succeeded++;
      } else {
        stateStore.recordFailure(record.entry, options.bank, res.reason ?? res.outcome);
      }
    }
    return {
      attempted: failures.length,
      succeeded,
      remaining: stateStore.listFailures(options.bank).length,
    };
  };

  return new Proxy(inner as T & HindsightPrimaryStoreExtras, {
    get(target, prop, receiver) {
      if (prop === "recall") return recall;
      if (prop === "remember") return remember;
      if (prop === "rememberOnce") return rememberOnce;
      if (prop === "retryFailedRetains") return retryFailedRetains;
      if (prop === "hindsightStateStore") return stateStore;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
