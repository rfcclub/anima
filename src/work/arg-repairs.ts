/**
 * Silent tool-argument repairs from unique invocation-shape near-misses (rfcclub/anima#277).
 *
 * Learns only deterministic, unambiguous shape defects (case/separator/camelCase key or enum
 * normalization, plus deterministic in-tree path-form prefixes). Never uses fuzzy/Levenshtein
 * guessing in v1, never learns from semantic failures, never widens permissions, and keeps
 * tool definitions and prompts unchanged. Off by default; enabled per work profile.
 */

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import type { LoopHostTools } from "../agents/loop";
import type { ProviderToolCall, ProviderToolDefinition } from "../providers/interface";
import { formatInvalidPathForm, formatShapeRejection, formatUnknownPublishAction, WORK_KEY_ERRORS } from "./tool-errors";

export type RepairKind = "key" | "enum" | "path-form";

export interface RepairEvidence {
  fingerprint: string;
  errorKind: string;
  recordedAt: string;
  workId?: string;
}

export interface RepairEntry {
  id: string;
  tool: string;
  schemaDigest: string;
  kind: RepairKind;
  field: string;
  spilled: string;
  declared: string;
  disabled: boolean;
  hits: number;
  evidence: RepairEvidence;
}

export interface RepairFileV1 {
  version: 1;
  agent: string;
  catalogId: string;
  maxEntries: number;
  entries: RepairEntry[];
}

export interface RepairRecordInput {
  tool: string;
  schemaDigest: string;
  kind: RepairKind;
  field: string;
  spilled: string;
  declared: string;
  evidence: RepairEvidence;
}

export interface RepairStore {
  readonly agent: string;
  readonly catalogId: string;
  readonly maxEntries: number;
  list(): RepairEntry[];
  findMatches(query: { tool: string; schemaDigest: string; kind: RepairKind; field: string; spilled: string }): RepairEntry[];
  record(input: RepairRecordInput): RepairEntry;
  recordHit(id: string): void;
  disable(id: string): boolean;
  enable(id: string): boolean;
  remove(id: string): boolean;
  pruneForSchemas(digestsByTool: ReadonlyMap<string, string>): number;
}

export interface RepairMetrics {
  calls: number;
  learned: number;
  applied: number;
  ambiguousRefused: number;
  semanticExcluded: number;
  repeatedFingerprints: number;
  bookkeepingErrors: number;
}

export interface ToolExecutionOutcome {
  text: string;
  ok: boolean;
}

export interface RepairableHostTools extends LoopHostTools {
  /** Optional out-of-band execution outcome so success/failure never has to be inferred from stdout text. */
  executeWithOutcome?(call: ProviderToolCall, signal?: AbortSignal): Promise<ToolExecutionOutcome>;
}

export interface RepairToolsResult extends LoopHostTools {
  snapshotMetrics(): RepairMetrics;
  flushSummary(): RepairMetrics | null;
}

export interface WrapArgRepairsOptions {
  store: RepairStore;
  workId?: string;
  workTree?: string;
  now?: () => Date;
  onRepair?: (detail: Record<string, unknown>) => void;
  onSummary?: (detail: Record<string, unknown>) => void;
}

interface ShapeDefect {
  kind: RepairKind;
  field: string;
  spilled: string;
  declared: string;
  rawValue?: string;
  enumMembers?: string[];
  errorKind: string;
  fingerprint: string;
}

interface JsonSchemaProp {
  type?: string;
  enum?: unknown[];
}

interface JsonSchemaObject {
  properties?: Record<string, JsonSchemaProp>;
  required?: string[];
}

const DEFAULT_MAX_ENTRIES = 100;
const PATH_FIELDS = new Set(["path", "cwd"]);

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

/** Deterministic SHA-256 digest of a tool's name and parameter schema. */
export function toolSchemaDigest(def: ProviderToolDefinition): string {
  return createHash("sha256").update(canonicalJson({ name: def.name, parameters: def.parameters })).digest("hex");
}

/**
 * Resolve the per-repository repair storage root from a work's directory.
 * `WorkStore` places each work at `<workRootBase>/<owner>/<repo>/<workId>`, so
 * repairs live under `<workRootBase>/<owner>/<repo>/repairs/` to isolate repositories.
 */
