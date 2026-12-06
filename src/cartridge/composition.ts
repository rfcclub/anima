import type { CartridgesConfig } from "../config/types";
import type { MemoryScope } from "../memory/contract";
import { DEFAULT_WRITE_SCOPES } from "../memory/scoped-store";
import type { CartridgeEntry } from "./registry";
import type { ExecutionPlan } from "./types";

/**
 * Which composition a room's `cartridges` block selects. One decision shared by
 * the session, the projection compiler and `cartridge preview`, so the preview
 * describes the prompt the runtime will actually build.
 */
export type CartridgeCompositionPath = "execution-plan" | "legacy";

/**
 * The block selects the execution-plan path only when it names at least one
 * cartridge through `universal`, `defaults` or `defaultRole`. A room without
 * the block — or with only `selfSelect`, `taskPatterns`, `budgetTokens`, or
 * empty name lists — keeps legacy activation exactly as before.
 */
export function cartridgeCompositionPath(
  cartridges: CartridgesConfig | undefined,
): CartridgeCompositionPath {
  if (!cartridges) return "legacy";
  return cartridges.universal?.length || cartridges.defaults?.length || cartridges.defaultRole
    ? "execution-plan"
    : "legacy";
}

/**
 * Write scopes the session and the projection compiler apply to the write
 * guard for an execution plan: the intersection of the persona, role and task
 * cartridge policies, or the defaults when none of them declares one.
 */
export function planWriteScopes(plan: ExecutionPlan, entries: CartridgeEntry[]): MemoryScope[] {
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const active = [plan.interactionPersona, plan.workingRole, plan.task]
    .filter((block): block is NonNullable<typeof block> => Boolean(block))
    .map((block) => byName.get(block.name)?.memory)
    .filter((policy): policy is NonNullable<typeof policy> => Boolean(policy));
  if (active.length === 0) return [...DEFAULT_WRITE_SCOPES];
  return active[0].writeScopes.filter((scope) =>
    active.slice(1).every((policy) => policy.writeScopes.includes(scope)));
}

/** Write scopes without a plan: the activated cartridge's policy, else the defaults. */
export function activatedWriteScopes(entry: CartridgeEntry | undefined): MemoryScope[] {
  return entry?.memory?.writeScopes ? [...entry.memory.writeScopes] : [...DEFAULT_WRITE_SCOPES];
}
