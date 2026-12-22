/**
 * One synapse as read out of a dump, normalized for every backend (#1003).
 *
 * `anima_export` → `anima_import` is documented as an archival/migration round
 * trip, so the two ends have to agree on what an edge *is* even though the two
 * stores keep their rows in different shapes: the entity store exports raw
 * sqlite rows (`source_id`, metadata as a JSON string) and the dedicated store
 * exports the tool-facing shape (`sourceId`, metadata as an object). Reading
 * both here is what keeps the import on one graph contract instead of one
 * backend's storage columns becoming the wire format.
 */
export interface IncomingSynapse {
  /** Dump-local id. Preserved on insert when free; never part of the key. */
  id?: string;
  sourceId: string;
  targetId: string;
  type: string;
  weight: number;
  /** Canonical JSON text, so equal metadata compares equal regardless of key order. */
  metadata: string;
}

export type SynapseRead = { ok: true; value: IncomingSynapse } | { ok: false; reason: string };

/** The natural key of a directed edge: (source, target, type). */
export function synapseKey(edge: Pick<IncomingSynapse, "sourceId" | "targetId" | "type">): string {
  return `${edge.sourceId}\u0000${edge.targetId}\u0000${edge.type}`;
}

/**
 * JSON with object keys sorted at every level, so `{"a":1,"b":2}` and
 * `{"b":2,"a":1}` do not read as divergent payloads.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const members = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${members.join(",")}}`;
}

/** Canonical metadata text for a stored row or an incoming dump value. */
function readMetadata(value: unknown): { ok: true; value: string } | { ok: false; reason: string } {
  if (value === undefined || value === null) return { ok: true, value: "{}" };
  if (typeof value === "string") {
    if (value.trim() === "") return { ok: true, value: "{}" };
    try {
      return { ok: true, value: canonicalJson(JSON.parse(value)) };
    } catch {
      return { ok: false, reason: "metadata is not valid JSON" };
    }
  }
  if (typeof value === "object") return { ok: true, value: canonicalJson(value) };
  return { ok: false, reason: "metadata is neither a JSON string nor an object" };
}

function readId(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

/** Parse one dump edge, reporting why it cannot be read instead of guessing. */
export function readSynapseRow(raw: unknown): SynapseRead {
  if (!raw || typeof raw !== "object") return { ok: false, reason: "entry is not an object" };
  const row = raw as Record<string, unknown>;

  const sourceId = readId(row.sourceId ?? row.source_id);
  const targetId = readId(row.targetId ?? row.target_id);
  const type = typeof row.type === "string" ? row.type.trim() : "";
  if (!sourceId) return { ok: false, reason: "source endpoint is missing" };
  if (!targetId) return { ok: false, reason: "target endpoint is missing" };
  if (!type) return { ok: false, reason: "relationship type is missing" };

  const rawWeight = row.weight;
  const weight = rawWeight === undefined || rawWeight === null ? 1.0 : Number(rawWeight);
  if (!Number.isFinite(weight)) return { ok: false, reason: "weight is not a number" };

  const metadata = readMetadata(row.metadata);
  if (!metadata.ok) return { ok: false, reason: metadata.reason };

  const id = readId(row.id);
  return { ok: true, value: { id: id || undefined, sourceId, targetId, type, weight, metadata: metadata.value } };
}

/**
 * Canonical text for metadata that is already stored.
 *
 * Both sides of a comparison have to be normalized, not just the incoming one:
 * `addSynapse` writes `JSON.stringify(metadata)` in whatever key order the
 * caller's object happened to have, so a stored edge and a dump carrying the
 * same payload can differ as text. Normalizing only the dump reports that as a
 * conflict. Anything unparseable is compared as its own text.
 */
function canonicalStoredMetadata(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") return "{}";
  try {
    return canonicalJson(JSON.parse(trimmed));
  } catch {
    return trimmed;
  }
}

/** True when two edges over the same natural key carry the same payload. */
export function sameSynapsePayload(
  left: { weight: number; metadata: string },
  right: { weight: number; metadata: string },
): boolean {
  // `weight` round-trips through SQLite REAL, so exact equality is the right
  // test for "unchanged" — a tolerance here would call an edited edge identical.
  return left.weight === right.weight && canonicalStoredMetadata(left.metadata) === right.metadata;
}

/** What one import did to the edge table. Reported beside the neuron counts. */
export interface SynapseImportReport {
  /** Rows written to the target. */
  imported: number;
  /** Rows the target already held, identical, left untouched. */
  skipped: number;
  /** Rows the target already held with a *different* payload: left untouched. */
  conflicts: Array<{ sourceId: string; targetId: string; type: string; reason: string }>;
}

export function emptySynapseReport(): SynapseImportReport {
  return { imported: 0, skipped: 0, conflicts: [] };
}
