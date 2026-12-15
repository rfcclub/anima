/** Runtime list of the contract's memory scopes, for validating values that arrive as untrusted input. */
import type { MemoryScope } from "./contract";

export const MEMORY_SCOPES: readonly MemoryScope[] = [
  "episode", "fact", "observation", "scent", "preference", "private",
  "scar", "decision", "project", "heartwood", "growth_ring", "canopy",
  "identity", "narrative", "behavior", "skill", "relationship",
];

/** True when `value` is one of the contract's memory scopes. Narrows the type. */
export function isMemoryScope(value: unknown): value is MemoryScope {
  return typeof value === "string" && (MEMORY_SCOPES as readonly string[]).includes(value);
}
