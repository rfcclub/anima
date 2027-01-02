import yaml from "js-yaml";
import { BudgetConfigError, parseBudgetBlock, type BudgetOverrides } from "../cost/budget";
import type { SkillsConfig } from "../skills/types";

export type { SkillsConfig };

export type ProviderType = string;
export type PermissionMode = "plan" | "edit" | "auto";
export type TaskMode = "chatting" | "programming" | "image" | "private" | "philosophy" | "creative";
export type ProviderApi = "openai-completions" | "anthropic-messages" | "openai-responses" | "generic";
export type ModelRef = `${string}@${string}`;

export interface ProviderModelDef {
  id: string;
  label?: string;
  extraParams?: Record<string, unknown>;
  /** reasoning_effort values this model accepts per request (OpenAI-compatible chat). Absent: a request value is never sent. */
  reasoningEfforts?: string[];
  /** Windows where the provider charges the peak rate for this model; the router tries it last inside one. */
  peakWindows?: PeakWindow[];
}

/** Days are sun..sat; start inclusive, end exclusive, HH:MM in the fixed utcOffset (+08:00). */
export interface PeakWindow {
  days: string[];
  start: string;
  end: string;
  utcOffset: string;
}

export interface ProviderDef {
  id: string;
  label: string;
  baseUrl: string;
  api: ProviderApi;
  apiKey: string;
  models: ProviderModelDef[];
  endpoint?: string;
  headers?: Record<string, string>;
  extraParams?: Record<string, unknown>;
  /** design.md §5.2: explicit per-endpoint opt-in for the shared-speech
   *  capability. Default false — syntactic OpenAI compatibility alone does
   *  not certify an endpoint's history/session isolation. */
  sharedSafe?: boolean;
}

export type ModeMap = Record<TaskMode, ModelRef[]>;

export interface ProviderConfig {
  type: ProviderType;
  model?: string;
  modeMap?: Partial<ModeMap>;
  /** Retry count for this provider before falling back (default: 3). */
  retry?: number;
  /** Ordered fallback chain — providers to try if this one fails. */
  fallback?: FallbackProviderRef[];
}

/** A fallback provider reference in an agent's provider config. */
export interface FallbackProviderRef {
  model: string;
  type: string;
  retry?: number;
}

