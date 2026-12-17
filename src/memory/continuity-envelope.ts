/**
 * Versioned continuity envelope (anima #1, Phase B).
 *
 * One shape for every captured continuity signal — session turns, tool events,
 * explicit corrections, review feedback, task outcomes and dream reflections —
 * so that canonical storage, Hindsight delivery and consolidation all agree on
 * identity, provenance and epistemic status.
 *
 * Types plus pure functions only: no I/O, no store, no network. Persistence lives
 * in `continuity-ledger.ts`, which imports this module.
 */

import { createHash } from "node:crypto";
import type { MemoryScope } from "./contract";

export const CONTINUITY_ENVELOPE_VERSION = 1;

/**
 * Who may see a record:
 * - `self`: only the identity that owns the record. The default and strictest.
 * - `trusted`: reserved for identities the owner explicitly admitted. No
 *   admission list exists yet, so today it reads exactly like `self`.
 * - `shared`: intentionally published beyond the owning identity. A read whose
 *   allowlist contains `shared` returns `shared` rows of *any* identity.
 *
 * There is no implicit colony-wide value, so `"colony"` and unknown strings are
 * rejected.
 *
 * These tokens deliberately share nothing with `MemoryScope`. A memory scope
 * says what a record *is* (`"private"`, `"heartwood"`, ...); a visibility says
 * who may *read* it. Reusing one string for both invites code to mistake a
 * storage scope for an access permission: a privately scoped record is stored
 * with `visibility: "self"`, and nothing here is named `"private"`.
 */
export const CONTINUITY_VISIBILITIES = ["self", "trusted", "shared"] as const;
export type ContinuityVisibility = (typeof CONTINUITY_VISIBILITIES)[number];

/**
 * How far a visibility reaches, narrowest first. Used where a record derived
 * from others may not be shown to anyone who could not see all of its inputs.
 */
const VISIBILITY_REACH: Record<ContinuityVisibility, number> = { self: 0, trusted: 1, shared: 2 };

/** The narrower of two visibilities, so a derived record never widens its inputs. */
export function narrowestVisibility(
  a: ContinuityVisibility,
  b: ContinuityVisibility,
): ContinuityVisibility {
  return VISIBILITY_REACH[a] <= VISIBILITY_REACH[b] ? a : b;
}

/**
 * What a record is. Observations, claims, reflections and decisions carry
 * different authority: only `verified_outcome` asserts that something was
 * actually observed to work.
 */
export const CONTINUITY_RECORD_KINDS = [
  "observation",
  "claim",
  "correction",
  "reflection",
  "decision",
  "feedback",
  "commitment",
  "verified_outcome",
  /**
   * Ledger bookkeeping, not a captured signal: the audit row a supersession
   * writes. Its own kind exists so it can never be mistaken for evidence.
   */
  "supersession",
] as const;
export type ContinuityRecordKind = (typeof CONTINUITY_RECORD_KINDS)[number];

/** The one bookkeeping kind: audit rows written by `ContinuityLedger.supersede()`. */
export const CONTINUITY_AUDIT_KIND = "supersession" as const;
export type ContinuityAuditKind = typeof CONTINUITY_AUDIT_KIND;

/**
 * Where a record came from, decided by the component that creates it rather
 * than inferred from a source name:
 * - `native`: captured here, so it still has to reach the semantic backend.
 * - `hindsight-import`: imported one-way, so it must never be sent back out.
 */
export const CONTINUITY_ORIGINS = ["native", "hindsight-import"] as const;
export type ContinuityOrigin = (typeof CONTINUITY_ORIGINS)[number];

/**
 * Epistemic status, deliberately separate from record kind:
 * - `asserted`: a participant said it; nobody checked it.
 * - `derived`: produced from other records (dream prose, Hindsight reflect).
 * - `verified`: checked against an independent outcome or source.
 * - `superseded`: was asserted, later replaced by a newer valid decision.
 */
export const CONTINUITY_EPISTEMIC_STATUSES = ["asserted", "derived", "verified", "superseded"] as const;
export type ContinuityEpistemicStatus = (typeof CONTINUITY_EPISTEMIC_STATUSES)[number];

