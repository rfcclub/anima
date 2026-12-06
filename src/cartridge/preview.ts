import type { CartridgesConfig, PermissionMode } from "../config/types";
import type { MemoryScope } from "../memory/contract";
import { resolveActivation, resolveExecutionPlan } from "./activation";
import { activatedWriteScopes, cartridgeCompositionPath, planWriteScopes } from "./composition";
import { CartridgeLoader, CARTRIDGE_CATEGORIES } from "./loader";
import type { CartridgeEntry, CartridgeRegistry } from "./registry";
import { estimateTokens } from "./registry";
import type { CartridgeBlock, ExecutionPlan } from "./types";

/** One side of the preview: the prompt blocks, their token estimate and the memory write scopes. */
export interface PreviewComposition {
  blocks: CartridgeBlock[];
  estimatedTokens: number;
  writeScopes: MemoryScope[];
}

/** A `cartridges` value that names no cartridge. */
export interface PreviewWarning {
  field: string;
  name: string;
}

export interface CartridgePreview {
  agent: string;
  /** The composition this room's config selects on the legacy surface — the block with today's meaning. */
  ignored: PreviewComposition;
  /** The composition the same turn gets once every block value is honored. */
  honored: PreviewComposition;
  warnings: PreviewWarning[];
}

export interface PreviewCartridgeCompositionOptions {
  agent: string;
  config: { cartridges?: CartridgesConfig };
  registry: Pick<CartridgeRegistry, "list" | "expand" | "budgetCheck">;
  loader: CartridgeLoader;
  mode: PermissionMode;
  message: string;
  recentTasks?: string[];
}

/**
 * Read-only comparison of the two cartridge paths for one agent, message and
 * mode: the composition the agent gets today (block ignored, legacy
 * activation) and the one it gets once the `cartridges` block is honored.
 *
 * The honored side follows the same path decision as the session and the
 * projection compiler (`cartridgeCompositionPath`): a block that names no
 * cartridge keeps legacy activation, so the two sides agree for a room the
 * block does not switch. Reads the registry and expands cartridges in memory;
 * it writes no session event, memory or file.
 */
export async function previewCartridgeComposition(
  options: PreviewCartridgeCompositionOptions,
): Promise<CartridgePreview> {
  const entries = await options.registry.list(options.agent);
  const config = options.config.cartridges;

  return {
    agent: options.agent,
    ignored: await legacyComposition(options, entries, undefined),
    honored: cartridgeCompositionPath(config) === "execution-plan"
      ? await planComposition(options, entries, config ?? {})
      : await legacyComposition(options, entries, config),
    warnings: collectWarnings(config ?? {}, entries),
  };
}

async function planComposition(
  options: PreviewCartridgeCompositionOptions,
  entries: CartridgeEntry[],
  config: CartridgesConfig,
): Promise<PreviewComposition> {
  const plan = await resolveExecutionPlan(
    options.registry as CartridgeRegistry,
    options.loader,
    entries,
    {
      mode: options.mode,
      message: options.message,
      identity: options.agent,
      selfSelect: config.selfSelect,
      defaultRole: config.defaultRole,
      defaults: config.defaults,
      universal: config.universal,
      taskPatterns: config.taskPatterns,
      budgetTokens: config.budgetTokens,
      recentTasks: options.recentTasks,
    },
  );

  return {
    blocks: planBlocks(plan),
    estimatedTokens: plan.budget.estimated,
    writeScopes: planWriteScopes(plan, entries),
  };
}

async function legacyComposition(
  options: PreviewCartridgeCompositionOptions,
  entries: CartridgeEntry[],
  config: CartridgesConfig | undefined,
): Promise<PreviewComposition> {
  // The block ignored means no agent preferences reach legacy activation either.
  const activation = await resolveActivation(options.registry as CartridgeRegistry, {
    entries,
    loader: options.loader,
    mode: options.mode,
    message: options.message,
    agentCartridgeConfig: config
      ? { selfSelect: config.selfSelect, taskPatterns: config.taskPatterns }
      : undefined,
    budgetTokens: config?.budgetTokens,
  });

  const blocks = [...activation.base, ...(activation.active ? [activation.active] : [])];
  return {
    blocks,
    estimatedTokens: blocks.reduce((sum, block) => sum + estimateTokens(block.content), 0),
    writeScopes: activatedWriteScopes(activation.entry),
  };
}

function planBlocks(plan: ExecutionPlan): CartridgeBlock[] {
  const blocks: CartridgeBlock[] = [
    ...plan.universal,
    ...plan.dependencies,
  ];
  if (plan.interactionPersona) blocks.push(plan.interactionPersona);
  if (plan.workingRole) blocks.push(plan.workingRole);
  if (plan.language) blocks.push(plan.language);
  if (plan.framework) blocks.push(plan.framework);
  if (plan.project) blocks.push(plan.project);
  if (plan.task) blocks.push(plan.task);
  return blocks;
}

function collectWarnings(config: CartridgesConfig, entries: CartridgeEntry[]): PreviewWarning[] {
  const names = new Set(entries.map((entry) => entry.name));
  const warnings: PreviewWarning[] = [];

  for (const field of ["universal", "defaults"] as const) {
    for (const name of config[field] ?? []) {
      if (!names.has(name)) warnings.push({ field: `cartridges.${field}`, name });
    }
  }

  if (config.defaultRole && !names.has(config.defaultRole)) {
    warnings.push({ field: "cartridges.defaultRole", name: config.defaultRole });
  }

  if (config.selfSelect) {
    const isCategory = (CARTRIDGE_CATEGORIES as readonly string[]).includes(config.selfSelect);
    if (!isCategory && !names.has(config.selfSelect)) {
      warnings.push({ field: "cartridges.selfSelect", name: config.selfSelect });
    }
  }

  return warnings;
}