export interface McpServerConfig {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface McpConfig {
  servers: McpServerConfig[];
}

export interface ToolPolicy {
  allowedRoots: string[];
  readOnlyRoots?: string[];
  allowedTools?: string[];
  /** The `anima_github` actions this session may call (#280). Absent: no session allowlist applies, which is a
   *  host-side path (publisher, review poster) whose actions the host chooses and no model does. */
  allowedGithubActions?: string[];
  deniedPatterns?: string[];
  /** Rollout flag for path/pattern enforcement. Default `warn` (#751): log violations, change nothing. */
  enforce?: PolicyEnforceMode;
}

export type PolicyEnforceMode = "off" | "warn" | "block";

/** The mode a room gets when its `policy` block declares no `enforce` (#751). */
export const DEFAULT_POLICY_ENFORCE: PolicyEnforceMode = "warn";

export interface SessionConfig {
  defaultMode: PermissionMode;
  autoModeOptIn: boolean;
  /** Token threshold for castle compaction; the loader's default (60,000) applies when config.yaml omits it. */
  compactThreshold: number;
  /** True only when config.yaml named `session.compactThreshold`; absent, `compactThreshold` is the default. */
  compactThresholdExplicit?: boolean;
  /** Max response tokens — the provider's reply cap, not the context window. */
  maxTokens?: number;
  /** The model's context window when the room names one; the talk path derives its compaction trigger T from it. */
  contextWindow?: number;
  /** Token budget for the substrate section of the compiled prompt (default 2000). */
  substrateViewMaxTokens?: number;
  /** End this agent's idle conversational sessions after the nightly consolidation. Default true. */
  resetAfterDream?: boolean;
  /** Idle threshold for that reset; a session with a newer turn is left alone. Default 30 minutes. */
  resetIdleMs?: number;
  /** Age at which the next `anima talk` closes this agent's open talk session and starts a fresh one. Default one day. */
  talkRotateAgeMs?: number;
  /** Turn count at which the next `anima talk` rotates the open talk session. Default 200. */
  talkRotateTurns?: number;
}

export interface BootConfig {
  gene: string;
  soul?: string;
  sessionContext: SessionContextItem[];
  additionalSessionContext?: SessionContextItem[];
  extraActions?: ExtraAction[];
  additional?: string[];
}

export interface SessionContextItem {
  path: string;
  label?: string;
  maxChars?: number;
}

export interface ExtraAction {
  label: string;
  run: string;
}

export type RecallMode = "normal" | "semantic" | "neural";

/** Which memory store serves an agent. Registries key on this, never on the agent name. */
/** A backend id is a lowercase slug. The store registry decides which ids it serves and rejects the rest. */
export type MemoryBackend = string;
const MEMORY_BACKEND_ID = /^[a-z][a-z0-9-]*$/;

export interface MemoryConfig {
  /** Memory backend. Default: derived from `type` and `crossSessionBootstrap` (unchanged behaviour). */
  backend?: MemoryBackend;
  type?: "module" | "custom" | "shared";
  adapterModule?: string;
  substrateDir?: string;
  entityScript?: string;
  recallMode?: RecallMode;
  recentDays?: number;
  topK?: number;
  fallback?: boolean;
  /** Enable per-agent cross-session memory bootstrap. Default false. */
  crossSessionBootstrap?: boolean;
  /** Recall scope for per-turn memory recall. "full" | "pin" | "none". Default "full" for cognitive agents. */
  recallScope?: "full" | "pin" | "none";
  /** Pilot: also recall from this Hindsight bank beside the normal adapter. Recall only, never blocks a turn. */
  hindsightBank?: string;
  /** Also retain this agent's reflections and review verdicts to Hindsight. Default false. */
  hindsightRetain?: boolean;
  /** Opt in to Hindsight-primary recall across all recall paths and automatic retain on memory writes. Default false. */
  hindsightPrimary?: boolean;
  /** Wait for the Hindsight leg before giving up on it. Default 6000. */
  hindsightTimeoutMs?: number;
  /** Rows the Hindsight leg may add on top of the normal topK rows. Default 2. */
  hindsightTopK?: number;
  /**
   * Route this agent's episodic memory to a dedicated backend database instead
   * of the per-agent `~/.anima/agents/<agent>/memory.db`. `agent` is the row
   * owner written into the backend; `dbPath` is the backend database file.
   * When set, no memory is written to or read from the per-agent store.
   */
  dedicatedStore?: DedicatedStoreConfig;
}

export interface DedicatedStoreConfig {
  /** Row owner name recorded on every memory written to the dedicated backend. */
  agent: string;
  /** Absolute (or `~`-prefixed) path to the dedicated backend database. */
  dbPath: string;
}

export type GateProfile = "gentle" | "standard" | "full";

export interface GateConfig {
  model?: string;
  fallbackModel?: string;
  threshold: number;
  peerReview: boolean;
  profile: GateProfile;
}

export interface ContextManagementConfig {
  mode: "flat" | "branching";
  tokenBudget?: number;
  protectedWindow?: number;
  summarizeThreshold?: number;
  stubThreshold?: number;
  ftsHotK?: number;
  summaryModel?: string;
}

export interface RoomIdentity {
  name: string;
  label: string;
  /** 1-2 sentence identity anchor injected at the recency boundary to prevent drift. */
  identityAnchor?: string;
}

/** Room-level cartridge preferences — all optional; no block keeps today's behaviour. */
export interface CartridgesConfig {
  /** Always-on cartridge names. */
  universal?: string[];
  /** Tie-break preference for cartridge names. */
  defaults?: string[];
  /** Cartridge name preferred on a turn with no stronger signal. */
  defaultRole?: string;
  /** Cartridge name or category the agent picks for itself. */
  selfSelect?: string;
  /** Per-turn cartridge token budget. */
  budgetTokens?: number;
  /** Legacy path: category -> keywords. */
  taskPatterns?: Record<string, string[]>;
}

/** Asynchronous tool calls (#1469). Off by default; with it off, behavior and stored history are unchanged. */
export interface AsyncToolsConfig {
  enabled?: boolean;
  /** A call still running after this returns "still running" with a job id. Default 15000. */
  thresholdMs?: number;
  /** Calls inside the threshold window at once. Default 4. */
  maxWindow?: number;
  /** Jobs promoted to the background at once. Default 4. */
  maxPromoted?: number;
  /** A job running longer than this is stopped. Default 300000. */
  jobTimeoutMs?: number;
  /** A job result longer than this is cut. Default 32000. */
  outputCap?: number;
  /** The longest one background_jobs_wait may block. Default 60000. */
  waitMaxMs?: number;
  /** How long a turn waits for its jobs before it cancels or hands them over. Default 30000. */
  endWaitMs?: number;
}

export interface RoomConfig {
  identity: RoomIdentity;
  provider: ProviderConfig;
  policy: ToolPolicy;
  session: SessionConfig;
  boot: BootConfig;
  gate?: GateConfig;
  memory?: MemoryConfig;
  mcp?: McpConfig;
  contextManagement?: ContextManagementConfig;
  reflection?: ReflectionConfig;
  continuity?: ContinuityConfig;
  cartridges?: CartridgesConfig;
  /** Optional Agent Skills (agentskills.io) configuration. Off by default. */
  skills?: SkillsConfig;
  /** Optional asynchronous tool calls. Off by default. */
  asyncTools?: AsyncToolsConfig;
  /** Daily budget cap for this agent (anima #30); fields it leaves out come from the colony default. */
  budget?: BudgetOverrides;
}

/** Phase 0 (`continuity-ports`): opt-in IncarnationPort.join() call site. Default off. */
export interface ContinuityConfig {
  incarnationPort?: boolean;
  /** Phase 1: use an injected IdentityRuntime only after exact prompt parity passes. */
  identityRuntime?: boolean;
  /** Selects the continuity service config (a tenant id) instead of a class per agent. */
  tenant?: string;
}

export interface ReflectionConfig {
  enabled: boolean;
  intervalMs: number;
  urgencyThreshold?: number;
}

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigValidationError";
  }
}