export interface ContinuitySourceRef {
  /** What produced the record, e.g. `session-turn`, `tool-event`, `dream-lucid`. */
  kind: string;
  /** Stable id inside that kind. Required: unattributed events cannot be reconciled. */
  id: string;
  /** Version of the source content; a change bumps it so retries and updates differ. */
  version: string;
}

export interface ContinuityEnvelopeV1 {
  version: typeof CONTINUITY_ENVELOPE_VERSION;
  /** Identity whose continuity this record belongs to. */
  identity: string;
  /** Speaker/actor: `operator`, `agent:<name>`, `subagent:<name>`, `tool:<name>`. */
  actor: string;
  visibility: ContinuityVisibility;
  source: ContinuitySourceRef;
  sessionId?: string;
  runId?: string;
  /** Parent run for subagent output: authority stays with the parent run. */
  parentRunId?: string;
  eventTime: string;
  ingestedAt: string;
  kind: ContinuityRecordKind;
  epistemic: ContinuityEpistemicStatus;
  /**
   * One-way import or native capture. Explicit, because a source kind is a
   * caller-controlled string: `"hindsight-reflect"` can name a native
   * reflection and `"bank-import"` can name a real import, so a prefix test on
   * `source.kind` gets both cases backwards. Defaults to `native`.
   */
  origin: ContinuityOrigin;
  /** Canonical records this one was derived from; empty for primaries. */
  parents: string[];
  scope: MemoryScope;
  content: string;
  /** Stable subject key, e.g. `deploy-window`, for supersession and contradiction checks. */
  subject?: string;
  /** ISO time after which this record no longer belongs in current context. */
  expiresAt?: string;
  /** Stable, retry-safe key derived from identity + kind + source. */
  idempotencyKey: string;
}

export class ContinuityEnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContinuityEnvelopeError";
  }
}

const NON_EMPTY = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function requireIsoTime(value: unknown, field: string): string {
  if (typeof value !== "string" || !ISO_TIME.test(value) || Number.isNaN(Date.parse(value))) {
    throw new ContinuityEnvelopeError(`${field} must be an ISO-8601 timestamp`);
  }
  return value;
}

function requireSourceRef(value: unknown): ContinuitySourceRef {
  const ref = value as Partial<ContinuitySourceRef> | undefined;
  if (!ref || typeof ref !== "object") throw new ContinuityEnvelopeError("source is required");
  if (!NON_EMPTY(ref.kind)) throw new ContinuityEnvelopeError("source.kind is required");
  if (!NON_EMPTY(ref.id)) throw new ContinuityEnvelopeError("source.id is required");
  if (!NON_EMPTY(ref.version)) throw new ContinuityEnvelopeError("source.version is required");
  return { kind: ref.kind, id: ref.id, version: ref.version };
}

function requireOneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new ContinuityEnvelopeError(`${field} must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

/** Stable hash of the fields that identify one source revision of one event. */
export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/**
 * A retry with the same key must not create a second record, and a changed
 * source version must produce a different key so an update is not swallowed as
 * a duplicate. Falls back to no randomness at all: determinism is the point.
 */
export function deriveIdempotencyKey(input: {
  kind: ContinuityRecordKind;
  identity: string;
  source: ContinuitySourceRef;
}): string {
  return `ck:${sha256Hex([input.identity, input.kind, input.source.kind, input.source.id, input.source.version].join("\u0000"))}`;
}

/**
 * Whitespace-insensitive fingerprint of the content. Numbers, dates, negation
 * and case are preserved: two records that differ in any of those are not
 * duplicates, and no stemming or synonym folding happens here.
 */
export function contentFingerprint(content: string): string {
  return sha256Hex(content.replace(/\s+/g, " ").trim());
}

const MEMORY_SCOPES: readonly MemoryScope[] = [
  "episode", "fact", "observation", "scent", "preference", "private", "scar", "decision",
  "project", "heartwood", "growth_ring", "canopy", "identity", "narrative", "behavior",
  "skill", "relationship",
];

// A scope and a visibility answer different questions, so the same token must
// never serve as both. Checked at load time, not just in a test, so a future
// edit that reintroduces an overlap fails loudly instead of quietly granting
// read access to anything whose storage scope happens to be named the same.
for (const visibility of CONTINUITY_VISIBILITIES) {
  if ((MEMORY_SCOPES as readonly string[]).includes(visibility)) {
    throw new ContinuityEnvelopeError(
      `visibility ${visibility} must not reuse a memory scope name`,
    );
  }
}

/**
 * Validates an untrusted envelope. Unknown versions and missing actor/provenance
 * are refused rather than guessed; the caller stores nothing on a throw.
 */
export function parseContinuityEnvelope(raw: unknown): ContinuityEnvelopeV1 {
  const input = raw as Partial<ContinuityEnvelopeV1> | undefined;
  if (!input || typeof input !== "object") throw new ContinuityEnvelopeError("envelope must be an object");
  if (input.version !== CONTINUITY_ENVELOPE_VERSION) {
    throw new ContinuityEnvelopeError(`unsupported envelope version: ${String(input.version)}`);
  }
  if (!NON_EMPTY(input.identity)) throw new ContinuityEnvelopeError("identity is required");
  if (!NON_EMPTY(input.actor)) throw new ContinuityEnvelopeError("actor is required");
  if (!NON_EMPTY(input.content)) throw new ContinuityEnvelopeError("content is required");

  const kind = requireOneOf(input.kind, CONTINUITY_RECORD_KINDS, "kind");
  const source = requireSourceRef(input.source);
  const visibility = requireOneOf(input.visibility, CONTINUITY_VISIBILITIES, "visibility");
  const epistemic = requireOneOf(input.epistemic, CONTINUITY_EPISTEMIC_STATUSES, "epistemic");

  // `verified_outcome` is the only kind that may carry `verified` epistemic
  // status, and it must always be `verified`. Reject inconsistent pairs so a
  // caller cannot manufacture "supported" lessons from arbitrary verified
  // claims or mark an outcome as unverified.
  if (epistemic === "verified") {
    if (kind !== "verified_outcome") {
      throw new ContinuityEnvelopeError("verified epistemic requires kind verified_outcome");
    }
  } else if (kind === "verified_outcome") {
    throw new ContinuityEnvelopeError("verified_outcome kind requires verified epistemic");
  }

  const scope = requireOneOf(input.scope, MEMORY_SCOPES, "scope");
  const origin = requireOneOf(input.origin ?? "native", CONTINUITY_ORIGINS, "origin");

  const parents = input.parents ?? [];
  if (!Array.isArray(parents) || parents.some((p) => !NON_EMPTY(p))) {
    throw new ContinuityEnvelopeError("parents must be an array of non-empty ids");
  }

  const envelope: ContinuityEnvelopeV1 = {
    version: CONTINUITY_ENVELOPE_VERSION,
    identity: input.identity,
    actor: input.actor,
    visibility,
    source,
    eventTime: requireIsoTime(input.eventTime, "eventTime"),
    ingestedAt: requireIsoTime(input.ingestedAt, "ingestedAt"),
    kind,
    epistemic,
    origin,
    parents: [...parents],
    scope,
    content: input.content,
    idempotencyKey: deriveIdempotencyKey({ kind, identity: input.identity, source }),
  };

  if (NON_EMPTY(input.sessionId)) envelope.sessionId = input.sessionId;
  if (NON_EMPTY(input.runId)) envelope.runId = input.runId;
  if (NON_EMPTY(input.parentRunId)) envelope.parentRunId = input.parentRunId;
  if (NON_EMPTY(input.subject)) envelope.subject = input.subject;
  if (input.expiresAt !== undefined) envelope.expiresAt = requireIsoTime(input.expiresAt, "expiresAt");

  // An expiry that is not after the event it expires is a caller bug, not advice.
  if (envelope.expiresAt && Date.parse(envelope.expiresAt) <= Date.parse(envelope.eventTime)) {
    throw new ContinuityEnvelopeError("expiresAt must be after eventTime");
  }

  return envelope;
}

export interface CoalescedContinuityRecord extends ContinuityEnvelopeV1 {
  /** Identity of the canonical event this record coalesced into. */
  recordKey: string;
}

/**
 * Observable content of one record, used to decide whether two records that
 * claim the same identity are really the same event. Exported so a durable
 * ledger can make the same decision across restarts instead of re-deriving it.
 *
 * `origin` is part of the signature: a native capture and a one-way import with
 * otherwise identical content are not the same event, because only one of them
 * may be sent to the backend.
 */
export function recordSignature(record: ContinuityEnvelopeV1): string {
  return JSON.stringify([
    contentFingerprint(record.content),
    record.eventTime,
    record.actor,
    record.visibility,
    record.scope,
    record.epistemic,
    record.origin,
    record.expiresAt ?? null,
    record.parents,
  ]);
}

/** Record key for a second, distinct observation that reuses an idempotency key. */
export function collidedRecordKey(idempotencyKey: string, signature: string): string {
  return `${idempotencyKey}#${sha256Hex(signature).slice(0, 12)}`;
}

