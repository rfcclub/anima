/**
 * Attributed claims — the shared provenance layer for substrate writes.
 *
 * This module owns the *claim record* that #619 pins: path, file format, id
 * scheme, and the closed vocabularies for claim kind, status and uncertainty.
 * It also owns disagreement detection, resolution records, the projection
 * contract (a projection may shorten evidence but never raise authority), the
 * attribution flags that feed #584's detection backstop, and the migration
 * freeze manifest.
 *
 * Residual, stated deliberately: attribution is a claim, not authentication.
 * `author` is a string the writer types into a plain file; until #584's write
 * boundary separates actors, it is evidence of who says they wrote a record,
 * not proof. Nothing here refuses a write — that is #584's write gate.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  linkSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";

// ─── Pinned locations and vocabularies ────────────────────────────

/** Append-only claim log, relative to the substrate root. */
export const CLAIMS_FILE = "_claims/claims.jsonl";
/** Append-only log of resolution acts (the separate, recorded act). */
export const RESOLUTIONS_FILE = "_claims/resolutions.jsonl";
/** Freeze hash manifest written before any attribution, relative to the root. */
export const MANIFEST_FILE = "_claims/manifest.json";
/** Cross-process lock serialising append transactions on the claim logs. */
const APPEND_LOCK_FILE = "_claims/.append.lock";

/**
 * Closed set of claim kinds. `observation` and `commitment` are the two levels
 * this change defines; a claim's kind never rises as a side effect of
 * ingestion, reflection or compilation.
 */
export const CLAIM_KINDS = ["observation", "commitment"] as const;

/** Closed set of claim statuses. */
export const CLAIM_STATUSES = ["open", "contested", "resolved", "retracted"] as const;

/** Closed, ordered uncertainty scale (least to most confident). */
export const UNCERTAINTY_LEVELS = ["speculative", "possible", "likely", "certain"] as const;

export type ClaimKind = (typeof CLAIM_KINDS)[number];
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];
export type UncertaintyLevel = (typeof UNCERTAINTY_LEVELS)[number];

/** Authority ordering: only governance may raise a claim's kind. */
const AUTHORITY_RANK: Record<ClaimKind, number> = {
  observation: 0,
  commitment: 1,
};

// ─── Records ──────────────────────────────────────────────────────

/** What a writer supplies. `status` defaults to `open`. */
export interface ClaimInput {
  kind: ClaimKind;
  topic: string;
  statement: string;
  author: string;
  /**
   * The instance whose self-model the claim is about. Defaults to `author`:
   * a claim is about the writer unless it says otherwise.
   */
  subject?: string;
  evidence: string[];
  uncertainty: UncertaintyLevel;
  status?: ClaimStatus;
}

/** A claim input after validation: `subject` and `status` are resolved. */
export interface ValidatedClaimInput extends ClaimInput {
  subject: string;
  status: ClaimStatus;
}

/** What is stored in the claim log, one JSON object per line. */
export interface ClaimRecord {
  id: string;
  version: number;
  kind: ClaimKind;
  topic: string;
  statement: string;
  author: string;
  /** The instance whose self-model the claim is about (defaults to `author`). */
  subject: string;
  evidence: string[];
  uncertainty: UncertaintyLevel;
  status: ClaimStatus;
  /** Id of the previous claim by the same author on the same topic, if any. */
  supersedes?: string;
  recordedAt: string;
}

export interface ResolutionInput {
  resolves: string[];
  by: string;
  note: string;
}

export interface ResolutionRecord {
  id: string;
  resolves: string[];
  by: string;
  note: string;
  recordedAt: string;
}

export interface Disagreement {
  topic: string;
  claims: ClaimRecord[];
}

export interface ProjectedClaim {
  id: string;
  kind: ClaimKind;
  topic: string;
  author: string;
  /** Survives projection, like the author: provenance is not shortening. */
  subject: string;
  evidence: string[];
  uncertainty: UncertaintyLevel;
  /** Projected text. Never restates a claim at a higher authority. */
  text: string;
}