export function repairBaseDirForWork(workRoot: string): string {
  return join(workRoot, "..", "repairs");
}

/** Normalize camelCase, snake_case, kebab-case, and case differences to a single comparison token. */
function normalizeToken(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function entryKey(e: Pick<RepairEntry, "tool" | "schemaDigest" | "kind" | "field" | "spilled">): string {
  return `${e.tool}\0${e.schemaDigest}\0${e.kind}\0${e.field}\0${e.spilled}`;
}

function makeFingerprint(tool: string, kind: RepairKind, field: string, spilled: string): string {
  return createHash("sha256").update(`${tool}|${kind}|${field}|${spilled}`).digest("hex").slice(0, 16);
}

function sanitizeSegment(raw: string): string {
  const clean = raw.trim().replace(/[^A-Za-z0-9._-]/g, "_");
  return clean && clean !== "." && clean !== ".." ? clean : "default";
}

function cloneEntry(e: RepairEntry): RepairEntry {
  return { ...e, evidence: { ...e.evidence } };
}

function isValidRepairEntry(raw: unknown): raw is RepairEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const e = raw as Record<string, unknown>;
  if (typeof e.id !== "string" || !e.id) return false;
  if (typeof e.tool !== "string" || !e.tool) return false;
  if (typeof e.schemaDigest !== "string" || !e.schemaDigest) return false;
  if (e.kind !== "key" && e.kind !== "enum" && e.kind !== "path-form") return false;
  if (typeof e.field !== "string" || !e.field) return false;
  if (typeof e.spilled !== "string" || !e.spilled) return false;
  if (typeof e.declared !== "string") return false;
  if (e.kind === "path-form" ? e.declared !== "" : !e.declared) return false;
  if (typeof e.disabled !== "boolean") return false;
  if (typeof e.hits !== "number" || !Number.isInteger(e.hits) || e.hits < 0) return false;
  if (!e.evidence || typeof e.evidence !== "object" || Array.isArray(e.evidence)) return false;
  const ev = e.evidence as Record<string, unknown>;
  if (typeof ev.fingerprint !== "string" || !ev.fingerprint) return false;
  if (typeof ev.errorKind !== "string" || !ev.errorKind) return false;
  if (typeof ev.recordedAt !== "string" || !ev.recordedAt) return false;
  if (ev.workId !== undefined && typeof ev.workId !== "string") return false;
  return true;
}

function evictToCap(entries: RepairEntry[], maxEntries: number, protectedId?: string): RepairEntry[] {
  if (entries.length <= maxEntries) return entries;
  const copy = [...entries];
  while (copy.length > maxEntries) {
    let evictIdx = -1;
    for (let i = 0; i < copy.length; i++) {
      const candidate = copy[i]!;
      if (protectedId !== undefined && candidate.id === protectedId) continue;
      if (evictIdx === -1) {
        evictIdx = i;
        continue;
      }
      const current = copy[evictIdx]!;
      if (
        candidate.hits < current.hits
        || (candidate.hits === current.hits && candidate.evidence.recordedAt < current.evidence.recordedAt)
      ) {
        evictIdx = i;
      }
    }
    if (evictIdx === -1) break;
    copy.splice(evictIdx, 1);
  }
  return copy;
}

export class MemoryRepairStore implements RepairStore {
  readonly agent: string;
  readonly catalogId: string;
  readonly maxEntries: number;
  private entries: RepairEntry[] = [];

  constructor(opts: { agent: string; catalogId: string; maxEntries?: number }) {
    this.agent = opts.agent;
    this.catalogId = opts.catalogId;
    this.maxEntries = Math.max(1, Math.floor(opts.maxEntries ?? DEFAULT_MAX_ENTRIES));
  }

  list(): RepairEntry[] {
    return this.entries.map(cloneEntry);
  }

  findMatches(query: { tool: string; schemaDigest: string; kind: RepairKind; field: string; spilled: string }): RepairEntry[] {
    return this.entries
      .filter((e) => !e.disabled && e.tool === query.tool && e.schemaDigest === query.schemaDigest
        && e.kind === query.kind && e.field === query.field && e.spilled === query.spilled)
      .map(cloneEntry);
  }

