import type { AnimaEntityStore } from "./anima-entity-store";

/**
 * Backup and restore that include the locked scopes (identity, private,
 * heartwood). Only a non-agent caller (CLI, operator code) may use these.
 *
 * The agent tool surface (`anima_export`, `anima_import`) never imports this
 * module, and nothing here reads tool arguments, so no tool argument can turn
 * the privileged mode on (#1247).
 */

export interface PrivilegedSnapshot {
  neurons: unknown[];
  synapses: unknown[];
}

/** Dump every record and edge, locked scopes included. */
export function privilegedExport(store: AnimaEntityStore): PrivilegedSnapshot {
  return store.exportAll();
}

/**
 * Restore a dump, locked scopes included, into an empty store. Refuses a store
 * that already holds records or edges, so it cannot overwrite a locked record.
 */
export function privilegedImport(
  store: AnimaEntityStore,
  data: string | PrivilegedSnapshot,
): { imported: number; edges: number } {
  const parsed: PrivilegedSnapshot = typeof data === "string" ? JSON.parse(data) : data;
  const neurons = Array.isArray(parsed.neurons) ? parsed.neurons : [];
  const synapses = Array.isArray(parsed.synapses) ? parsed.synapses : [];
  return store.restoreSnapshotIntoEmpty(neurons, synapses);
}
