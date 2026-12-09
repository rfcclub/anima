import { resolve, join, isAbsolute, sep } from "node:path";
import { realpathSync, readFileSync, statSync } from "node:fs";
import { glob } from "glob";
import { load as parseYaml, CORE_SCHEMA } from "js-yaml";
import type { AgentMemoryEntry, AgentMemoryStore, MemoryScope } from "../memory/contract";
import { parseSoul } from "./soul-parser";
import type { SoulPart } from "./soul-parser";
import {
  type EvidenceMetadata,
  type MemoryRecordProvenance,
  type ResolvedFile,
  type ResolvedScope,
  type RetrievalRequest,
  type RetrievalResult,
  type ScopeDefinition,
  type SubstrateAdapter,
  type SubstrateSource,
  type TrustLevel,
  type ValidationDiagnostic,
  type ValidationResult,
} from "./substrate-adapter";

export interface SubstrateMapV1 {
  version: number;
  agent_id: string;
  substrate_type: string;
  root: string;
  required_scopes?: string[];
  scopes: Record<string, ScopeConfigV1>;
}

export interface ScopeConfigV1 {
  description: string;
  required?: boolean;
  sources: SourceConfigV1[];
}

export interface PathsSourceConfigV1 {
  type: "paths" | "soul";
  paths: string[];
  trust: TrustLevel;
  weight: number;
  evidence_required?: boolean;
}

/**
 * A non-file source: recent records from the agent's own memory store. It has
 * no path because the records are written at runtime (dream sweeps, tool calls,
 * cross-agent threads), not to files under `root`.
 */
export interface MemorySourceConfigV1 {
  type: "memory";
  /** Record kinds (memory scopes) to include; every kind when omitted. */
  kinds?: MemoryScope[];
  /** Recency window in days; unbounded when omitted. */
  max_age_days?: number;
  /** Hard record cap. Defaults to 12. */
  limit?: number;
  /** Character budget for the rendered block. Defaults to 4000. */
  max_chars?: number;
  trust: TrustLevel;
  weight: number;
  evidence_required?: boolean;
}

export type SourceConfigV1 = PathsSourceConfigV1 | MemorySourceConfigV1;

export interface MappedFilesystemAdapterOptions {
  mapPath: string;
  rootOverride?: string;
  /** The agent's memory store; `type: memory` sources read it. */
  memoryStore?: AgentMemoryStore;
}

/** Defaults for a memory source that leaves its bounds implicit. */
const DEFAULT_MEMORY_LIMIT = 12;
const DEFAULT_MEMORY_MAX_CHARS = 4_000;
/** Over-fetch factor: kind/age/evidence filters can drop most of a page. */
const MEMORY_FETCH_FACTOR = 10;
const MEMORY_FETCH_MIN = 50;
const MEMORY_FETCH_MAX = 500;
const MEMORY_SOURCE_FIELDS = new Set([
  "type",
  "kinds",
  "max_age_days",
  "limit",
  "max_chars",
  "trust",
  "weight",
  "evidence_required",
]);

export class MappedFilesystemAdapter implements SubstrateAdapter {
  agentId: string;
  substrateType: string;

  private map: SubstrateMapV1;
  private root: string;
  private realRoot: string;
  /** Synthetic content for soul-type sources keyed by synthetic absolutePath. */
  private soulContent = new Map<string, string>();
  private memoryStore: AgentMemoryStore | undefined;

  constructor(mapContent: string, opts?: MappedFilesystemAdapterOptions) {
    const parsed = JSON.parse(mapContent) as SubstrateMapV1;
    this.map = parsed;
    this.agentId = parsed.agent_id;
    this.substrateType = parsed.substrate_type;
    this.memoryStore = opts?.memoryStore;
    this.root = resolve(opts?.rootOverride ?? resolveHome(parsed.root));
    this.realRoot = this.resolveRoot();
  }

  /** Resolve root to realpath for traversal checks. */
  private resolveRoot(): string {
    try {
      return realpathSync(this.root);
    } catch {
      return this.root;
    }
  }

  listScopes(): ScopeDefinition[] {
    return Object.entries(this.map.scopes).map(([name, cfg]) => ({
      name,
      description: cfg.description,
      required: cfg.required ?? false,
      sources: (cfg.sources ?? []).map(this.normalizeSource),
    }));
  }