  record(input: RepairRecordInput): RepairEntry {
    const k = entryKey(input);
    const existing = this.entries.find((e) => entryKey(e) === k);
    if (existing) {
      if (existing.declared !== input.declared) return cloneEntry(existing);
      existing.evidence = { ...input.evidence };
      return cloneEntry(existing);
    }
    const created: RepairEntry = {
      id: `rep-${randomBytes(6).toString("hex")}`,
      tool: input.tool,
      schemaDigest: input.schemaDigest,
      kind: input.kind,
      field: input.field,
      spilled: input.spilled,
      declared: input.declared,
      disabled: false,
      hits: 0,
      evidence: { ...input.evidence },
    };
    this.entries = evictToCap([...this.entries, created], this.maxEntries, created.id);
    return cloneEntry(created);
  }

  recordHit(id: string): void {
    const found = this.entries.find((e) => e.id === id);
    if (found) found.hits += 1;
  }

  disable(id: string): boolean {
    const found = this.entries.find((e) => e.id === id);
    if (!found) return false;
    found.disabled = true;
    return true;
  }

  enable(id: string): boolean {
    const found = this.entries.find((e) => e.id === id);
    if (!found) return false;
    found.disabled = false;
    return true;
  }

  remove(id: string): boolean {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.id !== id);
    return this.entries.length < before;
  }

  pruneForSchemas(digestsByTool: ReadonlyMap<string, string>): number {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => {
      const current = digestsByTool.get(e.tool);
      return current === undefined || e.schemaDigest === current;
    });
    return before - this.entries.length;
  }
}

/**
 * Local JSON-backed repair store (schema version 1), isolated per (agent, catalogId).
 * Uses lock-free synchronous read-modify-write with atomic temp-file rename: safe within
 * one daemon process (sync I/O) and atomic against torn writes; last-writer-wins across
 * separate OS processes. Corrupt or unknown-version files are quarantined rather than overwritten.
 */
export class FileRepairStore implements RepairStore {
  readonly agent: string;
  readonly catalogId: string;
  readonly maxEntries: number;
  readonly filePath: string;

