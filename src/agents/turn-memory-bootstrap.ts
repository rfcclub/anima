import { resolveActivation, resolveExecutionPlan } from "../cartridge/activation";
import { cartridgeCompositionPath, legacyActivationPreferences, planPreferences, planWriteScopes } from "../cartridge/composition";
import type { CartridgeLoader } from "../cartridge/loader";
import type { CartridgeRegistry } from "../cartridge/registry";
import type { PermissionMode } from "../config/types";
import type { MemoryAdapter } from "../memory/adapter";
import type { AgentMemoryStore, MemoryScope } from "../memory/contract";
import type { JsonlEvent } from "../memory/jsonl-store";
import { NullMemoryAdapter } from "../memory/null-adapter";
import { untrustedSection } from "../memory/untrusted";
import { estimateTokens } from "../utils/tokens";
import type { SkillCatalogBuilder } from "../skills/activation";
import type { RunAgentSessionOptions } from "./session";

export interface TurnPreparationHooks {
  log: (level: "info" | "error", message: string, fields?: Record<string, unknown>) => void;
  append: (agent: string, event: Record<string, unknown> & { type: string; sessionId: string }) => void;
}

export type TurnGuardEntry = { name: string; memory?: { writeScopes: MemoryScope[] } };

function recentTasksFromEvents(events: JsonlEvent[]): string[] {
  const tasks: string[] = [];
  for (const event of events) {
    const e = event as unknown as Record<string, unknown>;
    if (e.type === "cartridge_activated" && typeof e.name === "string" && e.kind === "task") {
      tasks.push(e.name);
    }
  }
  return tasks;
}

/** Resolve local cartridge memory policy; the runtime-owned prompt skips local activation. */
export async function bootstrapTurnMemory(
  options: RunAgentSessionOptions,
  input: {
    mode: PermissionMode; sessionId: string; recentEvents: JsonlEvent[]; runtimeEnabled: boolean;
    /** The turn's model, so a stored skill eval can be checked (on-demand gate). */
    model?: string;
    /** The turn's provider; a stored eval is keyed by provider too when known. */
    provider?: string;
    /** Where a served catalog line is recorded; without it nothing goes on-demand. */
    catalog?: SkillCatalogBuilder;
  },
  deps: TurnPreparationHooks & { cartridgeLoader?: CartridgeLoader; cartridgeRegistry?: CartridgeRegistry },
) {
  const { mode, sessionId, recentEvents, runtimeEnabled, model, provider, catalog } = input;
  const { log, append } = deps;
  let activation: Awaited<ReturnType<typeof resolveActivation>> = { base: [], events: [] };
  let executionPlan: Awaited<ReturnType<typeof resolveExecutionPlan>> | null = null;
  let guardEntry: TurnGuardEntry | undefined;

  // Cartridge activation runs in the session only when the identity runtime is
  // off and both cartridge dependencies are configured. With the runtime on,
  // AnimaProjectionCompiler owns composition; without a loader or registry
  // there is nothing to resolve against. Hoisting the dependencies keeps both
  // guards visible at the decision point and narrows them for the calls below.
  const cartridgeLoader = deps.cartridgeLoader;
  const cartridgeRegistry = deps.cartridgeRegistry;
  if (!runtimeEnabled && cartridgeLoader && cartridgeRegistry) {
    try {
      const allEntries = await cartridgeRegistry.list(options.agent.name);
      const cartridgesConfig = options.agent.config.cartridges ?? {};

      if (cartridgeCompositionPath(options.agent.config.cartridges) === "execution-plan") {
        executionPlan = await resolveExecutionPlan(cartridgeRegistry, cartridgeLoader, allEntries, {
          mode,
          message: options.message,
          identity: options.agent.name,
          model,
          provider,
          catalog,
          ...planPreferences(cartridgesConfig),
          cartridgeOverride: options.cartridgeOverride,
          recentTasks: recentTasksFromEvents(recentEvents),
        });
        for (const event of executionPlan.events) {
          append(options.agent.name, { ...event, sessionId } as Record<string, unknown> & { type: string; sessionId: string });
        }
        guardEntry = { name: "execution-plan", memory: { writeScopes: planWriteScopes(executionPlan, allEntries) } };
      } else {
        activation = await resolveActivation(cartridgeRegistry, {
          entries: allEntries,
          loader: cartridgeLoader,
          mode,
          message: options.message,
          model,
          provider,
          catalog,
          cartridgeOverride: options.cartridgeOverride,
          ...legacyActivationPreferences(cartridgesConfig),
        });
        for (const event of activation.events) {
          append(options.agent.name, { ...event, sessionId } as Record<string, unknown> & { type: string; sessionId: string });
        }
        guardEntry = activation.entry;
      }
    } catch (err) {
      log("error", "cartridge load failed", { error: String(err) });
    }
  }

  // Adapter is needed for both cartridge retrieval and flat memory recall.
  const adapter = options.memoryAdapter ?? new NullMemoryAdapter();
  return { activation, executionPlan, guardEntry, adapter };
}