  hasScope(scope: string): boolean {
    return scope in this.map.scopes;
  }

  resolve(scope: string): ResolvedScope {
    // Synchronous callers expect a plain object; security checks happen in retrieve() where async is required.
    const cfg = this.map.scopes[scope];
    if (!cfg) {
      return {
        name: scope,
        description: "",
        required: false,
        files: [],
      };
    }

    const files: ResolvedFile[] = [];
    const sources = cfg.sources ?? []; // a scope shaped without `sources` (e.g. Lena's nocturne) contributes nothing
    for (let i = 0; i < sources.length; i++) {
      const source = this.normalizeSource(sources[i]);
      if (source.type === "memory") {
        // Non-file sources are read asynchronously in retrieve(); they contribute no files.
        continue;
      }
      if (source.type === "soul") {
        files.push(...this.resolveSoulSource(scope, i, source));
        continue;
      }
      for (const p of source.paths) {
        if (!isAllowedPath(p)) {
          console.warn(`[substrate] rejected unsafe path in ${scope}: ${p}`);
          continue;
        }
        const absolute = expandDirectoryPath(join(this.root, p), p);
        const matches = glob.sync(absolute, { nodir: true, realpath: true });
        for (const match of matches) {
          if (!isInsideRootSync(match, this.root)) continue;
          const rel = match.slice(this.realRoot.length + 1);
          if (rel.includes("..") || isAbsolute(rel)) continue;
          files.push({
            absolutePath: match,
            relativePath: rel,
            scope,
            sourceIndex: i,
            trust: source.trust,
            weight: source.weight,
            evidenceRequired: source.evidenceRequired,
          });
        }
      }
    }

    return {
      name: scope,
      description: cfg.description,
      required: cfg.required ?? false,
      files,
    };
  }

  private resolveSoulSource(
    scope: string,
    sourceIndex: number,
    source: Extract<SubstrateSource, { paths: string[] }>,
  ): ResolvedFile[] {
    const files: ResolvedFile[] = [];
    for (const p of source.paths) {
      if (!isAllowedPath(p)) {
        console.warn(`[substrate] rejected unsafe soul path in ${scope}: ${p}`);
        continue;
      }
      const absolute = join(this.root, p);
      let content: string;
      try {
        content = readFileSync(absolute, "utf-8");
      } catch (err) {
        console.warn(`[substrate] could not read soul file ${absolute}: ${err}`);
        continue;
      }
      const parts = parseSoul(content);
      for (const part of parts) {
        const id = `soul://${absolute}#${part.scope}`;
        this.soulContent.set(id, part.content);
        files.push({
          absolutePath: id,
          relativePath: `${part.scope}.md`,
          scope: part.scope,
          sourceIndex,
          trust: source.trust,
          weight: source.weight,
          evidenceRequired: source.evidenceRequired,
        });
      }
    }
    return files;
  }