export function loadRoomConfig(yamlText: string): RoomConfig {
  return parseRoomConfig(yaml.load(yamlText));
}

/** Detect default inheritance in a valid room config before normalization hides it. */
export function inheritsToolPolicyEnforce(yamlText: string): boolean {
  const parsed = yaml.load(yamlText);
  parseRoomConfig(parsed);
  return isRecord(parsed) && isRecord(parsed.policy) && parsed.policy.enforce === undefined;
}

function parseRoomConfig(parsed: unknown): RoomConfig {
  if (!isRecord(parsed)) {
    throw new ConfigValidationError("config must be a YAML object");
  }

  const identity = requireRecord(parsed, "identity");
  const provider = requireRecord(parsed, "provider");
  const policy = requireRecord(parsed, "policy");
  const session = requireRecord(parsed, "session");
  const boot = requireRecord(parsed, "boot");
  const gate = parsed.gate;
  const memory = parsed.memory;
  const mcp = parsed.mcp;

  const name = requireString(identity, "identity.name");
  const label = requireString(identity, "identity.label");
  const providerType = requireProviderType(provider, "provider.type");
  const allowedRoots = requireStringArray(policy, "policy.allowedRoots");
  const defaultMode = requirePermissionMode(session, "session.defaultMode");
  const gene = requireString(boot, "boot.gene");
  const sessionContext = requireSessionContextArray(boot, "boot.sessionContext");

  const autoModeOptIn = readBoolean(session, "session.autoModeOptIn", false);
  const configThreshold = readNumber(session, "session.compactThreshold");
  const allowedTools = readStringArray(policy, "policy.allowedTools");
  if (autoModeOptIn && allowedTools === undefined) {
    throw new ConfigValidationError("allowedTools required when autoModeOptIn is true");
  }

  return {
    identity: { name, label, identityAnchor: readString(identity, "identity.identityAnchor") },
    provider: {
      type: providerType,
      model: readString(provider, "provider.model"),
      modeMap: readModeMap(provider, "provider.modeMap"),
      retry: readNumber(provider, "provider.retry"),
      fallback: readFallbackArray(provider, "provider.fallback"),
    },
    policy: {
      allowedRoots,
      readOnlyRoots: readStringArray(policy, "policy.readOnlyRoots") ?? [],
      allowedTools,
      deniedPatterns: readDeniedPatterns(policy, "policy.deniedPatterns"),
      enforce: readEnforceMode(policy, "policy.enforce"),
    },
    session: {
      defaultMode,
      autoModeOptIn,
      compactThreshold: configThreshold ?? 60000,
      // Only a positive value the room actually named counts as an override of the talk path's window-derived T; the
      // 60,000 default above is not one, so an explicit 60000 stays distinguishable from an absent key.
      ...(configThreshold === undefined || !(configThreshold > 0) ? {} : { compactThresholdExplicit: true }),
      maxTokens: readNumber(session, "session.maxTokens"),
      contextWindow: readNumber(session, "session.contextWindow"),
      substrateViewMaxTokens: readNumber(session, "session.substrateViewMaxTokens"),
      resetAfterDream: readOptionalBoolean(session, "session.resetAfterDream"),
      resetIdleMs: readNumber(session, "session.resetIdleMs"),
      talkRotateAgeMs: readNumber(session, "session.talkRotateAgeMs"),
      talkRotateTurns: readNumber(session, "session.talkRotateTurns"),
    },
    boot: {
      gene,
      soul: readString(boot, "boot.soul"),
      sessionContext,
      additionalSessionContext: readSessionContextArray(boot, "boot.additionalSessionContext"),
      extraActions: readExtraActions(boot, "boot.extraActions"),
      additional: readStringArray(boot, "boot.additional"),
    },
    gate: isRecord(gate) ? readGateConfig(gate, "gate") : undefined,
    memory: isRecord(memory)
      ? {
          backend: readMemoryBackend(memory, "memory.backend"),
          type: readString(memory, "memory.type") as any,
          adapterModule: readString(memory, "memory.adapterModule"),
          substrateDir: readString(memory, "memory.substrateDir"),
          entityScript: readString(memory, "memory.entityScript"),
          recallMode: readRecallMode(memory, "memory.recallMode"),
          recentDays: readNumber(memory, "memory.recentDays"),
          topK: readNumber(memory, "memory.topK"),
          fallback: readOptionalBoolean(memory, "memory.fallback"),
          crossSessionBootstrap: readOptionalBoolean(memory, "memory.crossSessionBootstrap"),
          recallScope: readRecallScope(memory, "memory.recallScope"),
          hindsightBank: readString(memory, "memory.hindsightBank"),
          hindsightRetain: readOptionalBoolean(memory, "memory.hindsightRetain"),
          hindsightPrimary: readOptionalBoolean(memory, "memory.hindsightPrimary"),
          hindsightTimeoutMs: readNumber(memory, "memory.hindsightTimeoutMs"),
          hindsightTopK: readNumber(memory, "memory.hindsightTopK"),
          dedicatedStore: isRecord(readAtPath(memory, "memory.dedicatedStore"))
            ? readDedicatedStore(memory, "memory.dedicatedStore")
            : undefined,
        }
      : undefined,
    mcp: isRecord(mcp) ? readMcpConfig(mcp, "mcp") : undefined,
    budget: readBudget(parsed.budget),
    contextManagement: isRecord(parsed.contextManagement) ? readContextManagementConfig(parsed.contextManagement, "contextManagement") : undefined,
    reflection: isRecord(parsed.reflection)
      ? {
          enabled: readOptionalBoolean(parsed.reflection as Record<string,unknown>, "reflection.enabled") ?? false,
          intervalMs: readNumber(parsed.reflection as Record<string,unknown>, "reflection.intervalMs") ?? 3600000,
          urgencyThreshold: readNumber(parsed.reflection as Record<string,unknown>, "reflection.urgencyThreshold"),
        }
      : undefined,
    continuity: isRecord(parsed.continuity)
      ? {
          incarnationPort: readOptionalBoolean(parsed.continuity as Record<string, unknown>, "continuity.incarnationPort"),
          identityRuntime: readOptionalBoolean(parsed.continuity as Record<string, unknown>, "continuity.identityRuntime"),
          tenant: readString(parsed.continuity as Record<string, unknown>, "continuity.tenant"),
        }
      : undefined,
    cartridges: readCartridgesConfig(parsed.cartridges, "cartridges"),
    skills: readSkillsConfig(parsed.skills, "skills"),
  };
}