export type TurnMemory = Awaited<ReturnType<typeof bootstrapTurnMemory>>;

/** Cap, in estimated tokens, for the whole rendered flat memory section. */
export const MEMORY_SECTION_TOKEN_LIMIT = 2048;

/**
 * Render the flat memory section (header, fence and entries) within the token
 * cap. Entries keep their order; whole entries are included greedily and one
 * that does not fit is skipped. Returns null when nothing fits.
 */
export function renderBoundedMemorySection(
  entries: readonly string[], limit = MEMORY_SECTION_TOKEN_LIMIT,
): { section: string | null; included: number; skipped: number } {
  const chosen: string[] = [];
  let section: string | null = null;
  for (const entry of entries) {
    const candidate = untrustedSection("[Memory Context]", [...chosen, entry]);
    if (estimateTokens(candidate) > limit) continue;
    chosen.push(entry);
    section = candidate;
  }
  return { section, included: chosen.length, skipped: entries.length - chosen.length };
}

/** Append flat recall, or fall back to bootstrapped memory when no memory section exists. */
export async function appendTurnMemory(
  system: string, options: RunAgentSessionOptions, sessionId: string, adapter: MemoryAdapter,
  memoryStore: AgentMemoryStore | undefined, log: TurnPreparationHooks["log"],
): Promise<string> {
  let recallEntries: string[] = [];
  try {
    const recalled = await adapter.recall(options.message, {
      namespace: options.agent.name,
      topK: options.agent.config.memory?.topK ?? 5,
      mode: options.agent.config.memory?.recallMode,
      recentDays: options.agent.config.memory?.recentDays,
      sessionStore: options.sessionStore,
      sessionId,
    });
    recallEntries = recalled.map((e) => e.content);
  } catch (err) {
    log("error", "memory recall failed — continuing without memory", {
      type: "memory_recall_error",
      agent: options.agent.name,
      sessionId,
      error: String(err),
    });
  }
  if (recallEntries.length > 0) {
    // Recalled text is reference data: it may have been written from untrusted
    // input, so it is fenced instead of replayed as plain system-role lines.
    const { section, included, skipped } = renderBoundedMemorySection(recallEntries);
    log("info", "memory section rendered", { source: "recall", included, skipped });
    if (section) system = `${system}\n\n${section}`;
  }

  const allowedToolsSet = new Set(options.agent.config.policy.allowedTools ?? []);
  const hasAnimaTools = [...allowedToolsSet].some((t) => (t as string).startsWith("anima_"));
  if (hasAnimaTools && memoryStore && !system.includes("[Memory Context]")) {
    try {
      const bootstrapEntries = await memoryStore.bootstrap({
        currentPrompt: options.message,
        maxEntries: 8,
      });
      if (bootstrapEntries.length > 0) {
        const { section, included, skipped } = renderBoundedMemorySection(bootstrapEntries.map((e) => e.content));
        log("info", "memory section rendered", { source: "bootstrap", included, skipped });
        if (section) system = `${system}\n\n${section}`;
      }
    } catch (err) {
      log("error", "before_turn memory bootstrap failed — continuing", { error: String(err) });
    }
  }
  return system;
}
