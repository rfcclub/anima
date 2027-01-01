import { meshAvailable } from "./mesh-a2a/optional-package";
import { statSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { animaPaths } from "./core/paths";

import { handleProxyRequest } from "./proxy/index";
import { loadRoomConfig } from "./config/types";
import { warnAboutInheritedToolPolicy, listRoomNames } from "./config/policy-default-warning";
import yaml from "js-yaml";
import { createGatewayFromEnv, createMultiAgentGatewaysFromEnv, type TelegramGateway } from "./channels/telegram-gateway";
import { MaturationLedger } from "./continuity/maturation";
import { DeepDream } from "./dream/deep-dream";
import { LucidDream } from "./dream/lucid-dream";
import { LucidDreamSweep } from "./dream/lucid-dream-sweep";
import { AnthropicProvider } from "./providers/anthropic";
import { GeminiProvider } from "./providers/gemini";
import { ProviderRegistry } from "./providers/registry";
import { ModeRouter } from "./providers/router";
import { OpenAICompatProvider } from "./providers/openai-compat";
import { withDefaultModel } from "./providers/default-model";
import type { Provider, ProviderType } from "./providers/interface";
import type { ModeMap } from "./config/types";
import { StagingManager } from "./continuity/staging";
import { fireDailyIfDue, fireEveryNDaysIfDue } from "./continuity/wall-clock-schedule";
import { CrossingManager } from "./continuity/crossing";
import { AnimaEntityStore } from "./memory/anima-entity-store";
import { createAgentMemoryStore } from "./memory";
import { runNightlyHindsightCuration } from "./memory/hindsight-curation";
import { retainBankFor } from "./memory/hindsight-retain";
import type { AgentMemoryStore } from "./memory/contract";
import { TrustSystem } from "./evaluation/trust-system";
import { TRUST_DOMAINS, type TrustDomain } from "./evaluation/trust-system";
import { AgoraClient } from "./agora/client";
import { ANIMA } from "./agora/index";
import type { LegioDescriptor, LegioType } from "./agora/types";
import { SessionStore } from "./memory/session-store";
import { acquireSharedWriterLock, type SharedWriterLock } from "./conversation/writer-lock";
import { detectReboot } from "./session/boot-id";
import { buildSessionEndHandler, napOnce, type SessionEndResult } from "./session/cross-session-memory";
import { MemoryHealthRegistry } from "./memory/health-registry";
import { drainBackgroundWrites, trackBackgroundWrite } from "./session/background-writes";
import { beginShutdown, isShuttingDown, onShutdown, stopIndependently } from "./session/shutdown";
import { flushWriteTimeEmbeddings, runEmbeddingBackfill } from "./memory/embedding-backfill-job";
import type { ReflectionScheduler } from "./continuity/reflection-engine";
import { PULSE_ANIMA_HEALTH_FIELD, pulseAnimaHealthField } from "./continuity/pulse-readiness";
import { startSharedKnowledgeRefreshJob } from "./shared-knowledge/composition";

let reflectionScheduler: ReflectionScheduler | null = null;
/** Set true only when `ReflectionScheduler.start()` installed the Pulse
 *  dispatcher and its interval timer. `/health` reports it so a deploy can
 *  tell "castle took over" from "reflection init threw and we kept serving"
 *  (pulse-single-owner, anima #133: retiring the old LaunchAgent on a
 *  degraded startup would lose every later slot). */
let pulseAnimaScheduled = false;
/** Set once the server's mesh presence exists: a reflection message goes to the target's mesh ID (rfcclub/anima#103). */
let reflectionSend: ((fromAgent: string, targetAgent: string, content: string) => Promise<void>) | null = null;
import { Database } from "bun:sqlite";
import { PersistentThreadStore } from "./memory/thread-store";
import { handleApiLogs, DEFAULT_LOG_PATH } from "./api/logs";
import { createLogStream } from "./api/logs-stream";
import { AgentSessionChannel } from "./channels/agent-session-channel";
import { loadReflectionAgents } from "./continuity/reflection-config";
import { SessionManager } from "./session/manager";
import { getSessionStore as getTownSessionStore, defaultStateDir } from "./ui/services/session-store";
import { JsonlStore } from "./memory/jsonl-store";
import { AgentSession } from "./agents/session";
import { resetAfterDream } from "./session/reset-after-dream";
import { createSessionHandoffTurn } from "./session/handoff-runner";
import { closeOpenSessions, resolveSessionStore } from "./session/close-open-sessions";
import { parseActivationMode } from "./continuity/activation-config";
import { MeshActivationRuntime } from "./continuity/mesh-activation-runtime";
import { getOrCreateActivationLayer } from "./continuity/activation-layer";
import { createMeshChannelTurn, createMeshSessionHandlers } from "./continuity/mesh-session-handlers";
import { JsonlGardenEventStore } from "./garden/event-store";
import { createGardenEvent } from "./garden/events";
import { createWatchedContinuityService } from "./identity-runtime/watched-continuity-service";
import { createStaticContinuityService } from "./identity-runtime/static-continuity-service";
import { createAgentContinuityService } from "./identity-runtime/agent-continuity-service";
import { capabilityFor } from "@anima/identity-runtime/continuity-profiles";
import { readRosterAgentIds, resolveColonyPath } from "@anima/identity-runtime/roster";
import { handleTenantContinuityRequest } from "./api/identity-runtime/handlers";
import type { AnimaContinuityService } from "./identity-runtime/continuity-service";
import { readExternalSharedRoom } from "./identity-runtime/shared-room-read";
import { commitExternalSharedRoom } from "./identity-runtime/shared-room-commit";
import type { AnimaContinuityServiceOptions } from "./identity-runtime/continuity-service";
import { meterProvider } from "./cost/meter";
import { coreHandler, startCoreHttpServer } from "./core-http";

const port = Number(Bun.env.PORT ?? 3700);
let activationMode: ReturnType<typeof parseActivationMode> | undefined;
function processActivationMode(): ReturnType<typeof parseActivationMode> {
  return activationMode ??= parseActivationMode(Bun.env.ANIMA_ACTIVATION_MODE);
}
const startedAt = Date.now();
const version = "0.1.0";

process.on("unhandledRejection", (reason, promise) => {
  const msg = reason instanceof Error ? reason.stack : String(reason);
  // Suppress "ReadableStream is locked" — this is a known Bun race when
  // an SSE client disconnects mid-stream. The stream's cancel() runs while
  // the reader pump is still in-flight, triggering a harmless rejection.
  if (msg?.includes("ReadableStream is locked")) {
    process.stderr.write(`[suppressed] ReadableStream is locked (client disconnect race)\n`);
    return;
  }
  process.stderr.write(`[CRASH] unhandledRejection: ${msg}\n`);
});
process.on("uncaughtException", (err) => {
  process.stderr.write(`[CRASH] uncaughtException: ${err.stack ?? String(err)}\n`);
});
let telegramGateway: TelegramGateway | null = null;
const sessionStore = new SessionStore(animaPaths().sessionsDb());
let sharedWriterLock: SharedWriterLock | null = null;
if (Bun.env.ANIMA_SHARED_CONVERSATIONS === "1") {
  // This is the canonical shared store used by Castle UI and the reflection
  // adapter — never the app-server state DB by accidental fallback.
  const sharedDbPath = process.env.ANIMA_SESSIONS_DB
    ?? join(Bun.env.ANIMA_UI_STATE_DIR ?? join(process.env.HOME ?? "~", ".anima"), "sessions.db");
  sharedWriterLock = acquireSharedWriterLock(sharedDbPath);
  const sharedRecoveryStore = new SessionStore(sharedDbPath);
  sharedRecoveryStore.interruptRunningSharedRequests();
  sharedRecoveryStore.close();
  const releaseSharedWriterLock = () => sharedWriterLock?.release();
  process.once("SIGINT", releaseSharedWriterLock);
  process.once("SIGTERM", releaseSharedWriterLock);
}
const { isReboot, currentBootId } = detectReboot();

type LogFields = Record<string, unknown>;
type StatusAgent = {
  name: string;
  label: string;
  provider: string;
  mount: "ok" | "missing";
  lastSession: string | null;
};

function log(level: "info" | "warn" | "error", msg: string, fields: LogFields = {}): void {
  process.stderr.write(JSON.stringify({ level, ts: new Date().toISOString(), msg, ...fields }) + "\n");
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

async function readAgentStatus(name: string): Promise<StatusAgent | null> {
  const roomDir = join(roomsDir(), name);
  const configPath = join(roomDir, "config.yaml");
  let configText: string;

  try {
    configText = await Bun.file(configPath).text();
  } catch (error) {
    if (isMissingPath(error)) {
      return null;
    }
    throw error;
  }

  const config = loadRoomConfig(configText);
  return {
    name: config.identity.name,
    label: config.identity.label,
    provider: config.provider.type,
    mount: mountExists(join(roomDir, "mount")) ? "ok" : "missing",
    lastSession: await readLastSessionTimestamp(join(roomDir, "sessions")),
  };
}

function roomsDir(): string {
  return animaPaths().roomsDir;
}

function readContinuityRoom(callerId: string, placeId: string, conversationId: string) {
  return readExternalSharedRoom({
    roomsDir: roomsDir(),
    knownAgentIds: knownContinuityAgentIds(),
  }, callerId, placeId, conversationId);
}

const commitContinuityRoom: NonNullable<AnimaContinuityServiceOptions["commitRoom"]> = (callerId, input, signal, authorizeGrant) => {
  return commitExternalSharedRoom({
    roomsDir: roomsDir(),
    knownAgentIds: knownContinuityAgentIds(),
  }, callerId, input, signal, authorizeGrant);
};

/** Roster agents plus every room that has a config.yaml. */
function knownContinuityAgentIds(): string[] {
  const ids = new Set<string>(readRosterAgentIds(resolveColonyPath() ?? ""));
  try {
    for (const entry of readdirSync(roomsDir(), { withFileTypes: true })) {
      if (entry.isDirectory() && existsSync(join(roomsDir(), entry.name, "config.yaml"))) ids.add(entry.name);
    }
  } catch {
    // no rooms directory yet: the roster alone decides
  }
  return [...ids];
}

/** Continuity service factories keyed by capability, never by agent name. */
const GENERIC_CONTINUITY_TENANT = "generic";
const continuityTenantFactories: Record<string, (agentId: string) => Promise<AnimaContinuityService>> = {
  watched: () => createWatchedContinuityService({
    roomsDir: roomsDir(),
    projectRoot: process.cwd(),
    readRoom: readContinuityRoom,
    commitRoom: commitContinuityRoom,
  }),
  static: () => createStaticContinuityService({
    roomsDir: roomsDir(),
    readRoom: readContinuityRoom,
    commitRoom: commitContinuityRoom,
  }),
  [GENERIC_CONTINUITY_TENANT]: (agentId) => createAgentContinuityService({
    agentId,
    roomsDir: roomsDir(),
    projectRoot: process.cwd(),
    readRoom: readContinuityRoom,
    commitRoom: commitContinuityRoom,
  }),
};

/** The room's `continuity.tenant`, or undefined when the room sets none. */
function configuredContinuityTenant(agentId: string): string | undefined {
  const configPath = join(animaPaths().roomDir(agentId), "config.yaml");
  if (!existsSync(configPath)) return undefined;
  try {
    return loadRoomConfig(readFileSync(configPath, "utf-8")).continuity?.tenant;
  } catch {
    return undefined;
  }
}

const continuityServices = new Map<string, Promise<AnimaContinuityService>>();

function getContinuityService(agentId: string): Promise<AnimaContinuityService> | undefined {
  const tenant = configuredContinuityTenant(agentId)
    ?? (knownContinuityAgentIds().includes(agentId) ? GENERIC_CONTINUITY_TENANT : undefined);
  const capability = tenant && capabilityFor(tenant);
  const factory = capability ? continuityTenantFactories[capability] : undefined;
  if (!tenant || !factory) return undefined;
  // Bespoke tenants share one service per tenant; the generic tenant has one per agent.
  const key = tenant === GENERIC_CONTINUITY_TENANT ? `${tenant}:${agentId}` : tenant;
  let service = continuityServices.get(key);
  if (!service) {
    service = factory(agentId);
    continuityServices.set(key, service);
  }
  return service;
}

async function resolveAgentProvider(roomDir: string): Promise<Provider> {
  const configPath = join(roomDir, "config.yaml");
  if (!existsSync(configPath)) {
    throw new Error(`no config.yaml in ${roomDir}`);
  }
  const config = loadRoomConfig(readFileSync(configPath, "utf-8"));
  const type = config.provider?.type as ProviderType;
  return createProviderForType(type);
}

/** Dream jobs (the /dream route and the lucid sweep) send no model of their
 *  own; they use the one the room is configured for. Other callers of
 *  resolveAgentProvider (for example the session-end handler) are unchanged. */
async function resolveDreamProvider(roomDir: string): Promise<Provider> {
  const provider = await resolveAgentProvider(roomDir);
  const config = loadRoomConfig(readFileSync(join(roomDir, "config.yaml"), "utf-8"));
  const model = config.provider?.model;
  return model ? withDefaultModel(provider, model) : provider;
}

/** Resolve an agent's AgentMemoryStore without the full AgentLoader boot
 *  (no gene/soul reads, no extra-action hooks) — used by dream jobs that
 *  need to write memory directly, not by a live agent session. */
async function resolveAgentMemoryStore(roomDir: string): Promise<AgentMemoryStore | undefined> {
  const configPath = join(roomDir, "config.yaml");
  if (!existsSync(configPath)) return undefined;
  const config = loadRoomConfig(readFileSync(configPath, "utf-8"));
  return createAgentMemoryStore(config, roomDir);
}

/**
 * The bank this agent's room consented to retain reflections to, read per agent (#664): the exact
 * `anima-<agent>` bank, and only when `memory.hindsightRetain: true` opts in. An agent name comes
 * from the room directory, so it is derived here rather than trusted from the config.
 */
async function resolveAgentHindsightBank(roomDir: string): Promise<string | undefined> {
  const configPath = join(roomDir, "config.yaml");
  if (!existsSync(configPath)) return undefined;
  try {
    const agent = roomDir.replace(/\/+$/, "").split("/").pop() ?? "";
    return retainBankFor(agent, loadRoomConfig(readFileSync(configPath, "utf-8")).memory);
  } catch {
    return undefined;
  }
}

async function createProviderForType(type: ProviderType): Promise<Provider> {
  // Try registry first — supports any provider defined in providers.d/
  const registry = await getRegistry();
  const def = registry?.get(type);
  if (def) {
    return meterProvider(new OpenAICompatProvider(def), { path: "server" });
  }

  // Fallback to built-in providers
  switch (type) {
    case "claude": return meterProvider(new AnthropicProvider({ log: () => {} }), { path: "server" });
    case "gemini": return meterProvider(new GeminiProvider(), { path: "server" });
    default: throw new Error(`unsupported provider type: ${type}`);
  }
}

// Lazy-loaded registry — loads once on first use
let _registry: ProviderRegistry | null | undefined;
async function getRegistry(): Promise<ProviderRegistry | null> {
  if (_registry !== undefined) return _registry;
  const dir = join(roomsDir(), "..", "providers.d");
  try {
    _registry = await ProviderRegistry.load(dir);
    return _registry;
  } catch {
    _registry = null;
    return null;
  }
}

async function listAgentStatuses(): Promise<StatusAgent[]> {
  const names = await listRoomNames(roomsDir());
  const agents = await Promise.all(names.map((name) => readAgentStatus(name)));
  return agents.filter((agent): agent is StatusAgent => agent !== null);
}

function mountExists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (error) {
    if (isMissingPath(error)) {
      return false;
    }
    throw error;
  }
}

async function readLastSessionTimestamp(sessionsDir: string): Promise<string | null> {
  try {
    const entries = await readdir(sessionsDir, { withFileTypes: true });
    const jsonlFiles = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
      .map((entry) => join(sessionsDir, entry.name));

    let latest = 0;
    for (const file of jsonlFiles) {
      const mtime = statSync(file).mtimeMs;
      latest = Math.max(latest, mtime);
    }

    return latest > 0 ? new Date(latest).toISOString() : null;
  } catch (error) {
    if (isMissingPath(error)) {
      return null;
    }
    throw error;
  }
}

function isMissingPath(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

function isRecord(value: unknown): value is { code?: unknown; stack?: unknown } {
  return typeof value === "object" && value !== null;
}

// ── Colony REST API helpers ────────────────────────────────────────────────

interface ColonyAgent {
  name: string;
  substrateName: string;
  substratePath: string;
  bootSequence: string[];
  squad: string | null;
  continuityMode: string;
  platform: string;
  needsEntityMemory: boolean;
  reflectionEnabled?: boolean;
  reflectionIntervalHours?: number;
}

interface TrustEntry {
  domain: string;
  score: number;
  samples: number;
}

const trustSystem = new TrustSystem({ roomsDir: roomsDir() });


async function loadColonyData(): Promise<{ agents: ColonyAgent[] }> {
  const file = Bun.file(join(process.cwd(), "data", "colony.json"));
  if (!(await file.exists())) {
    return { agents: [] };
  }
  const colony = await file.json();

  // Build agent detail lookup from the top-level agents array (contains full metadata)
  const agentMap = new Map<string, Record<string, unknown>>();
  const rawAgents: Record<string, unknown>[] = Array.isArray(colony) ? colony : (colony.agents as Record<string, unknown>[] | undefined) ?? [];
  for (const a of rawAgents) {
    agentMap.set(a.name as string, a);
  }

  // Collect member agentIds from companies structure (new colony.json v2 format)
  const memberIds = new Set<string>();
  const companies = colony.companies as Record<string, { members?: { agentId: string }[] }> | undefined;
  if (companies) {
    for (const key of Object.keys(companies)) {
      const members = companies[key]?.members;
      if (Array.isArray(members)) {
        for (const m of members) {
          if (m.agentId) memberIds.add(m.agentId);
        }
      }
    }
  }

  // If companies exist, use member IDs as the authoritative agent list
  // Otherwise fall back to the raw agents array (legacy format)
  const activeIds: string[] = memberIds.size > 0
    ? [...memberIds]
    : rawAgents.map((a) => a.name as string);

  const agents: ColonyAgent[] = [];
  for (const id of activeIds) {
    const details = agentMap.get(id) ?? {};
    agents.push({
      name: id,
      substrateName: (details.substrateName as string) ?? "",
      substratePath: (details.substratePath as string) ?? "",
      bootSequence: (details.bootSequence as string[]) ?? [],
      squad: (details.squad as string) ?? null,
      continuityMode: (details.continuityMode as string) ?? "standard",
      platform: Array.isArray(details.platforms) ? (details.platforms[0] as string) : "cli",
      needsEntityMemory: (details.needsEntityMemory as boolean) ?? false,
      reflectionEnabled: (details.reflectionEnabled as boolean) ?? false,
      reflectionIntervalHours: (details.reflectionIntervalHours as number) ?? undefined,
    });
  }

  return { agents };
}

async function getTopTrustDomains(agentId: string, count: number = 3): Promise<TrustEntry[]> {
  try {
    const trust = await trustSystem.read(agentId);
    const entries: TrustEntry[] = TRUST_DOMAINS.map((domain) => ({
      domain,
      score: trust.domains[domain].score,
      samples: trust.domains[domain].samples,
    }));
    return entries.sort((a, b) => b.score - a.score).slice(0, count);
  } catch {
    return [];
  }
}

async function getAllTrustDomains(agentId: string): Promise<TrustEntry[]> {
  try {
    const trust = await trustSystem.read(agentId);
    return TRUST_DOMAINS.map((domain) => ({
      domain,
      score: trust.domains[domain].score,
      samples: trust.domains[domain].samples,
    })).sort((a, b) => b.score - a.score);
  } catch {
    return [];
  }
}

async function handleApiColony(): Promise<Response> {
  const { agents } = await loadColonyData();
  const enriched = await Promise.all(
    agents.map(async (agent: ColonyAgent) => {
      const topTrust = await getTopTrustDomains(agent.name);
      return {
        ...agent,
        trust: { topDomains: topTrust },
        wounds: null,
        pendingReviews: null,
        lastCrossing: null,
      };
    }),
  );

  // 10.9 — Colony dashboard reads from Agora state (active tasks, Legio instances)
  let agoraState: { activeTasks: unknown[]; legioInstances: unknown[] } | null = null;
  try {
    if (ANIMA.initialized && ANIMA.client) {
      agoraState = await ANIMA.client.getColonyState();
    }
  } catch {
    // Agora not available, skip
  }

  return json({
    agents: enriched,
    agora: agoraState ?? { activeTasks: [], legioInstances: [] },
  });
}

async function handleColonyStates(): Promise<Response> {
  const { AgentState } = await import("./continuity/agent-state");
  const states = AgentState.getAll();
  return json(states);
}

// ── Cost Dashboard Handlers ──────────────────────────────────────────────────

function getCostReporter(): import("./cost/reporter").CostReporter {
  const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
  const DB_PATH = process.env.ANIMA_COST_DB ?? join(process.env.HOME ?? "", ".anima", "cost.db");
  const { CostReporter } = require("./cost/reporter") as typeof import("./cost/reporter");
  return new CostReporter(new Database(DB_PATH, { create: true }));
}

function parseCostParams(searchParams: URLSearchParams) {
  return {
    since: searchParams.get("since") ?? undefined,
    until: searchParams.get("until") ?? undefined,
    agentId: searchParams.get("agentId") ?? undefined,
  };
}

/** Runs a report; an invalid since/until is the caller's mistake (400), not a server error. */
function costReport(
  sp: URLSearchParams,
  run: (reporter: import("./cost/reporter").CostReporter, filter: ReturnType<typeof parseCostParams>) => unknown,
): Response {
  try {
    return json(run(getCostReporter(), parseCostParams(sp)));
  } catch (error) {
    if (error instanceof RangeError) return json({ error: error.message }, 400);
    throw error;
  }
}

function handleCostSummary(sp: URLSearchParams): Response {
  // v2 totals, with the rows from before call records existed reported apart in `legacy`.
  return costReport(sp, (reporter, filter) => ({ ...reporter.summary(filter), legacy: reporter.legacy(filter).summary }));
}

function handleCostByModel(sp: URLSearchParams): Response {
  return costReport(sp, (reporter, filter) => reporter.byModel(filter));
}

function handleCostByAgent(sp: URLSearchParams): Response {
  return costReport(sp, (reporter, filter) => reporter.byAgent(filter));
}

function handleCostByProvider(sp: URLSearchParams): Response {
  return costReport(sp, (reporter, filter) => reporter.byProvider(filter));
}

async function handleApiAgent(agentId: string): Promise<Response> {
  const { agents } = await loadColonyData();
  const agentInfo = agents.find((a: ColonyAgent) => a.name === agentId);
  if (!agentInfo) {
    return json({ error: `agent_not_found: ${agentId}` }, 404);
  }

  const allTrust = await getAllTrustDomains(agentId);

  // Check Agora for the agent's active tasks
  let activeTasks: unknown[] = [];
  try {
    if (ANIMA.initialized && ANIMA.client) {
      const state = await ANIMA.client.getColonyState();
      activeTasks = state.activeTasks.filter((t) => t.agentId === agentId);
    }
  } catch {
    // Agora not available
  }

  return json({
    ...agentInfo,
    trust: { domains: allTrust },
    wounds: null,
    pendingReviews: null,
    lastCrossing: null,
    activeTasks,
  });
}

function uiStateDir(): string {
  return Bun.env.ANIMA_UI_STATE_DIR ?? join(process.env.HOME ?? "~", ".anima");
}

function uiSessionDbPath(): string {
  return join(uiStateDir(), "sessions.db");
}

async function handleMeshNotify(req: Request): Promise<Response> {
  if (!meshAvailable()) return json({ error: "mesh unavailable" }, 503);
  let body: { recipient_id?: string; from_id?: string; from_platform?: string; to_platform?: string; subject?: string; content?: string; thread_id?: string | null };
  try {
    body = await req.json() as typeof body;
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  const agentName = body.recipient_id?.replace(/^anima-/, "");
  if (!agentName || !body.content) {
    return json({ error: "missing recipient_id or content" }, 400);
  }
  try {
    const store = new SessionStore(uiSessionDbPath());
    try {
      const mgr = new SessionManager({ store });
      const session = mgr.openSession(agentName, "mesh");
      const inject = [body.subject, body.content].filter(Boolean).join("\n");
      mgr.appendTurn(session.id, "user", inject);
      return json({ ok: true, session_id: session.id });
    } finally {
      store.close();
    }
  } catch (err) {
    return json({ error: String(err instanceof Error ? err.message : err) }, 500);
  }
}

/** The token/guard settings the cached request path was built from. */
let coreRequestKey: string | undefined;
let coreRequest: ReturnType<typeof coreHandler> | undefined;

export async function handleRequest(req: Request): Promise<Response> {
  // One `ApiAuth` per configuration, never one per request: it holds the sessions minted by
  // `POST /api/login`, so rebuilding it per request would 401 every cookie the SPA had just been
  // given. Rebuilt only when the token, trusted origins or cookie transport change.
  const key = `${Bun.env.ANIMA_API_TOKEN ?? ""}\u0000${Bun.env.ANIMA_CORE_ALLOWED_ORIGINS ?? ""}\u0000${Bun.env.ANIMA_API_COOKIE_SECURE ?? ""}`;
  if (!coreRequest || coreRequestKey !== key) {
    coreRequest = coreHandler(dispatchRequest, { port, env: Bun.env });
    coreRequestKey = key;
  }
  return coreRequest(req);
}

async function dispatchRequest(req: Request): Promise<Response> {
  const url = new URL(req.url);
  log("info", "request", { method: req.method, path: url.pathname });

  // Serve docs site static files
  if (url.pathname.startsWith("/docs")) {
    const docsDir = Bun.env.ANIMA_DOCS_DIR || join(import.meta.dir, "..", "docs-site", ".vitepress", "dist");
    let filePath = url.pathname.replace("/docs", "");
    if (filePath === "" || filePath === "/") filePath = "/index.html";
    const fullPath = join(docsDir, filePath);
    const file = Bun.file(fullPath);
    if (await file.exists()) {
      return new Response(file);
    }
    // Try with .html extension
    const htmlFile = Bun.file(fullPath + ".html");
    if (await htmlFile.exists()) {
      return new Response(htmlFile);
    }
    // SPA fallback
    const indexFile = Bun.file(join(docsDir, "index.html"));
    if (await indexFile.exists()) {
      return new Response(indexFile);
    }
    return new Response("Not Found", { status: 404 });
  }

  if (url.pathname.startsWith("/ai/v1/")) {
    const registry = await getRegistry();
    if (!registry) {
      return Response.json({ error: { message: "provider registry not available", type: "api_error" } }, { status: 503 });
    }
    return handleProxyRequest(req, registry);
  }

  if (req.method === "GET" && url.pathname === "/health") {
    const statuses = await listAgentStatuses();
    return json({
      status: "ok",
      version,
      uptime: Math.max(0, Date.now() - startedAt) / 1000,
      agents: statuses.map((agent) => agent.name),
      [PULSE_ANIMA_HEALTH_FIELD]: pulseAnimaHealthField(pulseAnimaScheduled),
    });
  }

  if (req.method === "GET" && url.pathname === "/api/health") {
    // Minimal, data-free probe, exempt from the bearer token (api-auth.ts).
    return json({ status: "ok" });
  }

  if (req.method === "GET" && url.pathname === "/status") {
    return json({ agents: await listAgentStatuses() });
  }

  if (req.method === "GET" && url.pathname === "/agents") {
    // Read-only dashboard agent view (rfcclub/anima#1133); same access rules as /status.
    const { readCurrentOrders, toAgentView } = await import("./api/agents-view");
    const { resolveWorkDbPath } = await import("./work/store");
    const orders = readCurrentOrders(resolveWorkDbPath());
    const statuses = await listAgentStatuses();
    return json({ agents: statuses.map((agent) => toAgentView(agent, orders.get(agent.name))) });
  }

  if (url.pathname.startsWith("/internal/continuity/")) {
    return handleTenantContinuityRequest(req, getContinuityService);
  }

  if (req.method === "POST" && url.pathname === "/dream") {
    try {
      const body = await req.json() as { agent?: string; prompt?: string };
      if (!body.agent) return json({ error: "agent required" }, 400);

      // Validate agent name — no path traversal
      if (!/^[a-zA-Z0-9_-]+$/.test(body.agent)) {
        return json({ error: "invalid agent name" }, 400);
      }

      const roomDir = join(roomsDir(), body.agent);
      if (!existsSync(roomDir)) {
        return json({ error: `agent not found: ${body.agent}` }, 404);
      }

      // Resolve provider from agent config
      const provider = await resolveDreamProvider(roomDir);

      const lucidDream = new LucidDream();
      const result = await lucidDream.run({
        agentName: body.agent,
        roomDir,
        roomsDir: roomsDir(),
        userPrompt: body.prompt ?? "Reflect on your recent experience.",
        provider,
        memoryStore: await resolveAgentMemoryStore(roomDir),
      });
      return json({ agent: body.agent, reflection: result });
    } catch (err) {
      return json({ error: String(err) }, 500);
    }
  }

  if (req.method === "POST" && url.pathname === "/colony/reflect") {
    try {
      const body = await req.json() as { from: string; about: string; content: string };
      if (!body.from || !body.about || !body.content) {
        return json({ error: "from, about, content required" }, 400);
      }
      const staging = new StagingManager();
      const reflection = `**Cross-Agent Reflection**\nFrom: ${body.from}\nAbout: ${body.about}\n\n${body.content}`;
      const path = await staging.writeBeam(join(roomsDir(), body.about), reflection);
      return json({ status: "stored", path, agent: body.about });
    } catch (err) {
      return json({ error: String(err) }, 500);
    }
  }

  if (req.method === "POST" && url.pathname === "/reflection/tick") {
    try {
      const body = await req.json() as { agent?: string; intent?: string };
      const agent = body.agent;
      if (!agent) return json({ error: "agent is required" }, 400);
      const intent = body.intent ?? "manual tick trigger";
      if (!reflectionScheduler) {
        return json({ error: "reflection scheduler not initialized" }, 500);
      }
      if (!reflectionScheduler.castleDecisionsEnabled()) {
        return json({ error: "castle decisions are off (set ANIMA_CASTLE_DECISIONS=on to turn them on)" }, 409);
      }
      const ok = reflectionScheduler.knock(agent, intent);
      if (!ok) {
        return json({ error: `agent not registered: ${agent}` }, 404);
      }
      return json({ status: "tick triggered", agent, intent });
    } catch (err) {
      return json({ error: String(err) }, 500);
    }
  }

  // Manual pulse-anima run — bypasses the hour window entirely, so
  // verifying a fix never depends on waiting for the next real slot
  // (requirement: it must not depend on the hour it runs).
  if (req.method === "POST" && url.pathname === "/pulse-anima/force-tick") {
    try {
      if (!reflectionScheduler) {
        return json({ error: "reflection scheduler not initialized" }, 500);
      }
      await reflectionScheduler.forcePulseAnimaTick();
      return json({ status: "pulse-anima force-tick complete" });
    } catch (err) {
      return json({ error: String(err) }, 500);
    }
  }

  if (req.method === "POST" && url.pathname === "/webhook/telegram" && telegramGateway) {
    return telegramGateway.handleWebhook(req);
  }

  // ── Colony REST API ─────────────────────────────────────────────────────
  if (req.method === "GET" && url.pathname === "/api/colony") {
    return handleApiColony();
  }

  if (req.method === "GET" && url.pathname === "/api/colony/states") {
    return handleColonyStates();
  }

  // ── Cost Dashboard API ─────────────────────────────────────────────────────
  if (req.method === "GET" && url.pathname === "/api/cost/summary") {
    return handleCostSummary(url.searchParams);
  }
  if (req.method === "GET" && url.pathname === "/api/cost/by-model") {
    return handleCostByModel(url.searchParams);
  }
  if (req.method === "GET" && url.pathname === "/api/cost/by-agent") {
    return handleCostByAgent(url.searchParams);
  }
  if (req.method === "GET" && url.pathname === "/api/cost/by-provider") {
    return handleCostByProvider(url.searchParams);
  }

  // ── Mesh realtime notify ─────────────────────────────────────────────────
  if (req.method === "POST" && url.pathname === "/api/mesh/notify") {
    return handleMeshNotify(req);
  }

  // ── Log Viewer API ────────────────────────────────────────────────────────
  if (req.method === "GET" && url.pathname === "/api/logs") {
    return handleApiLogs(req, DEFAULT_LOG_PATH);
  }

  if (req.method === "GET" && url.pathname === "/api/logs/stream") {
    return createLogStream(req, DEFAULT_LOG_PATH);
  }

  const agentMatch = url.pathname.match(/^\/api\/agent\/([a-zA-Z0-9_-]+)$/);
  if (req.method === "GET" && agentMatch) {
    return handleApiAgent(agentMatch[1]);
  }

  if (req.method === "GET" && url.pathname === "/cost") {
    const uiPort = Number(Bun.env.ANIMA_UI_PORT ?? 3000);
    if (Bun.env.ANIMA_UI_ENABLED !== "true"
      || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
      || !Number.isInteger(uiPort) || uiPort < 1 || uiPort > 65535) {
      return json({ error: "cost_ui_unavailable", message: "Open /cost on the configured Web UI origin; core cost JSON APIs remain available." }, 503);
    }
    const target = new URL(req.url);
    target.port = String(uiPort);
    return Response.redirect(target.toString(), 302);
  }

  if (req.method === "GET" && url.pathname === "/colony") {
    const { agents } = await loadColonyData();
    const ledger = new MaturationLedger();
    const enriched = await Promise.all(
      agents.map(async (agent) => {
        try {
          const roomDir = join(roomsDir(), agent.name);
          const status = await ledger.read(roomDir);
          return { ...agent, maturation: status };
        } catch {
          return agent;
        }
      }),
    );
    return json({ agents: enriched });
  }

  return json({ error: "not_found" }, 404);
}

// ── Legio detection ─────────────────────────────────────────────────────────

const LEGIO_COSTS: Record<LegioType, number> = {
  codex: 1.0,
  qwen: 0.3,
  gemini: 0.5,
};

function detectAvailableLegios(): LegioDescriptor[] {
  const descriptors: LegioDescriptor[] = [];
  const legioTypes: LegioType[] = ["codex", "qwen", "gemini"];

  for (const type of legioTypes) {
    const proc = Bun.spawnSync(["which", type], { stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode === 0) {
      descriptors.push({
        id: `${type}-1`,
        type,
        label: type,
        available: true,
        trustScore: 0.5,
        cost: LEGIO_COSTS[type],
        activeTasks: 0,
      });
    }
  }

  return descriptors;
}

function createDefaultAgoraClient(): AgoraClient {
  const client = new AgoraClient({
    roomsDir: roomsDir(),
    log,
  });

  for (const desc of detectAvailableLegios()) {
    client.registerLegio(desc);
  }
  log("info", "agora: legio detection complete", {
    type: "agora_legio_detected",
    count: client.getLegioRegistry().length,
  });

  client.installDefaultHandlers();
  return client;
}

// Set where the session-end handler is built (a different function than the DeepDream cron);
// the cron reads it when it fires.
let postDreamSessionEnd: ((sessionId: string, agentName: string, sourceStore?: SessionStore) => Promise<SessionEndResult | void>) | undefined;

export async function startServer(gateway?: TelegramGateway, agoraClient?: AgoraClient): Promise<ReturnType<typeof Bun.serve>> {
  if (gateway) telegramGateway = gateway;
  await warnAboutInheritedToolPolicy(roomsDir(), (msg, fields) => log("warn", msg, fields));
  // This is deliberately read once at the composition root: every autonomous
  // Castle path receives the same mode and cannot retain a legacy bypass.
  const activationMode = processActivationMode();

  // Initialize Agora + ANIMA dispatcher (always on in production)
  const effectiveClient = agoraClient ?? createDefaultAgoraClient();
  ANIMA.initialize(effectiveClient);
  log("info", "agora client initialized", {
    type: "agora_initialized",
    legioCount: effectiveClient.getLegioRegistry().length,
  });

  // Phase 6 / 2026-09-14: Deep dream cron — daily at 23h local. Was a naive
  // setInterval(fn, 24h), which anchors to process-start time rather than
  // the wall clock: a redeploy silently resets when it fires next. Polling
  // every 5 min through fireDailyIfDue (disk-marker-gated by calendar date,
  // same slotKey idea as PulseAnimaDispatcher) makes 23h the real, stable
  // firing time regardless of restarts. (requirement: DeepDream runs at 23:00 every day)
  const deepDreamMarkerPath = join(roomsDir(), "staging", ".deep-dream-schedule.json");
  const deepDreamCheckTimer = setInterval(async () => {
    try {
      if (!(await fireDailyIfDue(deepDreamMarkerPath, 23))) return;
      const deepDream = new DeepDream();
      await deepDream.run(roomsDir());
      log("info", "deep dream completed", {});
      const curation = await runNightlyHindsightCuration({
        roomsDir: roomsDir(),
        resolveMemoryStore: resolveAgentMemoryStore,
        log: (level, msg, fields) => log(level === "warn" ? "error" : level, msg, fields),
      });
      log("info", "nightly hindsight curation completed", {
        agents: curation.agentsProcessed,
        proposed: curation.totalProposed,
        skipped: curation.totalSkipped,
        conflicts: curation.totalConflicts,
      });
      // After the dream, agents start a fresh session (rfcclub/anima#669): each agent's idle
      // private conversational sessions (talk, ui) end through the same path as newSession —
      // a handoff turn first, then onEnd, so the summary reaches memory before the context is dropped.
      const { agents: colonyAgents } = await loadColonyData();
      const agentNames = colonyAgents.map((a) => a.name);
      const townStore = getTownSessionStore();
      let cliStore: SessionStore | undefined;
      let fresh: Awaited<ReturnType<typeof resetAfterDream>>;
      try {
        // CLI uses ANIMA_SESSIONS_DB (or its default), which can differ from Town's UI state directory.
        cliStore = new SessionStore();
        fresh = await resetAfterDream({
          store: townStore,
          additionalStores: [cliStore],
          agents: agentNames,
          readConfig: async (agent) => {
            const path = join(roomsDir(), agent, "config.yaml");
            if (!existsSync(path)) return undefined;
            return loadRoomConfig(readFileSync(path, "utf-8"));
          },
          handoff: createSessionHandoffTurn({
            sessionStore: townStore,
            roomsDir: roomsDir(),
            resolveProvider: (roomDir) => resolveAgentProvider(roomDir),
            createSession: (provider) => new AgentSession({ store: new JsonlStore(defaultStateDir()), provider }),
          }),
          onEnd: postDreamSessionEnd,
          log: (level, msg, fields) => log(level === "warn" ? "error" : level, msg, fields),
        });
      } finally {
        cliStore?.close();
        townStore.close();
      }
      for (const f of fresh.failed) {
        log("error", "post-dream session reset failed for agent", { agent: f.agent, error: f.error });
      }
      if (fresh.handoffMissing.length > 0) log("error", "post-dream reset ended sessions without a handoff", { agents: fresh.handoffMissing });
      log("info", "post-dream sessions reset", { reset: fresh.reset.length, skipped: fresh.skipped.length });
    } catch (err) {
      log("error", "deep dream cron failed", { error: String(err) });
    }
  }, 5 * 60 * 1000);

  // Reflection sweep cron — every 3 days at 3h local (same wall-clock-anchored
  // fix as deep dream above; was setInterval(fn, 7d) since process start, then
  // a Sunday-only weekly slot).
  // Same iterate-all-agents-sequentially pattern as deep dream. Per agent the
  // sweep first extracts proposals from the memory store into staging/INBOX.md,
  // then runs an agent turn that judges them and edits its own substrate. This
  // enforces WHEN the reflection happens — agents were never reliably
  // self-triggering /dream on their own — without deciding WHAT they keep.
  // Without a memory store there is nothing to extract, so the legacy free
  // reflection still runs. (requirement: LucidDream runs every 3 days at 3 AM)
  const LUCID_DREAM_SWEEP_PROMPT =
    "Reflect freely on what you have noticed recently.";
  const lucidDreamSweepMarkerPath = join(roomsDir(), "staging", ".lucid-sweep-schedule.json");
  const lucidDreamSweepCheckTimer = setInterval(async () => {
    try {
      if (!(await fireEveryNDaysIfDue(lucidDreamSweepMarkerPath, 3, 3))) return;
      const sweep = new LucidDreamSweep();
      await sweep.run({
        roomsDir: roomsDir(),
        resolveProvider: resolveDreamProvider,
        resolveMemoryStore: resolveAgentMemoryStore,
        // A reflection lands in the agent's own Hindsight bank only when her room opted in (#664).
        resolveHindsightBank: resolveAgentHindsightBank,
        hindsight: { log: (level, msg, fields) => log(level, msg, fields) },
        prompt: LUCID_DREAM_SWEEP_PROMPT,
      });
      log("info", "lucid dream sweep completed", {});
    } catch (err) {
      log("error", "lucid dream sweep cron failed", { error: String(err) });
    }
  }, 5 * 60 * 1000);

  // Shared knowledge: the index is refreshed on its own interval, never by a
  // request. The first tick is immediate, so a fresh install bootstraps the
  // index without waiting a period; a query or a prompt only ever reads it.
  let sharedKnowledgeJob: { stop(): void } | undefined;
  try {
    sharedKnowledgeJob = startSharedKnowledgeRefreshJob({
      onResult: (result) => log("info", "shared knowledge index refreshed", {
        indexed: result.indexed,
        updated: result.updated,
        removed: result.removed,
        unchanged: result.unchanged,
      }),
    });
    process.once("SIGTERM", () => sharedKnowledgeJob?.stop());
    process.once("SIGINT", () => sharedKnowledgeJob?.stop());
  } catch (err) {
    // A host with no shared directory (or no writable index) keeps serving.
    log("warn", "shared knowledge refresh job not started", { error: String(err) });
  }

  // Reflection Engine: start autonomous tick loops for enabled agents
  reflectionScheduler = null;
  pulseAnimaScheduled = false;
  try {
    const { ReflectionScheduler } = await import("./continuity/reflection-engine");
    const { AgentSession } = await import("./agents/session");
    const reflectionAgents = await loadReflectionAgents(roomsDir());
    const activationLayer = getOrCreateActivationLayer({ activationMode, roomsDir: roomsDir(), log }) ?? undefined;
    // Daily budget caps (anima #30): read once at start; no `dailyUsd` anywhere means no guard.
    const { createBudgetGuard } = await import("./cost/budget");
    const budgetChatId = Bun.env.ANIMA_BUDGET_NOTIFY_CHAT_ID;
    const budget = await createBudgetGuard({
      roomsDir: roomsDir(),
      log: (level, msg, fields) => log(level, msg, fields ?? {}),
      notify: telegramGateway && budgetChatId
        ? async (text) => { await telegramGateway?.sendMessage(budgetChatId, text); }
        : undefined,
    });
    if (budget) log("info", "budget guard enabled", {});
    reflectionScheduler = new ReflectionScheduler();
    reflectionScheduler.start(reflectionAgents, AgentSession, roomsDir(), {
      activationMode, activationLayer, budget,
      // Periodic Castle turns are off unless asked for: what they produced did not justify the model calls.
      castleDecisions: Bun.env.ANIMA_CASTLE_DECISIONS === "on",
      sendMessage: (fromAgent, targetAgent, content) => reflectionSend?.(fromAgent, targetAgent, content) ?? Promise.resolve(),
    });
    // start() installs the pulse-anima dispatcher and its interval timer
    // synchronously before returning, so reaching here means castle really is
    // the scheduler. A throw above skips this and leaves the flag false.
    pulseAnimaScheduled = true;
    if (reflectionAgents.length === 0) {
      log("error", "reflection scheduler has ZERO agents — no room config enables reflection", {});
    } else {
      log("info", "reflection scheduler started", {
        agents: reflectionAgents.map((a) => `${a.name}(${a.reflectionIntervalHours}h)`).join(", "),
      });
    }
  } catch (err) {
    log("error", "reflection engine init failed", { error: String(err) });
  }

  const server = startCoreHttpServer(
    async (req) => {
      try {
        return await dispatchRequest(req);
      } catch (error) {
        log("error", "unhandled request error", {
          stack: error instanceof Error ? error.stack : undefined,
        });
        return json({ error: "internal_server_error" }, 500);
      }
    },
    { port },
  );

  log("info", "server started", { port });
  return server;
}

if (import.meta.main) {
  try {
    // One shutdown path: close admission, stop every producer, then drain the
    // writes. A session that closes during shutdown still has a summary and a
    // beam in flight, and a timer or gateway that starts one more write after
    // the drain looked would lose it while the exit status still said success.
    const shutdown = async (signal: NodeJS.Signals) => {
      log("info", "shutdown signal received", { signal });
      await beginShutdown();
      if (!(await drainBackgroundWrites())) {
        log("error", "background memory writes did not finish before shutdown", { signal });
        process.exit(1);
      }
      process.exit(0);
    };
    process.once("SIGTERM", () => void shutdown("SIGTERM"));
    process.once("SIGINT", () => void shutdown("SIGINT"));

    const { startWebChatFromEnv } = await import("./web-chat/host");
    const webChatHost = await startWebChatFromEnv();
    if (webChatHost) onShutdown(() => webChatHost.stop());
    // The standalone mesh listener is outside startServer's lexical scope but
    // is the same composition root; keep it on the identical process policy.
    const activationMode = processActivationMode();
    if (isReboot) log("info", "system reboot detected", { bootId: currentBootId });

    // Build session-end handler for cross-session memory persistence.
    // Returns the end handler's outcome so a caller that decides whether to end the session (the
    // idle reset) can keep it open when the summary is not durable yet (#631 review). A thrown
    // summary write reaches the caller too, for the same reason. Callers that end the session
    // regardless — `/new`, an agent switch, the channel gateways — use `voidSessionEndHandler`,
    // which logs a failure and swallows it exactly as before.
    const sessionEndHandler = async (sessionId: string, agentName: string, sourceStore?: SessionStore): Promise<SessionEndResult | undefined> => {
      const memoryStore = MemoryHealthRegistry.getInstance().get(agentName);
      if (!memoryStore) {
        log("info", "onEnd: no memory store for agent", { agent: agentName });
        return undefined;
      }
      const roomDir = join(roomsDir(), agentName);
      const provider = await resolveAgentProvider(roomDir);
      const handler = buildSessionEndHandler(memoryStore, provider, sourceStore ?? resolveSessionStore(sessionId, [sessionStore, getTownSessionStore()]) ?? sessionStore, undefined, roomDir);
      return await handler(sessionId, agentName);
    };
    const voidSessionEndHandler = async (sessionId: string, agentName: string, sourceStore?: SessionStore): Promise<void> => {
      try {
        await sessionEndHandler(sessionId, agentName, sourceStore);
      } catch (err) {
        // A caller that ends the session regardless has no way to retry the summary; log it.
        log("error", "onEnd handler failed", { agent: agentName, error: String(err) });
      }
    };
    postDreamSessionEnd = sessionEndHandler;

    // Town/Castle noon beam flush — 12h local. talk.ts (the actual chat
    // interface) had ZERO connection to LightNap/beams until
    // tonight's lightNapFromTurns() wiring, and even that only fires when
    // the "New" button closes a session (session.ts handleNew). This
    // periodic flush writes a beam for turns-so-far WITHOUT ending the
    // session, so DeepDream has same-day Town/Castle material even when
    // nobody ever clicks "New". Uses getTownSessionStore() specifically —
    // NOT the module-level `sessionStore` above, which points at a
    // different file (ANIMA_STATE_DIR/sessions.db, ~1.6MB) than the one
    // talk.ts actually reads/writes (ANIMA_UI_STATE_DIR default ~/.anima/
    // sessions.db, ~68MB in prod). (requirement: applies to Town/Castle too)
    const townNoonFlushMarkerPath = join(roomsDir(), "staging", ".town-noon-flush-schedule.json");
    const townNoonFlushCheckTimer = setInterval(async () => {
      // Admission is closed during shutdown: starting a beam write now would
      // race the drain.
      if (isShuttingDown()) return;
      try {
        if (!(await fireDailyIfDue(townNoonFlushMarkerPath, 12))) return;
        const { agents: colonyAgents } = await loadColonyData();
        const townSessionStore = getTownSessionStore();
        for (const agent of colonyAgents) {
          try {
            const session = townSessionStore.getLatestSession(agent.name, "ui");
            if (!session || session.ended) continue;
            await napOnce({
              store: townSessionStore,
              roomDir: join(roomsDir(), agent.name),
              agentName: agent.name,
              sessionId: session.id,
              channel: session.channel,
            });
          } catch (err) {
            log("error", "town noon flush failed for agent", { agent: agent.name, error: String(err) });
          }
        }
        log("info", "town/castle noon beam flush completed", {});
      } catch (err) {
        log("error", "town noon flush cron failed", { error: String(err) });
      }
    }, 5 * 60 * 1000);

    // Town/Castle send-agents-home — 22h local, before deep dream at 23h.
    // Actually closes every agent's open "ui" session (fires the existing
    // onEnd handler: cross-session-memory summary + lightNapFromTurns), so
    // tomorrow's first Town/Castle message opens a fresh session instead of
    // one that's been open for days.
    const townSendHomeMarkerPath = join(roomsDir(), "staging", ".town-send-home-schedule.json");
    const townSendHomeCheckTimer = setInterval(async () => {
      if (isShuttingDown()) return;
      try {
        if (!(await fireDailyIfDue(townSendHomeMarkerPath, 22))) return;
        const { agents: colonyAgents } = await loadColonyData();
        // The end handler's outcome decides whether the session may end: passing a swallowing
        // wrapper here would let the reset close a session whose summary never became durable
        // (#631 review), so hand it the real handler and await the result.
        const sent = await closeOpenSessions({
          store: getTownSessionStore(),
          agents: colonyAgents.map((a) => a.name),
          channel: "ui",
          onEnd: sessionEndHandler,
        });
        for (const f of sent.failed) {
          log("error", "town send-agents-home failed for agent", { agent: f.agent, error: f.error });
        }
        if (sent.keptOpen.length > 0) {
          log("error", "send-agents-home kept sessions open: unfinished summary or a turn landed mid-summary", { agents: sent.keptOpen });
        }
        if (sent.endHandlerMissing) log("error", "send-agents-home closed sessions without an end handler (no summary written)", {});
        // `closeOpenSessions` bounded the pass and reports whether every end
        // handler finished inside it, so a completion log never precedes a lost
        // beam. A stalled handler is reported as unsettled persistence, never
        // as success.
        if (sent.drained) {
          log("info", "town/castle send-agents-home completed", { closed: sent.closed.length });
        } else {
          log("error", "send-agents-home end handlers did not finish; summaries or beams may be lost", {
            closed: sent.closed.length,
          });
        }
      } catch (err) {
        log("error", "town send-agents-home cron failed", { error: String(err) });
      }
    }, 5 * 60 * 1000);

    // Embedding backfill — hourly. A write-time embedding failure (provider
    // rate limit or outage) leaves the neuron unreachable by vector search;
    // nothing ever retried it. This repairs those neurons from the stores in
    // the health registry, which is where every memory store registers.
    const embeddingBackfillTimer = setInterval(() => {
      if (isShuttingDown()) return;
      // Started work must outlive a graceful exit: a half-finished pass would
      // otherwise be killed between reading a neuron and storing its embedding.
      trackBackgroundWrite((async () => {
        try {
          const result = await runEmbeddingBackfill(
            MemoryHealthRegistry.getInstance().getAll(),
            (agent, error) => log("error", "embedding backfill failed for agent", { agent, error: error.message }),
          );
          if (result.filled > 0) {
            log("info", "embedding backfill filled neurons", { agents: result.agents, filled: result.filled });
          }
        } catch (err) {
          log("error", "embedding backfill job failed", { error: String(err) });
        }
      })());
    }, 60 * 60 * 1000);

    // The periodic producers stop with admission: a cron tick that fires during
    // shutdown would otherwise start an end handler the drain never sees.
    onShutdown(() => {
      clearInterval(townNoonFlushCheckTimer);
      clearInterval(townSendHomeCheckTimer);
      clearInterval(embeddingBackfillTimer);
    });

    // Write-time embeddings are fire-and-forget and tracked per store, not
    // process-wide, so a store that nobody flushes at exit drops an in-flight
    // write. Registered as a tracked write: the drain below awaits it and
    // reports a timeout as unsettled rather than exiting clean.
    onShutdown(() => {
      trackBackgroundWrite(
        flushWriteTimeEmbeddings(
          MemoryHealthRegistry.getInstance().getAll(),
          (agent, error) => log("error", "embedding flush failed for agent", { agent, error: error.message }),
        ),
      );
    });

    const threadDbPath = animaPaths().threadsDb();
    const threadStore = new PersistentThreadStore(new Database(threadDbPath));
    const gateway = createGatewayFromEnv({ log, sessionStore, threadStore: threadStore as unknown as import("./memory/thread-store").ThreadStore, onEnd: voidSessionEndHandler });
    const mainServer = startServer(gateway ?? undefined);
    onShutdown(async () => {
      // Refuse new HTTP work once admission is closed, then let in-flight
      // requests finish.
      const server = await mainServer.catch(() => null);
      await server?.stop();
    });

    if (gateway) {
      await gateway.start();
      log("info", "telegram gateway started", {});
    }

    // Start per-agent gateways (ANIMA_TELEGRAM_BOT_TOKEN_<AGENT> env vars)
    const agentGateways = createMultiAgentGatewaysFromEnv({ log, sessionStore, threadStore: threadStore as unknown as import("./memory/thread-store").ThreadStore, onEnd: voidSessionEndHandler });
    for (const agentGateway of agentGateways) {
      await agentGateway.start();
    }
    if (agentGateways.length > 0) {
      log("info", "telegram per-agent gateways started", { count: agentGateways.length });
    }
    onShutdown(async () => {
      await stopIndependently(
        [
          ...(gateway ? [{ name: "telegram-gateway", stop: () => gateway.stop() }] : []),
          ...agentGateways.map((agentGateway, index) => ({
            name: `telegram-agent-gateway-${index}`,
            stop: () => agentGateway.stop(),
          })),
        ],
        (name, error) => log("error", "telegram gateway stop failed", {
          producer: name, error: error instanceof Error ? error.message : String(error),
        }),
      );
    });

    // rfcclub/anima#103: every hosted agent holds its own mesh ID, reads its A2A inbox and answers on the
    // same conversation. Off unless ANIMA_MESH_PRESENCE=on, so tests and dev servers never join the live mesh.
    let meshJobsPresence: import("./mesh-jobs/start").MeshJobsPresence | null = null;
    try {
      const { agents: colonyAgents } = await loadColonyData();
      const agentNames = colonyAgents.map((a) => a.name).filter(Boolean);
      if (Bun.env.ANIMA_MESH_PRESENCE === "on" && !meshAvailable()) {
        log("info", "mesh unavailable (optional package is not installed)");
      } else if (agentNames.length > 0 && Bun.env.ANIMA_MESH_PRESENCE === "on") {
        const { AnimaMeshPresence, presenceRunDir } = await import("./mesh-a2a/agent-presence");
        const { agentActivity, activityIntervalFromEnv } = await import("./mesh-a2a/agent-activity");
        const { AgentInboxes, a2aConversation } = await import("./mesh-a2a/agent-inbox");
        const { createInboxDelivery } = await import("./mesh-a2a/inbox-delivery");
        const { ActivationStore } = await import("./continuity/activation-store");
        let replyStore: InstanceType<typeof ActivationStore> | null = null;
        const meshUrl = Bun.env.ANIMA_MESH_URL ?? "http://127.0.0.1:1526";
        const animaHome = Bun.env.ANIMA_HOME ?? join(process.env.HOME ?? "~", ".anima");
        const meshPresence = new AnimaMeshPresence({ agents: agentNames, animaHome, meshUrl, log, activity: agentActivity, activityIntervalMs: activityIntervalFromEnv() });
        meshJobsPresence = meshPresence;
        const conversations = new Map<string, ReturnType<typeof a2aConversation>>();
        const conversationFor = (agentId: string) => {
          let port = conversations.get(agentId);
          if (!port) {
            port = a2aConversation({ url: `${meshUrl}/a2a`, capability: () => meshPresence.inbox(agentId)?.capability ?? null });
            conversations.set(agentId, port);
          }
          return port;
        };
        // A reflection message goes to the target's mesh ID, as the reflecting agent.
        reflectionSend = async (fromAgent, targetAgent, content) => {
          const target = meshPresence.meshId(targetAgent);
          if (!target) { log("info", "reflection message not sent: target has no mesh ID", { from: fromAgent, to: targetAgent }); return; }
          await meshPresence.send(fromAgent, { target, content });
        };

        const meshChannels = new Map<string, AgentSessionChannel>();
        for (const name of agentNames) {
          meshChannels.set(name, new AgentSessionChannel({
            roomsDir: roomsDir(),
            sessionStore,
            threadStore: threadStore as unknown as import("./memory/thread-store").ThreadStore,
            onEnd: voidSessionEndHandler,
          }));
        }
        const meshActivation = activationMode === "gate" || activationMode === "enforce"
          ? (() => {
              // castle-reflection-activation-wiring: reuse the same shared
              // store/broker ReflectionScheduler already claimed via
              // getOrCreateActivationLayer() in startServer() — mesh and
              // reflection candidates now compete through one due
              // queue/budget instead of mesh building its own broker.
              const layer = getOrCreateActivationLayer({ activationMode, roomsDir: roomsDir(), log });
              if (!layer) return null;
              const { store: activationStore, broker } = layer;
              const gardenEvents = new JsonlGardenEventStore(join(roomsDir(), "_shared", "garden", "events.jsonl"));
              const appendAttentionEvent = (type: "ATTENTION_OPENED" | "ATTENTION_STATE_CHANGED", item: import("./continuity/activation-store").AttentionItem) => {
                void gardenEvents.append(createGardenEvent({
                  id: `attention:${type}:${item.id}:${item.version}`,
                  type,
                  timestamp: new Date().toISOString(),
                  agentId: item.agentId,
                  instanceId: item.agentId,
                  runtime: "mesh",
                  project: "castle",
                  payload: {
                    sourceKind: item.sourceKind, sourceRef: item.sourceRef, occurrenceKey: item.occurrenceKey,
                    kind: item.kind, urgency: item.urgency, summary: item.summary,
                    openedAt: item.openedAt, dueAt: item.dueAt, expiresAt: item.expiresAt,
                    state: item.state, version: item.version, occurredAt: Date.now(),
                  },
                })).catch((error) => log("error", "attention audit event failed", {
                  type, attentionId: item.id, error: error instanceof Error ? error.message : String(error),
                }));
              };
              const runtime = new MeshActivationRuntime({
                store: activationStore,
                broker,
                now: () => Date.now(),
                onAttentionProjected: (item) => appendAttentionEvent("ATTENTION_OPENED", item),
                onAttentionStateChanged: (item) => appendAttentionEvent("ATTENTION_STATE_CHANGED", item),
                // rfcclub/anima#100: run the whole request, reply to its sender, report the last failure.
                // rfcclub/anima#103: the reply is the conversation's own A2A `replied`, forwarded by Mesh.
                ...((handlers) => ({
                  executeSession: handlers.executeSession,
                  onFailed: async (input: Parameters<typeof handlers.onFailed>[0]) => {
                    log(input.final ? "error" : "info", input.final ? "mesh session failed; sender notified" : "mesh session attempt failed; retrying", {
                      agent: input.candidate.agentId,
                      sourceRef: input.candidate.sourceRef,
                      attempts: input.attempts,
                      timedOut: input.timedOut,
                      error: input.error instanceof Error ? input.error.message : String(input.error),
                    });
                    await handlers.onFailed(input);
                  },
                }))(createMeshSessionHandlers({
                  runTurn: createMeshChannelTurn(meshChannels),
                  conversation: conversationFor,
                  canPostOnGithub: async (agentId) => (await meshChannels.get(agentId)?.roomAllowsTool(agentId, "anima_github")) ?? false,
                  markReplied: (agentId, sourceRef) => activationStore.markMeshReplied(agentId, sourceRef, Date.now()),
                  log: (level, message, fields) => log(level, message, fields),
                })),
              });
              layer.setDispatchRunner(() => runtime.dispatchNext());
              return runtime;
            })()
          : null;
        if (meshActivation) {
          const recovered = meshActivation.recover();
          log("info", "activation broker recovery completed", { mode: activationMode, candidates: recovered });
        }
        const { loadMeshJobsConfig, defaultMeshJobsConfigPath: meshJobsConfigPath } = await import("./mesh-jobs/config");
        let jobWorkers = new Set<string>();
        let budgetDecision: ReturnType<typeof import("./work/budget-mesh").createMeshBudgetDecision> | undefined;
        try {
          const jobs = loadMeshJobsConfig(meshJobsConfigPath());
          jobWorkers = new Set(jobs?.workers.map((worker) => worker.agent) ?? []);
          const work = jobs?.work;
          if (work && (work.budgetOwnerMeshId || work.budgetOrchestratorMeshId)) {
            const { budgetDecisionPolicy, createMeshBudgetDecision } = await import("./work/budget-mesh");
            const { WorkStore } = await import("./work/store");
            const policy = budgetDecisionPolicy({
              owner: work.budgetOwnerMeshId, orchestrator: work.budgetOrchestratorMeshId,
              isHosted: (sender) => agentNames.some((agent) => meshPresence.meshId(agent)?.toLowerCase() === sender),
              isAuthor: (sender, author) => meshPresence.meshId(author)?.toLowerCase() === sender ||
                (author === work.author ? work.authorMeshId : work.extraAuthors?.find((entry) => entry.agent === author)?.meshId) === sender,
            });
            budgetDecision = createMeshBudgetDecision({
              inbox: work.enqueuer,
              isAllowedSender: (sender) => sender === work.budgetOwnerMeshId || sender === work.budgetOrchestratorMeshId,
              openStore: () => WorkStore.open(undefined, { budget: work.budget, budgetDecisionPolicy: policy }),
            });
          }
        } catch {
          // The consumer logs a bad config itself and stays off; notices then run as chat.
        }
        const inboxes = new AgentInboxes({
          agents: agentNames,
          inbox: (agent) => meshPresence.inbox(agent),
          runDir: presenceRunDir(animaHome),
          url: `${meshUrl}/a2a`,
          deliver: createInboxDelivery({
            activation: meshActivation,
            // Outside gate mode there is no activation layer; items are still kept in mesh_sources first.
            retain: (source) => { (replyStore ??= new ActivationStore(join(roomsDir(), "_shared", "memory.db"))).retainMeshSource(source); },
            runTurn: async (agentName, message) => {
              const channel = meshChannels.get(agentName);
              if (!channel) throw new Error(`no mesh session channel for ${agentName}`);
              return (await channel.handleMessage({ agentName, message, channelId: "mesh" })).text;
            },
            conversation: conversationFor,
            now: () => Date.now(),
            log,
            // A job notice to an agent the job consumer works as is left to the consumer's claim turn.
            jobWorker: (agentName) => jobWorkers.has(agentName),
            ...(budgetDecision ? { budgetDecision } : {}),
          }),
        });
        void mainServer.then(() => { inboxes.start(); return meshPresence.start(); }).catch((error) => log("error", "mesh presence failed to start — non-fatal", {
          error: error instanceof Error ? error.message : String(error),
        }));
        // Each producer gets its own error boundary: a throwing inbox stop
        // must not leave presence (and its in-flight writes) running past the
        // drain.
        onShutdown(() =>
          stopIndependently(
            [
              { name: "mesh-inboxes", stop: () => inboxes.stop() },
              { name: "mesh-presence", stop: () => meshPresence.stop() },
            ],
            (name, error) => log("error", "mesh presence stop failed", {
              producer: name, error: error instanceof Error ? error.message : String(error),
            }),
          ),
        );
        log("info", "colony-mesh presence started", { agents: agentNames });
      }
    } catch (meshErr) {
      log("error", "colony-mesh presence failed — non-fatal", {
        error: meshErr instanceof Error ? meshErr.message : String(meshErr),
      });
    }

    // Start Agent Town UI server if ANIMA_UI_ENABLED is set
    if (Bun.env.ANIMA_UI_ENABLED === "true") {
      const { startUIServer, buildClientBundle } = await import("./ui/app/server");
      await buildClientBundle().catch((err: unknown) =>
        log("error", "ui bundle build failed — serving stale or unbundled UI", {
          reason: err instanceof Error ? err.message : String(err),
        }),
      );
      try {
        const { createReflectionProvider } = await import("./continuity/reflection-engine");
        const providers = new Map<string, Provider>();
        for (const agent of await loadReflectionAgents(roomsDir())) {
          const provider = await createReflectionProvider(agent);
          if (provider) providers.set(agent.name, provider);
        }
        const uiServer = startUIServer({ roomsDir: roomsDir(), providers });
        onShutdown(() => { void uiServer.stop(true); });
        log("info", "agent town ui started", {});
      } catch (uiErr) {
        log("error", "agent town ui failed to start — non-fatal", {
          error: uiErr instanceof Error ? uiErr.message : String(uiErr),
        });
      }
    }

    // Remote talk listener (rfcclub/anima#78): off unless its config file
    // exists; never throws (see startRemoteTalkListener).
    const { startRemoteTalkListener } = await import("./remote-talk/listener");
    const { defaultRemoteTalkConfigPath } = await import("./remote-talk/config");
    const remoteTalkServer = startRemoteTalkListener({ configPath: defaultRemoteTalkConfigPath(), roomsDir: roomsDir(), log });
    if (remoteTalkServer) onShutdown(() => { void remoteTalkServer.stop(true); });

    // Mesh job consumer (rfcclub/anima#76, slice 3): off unless its config
    // file exists; each worker works as its agent's mesh ID (rfcclub/anima#103). Never throws.
    const { startMeshJobConsumer } = await import("./mesh-jobs/start");
    const { defaultMeshJobsConfigPath } = await import("./mesh-jobs/config");
    const stopMeshJobConsumer = startMeshJobConsumer({ configPath: defaultMeshJobsConfigPath(), presence: meshJobsPresence, roomsDir: roomsDir(), log });
    if (stopMeshJobConsumer) onShutdown(stopMeshJobConsumer);
  } catch (error) {
    log("error", "server failed to start", {
      stack: error instanceof Error ? error.stack : undefined,
    });
    throw error;
  }
}