function readSkillsConfig(value: unknown, path: string): SkillsConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  return withoutUndefined({
    enabled: readOptionalBoolean(value, `${path}.enabled`),
    projectDirs: readStringArray(value, `${path}.projectDirs`),
    userDirs: readStringArray(value, `${path}.userDirs`),
    enabledSkills: readStringArray(value, `${path}.enabledSkills`),
    trustedWorkspace: readOptionalBoolean(value, `${path}.trustedWorkspace`),
    cleanProfile: readOptionalBoolean(value, `${path}.cleanProfile`),
  });
}

function readCartridgesConfig(value: unknown, path: string): CartridgesConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  return withoutUndefined({
    universal: readStringArray(value, `${path}.universal`),
    defaults: readStringArray(value, `${path}.defaults`),
    defaultRole: readNullableString(value, `${path}.defaultRole`),
    selfSelect: readNullableString(value, `${path}.selfSelect`),
    budgetTokens: readNumber(value, `${path}.budgetTokens`),
    taskPatterns: readTaskPatterns(value, `${path}.taskPatterns`),
  });
}

function readTaskPatterns(parent: Record<string, unknown>, path: string): Record<string, string[]> | undefined {
  const value = readAtPath(parent, path);
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  const patterns: Record<string, string[]> = {};
  for (const [category, keywords] of Object.entries(value)) {
    if (!Array.isArray(keywords) || keywords.some((keyword) => typeof keyword !== "string")) {
      throw new ConfigValidationError(`invalid field: ${path}.${category}`);
    }
    patterns[category] = keywords as string[];
  }
  return patterns;
}