/**
 * Deterministic exact-duplicate coalescing. Two records coalesce only when they
 * share the derived key *and* carry identical content, event time, actor,
 * visibility, scope and epistemic status. Similar-looking records with changed
 * dates, numbers, negation or outcomes are always kept as distinct events; a
 * semantic merge is a consolidation candidate, never done here.
 */
export function coalesceExactDuplicates(records: ContinuityEnvelopeV1[]): CoalescedContinuityRecord[] {
  const out: CoalescedContinuityRecord[] = [];
  // Every signature seen for one idempotency key, mapped to the record key it was
  // first assigned. Remembering only the most recent signature would make
  // coalescing depend on adjacency: in the batch [A, B, A] the second A would be
  // compared against B, kept as a new event and given a record key that repeats
  // the first A's. The durable ledger checks *all* signatures for a key, so this
  // helper must agree with it.
  const seen = new Map<string, Map<string, string>>();

  for (const record of records) {
    const signature = recordSignature(record);
    const bySignature = seen.get(record.idempotencyKey);
    if (bySignature?.has(signature)) continue; // exact duplicate of a canonical record
    // Same derived key but different observable content: keep both, and give the
    // later one a distinct record key instead of silently overwriting.
    const recordKey =
      bySignature === undefined
        ? record.idempotencyKey
        : collidedRecordKey(record.idempotencyKey, signature);
    if (bySignature) bySignature.set(signature, recordKey);
    else seen.set(record.idempotencyKey, new Map([[signature, recordKey]]));
    out.push({ ...record, recordKey });
  }

  return out;
}

/** `kind:id` of one source, so repeated versions of one source collapse into one root. */
export function sourceRoot(source: ContinuitySourceRef): string {
  return `${source.kind}:${source.id}`;
}

export interface ContinuityRecordIndex {
  /** Record key (canonical or collided) to the record stored under it. */
  byKey: Map<string, ContinuityEnvelopeV1>;
  /** The first record that claimed each idempotency key: the canonical event. */
  canonicalByKey: Map<string, ContinuityEnvelopeV1>;
  /** The record a parent key refers to: the canonical event, never a collided one. */
  resolve(recordKey: string): ContinuityEnvelopeV1 | undefined;
  /** Whether this record is the canonical claimant of its idempotency key. */
  isCanonical(record: ContinuityEnvelopeV1): boolean;
}

/** Record key of a record: the collided key when it has one, the derived key otherwise. */
function recordKeyOf(record: ContinuityEnvelopeV1): string {
  return (record as Partial<CoalescedContinuityRecord>).recordKey ?? record.idempotencyKey;
}

/**
 * Indexes records by record key and resolves parent keys to the *canonical*
 * record.
 *
 * One idempotency key identifies one event. When two different records claim the
 * same key, the first claimant is canonical and every later claimant is stored
 * under a different record key, so it must never shadow the record a parent
 * refers to. Resolving a parent to "whichever record reused the key last" would
 * let a caller-controlled key silently re-point a derived record at an unrelated
 * source.
 */