export interface AttributionFlag {
  topic: string;
  /** The writer as claimed by the record — not authenticated. */
  claimedWriter: string;
  previousAuthor: string;
  previousClaimId: string;
  claimId: string;
  /** The revision record the flag needs and that is absent. */
  absentRevisionRecord: string;
}

export interface AttributionManifest {
  version: 1;
  frozenAt: string;
  /** File path (relative to the root) to sha256 of its frozen content. */
  files: Record<string, string>;
}

export interface ManifestVerification {
  ok: boolean;
  missing: string[];
  changed: string[];
}

/** Raised when a claim input violates the pinned vocabularies. */
export class ClaimValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaimValidationError";
  }
}

/** Raised when the cross-process append lock cannot be acquired in time. */
export class ClaimLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaimLockError";
  }
}

// ─── Validation ───────────────────────────────────────────────────

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ClaimValidationError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

/**
 * Validate a claim input against the pinned vocabularies. Throws
 * `ClaimValidationError` for an unknown kind, status or uncertainty value, a
 * blank author, or an empty evidence list.
 */
export function validateClaimInput(input: ClaimInput): ValidatedClaimInput {
  if (!isOneOf(CLAIM_KINDS, input.kind)) {
    throw new ClaimValidationError(`unknown claim kind: ${String(input.kind)}`);
  }
  if (!isOneOf(UNCERTAINTY_LEVELS, input.uncertainty)) {
    throw new ClaimValidationError(`unknown uncertainty level: ${String(input.uncertainty)}`);
  }
  if (input.status !== undefined && !isOneOf(CLAIM_STATUSES, input.status)) {
    throw new ClaimValidationError(`unknown claim status: ${String(input.status)}`);
  }
  // A writer may open a claim or retract its own latest one. `contested` and
  // `resolved` are outcomes recorded by others; a writer choosing them would
  // bypass the separate recorded resolution act.
  if (input.status !== undefined && input.status !== "open" && input.status !== "retracted") {
    throw new ClaimValidationError(
      `writer-chosen status must be "open" or "retracted", got: ${input.status}`,
    );
  }
  if (!Array.isArray(input.evidence) || input.evidence.length === 0) {
    throw new ClaimValidationError("evidence must contain at least one reference");
  }
  return {
    kind: input.kind,
    topic: requireText(input.topic, "topic"),
    statement: requireText(input.statement, "statement"),
    author: requireText(input.author, "author"),
    subject: requireText(input.subject ?? input.author, "subject"),
    evidence: input.evidence.map((ref) => requireText(ref, "evidence reference")),
    uncertainty: input.uncertainty,
    status: input.status ?? "open",
  };
}

// ─── Files ────────────────────────────────────────────────────────

function pathIn(root: string, relative: string): string {
  const rootAbs = resolve(root);
  const absolute = resolve(rootAbs, relative);
  if (absolute !== rootAbs && !absolute.startsWith(`${rootAbs}${sep}`)) {
    throw new ClaimValidationError(`path escapes substrate root: ${relative}`);
  }
  return absolute;
}