  async retrieve(request: RetrievalRequest): Promise<RetrievalResult[]> {
    const byPath = new Map<string, RetrievalResult>();
    const statusOrder: Record<string, number> = {
      error: 4,
      unsupported_source: 3,
      missing_scope: 2,
      empty: 1,
      ok: 0,
    };

    for (const scope of request.scopes) {
      if (!this.hasScope(scope)) {
        const id = `missing:${scope}`;
        byPath.set(id, {
          id,
          absolutePath: "",
          relativePath: "",
          content: "",
          scopesMatched: [],
          sourceIds: [],
          requestedBy: [],
          trust: "low",
          weight: 0,
          status: "missing_scope",
        });
        continue;
      }

      const resolved = this.resolve(scope);
      const memorySources = this.memorySourceConfigs(scope);
      if (resolved.files.length === 0 && memorySources.length === 0) {
        this.setEmptyScope(byPath, statusOrder, scope);
        continue;
      }

      for (const file of resolved.files) {
        const existing = byPath.get(file.absolutePath);
        if (existing) {
          if (!existing.scopesMatched.includes(scope)) {
            existing.scopesMatched.push(scope);
          }
          existing.weight = Math.max(existing.weight, file.weight);
          existing.trust = higherTrust(existing.trust, file.trust);
          continue;
        }

        try {
          let content: string;
          if (file.absolutePath.startsWith("soul://")) {
            content = this.soulContent.get(file.absolutePath) ?? "";
          } else {
            content = await Bun.file(file.absolutePath).text();
          }
          const evidence = file.evidenceRequired
            ? await extractEvidence(content, file.absolutePath)
            : undefined;

          byPath.set(file.absolutePath, {
            id: file.absolutePath,
            absolutePath: file.absolutePath,
            relativePath: file.relativePath,
            content,
            scopesMatched: [scope],
            sourceIds: [`${scope}:${file.sourceIndex}`],
            requestedBy: [],
            trust: file.trust,
            weight: file.weight,
            evidence,
            status: "ok",
          });
        } catch (err) {
          const id = `error:${file.absolutePath}`;
          byPath.set(id, {
            id,
            absolutePath: file.absolutePath,
            relativePath: file.relativePath,
            content: String(err),
            scopesMatched: [scope],
            sourceIds: [`${scope}:${file.sourceIndex}`],
            requestedBy: [],
            trust: file.trust,
            weight: file.weight,
            status: "error",
          });
        }
      }
      let memoryRendered = false;
      for (let i = 0; i < memorySources.length; i++) {
        const result = await this.retrieveMemorySource(scope, memorySources[i], i);
        if (!result) continue;
        byPath.set(result.id, result);
        memoryRendered = true;
      }
      if (resolved.files.length === 0 && !memoryRendered) {
        this.setEmptyScope(byPath, statusOrder, scope);
      }
    }

    const results = Array.from(byPath.values());
    if (request.requireEvidence) {
      return results.filter(
        (r) => r.status !== "ok" || r.evidence !== undefined || r.content.length === 0
      );
    }
    return results;
  }

  /** Every `type: memory` source declared by a scope, with its source index. */
  private memorySourceConfigs(scope: string): Array<{ index: number; config: MemorySourceConfigV1 }> {
    const sources = (this.map.scopes[scope]?.sources ?? []) as SourceConfigV1[];
    const out: Array<{ index: number; config: MemorySourceConfigV1 }> = [];
    for (let i = 0; i < sources.length; i++) {
      const source = sources[i];
      if (source.type === "memory") out.push({ index: i, config: source });
    }
    return out;
  }

  /**
   * Render one `type: memory` source. Fail-soft by design: a missing, locked or
   * empty store yields null (the scope contributes no content for it) and a
   * warning, never a throw that would block compilation.
   */
  private async retrieveMemorySource(
    scope: string,
    source: { index: number; config: MemorySourceConfigV1 },
  ): Promise<RetrievalResult | null> {
    const { config } = source;
    if (!this.memoryStore) {
      console.warn(`[substrate] scope ${scope} declares a memory source but the agent has no memory store`);
      return null;
    }

    let entries: AgentMemoryEntry[];
    try {
      entries = await this.readRecentMemory(config);
    } catch (err) {
      console.warn(`[substrate] memory source for ${scope} is unavailable: ${err}`);
      return null;
    }
    if (entries.length === 0) {
      console.warn(`[substrate] memory source for ${scope} resolved no records`);
      return null;
    }

    const rendered = renderMemoryRecords(entries, config);
    if (rendered.content.length === 0) {
      console.warn(`[substrate] memory source for ${scope} resolved no records within its bounds`);
      return null;
    }
    return {
      id: `memory://${scope}:${source.index}`,
      absolutePath: `memory://${scope}:${source.index}`,
      relativePath: `memory/${scope}.md`,
      content: rendered.content,
      scopesMatched: [scope],
      sourceIds: [`${scope}:${source.index}`],
      requestedBy: [],
      trust: config.trust,
      weight: config.weight,
      // The rendered lines name their records, so the block carries real
      // provenance even though it has no frontmatter or sidecar file.
      evidence: { provenance: `memory://${scope}:${source.index}` },
      memoryProvenance: rendered.provenance,
      status: "ok",
    };
  }

  /** Recent records through the store interface, filtered and capped. */
  private async readRecentMemory(config: MemorySourceConfigV1): Promise<AgentMemoryEntry[]> {
    const limit = config.limit ?? DEFAULT_MEMORY_LIMIT;
    // Over-fetch: kind, age and evidence filters may drop most of a page.
    const fetch = Math.min(
      MEMORY_FETCH_MAX,
      Math.max(MEMORY_FETCH_MIN, limit * MEMORY_FETCH_FACTOR),
    );
    const entries = await this.memoryStore!.bootstrap({ maxEntries: fetch });
    return selectMemoryRecords(entries, config, limit);
  }

