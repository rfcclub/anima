import { currentToolBoundary, sandboxToolCommand } from "../web-chat/tool-boundary";
import { isolatedShellEnvironment } from "../tools/agent-shell-env";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { animaPaths, AnimaPaths } from "../core/paths";
import { basename, isAbsolute, join, resolve } from "node:path";
import { load as loadYaml } from "js-yaml";
import { fileURLToPath } from "node:url";
import {
  ConfigValidationError,
  type RoomConfig,
  loadRoomConfig,
} from "../config/types";
import type { MemoryAdapter } from "../memory/adapter";
import { NullMemoryAdapter } from "../memory/null-adapter";
import { CustomMemoryAdapter } from "../memory/custom-adapter";
import { SharedMemoryAdapter } from "../memory/shared-adapter";
import { withHindsight } from "../memory/hybrid-adapter";
import type { AgentMemoryEntry, AgentMemoryStore } from "../memory/contract";
import { createAgentMemoryStore, resolveMemoryBackend } from "../memory/store-registry";
import { createBunContextEngine, type BunContextEngine } from "../memory/context-store";
import { loadInvariants, type InvariantsFile } from "../evaluation/invariants";
import { CartridgeRegistry } from "../cartridge/registry";
import { CARTRIDGE_CATEGORIES } from "../cartridge/loader";
import { handoffPath, withHandoffContext } from "../session/handoff";
import { stampOf, stampSources, type SourceStamp } from "./source-stamps";
import { MappedFilesystemAdapter } from "../substrate/mapped-filesystem-adapter";
import { DefaultSubstrateViewLayer } from "../substrate/default-view-layer";
import type { SubstrateAdapter, SubstrateViewLayer } from "../substrate/substrate-adapter";

export interface BootFileContent {
  name: string;
  path: string;
  content: string;
}

export interface SessionContextFile {
  path: string;
  label?: string;
  content: string;
  maxChars?: number;
}