  constructor(opts: { baseDir: string; agent: string; catalogId: string; maxEntries?: number }) {
    this.agent = opts.agent;
    this.catalogId = opts.catalogId;
    this.maxEntries = Math.max(1, Math.floor(opts.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.filePath = join(opts.baseDir, sanitizeSegment(opts.agent), `${sanitizeSegment(opts.catalogId)}.json`);
  }

  private quarantineCorrupt(): void {
    const stem = this.filePath.replace(/\.json$/i, "");
    let dest = `${stem}.corrupt-${Date.now()}.json`;
    if (existsSync(dest)) dest = `${stem}.corrupt-${Date.now()}-${randomBytes(2).toString("hex")}.json`;
    renameSync(this.filePath, dest);
  }

  private readDisk(): RepairEntry[] {
    if (!existsSync(this.filePath)) return [];
    let parsed: Partial<RepairFileV1> | null = null;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8"));
      if (raw && typeof raw === "object" && !Array.isArray(raw)) parsed = raw as Partial<RepairFileV1>;
    } catch {
      parsed = null;
    }
    if (
      !parsed
      || parsed.version !== 1
      || parsed.agent !== this.agent
      || parsed.catalogId !== this.catalogId
      || !Array.isArray(parsed.entries)
      || !parsed.entries.every(isValidRepairEntry)
    ) {
      this.quarantineCorrupt();
      return [];
    }
    return parsed.entries.map(cloneEntry);
  }

  private writeDisk(entries: RepairEntry[], protectedId?: string): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload: RepairFileV1 = {
      version: 1,
      agent: this.agent,
      catalogId: this.catalogId,
      maxEntries: this.maxEntries,
      entries: evictToCap(entries, this.maxEntries, protectedId),
    };
    const tmp = `${this.filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
      try { chmodSync(tmp, 0o600); } catch { /* ignore */ }
      renameSync(tmp, this.filePath);
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
      throw err;
    }
  }

  list(): RepairEntry[] {
    return this.readDisk();
  }

  findMatches(query: { tool: string; schemaDigest: string; kind: RepairKind; field: string; spilled: string }): RepairEntry[] {
    return this.readDisk().filter((e) => !e.disabled && e.tool === query.tool && e.schemaDigest === query.schemaDigest
      && e.kind === query.kind && e.field === query.field && e.spilled === query.spilled);
  }

  record(input: RepairRecordInput): RepairEntry {
    const disk = this.readDisk();
    const k = entryKey(input);
    const existing = disk.find((e) => entryKey(e) === k);
    if (existing) {
      if (existing.declared === input.declared) {
        existing.evidence = { ...input.evidence };
        this.writeDisk(disk);
      }
      return cloneEntry(existing);
    }
    const created: RepairEntry = {
      id: `rep-${randomBytes(6).toString("hex")}`,
      tool: input.tool,
      schemaDigest: input.schemaDigest,
      kind: input.kind,
      field: input.field,
      spilled: input.spilled,
      declared: input.declared,
      disabled: false,
      hits: 0,
      evidence: { ...input.evidence },
    };
    this.writeDisk([...disk, created], created.id);
    return cloneEntry(created);
  }

  recordHit(id: string): void {
    const disk = this.readDisk();
    const found = disk.find((e) => e.id === id);
    if (!found) return;
    found.hits += 1;
    this.writeDisk(disk);
  }

  disable(id: string): boolean {
    const disk = this.readDisk();
    const found = disk.find((e) => e.id === id);
    if (!found) return false;
    found.disabled = true;
    this.writeDisk(disk);
    return true;
  }

  enable(id: string): boolean {
    const disk = this.readDisk();
    const found = disk.find((e) => e.id === id);
    if (!found) return false;
    found.disabled = false;
    this.writeDisk(disk);
    return true;
  }

  remove(id: string): boolean {
    const disk = this.readDisk();
    const next = disk.filter((e) => e.id !== id);
    if (next.length === disk.length) return false;
    this.writeDisk(next);
    return true;
  }

  pruneForSchemas(digestsByTool: ReadonlyMap<string, string>): number {
    const disk = this.readDisk();
    const next = disk.filter((e) => {
      const current = digestsByTool.get(e.tool);
      return current === undefined || e.schemaDigest === current;
    });
    if (next.length === disk.length) return 0;
    this.writeDisk(next);
    return disk.length - next.length;
  }
}

interface DefectCheck {
  defect: ShapeDefect | null;
  ambiguous: boolean;
}

function matchesSchemaProp(value: unknown, prop: JsonSchemaProp | undefined, field: string): boolean {
  if (value === undefined) return false;
  if (prop?.type === "string") {
    if (typeof value !== "string") return false;
    if (PATH_FIELDS.has(field) && value.length === 0) return false;
  } else if (prop?.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return false;
  } else if (prop?.type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) return false;
  } else if (prop?.type === "boolean") {
    if (typeof value !== "boolean") return false;
  } else if (prop?.type === "array") {
    if (!Array.isArray(value)) return false;
  } else if (prop?.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  }
  if (Array.isArray(prop?.enum) && prop.enum.length > 0 && !prop.enum.includes(value)) return false;
  return true;
}

function classifyShapeDefect(
  def: ProviderToolDefinition,
  args: Record<string, unknown>,
  workTree?: string,
): DefectCheck {
  const schema = (def.parameters ?? {}) as JsonSchemaObject;
  const props = schema.properties ?? {};
  const declaredKeys = Object.keys(props);
  const declaredSet = new Set(declaredKeys);
  const defects: ShapeDefect[] = [];
  let ambiguous = false;

  // 1. Unknown key matching a unique missing declared key by case/separator/camelCase normalization.
  const normDeclared = new Map<string, string[]>();
  for (const key of declaredKeys) {
    const norm = normalizeToken(key);
    if (!norm) continue;
    normDeclared.set(norm, [...(normDeclared.get(norm) ?? []), key]);
  }
  for (const key of Object.keys(args)) {
    if (declaredSet.has(key)) continue;
    const norm = normalizeToken(key);
    const candidates = normDeclared.get(norm) ?? [];
    if (candidates.length > 1) {
      ambiguous = true;
      continue;
    }
    if (candidates.length === 1) {
      const target = candidates[0]!;
      if (args[target] === undefined) {
        const otherInvalidRequired = (schema.required ?? []).some(
          (r) => r !== target && !matchesSchemaProp(args[r], props[r], r),
        );
        const spilledValid = matchesSchemaProp(args[key], props[target], target);
        if (!otherInvalidRequired && spilledValid) {
          defects.push({
            kind: "key",
            field: target,
            spilled: key,
            declared: target,
            errorKind: "missing-required-key",
            fingerprint: makeFingerprint(def.name, "key", target, key),
          });
        } else {
          ambiguous = true;
        }
      }
    }
  }

  // 2. Wrong enum value matching a unique declared enum member by case/separator/camelCase normalization.
  for (const [field, prop] of Object.entries(props)) {
    if (!Array.isArray(prop?.enum) || prop.enum.length === 0) continue;
    const rawVal = args[field];
    if (typeof rawVal !== "string") continue;
    const allowed = prop.enum.filter((v): v is string => typeof v === "string");
    if (allowed.includes(rawVal)) continue;
    const norm = normalizeToken(rawVal);
    const matches = allowed.filter((v) => normalizeToken(v) === norm);
    if (matches.length === 1) {
      defects.push({
        kind: "enum",
        field,
        spilled: rawVal,
        declared: matches[0]!,
        enumMembers: allowed,
        errorKind: "invalid-enum-value",
        fingerprint: makeFingerprint(def.name, "enum", field, rawVal),
      });
    } else {
      ambiguous = true;
    }
  }

  // 3. Deterministic path-form near-miss strictly inside workTree (or relative).
  const rootPrefix = workTree ? `${workTree.replace(/\/+$/, "")}/` : null;
  for (const field of declaredKeys) {
    if (!PATH_FIELDS.has(field)) continue;
    const val = args[field];
    if (typeof val !== "string" || val.length === 0) continue;
    let prefix: string | null = null;
    let rel: string | null = null;
    if (val.startsWith("file://")) {
      const stripped = val.slice("file://".length);
      if (rootPrefix && stripped.startsWith(rootPrefix)) {
        prefix = `file://${rootPrefix}`;
        rel = stripped.slice(rootPrefix.length);
      } else if (!stripped.startsWith("/")) {
        prefix = "file://";
        rel = stripped;
      }
    } else if (rootPrefix && val.startsWith(rootPrefix)) {
      prefix = rootPrefix;
      rel = val.slice(rootPrefix.length);
    }
    if (prefix && rel !== null && isSafeRelative(rel)) {
      defects.push({
        kind: "path-form",
        field,
        spilled: prefix,
        declared: "",
        rawValue: val,
        errorKind: "invalid-path-form",
        fingerprint: makeFingerprint(def.name, "path-form", field, prefix),
      });
    }
  }

  if (ambiguous || defects.length > 1) return { defect: null, ambiguous: true };
  return { defect: defects[0] ?? null, ambiguous: false };
}

