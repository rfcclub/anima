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
 *
 * Scope of this policy: it guards every neuron *write* that would compute an
 * embedding, and the retention sweep that removes embeddings already stored.
 * It does not wrap the remote query/batch helpers themselves: `search()` calls
 * `generateEmbedding(query)` with a caller-supplied query, and
 * `generateEmbeddings(texts)` embeds whatever it is handed. A caller that pipes
 * stored neuron content into those helpers bypasses this file. Route content
 * through `mayLeaveMachine` / `isHeldScope` instead.
 */

/** Scopes whose content must never be sent to an embedding provider. */
export const NO_EGRESS_SCOPES: readonly string[] = ["identity", "private", "heartwood"];

/** Metadata boolean flags meaning "never send this content to an external provider". */
export const CONFIDENTIAL_METADATA_FLAGS = ["confidential", "private", "locked", "no_egress"] as const;

/**
 * Whether content a caller supplies at write time may be sent to a remote
 * embedding provider. An unknown or missing scope is allowed: a caller that
 * declares no scope carries no confidentiality marker.
 *
 * For a row read back from the database use `isHeldScope`, which also resolves
 * every legacy marker the row may carry.
 */
export function mayLeaveMachine(scope: string | null | undefined): boolean {
  return scope === null || scope === undefined || !NO_EGRESS_SCOPES.includes(scope);
}

/** The scope markers a stored neuron row can carry. */
export interface StoredScopeMarkers {
  /** The `scope` column (nullable on rows written before scoping existed). */
  scope: string | null | undefined;
  /** The `type` column, the effective scope of a row written without one. */
  type: string | null | undefined;
  /** The raw `metadata` column: legacy records keep their privacy marker in `metadata.scope`. */
  metadata: string | null | undefined;
}

export interface ResolvedScopeMarkers {
  /** Every scope name the row declares, in column order. */
  markers: string[];
  /** The names that came from `metadata.scope` / `metadata._scope`, in that order. */
  metadataMarkers: string[];
  /** Explicit boolean confidentiality flags set to `true` inside `metadata`. */
  confidentialFlags: string[];
  /** True when `metadata` is present but is not a JSON object, so the row is unclassified. */
  unreadable: boolean;
}

/**
 * Inspect already-parsed scope columns and metadata object with the exact same hold rules as
 * `storedScopeMarkers` (shared by write-time checks, backfill egress checks, and retention).
 */
export function inspectScopeObject(
  scope: string | null | undefined,
  type: string | null | undefined,
  metadata: Record<string, unknown> | null | undefined,
): ResolvedScopeMarkers {
  const markers: string[] = [];
  const metadataMarkers: string[] = [];
  const confidentialFlags: string[] = [];
  if (scope) markers.push(scope);
  if (type) markers.push(type);
  if (!metadata) {
    return { markers, metadataMarkers, confidentialFlags, unreadable: false };
  }

  for (const flag of CONFIDENTIAL_METADATA_FLAGS) {
    if (metadata[flag] === true) confidentialFlags.push(flag);
  }
  for (const key of ["scope", "_scope"] as const) {
    const declared = metadata[key];
    if (declared === undefined || declared === null) continue;
    if (typeof declared !== "string") {
      return { markers, metadataMarkers, confidentialFlags, unreadable: true };
    }
    markers.push(declared);
    metadataMarkers.push(declared);
  }
  return { markers, metadataMarkers, confidentialFlags, unreadable: false };
}

/**
 * Every scope marker a stored row declares. A row can declare one in the
 * `scope` column, in `type` (the legacy form), and in `metadata.scope` or
 * `metadata._scope` (the form `exportAll`/`listAll` understand), plus explicit
 * confidentiality booleans (`confidential`, `private`, `locked`, `no_egress`).
 * All of them are returned: one marker saying "locked" is enough, whichever field holds it.
 */
export function storedScopeMarkers(row: StoredScopeMarkers): ResolvedScopeMarkers {
  if (row.metadata === null || row.metadata === undefined) {
    return inspectScopeObject(row.scope, row.type, null);
  }

  let metadata: unknown;
  try {
    metadata = JSON.parse(row.metadata);
  } catch {
    return { ...inspectScopeObject(row.scope, row.type, null), unreadable: true };
  }
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
    return { ...inspectScopeObject(row.scope, row.type, null), unreadable: true };
  }

  return inspectScopeObject(row.scope, row.type, metadata as Record<string, unknown>);
}

/**
 * Whether a stored row must be held — no embedding, no expiry.
 *
 * Confidentiality is resolved from every marker the row carries, not just one:
 * a legacy row can have a null `scope` column, an ordinary `type`, and
 * `metadata.scope = "private"` (the form `exportAll`/`listAll` understand), and
 * a locked marker or confidentiality flag in any field wins. A row whose metadata
 * cannot be read is held too: an unclassified row is neither disclosed nor deleted.
 */
export function isHeldScope(
  row: StoredScopeMarkers,
  extraHeldScopes: readonly string[] = [],
): boolean {
  const { markers, confidentialFlags, unreadable } = storedScopeMarkers(row);
  if (unreadable || confidentialFlags.length > 0) return true;
  return markers.some(
    (scope) => NO_EGRESS_SCOPES.includes(scope) || extraHeldScopes.includes(scope),
  );
}

/**
 * The one effective scope of a stored row, for every read and export path.
 *
 * Resolution order is `metadata.scope` (then `metadata._scope`), the `scope`
 * column, then `type` — the order `exportAll`/`listAll` and `diagnose` already
 * used — and a locked marker wins wherever it sits, `type` included. A row whose
 * metadata cannot be read is unclassified and returns `fallback` (by default
 * `"unknown"`): it is never silently reported as its `type`.
 */
export function effectiveScope(row: StoredScopeMarkers, fallback = "unknown"): string {
  const { markers, metadataMarkers, unreadable } = storedScopeMarkers(row);
  if (unreadable) return fallback;

  const locked = markers.find((marker) => NO_EGRESS_SCOPES.includes(marker));
  if (locked) return locked;

  return metadataMarkers[0] ?? row.scope ?? row.type ?? fallback;
}
