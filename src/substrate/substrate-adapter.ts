import type { TrustLevel } from "../identity-runtime/contract/types";
import type { MemoryScope } from "../memory/contract";

export type { TrustLevel };

/** A source backed by files under the map root. */
export interface PathsSubstrateSource {
  type: "paths" | "soul"; // reserved: sqlite, graph, mcp, harness_jsonl
  paths: string[];
  trust: TrustLevel;
  weight: number; // 0.0–1.0
  evidenceRequired: boolean;
}

/**
 * A source backed by the agent's own memory store. It has no file path: the
 * adapter reads recent records through the store interface at retrieval time.
 * Bounded by a hard record cap and a character budget, ordered newest first.
 */
export interface MemorySubstrateSource {
  type: "memory";
  /** Record kinds (memory scopes) to include; all kinds when omitted. */
  kinds?: MemoryScope[];
  /** Recency window in days; unbounded when omitted. */
  maxAgeDays?: number;
  /** Hard cap on rendered records; defaults to 12. */
  limit?: number;
  /** Character budget for the rendered block; defaults to 4000. */
  maxChars?: number;
  trust: TrustLevel;
  weight: number; // 0.0–1.0
  /** Keep only records that carry a source reference. */
  evidenceRequired: boolean;
}

export type SubstrateSource = PathsSubstrateSource | MemorySubstrateSource;

/** Where one rendered memory line came from. */
export interface MemoryRecordProvenance {
  id: string;
  kind: string;
  date: string;
  /** The record's provenance reference, when it carries one. */
  reference?: string;
}

export interface ScopeDefinition {
  name: string;
  description: string;
  required: boolean;
  sources: SubstrateSource[];
}

export interface ResolvedFile {
  absolutePath: string;
  relativePath: string;
  scope: string;
  sourceIndex: number;
  trust: TrustLevel;
  weight: number;
  evidenceRequired: boolean;
}

export interface ResolvedScope {
  name: string;
  description: string;
  required: boolean;
  files: ResolvedFile[];
}

export interface EvidenceMetadata {
  confidence?: number;
  provenance?: string;
  episodeId?: string;
  sourceLink?: string;
  parentMemoryId?: string;
}

export type RetrievalStatus =
  | "ok"
  | "missing_scope"
  | "empty"
  | "unsupported_source"
  | "error";

export interface RetrievalResult {
  id: string;
  absolutePath: string;
  relativePath: string;
  content: string;
  scopesMatched: string[];
  sourceIds: string[];
  requestedBy: string[];
  trust: TrustLevel;
  weight: number;
  score?: number;
  evidence?: EvidenceMetadata;
  /** Provenance of each rendered memory line, in render order. */
  memoryProvenance?: MemoryRecordProvenance[];
  status: RetrievalStatus;
}

export interface RetrievalRequest {
  scopes: string[];
  query?: string;
  topK?: number;
  maxTokens?: number;
  requireEvidence?: boolean;
}

export interface ValidationDiagnostic {
  path: string;
  code: string;
  severity: "error" | "warning";
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  diagnostics: ValidationDiagnostic[];
}

export interface SubstrateAdapter {
  agentId: string;
  substrateType: string;

  listScopes(): ScopeDefinition[];
  hasScope(scope: string): boolean;
  resolve(scope: string): ResolvedScope;
  retrieve(request: RetrievalRequest): Promise<RetrievalResult[]>;
  validateMap(): ValidationResult;
}

export type { SubstrateViewLayer } from "./substrate-view";