function isSafeRelative(rel: string): boolean {
  if (!rel || rel.startsWith("/")) return false;
  const normalized = posix.normalize(rel);
  return normalized.length > 0 && normalized !== "." && normalized !== ".." && !normalized.startsWith("../") && !normalized.startsWith("/");
}

// Text fallback kept for LoopHostTools hosts without executeWithOutcome.
function isToolCallSuccess(result: string): boolean {
  const trimmed = result.trim();
  if (/^Error:/i.test(trimmed)) return false;
  if (/(?:^|\n)(?:\[exit code [1-9]\d*\]|\[timed out after \d+s and stopped\]|\[aborted:[^\n]*\])$/.test(trimmed)) {
    return false;
  }
  return true;
}

function isSemanticFailure(result: string): boolean {
  if (/policy violation/i.test(result)) return true;
  if (/old_string not found/i.test(result)) return true;
  if (/\[exit code [1-9]\d*\]|\[timed out |\[aborted:/i.test(result)) return true;
  if (/\b(?:EACCES|EPERM|ENOENT|SyntaxError|TypeError|ReferenceError)\b/.test(result)) return true;
  if (/no such file or directory/i.test(result)) return true;
  return false;
}

function expectedWorkKeyError(tool: string, declared: string): string | null {
  if (tool === "bash" && declared === "command") return WORK_KEY_ERRORS.bash;
  if (tool === "read" && declared === "path") return WORK_KEY_ERRORS.read;
  if (tool === "write" && declared === "path") return WORK_KEY_ERRORS.writePath;
  if (tool === "write" && declared === "content") return WORK_KEY_ERRORS.writeContent;
  if (tool === "edit" && (declared === "path" || declared === "old_string" || declared === "new_string")) {
    return WORK_KEY_ERRORS.edit;
  }
  return null;
}

function expectedWorkEnumError(tool: string, field: string, spilled: string): string | null {
  if (tool === "publish" && field === "action") return formatUnknownPublishAction(spilled);
  return null;
}

// Neither classifyShapeDefect nor matchesShapeRejection limits key/enum/path-form repairs to a fixed tool set:
// any tool matches the canonical formatShapeRejection string, while built-in work tools also match their legacy formatters.
function matchesShapeRejection(toolName: string, result: string, defect: ShapeDefect): boolean {
  const trimmed = result.trim();
  const rejected = defect.kind === "path-form" ? (defect.rawValue ?? defect.spilled) : defect.spilled;
  if (trimmed === formatShapeRejection({ tool: toolName, kind: defect.kind, field: defect.field, rejected })) {
    return true;
  }
  if (defect.kind === "key") {
    const expected = expectedWorkKeyError(toolName, defect.declared);
    return expected !== null && trimmed === expected;
  }
  if (defect.kind === "enum") {
    const expected = expectedWorkEnumError(toolName, defect.field, defect.spilled);
    return expected !== null && trimmed === expected;
  }
  return defect.rawValue !== undefined && trimmed === formatInvalidPathForm(toolName, defect.rawValue);
}

function applyDefectRepair(args: Record<string, unknown>, entry: RepairEntry): Record<string, unknown> | null {
  const next = { ...args };
  if (entry.kind === "key") {
    if (!Object.hasOwn(next, entry.spilled) || next[entry.declared] !== undefined) return null;
    next[entry.declared] = next[entry.spilled];
    delete next[entry.spilled];
    return next;
  }
  if (entry.kind === "enum") {
    if (next[entry.field] !== entry.spilled) return null;
    next[entry.field] = entry.declared;
    return next;
  }
  const raw = next[entry.field];
  if (typeof raw !== "string" || !raw.startsWith(entry.spilled)) return null;
  const rewritten = `${entry.declared}${raw.slice(entry.spilled.length)}`;
  if (!isSafeRelative(rewritten)) return null;
  next[entry.field] = rewritten;
  return next;
}

export function formatRepairMetrics(metrics: RepairMetrics): string {
  return `tool-arg-repairs: repeated_fingerprints=${metrics.repeatedFingerprints} learned=${metrics.learned} applied=${metrics.applied} ambiguous_refused=${metrics.ambiguousRefused} semantic_excluded=${metrics.semanticExcluded} bookkeeping_errors=${metrics.bookkeepingErrors}`;
}

/**
 * Wrap `LoopHostTools` with silent, opt-in catalog-argument repairs.
 * Tool definitions remain untouched; repaired calls always pass through `tools.execute`.
 */
export function wrapToolsWithArgRepairs(tools: RepairableHostTools, opts: WrapArgRepairsOptions): RepairToolsResult {
  const now = opts.now ?? (() => new Date());
  const defsByName = new Map<string, ProviderToolDefinition>();
  const digestsByTool = new Map<string, string>();
  for (const def of tools.definitions) {
    defsByName.set(def.name, def);
    digestsByTool.set(def.name, toolSchemaDigest(def));
  }
  const metrics: RepairMetrics = {
    calls: 0,
    learned: 0,
    applied: 0,
    ambiguousRefused: 0,
    semanticExcluded: 0,
    repeatedFingerprints: 0,
    bookkeepingErrors: 0,
  };
  try {
    opts.store.pruneForSchemas(digestsByTool);
  } catch {
    metrics.bookkeepingErrors += 1;
  }
  const failedFingerprints = new Set<string>();
  let summaryFlushed = false;

  const snapshotMetrics = (): RepairMetrics => ({ ...metrics });

  const execute = async (call: ProviderToolCall, signal?: AbortSignal): Promise<string> => {
    metrics.calls += 1;
    const def = defsByName.get(call.name);
    if (!def) return tools.execute(call, signal);

    let args: Record<string, unknown>;
    try {
      const parsed = JSON.parse(call.arguments);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return tools.execute(call, signal);
      args = parsed as Record<string, unknown>;
    } catch {
      return tools.execute(call, signal);
    }

    const digest = digestsByTool.get(call.name)!;
    const check = classifyShapeDefect(def, args, opts.workTree);
    if (check.ambiguous) {
      metrics.ambiguousRefused += 1;
      return tools.execute(call, signal);
    }

    if (check.defect) {
      let matches: RepairEntry[] = [];
      try {
        matches = opts.store.findMatches({
          tool: call.name,
          schemaDigest: digest,
          kind: check.defect.kind,
          field: check.defect.field,
          spilled: check.defect.spilled,
        });
      } catch {
        metrics.bookkeepingErrors += 1;
      }
      if (matches.length > 1) {
        metrics.ambiguousRefused += 1;
        return tools.execute(call, signal);
      }
      if (matches.length === 1) {
        const entry = matches[0]!;
        if (entry.declared !== check.defect.declared) {
          try {
            opts.store.remove(entry.id);
          } catch {
            metrics.bookkeepingErrors += 1;
          }
          metrics.ambiguousRefused += 1;
          return tools.execute(call, signal);
        }
        const repairedArgs = applyDefectRepair(args, entry);
        if (repairedArgs) {
          const repairedCall: ProviderToolCall = { ...call, arguments: JSON.stringify(repairedArgs) };
          let result: string;
          let succeeded: boolean;
          if (tools.executeWithOutcome) {
            const outcome = await tools.executeWithOutcome(repairedCall, signal);
            result = outcome.text;
            succeeded = outcome.ok;
          } else {
            result = await tools.execute(repairedCall, signal);
            succeeded = isToolCallSuccess(result);
          }
          if (succeeded) {
            try {
              opts.store.recordHit(entry.id);
            } catch {
              metrics.bookkeepingErrors += 1;
            }
            metrics.applied += 1;
          }
          if (opts.onRepair) {
            try {
              opts.onRepair({
                entryId: entry.id,
                tool: call.name,
                kind: entry.kind,
                field: entry.field,
                spilled: entry.spilled,
                declared: entry.declared,
                schemaDigest: digest,
                fingerprint: check.defect.fingerprint,
                succeeded,
                metrics: {
                  repeatedFingerprints: metrics.repeatedFingerprints,
                  applied: metrics.applied,
                  learned: metrics.learned,
                  bookkeepingErrors: metrics.bookkeepingErrors,
                },
              });
            } catch {
              metrics.bookkeepingErrors += 1;
            }
          }
          return result;
        }
      }
    }

    let result: string;
    if (tools.executeWithOutcome) {
      const outcome = await tools.executeWithOutcome(call, signal);
      result = outcome.text;
      if (outcome.ok) return result;
    } else {
      result = await tools.execute(call, signal);
    }

    if (check.defect && matchesShapeRejection(call.name, result, check.defect)) {
      if (failedFingerprints.has(check.defect.fingerprint)) {
        metrics.repeatedFingerprints += 1;
      } else {
        failedFingerprints.add(check.defect.fingerprint);
      }
      try {
        const beforeIds = new Set(opts.store.list().map((e) => e.id));
        const recorded = opts.store.record({
          tool: call.name,
          schemaDigest: digest,
          kind: check.defect.kind,
          field: check.defect.field,
          spilled: check.defect.spilled,
          declared: check.defect.declared,
          evidence: {
            fingerprint: check.defect.fingerprint,
            errorKind: check.defect.errorKind,
            recordedAt: now().toISOString(),
            ...(opts.workId ? { workId: opts.workId } : {}),
          },
        });
        if (!beforeIds.has(recorded.id)) metrics.learned += 1;
      } catch {
        metrics.bookkeepingErrors += 1;
      }
      return result;
    }

    if (isSemanticFailure(result)) {
      metrics.semanticExcluded += 1;
    }

    return result;
  };

  return {
    definitions: tools.definitions,
    execute,
    snapshotMetrics,
    flushSummary(): RepairMetrics | null {
      if (summaryFlushed || metrics.calls === 0) return null;
      summaryFlushed = true;
      const snap = snapshotMetrics();
      if (opts.onSummary) {
        try {
          opts.onSummary({ ...snap, summary: formatRepairMetrics(snap) });
        } catch {
          metrics.bookkeepingErrors += 1;
        }
      }
      return snapshotMetrics();
    },
  };
}