function readNullableString(parent: Record<string, unknown>, path: string): string | undefined {
  const value = readAtPath(parent, path);
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  return value;
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) delete value[key];
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(parent: Record<string, unknown>, path: string): Record<string, unknown> {
  const value = parent[path];
  if (!isRecord(value)) {
    throw new ConfigValidationError(`missing required field: ${path}`);
  }
  return value;
}

function requireString(parent: Record<string, unknown>, path: string): string {
  const value = readAtPath(parent, path);
  if (typeof value !== "string" || value.length === 0) {
    throw new ConfigValidationError(`missing required field: ${path}`);
  }
  return value;
}

function readString(parent: Record<string, unknown>, path: string): string | undefined {
  const value = readAtPath(parent, path);
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  return value;
}

function readBoolean(parent: Record<string, unknown>, path: string, defaultValue: boolean): boolean {
  const value = readAtPath(parent, path);
  if (value === undefined) {
    return defaultValue;
  }
  if (typeof value !== "boolean") {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  return value;
}

function readOptionalBoolean(parent: Record<string, unknown>, path: string): boolean | undefined {
  const value = readAtPath(parent, path);
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  return value;
}

function readNumber(parent: Record<string, unknown>, path: string): number | undefined {
  const value = readAtPath(parent, path);
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  return value;
}

function requireSessionContextArray(parent: Record<string, unknown>, path: string): SessionContextItem[] {
  const value = readSessionContextArray(parent, path);
  if (value === undefined) {
    throw new ConfigValidationError(`missing required field: ${path}`);
  }
  if (value.length === 0) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  return value;
}

function readSessionContextArray(parent: Record<string, unknown>, path: string): SessionContextItem[] | undefined {
  const value = readAtPath(parent, path);
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  return value.map((item, index) => readSessionContextItem(item, `${path}.${index}`));
}

function readSessionContextItem(value: unknown, path: string): SessionContextItem {
  if (typeof value === "string") {
    if (value.length === 0) throw new ConfigValidationError(`invalid field: ${path}`);
    return { path: value };
  }
  if (!isRecord(value)) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }

  if (typeof value.path !== "string" || value.path.length === 0) {
    throw new ConfigValidationError(`missing required field: ${path}.path`);
  }
  if (value.label !== undefined && typeof value.label !== "string") {
    throw new ConfigValidationError(`invalid field: ${path}.label`);
  }
  if (value.maxChars !== undefined && typeof value.maxChars !== "number") {
    throw new ConfigValidationError(`invalid field: ${path}.maxChars`);
  }

  return {
    path: value.path,
    label: value.label,
    maxChars: typeof value.maxChars === "number" ? value.maxChars : undefined,
  };
}

function readExtraActions(parent: Record<string, unknown>, path: string): ExtraAction[] | undefined {
  const value = readAtPath(parent, path);
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  return value.map((item, index) => readExtraAction(item, `${path}.${index}`));
}