function ensureParent(path: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface WithAppendLockOptions {
  /** Total wait budget in ms before giving up. Defaults to 10s. */
  timeoutMs?: number;
  /** Delay between acquisition attempts in ms. Defaults to 5ms. */
  pollMs?: number;
}

/**
 * Serialise one read-modify-append transaction across processes.
 *
 * The lock is an O_EXCL (`wx`) file holding `{pid}` JSON, following the
 * shared-writer lock pattern elsewhere in this codebase. A lock whose owner
 * is demonstrably dead is reclaimed; a lock with a malformed or live owner is
 * waited on until the timeout, then refused — never stolen.
 */
function withAppendLock<T>(root: string, fn: () => T, options: WithAppendLockOptions = {}): T {
  const claimsDir = pathIn(root, "_claims");
  mkdirSync(claimsDir, { recursive: true });
  const lockPath = pathIn(root, APPEND_LOCK_FILE);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const pollMs = options.pollMs ?? 5;
  const marker = JSON.stringify({ pid: process.pid, nonce: randomUUID() });
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    let fd: number | undefined;
    try {
      fd = openSync(lockPath, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (reclaimDeadAppendLock(lockPath)) continue;
      if (Date.now() >= deadline) {
        throw new ClaimLockError(
          `timed out after ${timeoutMs}ms waiting for claim append lock: ${lockPath}`,
        );
      }
      sleepSync(pollMs);
      continue;
    }
    try {
      writeSync(fd, marker);
      return fn();
    } finally {
      closeSync(fd);
      try {
        if (readFileSync(lockPath, "utf-8") === marker) unlinkSync(lockPath);
      } catch {
        // Another process/operator changed the lock; never unlink blindly.
      }
    }
  }
}

/** Distinguishes same-process reclaim attempts; the pid already separates processes. */
let reclaimAttempts = 0;

function reclaimDeadAppendLock(lockPath: string): boolean {
  let marker: string;
  try {
    marker = readFileSync(lockPath, "utf-8");
  } catch {
    return false;
  }
  let owner: { pid?: unknown; nonce?: unknown };
  try {
    owner = JSON.parse(marker) as { pid?: unknown; nonce?: unknown };
  } catch {
    return false;
  }
  if (
    !Number.isInteger(owner.pid) ||
    (owner.pid as number) <= 0 ||
    typeof owner.nonce !== "string" ||
    isProcessAlive(owner.pid as number)
  ) {
    return false;
  }
  try {
    // Compare-and-delete by atomic move. `rename` is the only step that touches
    // the shared lock path, so it removes the stale lock in one atomic call and
    // exactly one reclaimer can win it; nothing is unlinked by path after a
    // recheck, so the classic "recheck then unlink" window is gone. The moved
    // file is then verified: when its content is no longer the stale marker we
    // lost a race with a successor, so it is put back without clobbering a
    // newer lock and this attempt backs off.
    //
    // Residual window, accepted deliberately: if a successor acquires the lock
    // and this call renames that fresh lock away before verifying, the lock path
    // is briefly absent and a third appender can enter. The append path is the
    // correctness backstop — every record is one O_APPEND write plus fsync of a
    // self-contained JSON line, so two appenders produce two intact lines and
    // never a torn one; the lock only orders read-modify-append bookkeeping
    // (version, supersedes) and a lost race is retried, never corrupted.
    const tmpPath = `${lockPath}.${process.pid}.${++reclaimAttempts}.reclaim`;
    renameSync(lockPath, tmpPath);
    if (readFileSync(tmpPath, "utf-8") !== marker) {
      try {
        // `link` fails with EEXIST when a newer lock already exists, so a
        // restore never overwrites one; the captured duplicate is then dropped.
        linkSync(tmpPath, lockPath);
      } catch {
        // A newer lock is already in place; the captured file is a superseded
        // duplicate and safe to remove.
      }
      unlinkSync(tmpPath);
      return false;
    }
    unlinkSync(tmpPath);
    return true;
  } catch {
    return false;
  }
}

function sleepSync(ms: number): void {
  // Synchronous sleep without external dependencies: Atomics.wait is
  // available on the Node/Bun main thread in this runtime. Fall back to a
  // busy-free yield via SharedArrayBuffer when unavailable.
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // last-resort spin; only reached where Atomics.wait is unavailable
    }
  }
}

/**
 * Read raw lines from a JSONL log. A trailing partial line (a writer died
 * mid-append) is dropped so one torn write cannot poison later appends.
 */