export function indexContinuityRecords(records: ContinuityEnvelopeV1[]): ContinuityRecordIndex {
  const byKey = new Map<string, ContinuityEnvelopeV1>();
  const canonicalByKey = new Map<string, ContinuityEnvelopeV1>();
  // A canonical record is stored under its own idempotency key. A record that
  // reused a key someone else already owns is stored under a derived record key,
  // so it can never answer for that key.
  for (const record of records) {
    const key = recordKeyOf(record);
    if (!byKey.has(key)) byKey.set(key, record);
    if (key !== record.idempotencyKey) continue;
    if (!canonicalByKey.has(record.idempotencyKey)) canonicalByKey.set(record.idempotencyKey, record);
  }
  // Raw (uncoalesced) input has no record keys at all, so every record claims its
  // own key. The first claimant is then the canonical one, never the last.
  for (const record of records) {
    if (!canonicalByKey.has(record.idempotencyKey)) canonicalByKey.set(record.idempotencyKey, record);
  }
  return {
    byKey,
    canonicalByKey,
    resolve: (recordKey: string) => canonicalByKey.get(recordKey),
    isCanonical: (record) => canonicalByKey.get(record.idempotencyKey) === record,
  };
}

/**
 * Distinct independent roots behind a set of records.
 *
 * A derived record (dream prose, Hindsight reflect) is not evidence for itself:
 * it contributes only the roots it was derived from, and a record with no
 * parents contributes nothing. Repeating one reflection over one episode many
 * times therefore yields one root at most, never corroboration.
 *
 * Parents are record keys, not roots, so a parent is resolved through the
 * supplied records to *its* roots. Counting a parent key as a root would let a
 * single verified outcome plus a reflection of it look like two independent
 * sources; a parent that resolves to no supplied record is not evidence at all.
 *
 * Two records that reused one idempotency key are one event with a caller bug,
 * not two sources: only the canonical claimant contributes at the top level, so a
 * duplicated key can never manufacture corroboration. Ledger bookkeeping
 * (`kind: "supersession"`) is not a captured signal either: an audit row never
 * adds a root and never counts as verified evidence.
 */
export function independentEvidence(records: ContinuityEnvelopeV1[]): string[] {
  const index = indexContinuityRecords(records);

  const roots = new Set<string>();
  const visited = new Set<ContinuityEnvelopeV1>();
  const visit = (record: ContinuityEnvelopeV1 | undefined): void => {
    if (!record) return; // a parent that resolves to no supplied record is not evidence
    if (visited.has(record)) return; // cycles cannot inflate or hang
    visited.add(record);
    // Bookkeeping is not a captured signal: an audit row contributes no root.
    if (record.kind === CONTINUITY_AUDIT_KIND) return;
    if (record.epistemic !== "derived") {
      roots.add(sourceRoot(record.source));
      return;
    }
    for (const parent of record.parents) {
      visit(index.resolve(parent));
    }
  };

  for (const record of records) {
    if (!index.isCanonical(record)) continue;
    visit(record);
  }
  return [...roots].sort();
}

export interface LessonAssessment {
  status: "provisional" | "supported";
  independentSources: number;
  /**
   * Learned guidance always needs a bounded validation path before it may act as
   * procedural advice: support is not promotion, and promotion never grants
   * tool permissions.
   */
  requiresValidation: boolean;
}

/**
 * Whether a candidate lesson is corroborated enough to be called supported.
 * Support needs independent roots *and* at least one verified outcome; asserted
 * claims and derived reflections alone stay provisional no matter how many
 * versions were generated.
 */
export function assessLesson(records: ContinuityEnvelopeV1[]): LessonAssessment {
  const independentSources = independentEvidence(records).length;
  // Bookkeeping is never evidence: a supersession audit row must not turn an
  // unverified claim into a supported lesson just because the ledger re-pointed
  // a record.
  const verified = records.some(
    (record) =>
      record.epistemic === "verified" &&
      record.kind === "verified_outcome",
  );
  return {
    status: verified && independentSources >= 2 ? "supported" : "provisional",
    independentSources,
    requiresValidation: true,
  };
}