function readExtraAction(value: unknown, path: string): ExtraAction {
  if (!isRecord(value)) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }

  // Shorthand: { LabelName: "command" } → { label: "LabelName", run: "command" }
  if (value.label === undefined) {
    const keys = Object.keys(value);
    if (keys.length === 1 && typeof value[keys[0]] === "string") {
      return { label: keys[0], run: value[keys[0]] as string };
    }
  }

  if (typeof value.label !== "string" || value.label.length === 0) {
    throw new ConfigValidationError(`missing required field: ${path}.label`);
  }
  if (typeof value.run !== "string" || value.run.length === 0) {
    throw new ConfigValidationError(`missing required field: ${path}.run`);
  }

  return { label: value.label, run: value.run };
}

function requireStringArray(parent: Record<string, unknown>, path: string): string[] {
  const value = readStringArray(parent, path);
  if (value === undefined) {
    throw new ConfigValidationError(`missing required field: ${path}`);
  }
  return value;
}

function readBudget(value: unknown): BudgetOverrides | undefined {
  try {
    return parseBudgetBlock(value, "budget");
  } catch (error) {
    if (error instanceof BudgetConfigError) throw new ConfigValidationError(error.message);
    throw error;
  }
}

function readEnforceMode(parent: Record<string, unknown>, path: string): PolicyEnforceMode {
  const value = readAtPath(parent, path);
  if (value === undefined) return DEFAULT_POLICY_ENFORCE;
  if (value !== "off" && value !== "warn" && value !== "block") {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  return value;
}

function readStringArray(parent: Record<string, unknown>, path: string): string[] | undefined {
  const value = readAtPath(parent, path);
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  return value;
}

/** Denied patterns are regular expressions matched against shell commands. Refuse a config whose pattern
 *  does not compile: silently falling back to a substring match would weaken the rule without a word. */
function readDeniedPatterns(parent: Record<string, unknown>, path: string): string[] | undefined {
  const patterns = readStringArray(parent, path);
  if (patterns === undefined) return undefined;
  patterns.forEach((pattern, index) => {
    try {
      new RegExp(pattern);
    } catch (err) {
      throw new ConfigValidationError(`invalid field: ${path}.${index} (${err instanceof Error ? err.message : String(err)})`);
    }
  });
  return patterns;
}

function requireProviderType(parent: Record<string, unknown>, path: string): ProviderType {
  return requireString(parent, path);
}

function requirePermissionMode(parent: Record<string, unknown>, path: string): PermissionMode {
  const value = requireString(parent, path);
  if (!["plan", "edit", "auto"].includes(value)) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  return value as PermissionMode;
}

function readGateConfig(parent: Record<string, unknown>, path: string): GateConfig {
  return {
    model: readString(parent, `${path}.model`),
    fallbackModel: readString(parent, `${path}.fallbackModel`),
    threshold: readNumber(parent, `${path}.threshold`) ?? 0.7,
    peerReview: readBoolean(parent, `${path}.peerReview`, false),
    profile: readGateProfile(parent, `${path}.profile`),
  };
}

function readGateProfile(parent: Record<string, unknown>, path: string): GateProfile {
  const value = readString(parent, path) ?? "standard";
  if (!["gentle", "standard", "full"].includes(value)) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  return value as GateProfile;
}

function readContextManagementConfig(value: Record<string, unknown>, path: string): ContextManagementConfig {
  const mode = readString(value, `${path}.mode`);
  if (mode === undefined) {
    throw new ConfigValidationError(`missing required field: ${path}.mode`);
  }
  if (mode !== "flat" && mode !== "branching") {
    throw new ConfigValidationError(`invalid field: ${path}.mode`);
  }

  return {
    mode: mode as "flat" | "branching",
    tokenBudget: readNumber(value, `${path}.tokenBudget`) ?? 40_000,
    protectedWindow: readNumber(value, `${path}.protectedWindow`) ?? 10,
    summarizeThreshold: readNumber(value, `${path}.summarizeThreshold`) ?? 1500,
    stubThreshold: readNumber(value, `${path}.stubThreshold`) ?? 300,
    ftsHotK: readNumber(value, `${path}.ftsHotK`) ?? 5,
    summaryModel: readString(value, `${path}.summaryModel`),
  };
}

function readRecallMode(parent: Record<string, unknown>, path: string): RecallMode | undefined {
  const value = readString(parent, path);
  if (value === undefined) {
    return undefined;
  }
  if (!["normal", "semantic", "neural"].includes(value)) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  return value as RecallMode;
}

function readDedicatedStore(parent: Record<string, unknown>, path: string): DedicatedStoreConfig {
  const value = readAtPath(parent, path);
  if (!isRecord(value)) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  const agent = value["agent"];
  if (typeof agent !== "string" || agent.length === 0) {
    throw new ConfigValidationError(`missing required field: ${path}.agent`);
  }
  const dbPath = value["dbPath"];
  if (typeof dbPath !== "string" || dbPath.length === 0) {
    throw new ConfigValidationError(`missing required field: ${path}.dbPath`);
  }
  return { agent, dbPath };
}

function readMemoryBackend(parent: Record<string, unknown>, path: string): MemoryBackend | undefined {
  const value = readString(parent, path);
  if (value === undefined) {
    return undefined;
  }
  if (!MEMORY_BACKEND_ID.test(value)) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  return value;
}

function readRecallScope(parent: Record<string, unknown>, path: string): "full" | "pin" | "none" | undefined {
  const value = readString(parent, path);
  if (value === undefined) {
    return undefined;
  }
  if (!["full", "pin", "none"].includes(value)) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  return value as "full" | "pin" | "none";
}

function readMcpConfig(parent: Record<string, unknown>, path: string): McpConfig {
  const servers = readAtPath(parent, `${path}.servers`);
  if (servers === undefined) {
    throw new ConfigValidationError(`missing required field: ${path}.servers`);
  }
  if (!Array.isArray(servers)) {
    throw new ConfigValidationError(`invalid field: ${path}.servers`);
  }
  return {
    servers: servers.map((server, index) => readMcpServerConfig(server, `${path}.servers.${index}`)),
  };
}

function readMcpServerConfig(value: unknown, path: string): McpServerConfig {
  if (!isRecord(value)) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }

  if (typeof value.name !== "string" || value.name.length === 0) {
    throw new ConfigValidationError(`missing required field: ${path}.name`);
  }
  if (typeof value.command !== "string" || value.command.length === 0) {
    throw new ConfigValidationError(`missing required field: ${path}.command`);
  }
  if (!Array.isArray(value.args) || value.args.some((arg) => typeof arg !== "string")) {
    throw new ConfigValidationError(`invalid field: ${path}.args`);
  }
  const env = readStringRecord(value.env, `${path}.env`);

  return { name: value.name, command: value.command, args: value.args, env };
}