  private setEmptyScope(
    byPath: Map<string, RetrievalResult>,
    statusOrder: Record<string, number>,
    scope: string,
  ): void {
    const id = `empty:${scope}`;
    const existing = byPath.get(id);
    if (existing && !(statusOrder.empty > statusOrder[existing.status])) return;
    byPath.set(id, {
      id,
      absolutePath: "",
      relativePath: "",
      content: "",
      scopesMatched: [scope],
      sourceIds: [],
      requestedBy: [],
      trust: "low",
      weight: 0,
      status: "empty",
    });
  }

  validateMap(): ValidationResult {
    const diagnostics: ValidationDiagnostic[] = [];
    let valid = true;

    if (this.map.version !== 1) {
      diagnostics.push({
        path: "version",
        code: "unsupported_version",
        severity: "error",
        message: `Expected version 1, got ${this.map.version}`,
      });
      valid = false;
    }

    if (!this.map.agent_id) {
      diagnostics.push({
        path: "agent_id",
        code: "missing_agent_id",
        severity: "error",
        message: "agent_id is required",
      });
      valid = false;
    }

    if (!this.map.substrate_type) {
      diagnostics.push({
        path: "substrate_type",
        code: "missing_substrate_type",
        severity: "error",
        message: "substrate_type is required",
      });
      valid = false;
    }

    if (!this.map.root) {
      diagnostics.push({
        path: "root",
        code: "missing_root",
        severity: "error",
        message: "root is required",
      });
      valid = false;
    }

    const required = this.map.required_scopes ?? [];
    for (const rs of ["identity_core", "current_state"]) {
      if (!required.includes(rs)) {
        diagnostics.push({
          path: `required_scopes`,
          code: "missing_required_runtime_scope",
          severity: "error",
          message: `Runtime-required scope ${rs} must be in required_scopes`,
        });
        valid = false;
      }
      if (!(rs in this.map.scopes)) {
        diagnostics.push({
          path: `scopes.${rs}`,
          code: "missing_scope_definition",
          severity: "error",
          message: `Runtime-required scope ${rs} must be defined in scopes`,
        });
        valid = false;
      }
    }

    for (const rs of required) {
      if (!(rs in this.map.scopes)) {
        diagnostics.push({
          path: `scopes.${rs}`,
          code: "required_scope_undefined",
          severity: "error",
          message: `Required scope ${rs} is not defined in scopes`,
        });
        valid = false;
      }
    }

    for (const [name, cfg] of Object.entries(this.map.scopes)) {
      if (!cfg.sources || cfg.sources.length === 0) {
        diagnostics.push({
          path: `scopes.${name}.sources`,
          code: "empty_sources",
          severity: "error",
          message: `Scope ${name} must have at least one source`,
        });
        valid = false;
        continue;
      }

      for (let i = 0; i < cfg.sources.length; i++) {
        const source = cfg.sources[i] as unknown as Record<string, unknown>;
        const prefix = `scopes.${name}.sources[${i}]`;
        const type = source.type;

        if (type !== "paths" && type !== "soul" && type !== "memory") {
          diagnostics.push({
            path: `${prefix}.type`,
            code: "unsupported_source_type",
            severity: "warning",
            message: `Source type ${String(type)} is reserved but not supported in v1`,
          });
          continue;
        }

        if (!["low", "medium", "high"].includes(source.trust as string)) {
          diagnostics.push({
            path: `${prefix}.trust`,
            code: "invalid_trust",
            severity: "error",
            message: `trust must be low, medium, or high`,
          });
          valid = false;
        }

        if (typeof source.weight !== "number" || source.weight < 0 || source.weight > 1) {
          diagnostics.push({
            path: `${prefix}.weight`,
            code: "invalid_weight",
            severity: "error",
            message: `weight must be a number between 0.0 and 1.0`,
          });
          valid = false;
        }

        if (type === "memory") {
          for (const field of Object.keys(source)) {
            if (!MEMORY_SOURCE_FIELDS.has(field)) {
              diagnostics.push({
                path: `${prefix}.${field}`,
                code: "unknown_source_field",
                severity: "error",
                message: `Unknown field "${field}" on a memory source`,
              });
              valid = false;
            }
          }
          const limit = source.limit;
          if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1)) {
            diagnostics.push({
              path: `${prefix}.limit`,
              code: "invalid_limit",
              severity: "error",
              message: `limit must be a positive integer`,
            });
            valid = false;
          }
          const maxChars = source.max_chars;
          if (maxChars !== undefined && (typeof maxChars !== "number" || !Number.isInteger(maxChars) || maxChars < 1)) {
            diagnostics.push({
              path: `${prefix}.max_chars`,
              code: "invalid_max_chars",
              severity: "error",
              message: `max_chars must be a positive integer`,
            });
            valid = false;
          }
          const maxAge = source.max_age_days;
          if (maxAge !== undefined && (typeof maxAge !== "number" || !(maxAge > 0))) {
            diagnostics.push({
              path: `${prefix}.max_age_days`,
              code: "invalid_max_age_days",
              severity: "error",
              message: `max_age_days must be a positive number`,
            });
            valid = false;
          }
          if (source.kinds !== undefined && !Array.isArray(source.kinds)) {
            diagnostics.push({
              path: `${prefix}.kinds`,
              code: "invalid_kinds",
              severity: "error",
              message: `kinds must be a list of memory scopes`,
            });
            valid = false;
          }
          continue;
        }

        const paths = source.paths;
        if (!Array.isArray(paths) || paths.length === 0) {
          diagnostics.push({
            path: `${prefix}.paths`,
            code: "empty_paths",
            severity: "error",
            message: `paths source must have at least one path`,
          });
          valid = false;
        }

        if (source.evidence_required) {
          diagnostics.push({
            path: `${prefix}.evidence_required`,
            code: "evidence_without_provider",
            severity: "warning",
            message: `evidence_required is true; ensure source provides provenance/confidence metadata`,
          });
        }
      }
    }

    return { valid, diagnostics };
  }

  private normalizeSource(source: SourceConfigV1): SubstrateSource {
    if (source.type === "memory") {
      return {
        type: "memory",
        kinds: source.kinds,
        maxAgeDays: source.max_age_days,
        limit: source.limit ?? DEFAULT_MEMORY_LIMIT,
        maxChars: source.max_chars ?? DEFAULT_MEMORY_MAX_CHARS,
        trust: source.trust,
        weight: source.weight,
        evidenceRequired: source.evidence_required ?? false,
      };
    }
    return {
      type: source.type,
      paths: source.paths,
      trust: source.trust,
      weight: source.weight,
      evidenceRequired: source.evidence_required ?? false,
    };
  }
}

