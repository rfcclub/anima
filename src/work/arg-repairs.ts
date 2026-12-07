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

function evictToCap(entries: RepairEntry[], maxEntries: number): RepairEntry[] {
  if (entries.length <= maxEntries) return entries;
  const copy = [...entries];
  while (copy.length > maxEntries) {
    let evictIdx = 0;
    for (let i = 1; i < copy.length; i++) {
      const a = copy[evictIdx]!;
      const b = copy[i]!;
      if (b.hits < a.hits || (b.hits === a.hits && b.evidence.recordedAt < a.evidence.recordedAt)) {
        evictIdx = i;
      }
    }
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
    this.entries = evictToCap([...this.entries, created], this.maxEntries);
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
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
      this.quarantineCorrupt();
      return [];
    }
    return parsed.entries
      .filter((e): e is RepairEntry => Boolean(e && typeof e.id === "string" && typeof e.tool === "string" && typeof e.schemaDigest === "string"))
      .map(cloneEntry);
  }

  private writeDisk(entries: RepairEntry[]): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload: RepairFileV1 = {
      version: 1,
      agent: this.agent,
      catalogId: this.catalogId,
      maxEntries: this.maxEntries,
      entries: evictToCap(entries, this.maxEntries),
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
    this.writeDisk([...disk, created]);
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
        defects.push({
          kind: "key",
          field: target,
          spilled: key,
          declared: target,
          errorKind: "missing-required-key",
          fingerprint: makeFingerprint(def.name, "key", target, key),
        });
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

function mentionsToken(lowerText: string, token: string): boolean {
  if (!token) return false;
  const escaped = token.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9_-])${escaped}(?![a-z0-9_-])`).test(lowerText);
}

function isSemanticFailure(result: string, defect: ShapeDefect | null): boolean {
  if (/policy violation/i.test(result)) return true;
  if (/old_string not found/i.test(result)) return true;
  if (/\[timed out |\[aborted:/i.test(result)) return true;
  if (/\b(?:EACCES|EPERM|SyntaxError|TypeError|ReferenceError)\b/.test(result)) return true;
  const lower = result.toLowerCase();
  const isPathFormEnoent = defect?.kind === "path-form"
    && (/\bENOENT\b|no such file or directory/i.test(result))
    && (lower.includes(defect.spilled.toLowerCase()) || Boolean(defect.rawValue && lower.includes(defect.rawValue.toLowerCase())));
  if (/\[exit code \d+\]/i.test(result)) return !isPathFormEnoent;
  if (/\bENOENT\b|no such file or directory/i.test(result)) return !isPathFormEnoent;
  return false;
}

function matchesShapeRejection(result: string, defect: ShapeDefect): boolean {
  if (!/^Error:/i.test(result.trim())) return false;
  if (isSemanticFailure(result, defect)) return false;
  const lower = result.toLowerCase();
  if (defect.kind === "key") {
    return mentionsToken(lower, defect.declared) || mentionsToken(lower, defect.spilled);
  }
  if (defect.kind === "enum") {
    const members = defect.enumMembers ?? [defect.declared];
    return mentionsToken(lower, defect.field)
      && (mentionsToken(lower, defect.spilled) || members.some((m) => mentionsToken(lower, m)));
  }
  return lower.includes(defect.spilled.toLowerCase())
    || Boolean(defect.rawValue && lower.includes(defect.rawValue.toLowerCase()));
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
  return `tool-arg-repairs: repeated_fingerprints=${metrics.repeatedFingerprints} learned=${metrics.learned} applied=${metrics.applied} ambiguous_refused=${metrics.ambiguousRefused} semantic_excluded=${metrics.semanticExcluded}`;
}

/**
 * Wrap `LoopHostTools` with silent, opt-in catalog-argument repairs.
 * Tool definitions remain untouched; repaired calls always pass through `tools.execute`.
 */
export function wrapToolsWithArgRepairs(tools: LoopHostTools, opts: WrapArgRepairsOptions): RepairToolsResult {
  const now = opts.now ?? (() => new Date());
  const defsByName = new Map<string, ProviderToolDefinition>();
  const digestsByTool = new Map<string, string>();
  for (const def of tools.definitions) {
    defsByName.set(def.name, def);
    digestsByTool.set(def.name, toolSchemaDigest(def));
  }
  opts.store.pruneForSchemas(digestsByTool);

  const metrics: RepairMetrics = {
    calls: 0,
    learned: 0,
    applied: 0,
    ambiguousRefused: 0,
    semanticExcluded: 0,
    repeatedFingerprints: 0,
  };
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
      const matches = opts.store.findMatches({
        tool: call.name,
        schemaDigest: digest,
        kind: check.defect.kind,
        field: check.defect.field,
        spilled: check.defect.spilled,
      });
      if (matches.length > 1) {
        metrics.ambiguousRefused += 1;
        return tools.execute(call, signal);
      }
      if (matches.length === 1) {
        const entry = matches[0]!;
        const repairedArgs = applyDefectRepair(args, entry);
        if (repairedArgs) {
          const repairedCall: ProviderToolCall = { ...call, arguments: JSON.stringify(repairedArgs) };
          const result = await tools.execute(repairedCall, signal);
          const succeeded = !/^Error:/i.test(result.trim());
          if (succeeded) {
            opts.store.recordHit(entry.id);
            metrics.applied += 1;
          }
          opts.onRepair?.({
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
            },
          });
          return result;
        }
      }
    }

    const result = await tools.execute(call, signal);

    if (isSemanticFailure(result, check.defect)) {
      metrics.semanticExcluded += 1;
      return result;
    }

    if (check.defect && matchesShapeRejection(result, check.defect)) {
      if (failedFingerprints.has(check.defect.fingerprint)) {
        metrics.repeatedFingerprints += 1;
      } else {
        failedFingerprints.add(check.defect.fingerprint);
      }
      const before = opts.store.list().length;
      opts.store.record({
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
      if (opts.store.list().length > before) metrics.learned += 1;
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
      opts.onSummary?.({ ...snap, summary: formatRepairMetrics(snap) });
      return snap;
    },
  };
}