export interface ExtraActionResult {
  label: string;
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface LoadedAgent {
  name: string;
  label: string;
  roomDir: string;
  config: RoomConfig;
  geneContent: string;
  soulPath?: string;
  soulContent?: string;
  sessionContextFiles: SessionContextFile[];
  additionalSessionContext?: SessionContextFile[];
  extraActionResults?: ExtraActionResult[];
  sessionStore?: any;
  additionalContent: BootFileContent[];
  memoryAdapter: MemoryAdapter;
  /** AgentMemoryStore instance for cross-session memory. */
  memoryStore?: AgentMemoryStore;
  /** Bootstrap content injected at session start for cross-session continuity. */
  bootstrapContent?: string;
  /** Phase 3: DAG context engine for conversation continuity (lcm_* + anima_context_* tools). */
  contextEngine?: BunContextEngine;
  /** Substrate adapter exposing agent-scoped memory files (SOUL, invariants, etc.). */
  substrateAdapter?: SubstrateAdapter;
  /** Substrate view layer used to assemble scoped context per turn. */
  substrateViewLayer?: SubstrateViewLayer;
  /**
   * Every file this load read its identity material from (config, boot files, session
   * context, handoff, substrate map). A long-lived holder of this object can stat them to
   * tell whether the projection it compiles is stale (rfcclub/anima#829).
   */
  sourceFiles?: string[];
  /**
   * Stamps of `sourceFiles` taken *before* they were read, so they describe the content this
   * load actually saw. Stamping after the read would hide an edit made during the load
   * (rfcclub/anima#829).
   */
  sourceStamps?: Record<string, SourceStamp | undefined>;
}

export interface ReloadIdentityOptions {
  /**
   * Re-read only the identity material (config, boot files, session context, handoff, substrate
   * map) of an agent already loaded from `previous`, reusing its memory adapter, stores and
   * context engine. A long-lived projection holder uses this when its `sourceFiles` changed, so
   * an edited identity file is picked up without restarting the process (rfcclub/anima#829).
   */
  reuseFrom?: LoadedAgent;
}

export class RoomNotFoundError extends Error {
  constructor(name: string) {
    super(`room not found: ${name}`);
    this.name = "RoomNotFoundError";
  }
}

export class SubstrateNotMountedError extends Error {
  constructor(name: string, cause?: unknown) {
    super(`substrate not mounted for room: ${name}`);
    this.name = "SubstrateNotMountedError";
    this.cause = cause;
  }
}

export class ConfigParseError extends Error {
  constructor(name: string, cause: unknown) {
    super(`failed to parse room config for ${name}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "ConfigParseError";
    this.cause = cause;
  }
}

export interface AgentLoaderOptions {
  roomsDir?: string;
  /** Agent source root — defaults to ~/agora/familia. */
  agentSourceDir?: string;
  /** Default substrate root when a room sets no `memory.substrateDir` — defaults to ~/substrate. */
  substrateDir?: string;
  /** Path resolver. Built from the options above and the environment when omitted. */
  paths?: AnimaPaths;
  log?: (level: "info" | "warn", msg: string, fields?: Record<string, unknown>) => void;
}

/**
 * AgentLoader — loads agent substrate from disk into a fully-resolved LoadedAgent.
 *
 * Given an agent name, the loader reads the room directory's config.yaml,
 * resolves boot files (gene, soul, session context), runs extra actions,
 * loads the memory adapter, bootstraps cross-session memory, and returns a
 * complete LoadedAgent object ready for session execution. Path traversal
 * attacks are prevented by checking that relative boot paths stay within
 * the room directory.
 */
export class AgentLoader {
  private readonly roomsDir: string;
  private readonly agentSourceDir: string;
  private readonly paths: AnimaPaths;
  private readonly log: (level: "info" | "warn", msg: string, fields?: Record<string, unknown>) => void;

  constructor(options: AgentLoaderOptions = {}) {
    this.paths = options.paths ?? new AnimaPaths({ roomsDir: options.roomsDir, substrateDir: options.substrateDir });
    this.roomsDir = this.paths.roomsDir;
    this.agentSourceDir = resolve(options.agentSourceDir ?? process.env.ANIMA_AGENT_SOURCE_DIR ?? join(process.env.HOME ?? "~", "agora", "familia"));
    this.log = options.log ?? structuredLog;
  }

  /**
   * The rooms directory this loader reads: the explicit override, `ANIMA_ROOMS_DIR`,
   * or `~/.anima/rooms`. Exposed so a read-only consumer (such as
   * `anima cartridge preview`) resolves the same deployed rooms instead of
   * guessing at a checkout-relative path.
   */
  resolveRoomsDir(): string {
    return this.roomsDir;
  }

  /** Read runtime configuration without executing boot actions or loading substrate and memory. */
  async loadConfig(name: string): Promise<RoomConfig> {
    const configPath = join(this.roomsDir, name, "config.yaml");
    if (!existsSync(configPath)) throw new RoomNotFoundError(name);
    return this.readConfig(name, configPath);
  }

  async loadIdentity(name: string): Promise<{ name: string; label: string }> {
    const { identity } = await this.loadConfig(name);
    return { name: identity.name, label: identity.label };
  }

  async load(name: string, options: ReloadIdentityOptions = {}): Promise<LoadedAgent> {
    const roomDir = join(this.roomsDir, name);
    const configPath = join(roomDir, "config.yaml");

    if (!existsSync(configPath)) {
      throw new RoomNotFoundError(name);
    }

    // Stamped before the read: a stamp taken afterwards would describe a file that was
    // edited while it was being read (rfcclub/anima#829).
    const configStamp = stampOf(configPath);
    const config = await this.readConfig(name, configPath);
    await this.validateCartridgeReferences(config, name);
    // Recorded for a long-lived holder of this agent: a changed stamp means the compiled
    // projection is stale (rfcclub/anima#829). Every candidate path is stamped before any of
    // them is read, because the load below reads all of them.
    const sourceFiles = this.sourceFilesFor(name, roomDir, configPath, config);
    const sourceStamps: Record<string, SourceStamp | undefined> = {
      ...stampSources(sourceFiles.filter((path) => path !== configPath)),
      [configPath]: configStamp,
    };
    const geneContent = await this.readBootFile(name, roomDir, config.boot.gene);
    const soulContent = config.boot.soul
      ? await this.readBootFile(name, roomDir, config.boot.soul)
      : undefined;
    const bootContextFiles = await Promise.all(
      (config.boot.sessionContext ?? []).map((item) => this.readSessionContextFile(name, roomDir, item)),
    );
    // rfcclub/anima#669: after a session reset the agent wrote HANDOFF.md instead of keeping the old
    // conversation; it comes first so continuity survives the truncation of the boot context.
    const sessionContextFiles = await withHandoffContext(roomDir, bootContextFiles);
    const additionalSessionContext = await this.readAdditionalSessionContext(name, roomDir, config);
    // A reload keeps the boot action results it already has: those actions are shell commands
    // with side effects and a timeout, not identity text (rfcclub/anima#829).
    const extraActionResults = options.reuseFrom
      ? options.reuseFrom.extraActionResults
      : await this.runExtraActions(config, roomDir);
    const additionalContent = await Promise.all(
      (config.boot.additional ?? []).map(async (path) => ({
        name: path.split("/").at(-1) ?? path,
        path,
        content: await this.readBootFile(name, roomDir, path),
      })),
    );

    if (options.reuseFrom) {
      const previous = options.reuseFrom;
      return {
        name: config.identity.name,
        label: config.identity.label,
        roomDir,
        config,
        geneContent,
        soulPath: config.boot.soul,
        soulContent,
        sessionContextFiles,
        additionalSessionContext,
        extraActionResults,
        additionalContent,
        memoryAdapter: previous.memoryAdapter,
        memoryStore: previous.memoryStore,
        bootstrapContent: previous.bootstrapContent,
        contextEngine: previous.contextEngine,
        sessionStore: previous.sessionStore,
        ...(await this.loadSubstrate(name, roomDir, undefined, undefined, config)),
        sourceFiles,
        sourceStamps,
      };
    }

    const baseMemoryAdapter = await this.loadMemoryAdapter(name, roomDir, config);

    // Populate bootstrapContent from memory adapter if cross-session bootstrap is enabled
    let bootstrapContent: string | undefined;
    if (config.memory?.crossSessionBootstrap) {
      try {
        const bootstrapFn = (baseMemoryAdapter as unknown as { bootstrap?: () => Promise<AgentMemoryEntry[]> }).bootstrap;
        if (typeof bootstrapFn === "function") {
          const entries = await bootstrapFn.call(baseMemoryAdapter);
          if (entries && entries.length > 0) {
            const contentLines = entries.map((e) => `- ${e.content}`).join("\n");
            bootstrapContent = contentLines;
          }
        }
      } catch (err) {
        this.log("warn", "memory bootstrap failed", { agent: name, error: String(err) });
      }
    }

    // Pilot: optional recall-only Hindsight leg beside the normal adapter. Bootstrap above uses the base adapter.
    const memoryAdapter = withHindsight(baseMemoryAdapter, config.memory, name, (level, msg, fields) =>
      this.log(level === "error" ? "warn" : level, msg, fields),
    );

    // Create cross-session memory store from registry
    const memoryStore = await createAgentMemoryStore(config, roomDir, undefined, this.paths);

    this.log("info", "agent paths resolved", {
      agent: name,
      backend: resolveMemoryBackend(config) ?? config.memory?.type ?? "none",
      memoryDb: this.paths.memoryDb(config.identity.name),
      contextDb: this.paths.contextDb(name),
      substrateDir: this.paths.substrateDir(name, config.memory?.substrateDir),
    });

    // Create DAG context engine for conversation continuity (lcm_* + anima_context_* tools)
    const contextEngine = await createBunContextEngine(config.identity.name);

    // Load agent substrate map if present; otherwise synthesize a minimal one from SOUL boot file.
    const { substrateAdapter, substrateViewLayer } = await this.loadSubstrate(name, roomDir, memoryStore, undefined, config);

    return {
      name: config.identity.name,
      label: config.identity.label,
      roomDir,
      config,
      geneContent,
      soulPath: config.boot.soul,
      soulContent,
      sessionContextFiles,
      additionalSessionContext,
      extraActionResults,
      additionalContent,
      memoryAdapter,
      memoryStore,
      bootstrapContent,
      contextEngine,
      substrateAdapter,
      substrateViewLayer,
      sourceFiles,
      sourceStamps,
    };
  }

  /**
   * The agent's substrate adapter and view layer, when it has a substrate map (rfcclub/anima#420). A caller that
   * needs the author's view for an activity (a work session's lane) uses this rather than the private load path.
   *
   * A room is looked up by its directory name, which is not always the agent's own name: an aliased room carries
   * `identity.name` of the canonical agent whose source directory holds the map, so both names are tried.
   * A missing map is reported as such; a map that exists but cannot be loaded is reported as a failure.
   */
  async substrate(
    name: string,
  ): Promise<{
    substrateAdapter?: SubstrateAdapter;
    substrateViewLayer?: SubstrateViewLayer;
    /** Set when a map was found and could not be read or parsed; absent when there simply is none. */
    substrateError?: Error;
  }> {
    const roomDir = join(this.roomsDir, name);
    const configPath = join(roomDir, "config.yaml");
    const config = await this.readConfig(name, configPath).catch(() => undefined);
    return this.loadSubstrate(name, roomDir, undefined, await this.canonicalName(configPath), config);
  }

  /** The `identity.name` of a room, when its config is readable: the canonical agent name of a possible alias. */
  private async canonicalName(configPath: string): Promise<string | undefined> {
    if (!existsSync(configPath)) return undefined;
    try {
      return loadRoomConfig(await protectedBootRead(configPath, "utf-8")).identity.name;
    } catch {
      return undefined; // an unreadable config is the load path's error to report, not this lookup's
    }
  }

  /**
   * Every file a load reads identity material from, in a stable order. Paths that do not exist
   * yet are included: a handoff or a higher-priority substrate map written later also makes the
   * projection stale, so the reloader has to see it appear (rfcclub/anima#829).
   */
  private sourceFilesFor(name: string, roomDir: string, configPath: string, config: RoomConfig): string[] {
    const bootPaths = [
      config.boot.soul,
      ...(config.boot.sessionContext ?? []).map((item) => (typeof item === "string" ? item : item.path)),
      ...(config.boot.additionalSessionContext ?? []).map((item) => (typeof item === "string" ? item : item.path)),
      ...(config.boot.additional ?? []),
    ].filter((path): path is string => typeof path === "string" && path.length > 0);
    const files = [
      configPath,
      expandHomePath(config.boot.gene, roomDir),
      ...bootPaths.map((path) => expandHomePath(path, roomDir)),
      handoffPath(roomDir),
      ...this.substrateMapCandidates(name, roomDir, config),
    ];
    return [...new Set(files)];
  }

  /** The room's own `memory.substrateDir` map, when the room sets one. */
  private configuredSubstrateMap(name: string, config?: RoomConfig): string[] {
    const configured = config?.memory?.substrateDir;
    return configured ? [join(this.paths.substrateDir(name, configured), "substrate.map.yaml")] : [];
  }

  private substrateMapCandidates(name: string, roomDir: string, config: RoomConfig): string[] {
    return [
      join(roomDir, "substrate.map.yaml"),
      join(this.agentSourceDir, name, "substrate.map.yaml"),
      ...this.configuredSubstrateMap(name, config),
    ];
  }

  private async loadSubstrate(
    name: string,
    roomDir: string,
    memoryStore?: AgentMemoryStore,
    canonicalName?: string,
    config?: RoomConfig,
  ): Promise<{
    substrateAdapter?: SubstrateAdapter;
    substrateViewLayer?: SubstrateViewLayer;
    substrateError?: Error;
  }> {
    // Source-of-truth maps live in the agent source tree (agora/familia or substrate).
    // Room maps are optional deployment overrides.
    if (!isValidAgentName(name)) {
      this.log("warn", "invalid agent name for substrate lookup; skipping", { agent: name });
      return {};
    }

    // The room's own name first, then the canonical name an aliased room points at (never the same name twice).
    const names = [name, ...(canonicalName && canonicalName !== name && isValidAgentName(canonicalName) ? [canonicalName] : [])];
    const candidates = [
      join(roomDir, "substrate.map.yaml"),
      ...names.map((candidate) => join(this.agentSourceDir, candidate, "substrate.map.yaml")),
      ...this.configuredSubstrateMap(name, config),
    ];

    const mapPath = candidates.find((p) => existsSync(p));
    if (mapPath) {
      try {
        const raw = await protectedBootRead(mapPath, "utf-8");
        const mapContent = JSON.stringify(loadYaml(raw));
        // `type: memory` sources read this store; file-only maps ignore it.
        const adapter = new MappedFilesystemAdapter(mapContent, { mapPath, memoryStore });
        return { substrateAdapter: adapter, substrateViewLayer: new DefaultSubstrateViewLayer() };
      } catch (err) {
        this.log("warn", "failed to load substrate map; continuing without substrate view", { agent: name, error: String(err) });
        return { substrateError: err instanceof Error ? err : new Error(String(err)) };
      }
    }
    return {};
  }

  async list(): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(this.roomsDir, { withFileTypes: true });
    } catch (error) {
      if (isMissingPath(error)) {
        return [];
      }
      throw error;
    }

    const names: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith("_")) {
        continue;
      }

      const configPath = join(this.roomsDir, entry.name, "config.yaml");
      if (!existsSync(configPath)) {
        continue;
      }

      try {
        await this.readConfig(entry.name, configPath);
        names.push(entry.name);
      } catch {
        // list() only exposes valid room configs; mount health is checked elsewhere.
      }
    }

    return names.sort();
  }

  private async readConfig(name: string, configPath: string): Promise<RoomConfig> {
    try {
      return loadRoomConfig(await protectedBootRead(configPath, "utf-8"));
    } catch (error) {
      if (error instanceof ConfigValidationError || error instanceof Error) {
        throw new ConfigParseError(name, error);
      }
      throw error;
    }
  }

  /**
   * Report every `cartridges` value that names nothing. A missing role is the
   * usual case: the room config declares `defaultRole: programmer` and no
   * cartridge of that name is installed in any tier. Warn only — the block
   * still takes effect for the names that do resolve.
   */
  private async validateCartridgeReferences(config: RoomConfig, name: string): Promise<void> {
    const cartridgesConfig = config.cartridges;
    if (!cartridgesConfig) return;

    const selfSelect = cartridgesConfig.selfSelect;
    const defaultRole = cartridgesConfig.defaultRole;
    const universal = cartridgesConfig.universal ?? [];
    const defaults = cartridgesConfig.defaults ?? [];
    if (!selfSelect && !defaultRole && universal.length === 0 && defaults.length === 0) return;

    const projectRoot = resolve(this.roomsDir, "..");
    const registry = new CartridgeRegistry({ projectRoot });
    const allEntries = await registry.list(name);
    const entryNames = new Set(allEntries.map((e) => e.name));

    for (const field of ["universal", "defaults"] as const) {
      for (const value of cartridgesConfig[field] ?? []) {
        if (!entryNames.has(value)) {
          this.log("warn", "config cartridge reference resolves to no cartridge", {
            agent: name,
            field: `cartridges.${field}`,
            name: value,
          });
        }
      }
    }

    if (selfSelect) {
      const isCategory = CARTRIDGE_CATEGORIES.includes(selfSelect as typeof CARTRIDGE_CATEGORIES[number]);
      const isCartridge = entryNames.has(selfSelect);
      if (!isCategory && !isCartridge) {
        this.log("warn", "config selfSelect references unknown value", {
          agent: name,
          field: "cartridges.selfSelect",
          selfSelect,
          validCategories: CARTRIDGE_CATEGORIES,
        });
      }
    }

    if (defaultRole && !entryNames.has(defaultRole)) {
      this.log("warn", "config defaultRole references cartridge that does not exist", {
        agent: name,
        field: "cartridges.defaultRole",
        defaultRole,
      });
    }
  }

  private async readBootFile(name: string, roomDir: string, bootPath: string): Promise<string> {
    const filePath = expandHomePath(bootPath, roomDir);
    if (!isAbsolute(bootPath) && !bootPath.startsWith("~/") && filePath !== roomDir && !filePath.startsWith(roomDir + "/")) {
      throw new ConfigParseError(name, new Error(`boot path escapes room: ${bootPath}`));
    }

    try {
      return await protectedBootRead(filePath, "utf-8");
    } catch (error) {
      throw new SubstrateNotMountedError(name, error);
    }
  }

  private async readSessionContextFile(
    name: string,
    roomDir: string,
    item: string | { path: string; label?: string; maxChars?: number },
  ): Promise<SessionContextFile> {
    const itemPath = typeof item === "string" ? item : item.path;
    const label = typeof item === "string" ? undefined : item.label;
    const maxChars = typeof item === "string" ? undefined : item.maxChars;
    const filePath = expandHomePath(itemPath, roomDir);
    try {
      const content = await protectedBootRead(filePath, "utf-8");
      return { path: itemPath, label, content, maxChars };
    } catch (error) {
      if (isFileNotFound(error)) {
        await Bun.write(filePath, "");
        this.log("info", "session context file created", { agent: name, path: itemPath });
        return { path: itemPath, label, content: "", maxChars };
      }
      throw new SubstrateNotMountedError(name, error);
    }
  }

  private async readAdditionalSessionContext(
    name: string,
    roomDir: string,
    config: RoomConfig,
  ): Promise<SessionContextFile[] | undefined> {
    const items = config.boot.additionalSessionContext ?? [];
    if (items.length === 0) {
      return undefined;
    }

    const files: SessionContextFile[] = [];
    for (const item of items) {
      try {
        files.push(await this.readSessionContextFile(name, roomDir, item));
      } catch (error) {
        if (error instanceof SubstrateNotMountedError && isMissingPath(error.cause)) {
          this.log("warn", "additional session context missing, skipping", { agent: name, path: item });
          continue;
        }
        throw error;
      }
    }
    return files.length > 0 ? files : undefined;
  }

  private async runExtraActions(config: RoomConfig, roomDir: string): Promise<ExtraActionResult[] | undefined> {
    const actions = config.boot.extraActions ?? [];
    if (actions.length === 0) {
      return undefined;
    }

    const results: ExtraActionResult[] = [];
    for (const action of actions) {
      results.push(await runExtraAction(action.label, action.run, roomDir));
    }
    return results;
  }

  private async loadMemoryAdapter(name: string, roomDir: string, config: RoomConfig): Promise<MemoryAdapter> {
    const type = config.memory?.type ?? "module";

    if (type === "custom") {
      if (!config.memory?.entityScript) {
        this.log("warn", "custom memory type requested but entityScript missing, using null", { agent: name });
        return new NullMemoryAdapter();
      }
      return new CustomMemoryAdapter({
        roomKey: name,
        entityScript: config.memory.entityScript,
        substrateDir: config.memory.substrateDir,
        defaultMode: config.memory.recallMode,
        fallback: config.memory.fallback,
      });
    }

    if (type === "shared") {
      return SharedMemoryAdapter.open(join(this.roomsDir, "_shared", "memory.db"));
    }

    const adapterModule = config.memory?.adapterModule ?? "memory-adapter.js";
    const adapterPath = join(roomDir, adapterModule);

    try {
      const mod = await import(adapterPath);
      const defaultExport = mod?.default ?? mod;

      if (isValidAdapter(defaultExport)) {
        this.log("info", "memory adapter loaded", { agent: name, module: adapterModule });
        return defaultExport as MemoryAdapter;
      }

      this.log("warn", "memory adapter invalid export, using null", { agent: name, module: adapterModule });
      return new NullMemoryAdapter();
    } catch {
      // NullMemoryAdapter is expected when no adapter module is mounted yet — not an error
      this.log("info", "no memory adapter found, using null", { agent: name, module: adapterModule });
      return new NullMemoryAdapter();
    }
  }
}

/**
 * Load invariants.json from an agent's substrate (1_EGO/ directory).
 * Returns null if the file doesn't exist.
 */
export function loadInvariantsFromSubstrate(roomDir: string): InvariantsFile | null {
  const egoDir = join(roomDir, "1_EGO");
  const invariantsPath = join(egoDir, "invariants.json");
  if (!existsSync(invariantsPath)) {
    return null;
  }
  try {
    return loadInvariants(invariantsPath);
  } catch {
    return null;
  }
}

/**
 * Format invariants context for injection into session system prompt.
 * Returns empty string if no invariants.json exists.
 */
export function formatInvariantsContext(roomDir: string): string {
  const invariants = loadInvariantsFromSubstrate(roomDir);
  if (!invariants || invariants.held_positions.length === 0) {
    return "";
  }

  const sections: string[] = ["[Identity Invariants]"];
  for (const pos of invariants.held_positions) {
    sections.push(`- [${pos.category}] ${pos.title}: ${pos.statement}`);
  }

  return sections.join("\n");
}

function isMissingPath(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function isFileNotFound(error: unknown): boolean {
  return isMissingPath(error);
}

function isValidAdapter(value: unknown): value is MemoryAdapter {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as MemoryAdapter).store === "function" &&
    typeof (value as MemoryAdapter).recall === "function"
  );
}

const AGENT_NAME_RE = /^[a-zA-Z0-9_-]+$/;

function isValidAgentName(name: string): boolean {
  return AGENT_NAME_RE.test(name);
}

function structuredLog(level: "info" | "warn", msg: string, fields: Record<string, unknown> = {}): void {
  console.error(
    JSON.stringify({ level, ts: new Date().toISOString(), msg, ...fields }),
  );
}

export function expandHomePath(p: string, roomDir: string): string {
  const expanded = animaPaths().expand(p);
  if (expanded !== p) {
    return expanded;
  }
  if (isAbsolute(p)) {
    return p;
  }
  return resolve(roomDir, p);
}

/**
 * Extra-action stdout goes straight into the agent's prompt, so an action that misbehaves floods
 * every turn (one boot recall printed 636K characters because a metadata field had grown without
 * bound). ~40K characters is roughly 10K tokens — room for a real recall, not for a runaway.
 */
export const EXTRA_ACTION_MAX_STDOUT_CHARS = 40_000;

export function capExtraActionOutput(stdout: string, max: number = EXTRA_ACTION_MAX_STDOUT_CHARS): string {
  if (stdout.length <= max) return stdout;
  return `${stdout.slice(0, max)}\n[output truncated: ${stdout.length - max} more characters]`;
}

async function runExtraAction(label: string, run: string, roomDir: string): Promise<ExtraActionResult> {
  const proc = Bun.spawn(sandboxToolCommand(["bash", "-c", run], roomDir), {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...isolatedShellEnvironment(basename(roomDir)), ANIMA_ROOM_DIR: roomDir },
  });
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, 15_000);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    const cappedStdout = capExtraActionOutput(stdout);
    if (cappedStdout !== stdout) {
      structuredLog("warn", "extra action output truncated", { label, chars: stdout.length, max: EXTRA_ACTION_MAX_STDOUT_CHARS });
    }

    return {
      label,
      stdout: cappedStdout,
      stderr: timedOut ? `${stderr}\nTimed out after 15s.`.trim() : stderr,
      exitCode,
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function protectedBootRead(path: string, encoding: "utf-8"): Promise<string> {
  const boundary = currentToolBoundary();
  if (boundary && !boundary.fileAllowed(path)) throw Error("private bridge/source path denied at boot");
  return readFile(path, encoding);
}
