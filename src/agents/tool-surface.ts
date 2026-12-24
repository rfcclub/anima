import { createHash } from "node:crypto";
import type { ProviderTool, ProviderToolDefinition } from "../providers/interface";

/**
 * Session tool surface (#1140): the tool schemas the model sees before a call.
 *
 * A provider caches a prefix that includes the tool list, so reordering or
 * reselecting schemas every turn invalidates it. Three modes are comparable on
 * the same trace: `full` (the whole authorized catalog), `per-turn` (reselected
 * each turn) and `sticky` (selected once, then pinned with a stable order).
 *
 * Authority never comes from this module's pin. Grants are read again on every
 * call through the handle; a revoked tool is refused even while it is pinned.
 */

export type ToolLike = ProviderToolDefinition | ProviderTool;
export type ToolSurfaceMode = "full" | "per-turn" | "sticky";

/** Who owns a pin. Distinct scopes never share state. */
export interface ToolSurfaceScope {
  agent: string;
  room: string;
  session: string;
}

export interface ToolSurfaceRequest {
  mode: ToolSurfaceMode;
  /** The current grant set, read fresh on every call. Never fed from tool output. */
  grants: () => readonly ToolLike[];
  /** Trusted task intent: the user's task text, not tool output. */
  intent: string;
  /** A change here is a task switch and drops the pin. */
  taskId?: string;
  /** Discovery and recovery tools that must always be offered when granted. */
  required?: readonly string[];
  /** Most tools picked by intent, beyond the required ones. Default 8. */
  limit?: number;
  /** Drop the pin and reselect. */
  refresh?: boolean;
}

export type ToolAuthorization = "offered" | "expanded" | "denied";

export interface ToolSurfaceHandle {
  /** The model-visible tools for this turn, in a stable order. */
  tools: ToolLike[];
  /** Why the list is what it is: a reused pin or a new selection. */
  outcome: "full" | "selected" | "reused" | "reselected";
  /** Checks one call against the grants as they are now. */
  authorize(name: string): ToolAuthorization;
}

const DEFAULT_LIMIT = 8;
const STOP_WORDS = new Set(["the", "a", "an", "to", "of", "and", "or", "in", "on", "for", "with", "is", "it", "this", "that", "please"]);

function words(text: string): Set<string> {
  return new Set(
    text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP_WORDS.has(w)),
  );
}

/** Same tool, same bytes: the serialized form is what a provider prefix hashes. */
export function serializeTool(tool: ToolLike): string {
  const parameters = "parameters" in tool ? tool.parameters : (tool as ProviderTool).input_schema ?? {};
  return JSON.stringify({ name: tool.name, description: tool.description, parameters });
}

/** Estimated tokens (about four characters each). Always an estimate, never a provider count. */
export function estimateSchemaTokens(tools: readonly ToolLike[]): number {
  return Math.ceil(tools.reduce((sum, tool) => sum + serializeTool(tool).length, 0) / 4);
}

function fingerprint(tools: readonly ToolLike[]): string {
  const hash = createHash("sha256");
  for (const tool of tools) hash.update(serializeTool(tool)).update("\n");
  return hash.digest("hex");
}