function readStringRecord(value: unknown, path: string): Record<string, string> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value) || Object.values(value).some((entry) => typeof entry !== "string")) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  return value as Record<string, string>;
}

function readModeMap(parent: Record<string, unknown>, path: string): Partial<ModeMap> | undefined {
  const value = readAtPath(parent, path);
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }

  const result: Partial<ModeMap> = {};
  for (const [mode, refs] of Object.entries(value)) {
    if (!isTaskMode(mode) || !Array.isArray(refs) || refs.some((ref) => typeof ref !== "string")) {
      throw new ConfigValidationError(`invalid field: ${path}.${mode}`);
    }
    result[mode] = refs as ModelRef[];
  }
  return result;
}

function isTaskMode(value: string): value is TaskMode {
  return ["chatting", "programming", "image", "private", "philosophy", "creative"].includes(value);
}

function readFallbackArray(parent: Record<string, unknown>, path: string): FallbackProviderRef[] | undefined {
  const value = readAtPath(parent, path);
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  return value.map((item, index) => readFallbackRef(item, `${path}.${index}`));
}

function readFallbackRef(value: unknown, path: string): FallbackProviderRef {
  if (!isRecord(value)) {
    throw new ConfigValidationError(`invalid field: ${path}`);
  }
  if (typeof value.model !== "string" || value.model.length === 0) {
    throw new ConfigValidationError(`missing required field: ${path}.model`);
  }
  if (typeof value.type !== "string" || value.type.length === 0) {
    throw new ConfigValidationError(`missing required field: ${path}.type`);
  }
  return {
    model: value.model,
    type: value.type,
    ...(typeof value.retry === "number" ? { retry: value.retry } : {}),
  };
}

function readAtPath(parent: Record<string, unknown>, path: string): unknown {
  return path.split(".").slice(1).reduce<unknown>((current, key) => {
    if (!isRecord(current)) {
      return undefined;
    }
    return current[key];
  }, parent);
}