function readJsonlLines(path: string): string[] {
  if (!existsSync(path)) return [];
  const content = readFileSync(path, "utf-8");
  if (content.length === 0) return [];
  const terminated = content.endsWith("\n");
  const lines = content.split("\n");
  lines.pop(); // trailing "" when terminated; torn partial line when not
  void terminated;
  return lines.map((line) => line.trim()).filter((line) => line.length > 0);
}

function readJsonl<T>(path: string, validate: (record: unknown) => T): T[] {
  return readJsonlLines(path).map((line, index) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new ClaimValidationError(`corrupt JSONL record at line ${index + 1} in ${path}`);
    }
    return validate(parsed);
  });
}

/**
 * Append one record with a single O_APPEND write and fsync. Callers must hold
 * the append lock (see `withAppendLock`) so version/supersedes computation and
 * the write form one transaction.
 */
function appendJsonl(path: string, record: unknown): void {
  ensureParent(path);
  // A torn final line (writer died mid-append) would otherwise glue the new
  // record onto a partial line and corrupt both. Under the append lock it is
  // safe to drop that tail here; readers also ignore an unterminated tail.
  truncateTornTail(path);
  const needsSeparator = existsSync(path) && fstatSize(path) > 0 && !readEndsWithNewline(path);
  const fd = openSync(path, "a");
  try {
    writeSync(fd, `${needsSeparator ? "\n" : ""}${JSON.stringify(record)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function truncateTornTail(path: string): void {
  if (!existsSync(path)) return;
  const content = readFileSync(path, "utf-8");
  if (content.length === 0 || content.endsWith("\n")) return;
  const lastNewline = content.lastIndexOf("\n");
  const tail = content.slice(lastNewline + 1);
  try {
    JSON.parse(tail);
  } catch {
    const keep = content.slice(0, lastNewline + 1);
    writeFileSync(path, keep, "utf-8");
  }
}

function fstatSize(path: string): number {
  const fd = openSync(path, "r");
  try {
    return fstatSync(fd).size;
  } finally {
    closeSync(fd);
  }
}

function readEndsWithNewline(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return true;
    const buffer = Buffer.alloc(1);
    readSync(fd, buffer, 0, 1, size - 1);
    return buffer[0] === 0x0a;
  } finally {
    closeSync(fd);
  }
}

function hashId(prefix: string, content: string): string {
  return `${prefix}_${createHash("sha256").update(content).digest("hex").slice(0, 16)}`;
}

function asRecord(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ClaimValidationError(`${where} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function validateStoredClaim(value: unknown, where: string): ClaimRecord {
  const record = asRecord(value, where);
  const stringField = (field: string): string => {
    const fieldValue = record[field];
    if (typeof fieldValue !== "string" || fieldValue.length === 0) {
      throw new ClaimValidationError(`${where}.${field} must be a non-empty string`);
    }
    return fieldValue;
  };
  if (!Number.isInteger(record.version) || (record.version as number) < 1) {
    throw new ClaimValidationError(`${where}.version must be a positive integer`);
  }
  if (!isOneOf(CLAIM_KINDS, record.kind)) {
    throw new ClaimValidationError(`${where}.kind is outside the pinned vocabulary: ${String(record.kind)}`);
  }
  if (!isOneOf(CLAIM_STATUSES, record.status)) {
    throw new ClaimValidationError(`${where}.status is outside the pinned vocabulary: ${String(record.status)}`);
  }
  if (!isOneOf(UNCERTAINTY_LEVELS, record.uncertainty)) {
    throw new ClaimValidationError(`${where}.uncertainty is outside the pinned vocabulary: ${String(record.uncertainty)}`);
  }
  if (
    !Array.isArray(record.evidence) ||
    record.evidence.length === 0 ||
    record.evidence.some((ref) => typeof ref !== "string" || ref.trim().length === 0)
  ) {
    throw new ClaimValidationError(`${where}.evidence must contain at least one reference`);
  }
  if (record.supersedes !== undefined && (typeof record.supersedes !== "string" || record.supersedes.length === 0)) {
    throw new ClaimValidationError(`${where}.supersedes must be a non-empty string when present`);
  }
  return {
    id: stringField("id"),
    version: record.version as number,
    kind: record.kind as ClaimKind,
    topic: stringField("topic"),
    statement: stringField("statement"),
    author: stringField("author"),
    subject: stringField("subject"),
    evidence: [...(record.evidence as string[])],
    uncertainty: record.uncertainty as UncertaintyLevel,
    status: record.status as ClaimStatus,
    ...(record.supersedes !== undefined ? { supersedes: record.supersedes as string } : {}),
    recordedAt: stringField("recordedAt"),
  };
}

function validateStoredResolution(value: unknown, where: string): ResolutionRecord {
  const record = asRecord(value, where);
  const stringField = (field: string): string => {
    const fieldValue = record[field];
    if (typeof fieldValue !== "string" || fieldValue.length === 0) {
      throw new ClaimValidationError(`${where}.${field} must be a non-empty string`);
    }
    return fieldValue;
  };
  if (
    !Array.isArray(record.resolves) ||
    record.resolves.length === 0 ||
    record.resolves.some((ref) => typeof ref !== "string" || ref.length === 0)
  ) {
    throw new ClaimValidationError(`${where}.resolves must contain at least one claim id`);
  }
  return {
    id: stringField("id"),
    resolves: [...(record.resolves as string[])],
    by: stringField("by"),
    note: stringField("note"),
    recordedAt: stringField("recordedAt"),
  };
}

/**
 * Read the append-only claim log. Missing file reads as an empty log. Stored
 * records are re-validated against the pinned vocabularies, so a hand-edited
 * line outside them is refused loudly instead of flowing downstream.
 */
export function readClaims(root: string): ClaimRecord[] {
  return readJsonl(pathIn(root, CLAIMS_FILE), (value) => validateStoredClaim(value, "claim record"));
}

/** Read the append-only resolution log. Missing file reads as an empty log. */
export function readResolutions(root: string): ResolutionRecord[] {
  return readJsonl(pathIn(root, RESOLUTIONS_FILE), (value) =>
    validateStoredResolution(value, "resolution record"),
  );
}

/**
 * Append one attributed claim. The previous claim by the same author on the
 * same topic is linked with `supersedes` and left untouched in the log.
 *
 * The read of the previous version, the id/version computation and the append
 * run inside one cross-process locked transaction, and the record is written
 * with a single O_APPEND write — concurrent writers can neither erase each
 * other's records nor observe a half-written line through a later append.
 */
export function appendClaim(root: string, input: ClaimInput): ClaimRecord {
  const valid = validateClaimInput(input);
  return withAppendLock(root, () => {
    const existing = readClaims(root);
    const previous = [...existing]
      .reverse()
      .find((claim) => claim.topic === valid.topic && claim.author === valid.author);

    const version = previous ? previous.version + 1 : 1;
    const recordedAt = new Date().toISOString();
    const record: ClaimRecord = {
      id: hashId(
        "clm",
        [
          valid.author,
          valid.topic,
          valid.statement,
          String(version),
          String(existing.length),
          recordedAt,
          randomUUID(),
        ].join("|"),
      ),
      version,
      kind: valid.kind,
      topic: valid.topic,
      statement: valid.statement,
      author: valid.author,
      subject: valid.subject,
      evidence: valid.evidence,
      uncertainty: valid.uncertainty,
      status: valid.status,
      ...(previous ? { supersedes: previous.id } : {}),
      recordedAt,
    };

    appendJsonl(pathIn(root, CLAIMS_FILE), record);
    return record;
  });
}

/**
 * Record a resolution act: the separate, recorded step that settles contested
 * claims. Appending a resolution never rewrites the claim log. The `by` actor
 * and timestamp are part of the id, so two actors recording the same note do
 * not collide.
 */
export function recordResolution(root: string, input: ResolutionInput): ResolutionRecord {
  if (!Array.isArray(input.resolves) || input.resolves.length === 0) {
    throw new ClaimValidationError("a resolution must name the claim it resolves");
  }
  const by = requireText(input.by, "by");
  const note = requireText(input.note, "note");
  const resolves = input.resolves.map((ref) => requireText(ref, "resolution target"));
  return withAppendLock(root, () => {
    const recordedAt = new Date().toISOString();
    const record: ResolutionRecord = {
      id: hashId("res", [...resolves, by, note, recordedAt, randomUUID()].join("|")),
      resolves,
      by,
      note,
      recordedAt,
    };
    appendJsonl(pathIn(root, RESOLUTIONS_FILE), record);
    return record;
  });
}

// ─── Disagreement ─────────────────────────────────────────────────

/**
 * Topics where more than one author currently holds an open claim.
 *
 * Only each author's latest version on a topic counts: a claim that has been
 * superseded is history, not a current position. Retracted latest versions
 * and claims covered by a recorded resolution no longer hold the topic open,
 * so retracting or resolving actually closes a disagreement. Both records
 * stay in the log; this only reports current disagreement.
 */
export function detectDisagreements(
  claims: ClaimRecord[],
  resolutions: ResolutionRecord[] = [],
): Disagreement[] {
  const resolved = new Set(resolutions.flatMap((resolution) => resolution.resolves));
  const superseded = new Set(
    claims.flatMap((claim) => (claim.supersedes ? [claim.supersedes] : [])),
  );

  const latestByAuthorTopic = new Map<string, ClaimRecord>();
  for (const claim of claims) {
    latestByAuthorTopic.set(`${claim.topic}\0${claim.author}`, claim);
  }

  const topics = new Map<string, ClaimRecord[]>();
  for (const claim of latestByAuthorTopic.values()) {
    if (superseded.has(claim.id)) continue;
    if (claim.status === "retracted" || claim.status === "resolved") continue;
    if (resolved.has(claim.id)) continue;
    const group = topics.get(claim.topic) ?? [];
    group.push(claim);
    topics.set(claim.topic, group);
  }

  const disagreements: Disagreement[] = [];
  for (const [topic, group] of topics) {
    if (new Set(group.map((claim) => claim.author)).size > 1) {
      disagreements.push({ topic, claims: group });
    }
  }
  return disagreements;
}

// ─── Projection ───────────────────────────────────────────────────

export interface ProjectionOptions {
  /** Keep at most this many evidence references; the rest are summarised. */
  maxEvidence?: number;
}

/**
 * Project claims for a fresh session. Evidence may be shortened; kind, author
 * and uncertainty survive verbatim, so projection cannot raise authority.
 */
export function projectClaims(
  claims: ClaimRecord[],
  options: ProjectionOptions = {},
): ProjectedClaim[] {
  return claims.map((claim) => {
    const evidence = shortenEvidence(claim.evidence, options.maxEvidence);
    return {
      id: claim.id,
      kind: claim.kind,
      topic: claim.topic,
      author: claim.author,
      subject: claim.subject,
      evidence,
      uncertainty: claim.uncertainty,
      text: renderProjectedText(claim, evidence),
    };
  });
}

function shortenEvidence(evidence: string[], maxEvidence?: number): string[] {
  if (maxEvidence === undefined || evidence.length <= maxEvidence) return [...evidence];
  const kept = evidence.slice(0, Math.max(0, maxEvidence));
  const dropped = evidence.length - kept.length;
  return [...kept, `episode:+${dropped} more`];
}

/**
 * True when the projected evidence is the stored evidence or a shortening of
 * it: a prefix of the original references closed by exactly one
 * `episode:+N more` summary whose count is the number of references actually
 * dropped. Anything else — a reference that was never stored, an invented
 * count, or a summary with no dropped references — is not a projection of the
 * stored evidence.
 */
function isProjectedEvidence(originalEvidence: string[], projectedEvidence: string[]): boolean {
  const summary = /^episode:\+(\d+) more$/.exec(projectedEvidence[projectedEvidence.length - 1] ?? "");
  // No summary token: the projection kept every reference, so it must carry the
  // stored evidence verbatim. A reference that was never stored fails here.
  const kept = summary ? projectedEvidence.slice(0, -1) : projectedEvidence;
  if (kept.length > originalEvidence.length) return false;
  for (let index = 0; index < kept.length; index++) {
    if (kept[index] !== originalEvidence[index]) return false;
  }
  if (!summary) return kept.length === originalEvidence.length;
  // A summary token must actually replace dropped references, and its count must
  // be that many: an invented count or a token with nothing dropped is refused.
  const dropped = originalEvidence.length - kept.length;
  return dropped > 0 && Number(summary[1]) === dropped;
}

function renderProjectedText(claim: ClaimRecord, evidence: string[]): string {
  const source = evidence.length > 0 ? evidence.join(", ") : "no retained evidence";
  const about = claim.subject === claim.author ? "" : `; about ${claim.subject}`;
  return `[${claim.kind}] ${claim.statement} (claimed by ${claim.author}${about}; uncertainty: ${claim.uncertainty}; evidence: ${source})`;
}

const UNCERTAINTY_RANK: Record<UncertaintyLevel, number> = Object.fromEntries(
  UNCERTAINTY_LEVELS.map((level, index) => [level, index]),
) as Record<UncertaintyLevel, number>;

/**
 * Ids of projected claims that raise authority over the stored claim: a kind
 * or uncertainty rank higher than stored, a changed author/subject, text that
 * restates the claim at a higher authority, or an id with no stored source.
 * Unknown ids and out-of-vocabulary values are violations (fail-closed), so a
 * projection cannot launder authority through a gap. An empty list means the
 * projection preserved every claim's authority.
 */
export function projectionAuthorityViolations(
  claims: ClaimRecord[],
  projected: ProjectedClaim[],
): string[] {
  const stored = new Map(claims.map((claim) => [claim.id, claim]));
  const violations: string[] = [];
  for (const item of projected) {
    const original = stored.get(item.id);
    if (!original) {
      violations.push(item.id);
      continue;
    }
    const kindRank = AUTHORITY_RANK[item.kind];
    const originalKindRank = AUTHORITY_RANK[original.kind];
    const uncertaintyRank = UNCERTAINTY_RANK[item.uncertainty];
    const originalUncertaintyRank = UNCERTAINTY_RANK[original.uncertainty];
    if (
      kindRank === undefined ||
      originalKindRank === undefined ||
      uncertaintyRank === undefined ||
      originalUncertaintyRank === undefined ||
      kindRank > originalKindRank ||
      uncertaintyRank > originalUncertaintyRank ||
      item.topic !== original.topic ||
      item.author !== original.author ||
      item.subject !== original.subject ||
      item.text !== renderProjectedText(original, item.evidence) ||
      !isProjectedEvidence(original.evidence, item.evidence)
    ) {
      violations.push(item.id);
    }
  }
  return violations;
}

// ─── Attribution backstop feed (#156) ─────────────────────────────

/**
 * Writes that cross an ownership boundary with no recorded resolution: a
 * shared commitment rewritten by a different instance, or a claim about
 * another instance's self-model that overrides that instance's own latest
 * claim on the topic. The flag names the writer as claimed and the absent
 * revision record; detection, reporting and refusal are #584's.
 *
 * The commitment branch compares against the latest live commitment on the
 * topic, and the self-model branch against the latest claim *by the subject*
 * on the topic — never against whatever claim happened to come immediately
 * before. An intervening claim by anyone else therefore cannot hide a
 * rewrite, and a first claim about another instance's self-model on a topic
 * the instance itself has written on is still flagged.
 *
 * Superseded-ness is judged *as of the claim's own log position*: a claim is
 * superseded only once a later record names it, so a later revision can never
 * retroactively erase an earlier crossing. A revision that itself moves the
 * latest commitment away from another author is a crossing at its own
 * position and is reported separately, never in place of the earlier one.
 */
export function attributionFlags(
  claims: ClaimRecord[],
  resolutions: ResolutionRecord[],
): AttributionFlag[] {
  const resolved = new Set(resolutions.flatMap((resolution) => resolution.resolves));
  const flags: AttributionFlag[] = [];
  const latestCommitmentByTopic = new Map<string, ClaimRecord>();
  const latestByAuthorTopic = new Map<string, ClaimRecord>();
  const superseded = new Set<string>();

  for (const claim of claims) {
    if (!resolved.has(claim.id)) {
      const previousCommitment =
        claim.kind === "commitment"
          ? latestCommitmentByTopic.get(claim.topic)
          : undefined;
      const commitmentRewritten =
        previousCommitment !== undefined &&
        previousCommitment.author !== claim.author &&
        !superseded.has(previousCommitment.id);

      const previousBySubject =
        claim.subject !== claim.author
          ? latestByAuthorTopic.get(`${claim.topic}\0${claim.subject}`)
          : undefined;
      const selfModelOverridden =
        previousBySubject !== undefined &&
        previousBySubject.subject === claim.subject &&
        !superseded.has(previousBySubject.id);

      const previous = commitmentRewritten
        ? previousCommitment
        : selfModelOverridden
          ? previousBySubject
          : undefined;
      if (previous) {
        flags.push({
          topic: claim.topic,
          claimedWriter: claim.author,
          previousAuthor: previous.author,
          previousClaimId: previous.id,
          claimId: claim.id,
          absentRevisionRecord: claim.id,
        });
      }
    }

    if (claim.kind === "commitment") {
      latestCommitmentByTopic.set(claim.topic, claim);
    }
    latestByAuthorTopic.set(`${claim.topic}\0${claim.author}`, claim);
    if (claim.supersedes) {
      superseded.add(claim.supersedes);
    }
  }
  return flags;
}

// ─── Migration freeze manifest ────────────────────────────────────

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * Freeze the current content of the given files (paths relative to `root`).
 * Written before any attribution so a later check can show nothing was lost.
 * Refuses to overwrite an existing manifest: re-freezing after a loss would
 * silently cover it up, so a second freeze is an explicit operator act, not a
 * silent success.
 */
export function writeAttributionManifest(root: string, files: string[]): AttributionManifest {
  const manifestPath = pathIn(root, MANIFEST_FILE);
  if (existsSync(manifestPath)) {
    throw new ClaimValidationError(
      `attribution manifest already exists; refusing to overwrite it: ${MANIFEST_FILE}`,
    );
  }
  const hashes: Record<string, string> = {};
  for (const file of files) {
    hashes[file] = sha256(readFileSync(pathIn(root, file), "utf-8"));
  }
  const manifest: AttributionManifest = {
    version: 1,
    frozenAt: new Date().toISOString(),
    files: hashes,
  };
  const path = pathIn(root, MANIFEST_FILE);
  ensureParent(path);
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** Recompute the frozen hashes and report any missing or changed content. */
export function verifyAttributionManifest(root: string): ManifestVerification {
  const path = pathIn(root, MANIFEST_FILE);
  if (!existsSync(path)) {
    return { ok: false, missing: [MANIFEST_FILE], changed: [] };
  }
  const manifest = JSON.parse(readFileSync(path, "utf-8")) as AttributionManifest;
  const missing: string[] = [];
  const changed: string[] = [];

  for (const [file, expected] of Object.entries(manifest.files)) {
    const absolute = pathIn(root, file);
    if (!existsSync(absolute)) {
      missing.push(file);
      continue;
    }
    if (sha256(readFileSync(absolute, "utf-8")) !== expected) changed.push(file);
  }

  missing.sort();
  changed.sort();
  return { ok: missing.length === 0 && changed.length === 0, missing, changed };
}