/** Newest-first comparator: date descending, id descending to break ties deterministically. */
function byRecencyDesc(a: AgentMemoryEntry, b: AgentMemoryEntry): number {
  const byDate = b.createdAt.localeCompare(a.createdAt);
  return byDate !== 0 ? byDate : b.id.localeCompare(a.id);
}

/**
 * Filter a page of entries down to the records a memory source is allowed to
 * render: requested kinds, recency window, evidence requirement, then the hard
 * record cap. Input order is not trusted; the result is newest first.
 */
function selectMemoryRecords(
  entries: AgentMemoryEntry[],
  config: MemorySourceConfigV1,
  limit: number,
): AgentMemoryEntry[] {
  const kinds = config.kinds;
  const cutoff =
    config.max_age_days === undefined
      ? undefined
      : Date.now() - config.max_age_days * 24 * 60 * 60 * 1000;
  return entries
    .filter((entry) => (kinds && kinds.length > 0 ? kinds.includes(entry.scope) : true))
    .filter((entry) => {
      if (cutoff === undefined) return true;
      const at = Date.parse(entry.createdAt);
      return Number.isNaN(at) ? false : at >= cutoff;
    })
    .filter((entry) => (config.evidence_required ? hasSourceReference(entry) : true))
    .sort(byRecencyDesc)
    .slice(0, limit);
}

/** A record carries evidence when it names where it came from. */
function hasSourceReference(entry: AgentMemoryEntry): boolean {
  return typeof entry.source === "string" && entry.source.trim().length > 0;
}