function byName(tools: readonly ToolLike[]): ToolLike[] {
  return [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Rank by word overlap between the intent and a tool's name and description. */
function selectByIntent(catalog: readonly ToolLike[], intent: string, required: ReadonlySet<string>, limit: number): ToolLike[] {
  const wanted = words(intent);
  const scored = catalog
    .filter((tool) => !required.has(tool.name))
    .map((tool) => {
      const own = words(`${tool.name.replace(/[_-]/g, " ")} ${tool.description}`);
      let score = 0;
      for (const word of wanted) if (own.has(word)) score++;
      return { tool, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || (a.tool.name < b.tool.name ? -1 : 1))
    .slice(0, limit)
    .map((entry) => entry.tool.name);
  const keep = new Set([...required, ...scored]);
  return catalog.filter((tool) => keep.has(tool.name));
}

interface Pin {
  catalogHash: string;
  taskId: string | undefined;
  requiredKey: string;
  limit: number;
  names: Set<string>;
  tools: ToolLike[];
}

/**
 * No gdp-wired law: a pin caches a derived tool list and owns no budget, lease or
 * permission state. `authorize` refuses a call (the turn runner reports "tool blocked")
 * but only by reading the live grant set again on every call; the pin never decides.
 */
export class ToolSurfaceStore {
  private readonly pins = new Map<string, Pin>();

  private static key(scope: ToolSurfaceScope): string {
    return JSON.stringify([scope.agent, scope.room, scope.session]);
  }

  /** Forget one scope's pin (explicit refresh, session end). */
  release(scope: ToolSurfaceScope): void {
    this.pins.delete(ToolSurfaceStore.key(scope));
  }

  acquire(scope: ToolSurfaceScope, request: ToolSurfaceRequest): ToolSurfaceHandle {
    const key = ToolSurfaceStore.key(scope);
    const catalog = byName(request.grants());
    const grantedNow = (name: string) => request.grants().some((tool) => tool.name === name);
    const required = new Set((request.required ?? []).filter((name) => catalog.some((tool) => tool.name === name)));
    const limit = request.limit ?? DEFAULT_LIMIT;

    if (request.mode === "full") {
      this.pins.delete(key);
      return { tools: catalog, outcome: "full", authorize: (name) => (grantedNow(name) ? "offered" : "denied") };
    }

    const catalogHash = fingerprint(catalog);
    const requiredKey = JSON.stringify([...required].sort());
    const pin = this.pins.get(key);
    const pinValid = request.mode === "sticky" && !request.refresh && pin !== undefined
      && pin.catalogHash === catalogHash && pin.taskId === request.taskId
      && pin.requiredKey === requiredKey && pin.limit === limit && pin.tools.length > 0;

    let current: Pin;
    let outcome: ToolSurfaceHandle["outcome"];
    if (pinValid && pin) {
      current = pin;
      outcome = "reused";
    } else {
      const tools = selectByIntent(catalog, request.intent, required, limit);
      current = { catalogHash, taskId: request.taskId, requiredKey, limit, names: new Set(tools.map((t) => t.name)), tools };
      outcome = pin ? "reselected" : "selected";
      // An empty selection is never pinned: the next turn selects again.
      if (request.mode === "sticky" && tools.length > 0) this.pins.set(key, current);
      else this.pins.delete(key);
    }

    const handle: ToolSurfaceHandle = {
      tools: current.tools,
      outcome,
      authorize: (name) => {
        const granted = request.grants().find((tool) => tool.name === name);
        if (!granted) return "denied";
        if (current.names.has(name)) return "offered";
        // A missing tool expands the surface, but only within the current grants.
        // The pin is rebuilt from the live catalog so a changed schema is not kept.
        const live = byName(request.grants());
        const names = new Set([...current.names, name]);
        current.names = names;
        current.tools = live.filter((tool) => names.has(tool.name));
        current.catalogHash = fingerprint(live);
        handle.tools = current.tools;
        return "expanded";
      },
    };
    return handle;
  }
}

/** One turn's numbers. Fields named `estimated*` are estimates; the rest are reported by the provider or the run. */
export interface ToolSurfaceTurnRecord {
  estimatedSchemaTokens: number;
  /** Cache-read tokens when the provider exposes them; leave unset when it does not. */
  cacheReadTokens?: number;
  cacheMiss?: boolean;
  retries?: number;
  costUsd?: number;
  taskSucceeded?: boolean;
  /** Required tools the run needed but the surface did not offer. */
  missingRequiredTools?: number;
}

export interface ToolSurfaceReport {
  mode: ToolSurfaceMode;
  turns: number;
  estimatedSchemaTokens: number;
  cacheReadTokens: number | null;
  misses: number;
  retries: number;
  costUsd: number | null;
  successes: number;
  missingRequiredTools: number;
}

export function summarizeTurns(mode: ToolSurfaceMode, turns: readonly ToolSurfaceTurnRecord[]): ToolSurfaceReport {
  const exposed = turns.some((t) => t.cacheReadTokens !== undefined);
  const priced = turns.some((t) => t.costUsd !== undefined);
  return {
    mode,
    turns: turns.length,
    estimatedSchemaTokens: turns.reduce((s, t) => s + t.estimatedSchemaTokens, 0),
    cacheReadTokens: exposed ? turns.reduce((s, t) => s + (t.cacheReadTokens ?? 0), 0) : null,
    misses: turns.filter((t) => t.cacheMiss).length,
    retries: turns.reduce((s, t) => s + (t.retries ?? 0), 0),
    costUsd: priced ? turns.reduce((s, t) => s + (t.costUsd ?? 0), 0) : null,
    successes: turns.filter((t) => t.taskSucceeded).length,
    missingRequiredTools: turns.reduce((s, t) => s + (t.missingRequiredTools ?? 0), 0),
  };
}

/** The feature stays disabled when selection costs more than the full catalog or loses a required tool. */
export function shouldKeepDisabled(baseline: ToolSurfaceReport, candidate: ToolSurfaceReport): boolean {
  if (candidate.missingRequiredTools > 0) return true;
  if (candidate.successes < baseline.successes) return true;
  if (baseline.costUsd !== null && candidate.costUsd !== null) return candidate.costUsd > baseline.costUsd;
  return false;
}

/**
 * Replays one trace of turns through a mode and counts, as estimates, how often
 * the serialized tool list changed between turns (each change is a prefix miss).
 */
export function replayTrace(
  mode: ToolSurfaceMode,
  catalog: readonly ToolLike[],
  turns: ReadonlyArray<{ intent: string; taskId?: string }>,
  options: { required?: readonly string[]; limit?: number } = {},
): ToolSurfaceReport {
  const store = new ToolSurfaceStore();
  const scope = { agent: "replay", room: "replay", session: "replay" };
  let previous: string | undefined;
  const records: ToolSurfaceTurnRecord[] = turns.map((turn) => {
    const handle = store.acquire(scope, {
      mode, grants: () => catalog, intent: turn.intent, taskId: turn.taskId,
      required: options.required, limit: options.limit,
    });
    const serialized = handle.tools.map(serializeTool).join("\n");
    const miss = previous !== undefined && previous !== serialized;
    previous = serialized;
    return { estimatedSchemaTokens: estimateSchemaTokens(handle.tools), cacheMiss: miss };
  });
  return summarizeTurns(mode, records);
}
