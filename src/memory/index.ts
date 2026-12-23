export type { MemoryAdapter, MemoryEntry, RecallOptions } from "./adapter";
export type { Store } from "./jsonl-store";
export { SqliteStore } from "./sqlite-store";
export { NullMemoryAdapter } from "./null-adapter";
export { SharedMemoryAdapter } from "./shared-adapter";
export { CustomMemoryAdapter } from "./custom-adapter";
export { ThreadStore } from "./thread-store";
export { AnimaEntityStore } from "./anima-entity-store";
export type { Neuron, Synapse, SearchResult } from "./anima-entity-store";

// Retention policy and embedding egress decision
export {
  DEFAULT_RETENTION,
  RETENTION_EXEMPT_SCOPES,
  daysAgo,
  previewMemoryRetention,
  runMemoryRetention,
} from "./retention";
export type {
  RetentionFailure,
  RetentionPolicy,
  RetentionReport,
  RunRetentionOptions,
} from "./retention";
export {
  NO_EGRESS_SCOPES,
  effectiveScope,
  isHeldScope,
  mayLeaveMachine,
  storedScopeMarkers,
} from "./embedding-policy";
export type { ResolvedScopeMarkers, StoredScopeMarkers } from "./embedding-policy";

// Cross-session memory contracts
export type {
  AgentMemoryEntry,
  AgentMemoryStore,
  MemoryScope,
  RecallOptions as ContractRecallOptions,
  BootstrapOptions,
  AgentBootHooks,
} from "./contract";

// Core agent memory backends
export { HttpMemoryAdapter } from "./http-memory-adapter";
export { DedicatedEpisodicStore, expandHomePath } from "./dedicated-episodic-store";
export type { DedicatedEpisodicStoreOptions } from "./dedicated-episodic-store";
export { GraphMemoryAdapter } from "./graph-memory-adapter";
export { createGraphMemoryAdapter } from "./graph-memory-adapter";
export type { ExecFn, ExecResult, GraphMemoryAdapterOptions } from "./graph-memory-adapter";

// Memory store registry
export { createAgentMemoryStore } from "./store-registry";
export { MemoryWriteError } from "./errors";