/**
 * Render selected records as one bounded markdown block. Each line keeps the
 * record's id, kind and date so the compiled view can show provenance. The
 * character budget is a hard cap: a line that does not fit is truncated rather
 * than dropped silently mid-record, and no line is added after it.
 */
function renderMemoryRecords(
  entries: AgentMemoryEntry[],
  config: MemorySourceConfigV1,
): { content: string; provenance: MemoryRecordProvenance[] } {
  const maxChars = config.max_chars ?? DEFAULT_MEMORY_MAX_CHARS;
  const lines: string[] = [];
  const provenance: MemoryRecordProvenance[] = [];
  let used = 0;
  for (const entry of entries) {
    const line = `- [${entry.scope}] ${entry.content.trim()} (id: ${entry.id}, ${entry.createdAt})`;
    const separator = lines.length === 0 ? 0 : 1;
    if (used + separator + line.length <= maxChars) {
      lines.push(line);
      used += separator + line.length;
    } else {
      const room = maxChars - used - separator;
      if (room > 0) {
        lines.push(line.slice(0, room));
        used += separator + room;
      }
      break;
    }
    provenance.push({ id: entry.id, kind: entry.scope, date: entry.createdAt });
  }
  return { content: lines.join("\n"), provenance };
}

const GLOB_CHARS = /[*?{}[\]]/;

/**
 * A bare directory path (e.g. "0_SOUL/", no glob metacharacters) matches
 * nothing under glob.sync's { nodir: true } — the directory entry itself
 * gets filtered out and nothing recurses into it. Source maps declare
 * whole directories to mean "this whole area of substrate" (see the
 * substrate-view-layer archived intent's original `substrate/0_SOUL` example),
 * so expand such paths into a recursive glob.
 */
function expandDirectoryPath(absolute: string, originalPath: string): string {
  if (GLOB_CHARS.test(originalPath)) return absolute;
  try {
    if (statSync(absolute).isDirectory()) {
      return join(absolute, "**", "*");
    }
  } catch {
    // literal path doesn't exist on disk; let glob.sync report zero matches
  }
  return absolute;
}

function isAllowedPath(p: string): boolean {
  if (isAbsolute(p)) return false;
  const parts = p.split(/[\\/]/);
  return !parts.some((part) => part === ".." || part.startsWith("../") || part === "~");
}

function isInsideRootSync(match: string, root: string): boolean {
  try {
    const realMatch = realpathSync(match);
    const realRoot = realpathSync(root);
    const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
    return realMatch === realRoot || realMatch.startsWith(prefix);
  } catch {
    return false;
  }
}

function resolveHome(input: string): string {
  if (input.startsWith("~/")) {
    return join(process.env.HOME ?? "/", input.slice(2));
  }
  return input;
}

function higherTrust(a: TrustLevel, b: TrustLevel): TrustLevel {
  const order: TrustLevel[] = ["low", "medium", "high"];
  return order[Math.max(order.indexOf(a), order.indexOf(b))];
}

async function extractEvidence(content: string, path: string): Promise<EvidenceMetadata | undefined> {
  const frontmatter = parseFrontmatter(content);
  if (frontmatter) {
    return {
      confidence: frontmatter.confidence,
      provenance: frontmatter.provenance ?? path,
      episodeId: frontmatter.episode_id,
      sourceLink: frontmatter.source_link,
      parentMemoryId: frontmatter.parent_memory_id,
    };
  }

  const sidecarPath = `${path}.meta.json`;
  try {
    const raw = await Bun.file(sidecarPath).text();
    const sidecar = JSON.parse(raw);
    return {
      confidence: sidecar.confidence,
      provenance: sidecar.provenance ?? path,
      episodeId: sidecar.episode_id,
      sourceLink: sidecar.source_link,
      parentMemoryId: sidecar.parent_memory_id,
    };
  } catch {
    return undefined;
  }
}

function parseFrontmatter(content: string): Record<string, any> | undefined {
  if (!content.startsWith("---")) return undefined;
  const end = content.indexOf("---", 3);
  if (end === -1) return undefined;
  const yamlBlock = content.slice(3, end);
  try {
    const parsed = parseYaml(yamlBlock, { schema: CORE_SCHEMA });
    if (parsed === null || parsed === undefined) return undefined;
    if (typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, any>;
    return undefined;
  } catch {
    return undefined;
  }
}
