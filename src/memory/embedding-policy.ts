/**
 * Embedding egress policy — which memory scopes may leave the machine.
 *
 * Embeddings are computed by a remote provider (Gemini). Sending the content of
 * a memory entry to that provider is a disclosure, so the decision is made here,
 * once, instead of at each call site: content in a locked scope never leaves the
 * machine, and every other scope may be embedded.
 *
 * This is the same locked set cartridges cannot write (`scoped-store.ts`) and
 * that retention never expires (`retention.ts`).
 */

/** Scopes whose content must never be sent to an embedding provider. */
export const NO_EGRESS_SCOPES: readonly string[] = ["identity", "private", "heartwood"];

/**
 * Whether content stored under `scope` may be sent to a remote embedding
 * provider. An unknown or missing scope is allowed: those rows predate scoping
 * and carry no confidentiality marker.
 */
export function mayLeaveMachine(scope: string | null | undefined): boolean {
  return scope === null || scope === undefined || !NO_EGRESS_SCOPES.includes(scope);
}
