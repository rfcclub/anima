/**
 * Server API handlers for /agents list and /agents/:id detail (#33).
 *
 * Composes existing AgentLoader, loadRoomConfig, ObservationStore SQLite schema,
 * shared presence SQLite table, and daily budget/cost ledger helpers.
 */

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AgentLoader } from "../../../../agents/loader";
import { loadRoomConfig, type RoomConfig } from "../../../../config/types";
import {
  budgetDay,
  DEFAULT_BUDGET_TIME_ZONE,
  ledgerSpendReader,
  loadColonyBudget,
  resolveBudget,
  type BudgetOverrides,
} from "../../../../cost/budget";
import { defaultRoomsDir, defaultStateDir } from "../../../services/session-store";
import type { UIServerDeps } from "../../../types";
import { json } from "../../../utils/http";
import { computeLineDiff, extractValidationError } from "../lib/diff";
import type {
  AgentDetail,
  AgentOverview,
  AgentPresenceSummary,
  TimelineEntry,
  TimelineResponse,
} from "../lib/types";

const AGENT_ID_RE = /^[a-zA-Z0-9_-]+$/;

function validateAgentId(id: string): Response | null {
  if (id === "@shared") return json({ error: "shared_conversation_requires_authorized_api" }, 403);
  if (!AGENT_ID_RE.test(id)) return json({ error: "invalid_agent_id" }, 400);
  return null;
}

function controlsPath(stateDir: string): string {
  return join(stateDir, "agent-controls.json");
}

function readAgentControls(stateDir: string): Record<string, { stopped: boolean; updatedAt: string }> {
  const filePath = controlsPath(stateDir);
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, { stopped: boolean; updatedAt: string }>)
      : {};
  } catch {
    return {};
  }
}

async function writeAtomicFile(filePath: string, content: string, mode = 0o600): Promise<void> {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    await writeFile(tmp, content, { encoding: "utf-8", mode });
    await rename(tmp, filePath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function readPresenceMap(roomsDir: string): Map<string, AgentPresenceSummary> {
  const map = new Map<string, AgentPresenceSummary>();
  const dbPath = join(roomsDir, "_shared", "memory.db");
  if (!existsSync(dbPath)) return map;
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    const rows = db
      .query("SELECT agent_id, place_id, since, mood, activity FROM presence")
      .all() as Array<{ agent_id: string; place_id: string; since: number; mood: string | null; activity: string | null }>;
    for (const r of rows) {
      map.set(r.agent_id, {
        placeId: r.place_id,
        since: r.since,
        ...(r.mood ? { mood: r.mood } : {}),
        ...(r.activity ? { activity: r.activity } : {}),
      });
    }
  } catch {
    // Table absent or unreadable — degrade gracefully.
  } finally {
    db?.close();
  }
  return map;
}

function readReflectionStates(roomsDir: string): Map<string, { state: string; lastTickAt: number | null }> {
  const map = new Map<string, { state: string; lastTickAt: number | null }>();
  const dbPath = join(roomsDir, "_shared", "reflection.db");
  if (!existsSync(dbPath)) return map;
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    const rows = db
      .query("SELECT agent_id, state, last_tick_at FROM reflection_state")
      .all() as Array<{ agent_id: string; state: string; last_tick_at: number | null }>;
    for (const r of rows) {
      map.set(r.agent_id, { state: r.state, lastTickAt: r.last_tick_at ?? null });
    }
  } catch {
    // Table absent or unreadable — degrade gracefully.
  } finally {
    db?.close();
  }
  return map;
}

function resolveCostDbPath(stateDir: string): string {
  return process.env.ANIMA_COST_DB ?? join(stateDir, "cost.db");
}

async function readTodaySpend(
  agentId: string,
  stateDir: string,
  timeZone: string,
): Promise<number> {
  const dbPath = resolveCostDbPath(stateDir);
  if (!existsSync(dbPath)) return 0;
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    const reader = ledgerSpendReader(db);
    const day = budgetDay(Date.now(), timeZone);
    const spend = await reader(agentId, day.since, day.until);
    return Number.isFinite(spend) ? Math.round(spend * 10000) / 10000 : 0;
  } catch {
    return 0;
  } finally {
    db?.close();
  }
}

function normalizeModeMap(modeMap?: Partial<Record<string, string[]>>): Record<string, string[]> {
  if (!modeMap) return {};
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(modeMap)) {
    if (Array.isArray(v)) out[k] = v.map(String);
  }
  return out;
}

async function buildOverview(
  id: string,
  config: RoomConfig,
  deps: {
    stateDir: string;
    colonyBudget: BudgetOverrides | undefined;
    presenceMap: Map<string, AgentPresenceSummary>;
    reflectionMap: Map<string, { state: string; lastTickAt: number | null }>;
    controls: Record<string, { stopped: boolean; updatedAt: string }>;
  },
): Promise<AgentOverview> {
  const resolvedBudget = resolveBudget(config.budget, deps.colonyBudget);
  const timeZone = resolvedBudget?.timeZone ?? DEFAULT_BUDGET_TIME_ZONE;
  const spendTodayUsd = await readTodaySpend(id, deps.stateDir, timeZone);
  const refl = deps.reflectionMap.get(id);
  const label = config.identity.name
    ? config.identity.name.charAt(0).toUpperCase() + config.identity.name.slice(1)
    : id.charAt(0).toUpperCase() + id.slice(1);

  return {
    id,
    name: config.identity.name || id,
    label,
    provider: config.provider.type,
    model: config.provider.model ?? "",
    mode: config.session.defaultMode,
    modeMap: normalizeModeMap(config.provider.modeMap),
    presence: deps.presenceMap.get(id) ?? null,
    lastTickAt: refl?.lastTickAt ?? null,
    reflectionState: refl?.state ?? null,
    stopped: deps.controls[id]?.stopped === true,
    spendTodayUsd,
    dailyBudgetUsd: resolvedBudget?.dailyUsd ?? null,
    budgetTimeZone: timeZone,
  };
}

export async function handleListAgents(deps?: UIServerDeps): Promise<Response> {
  const roomsDir = deps?.roomsDir ?? defaultRoomsDir();
  const stateDir = deps?.stateDir ?? defaultStateDir();
  const loader = deps?.agentLoader ?? new AgentLoader({ roomsDir });

  let names: string[];
  try {
    names = await loader.list();
  } catch {
    names = [];
  }

  const presenceMap = readPresenceMap(roomsDir);
  const reflectionMap = readReflectionStates(roomsDir);
  const controls = readAgentControls(stateDir);
  const colonyBudget = loadColonyBudget(join(stateDir, "budget.yaml"));

  const agents: AgentOverview[] = [];
  for (const name of names) {
    if (!AGENT_ID_RE.test(name)) continue;
    try {
      const loaded = await loader.load(name);
      agents.push(await buildOverview(name, loaded.config, {
        stateDir,
        colonyBudget,
        presenceMap,
        reflectionMap,
        controls,
      }));
    } catch {
      // Skip unreadable or partially initialized rooms.
    }
  }

  return json({ agents });
}

export async function handleGetAgent(id: string, deps?: UIServerDeps): Promise<Response> {
  const invalid = validateAgentId(id);
  if (invalid) return invalid;

  const roomsDir = deps?.roomsDir ?? defaultRoomsDir();
  const stateDir = deps?.stateDir ?? defaultStateDir();
  const configPath = join(roomsDir, id, "config.yaml");
  if (!existsSync(configPath)) return json({ error: "agent_not_found" }, 404);

  let configYaml: string;
  let config: RoomConfig;
  try {
    configYaml = await readFile(configPath, "utf-8");
    config = loadRoomConfig(configYaml);
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }

  const presenceMap = readPresenceMap(roomsDir);
  const reflectionMap = readReflectionStates(roomsDir);
  const controls = readAgentControls(stateDir);
  const colonyBudget = loadColonyBudget(join(stateDir, "budget.yaml"));

  const overview = await buildOverview(id, config, {
    stateDir,
    colonyBudget,
    presenceMap,
    reflectionMap,
    controls,
  });

  const detail: AgentDetail = {
    ...overview,
    configYaml,
    session: {
      defaultMode: config.session.defaultMode,
      autoModeOptIn: config.session.autoModeOptIn,
      compactThreshold: config.session.compactThreshold,
      ...(config.session.maxTokens !== undefined ? { maxTokens: config.session.maxTokens } : {}),
    },
  };

  return json({ agent: detail });
}

export async function handleSetAgentStopped(
  id: string,
  stopped: boolean,
  deps?: UIServerDeps,
): Promise<Response> {
  const invalid = validateAgentId(id);
  if (invalid) return invalid;

  const roomsDir = deps?.roomsDir ?? defaultRoomsDir();
  const stateDir = deps?.stateDir ?? defaultStateDir();
  if (!existsSync(join(roomsDir, id, "config.yaml"))) {
    return json({ error: "agent_not_found" }, 404);
  }

  const controls = readAgentControls(stateDir);
  controls[id] = { stopped, updatedAt: new Date().toISOString() };
  await writeAtomicFile(controlsPath(stateDir), `${JSON.stringify(controls, null, 2)}\n`, 0o600);

  return json({ ok: true, id, stopped });
}

export async function handleAgentConfig(
  req: Request,
  id: string,
  deps?: UIServerDeps,
): Promise<Response> {
  const invalid = validateAgentId(id);
  if (invalid) return invalid;

  const roomsDir = deps?.roomsDir ?? defaultRoomsDir();
  const configPath = join(roomsDir, id, "config.yaml");
  if (!existsSync(configPath)) return json({ error: "agent_not_found" }, 404);

  let body: { rawYaml?: unknown; preview?: unknown };
  try {
    body = (await req.json()) as { rawYaml?: unknown; preview?: unknown };
  } catch {
    return json({ valid: false, errors: [{ field: "body", message: "Request body must be valid JSON" }] }, 400);
  }

  if (typeof body.rawYaml !== "string" || body.rawYaml.trim().length === 0) {
    return json({ valid: false, errors: [{ field: "rawYaml", message: "rawYaml must be a non-empty YAML string" }] }, 400);
  }

  const rawYaml = body.rawYaml;
  try {
    loadRoomConfig(rawYaml);
  } catch (err) {
    return json({ valid: false, errors: [extractValidationError(err)] }, 400);
  }

  const currentYaml = await readFile(configPath, "utf-8");
  const diff = computeLineDiff(currentYaml, rawYaml);

  if (body.preview === true) {
    return json({ valid: true, saved: false, diff });
  }

  await writeAtomicFile(configPath, rawYaml, 0o600);
  return json({ valid: true, saved: true, diff });
}

export async function handleAgentTimeline(
  req: Request,
  id: string,
  deps?: UIServerDeps,
): Promise<Response> {
  const invalid = validateAgentId(id);
  if (invalid) return invalid;

  const roomsDir = deps?.roomsDir ?? defaultRoomsDir();
  if (!existsSync(join(roomsDir, id, "config.yaml"))) {
    return json({ error: "agent_not_found" }, 404);
  }

  const url = new URL(req.url);
  const rawPage = Number(url.searchParams.get("page") ?? "1");
  const rawLimit = Number(url.searchParams.get("limit") ?? "20");
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(100, Math.floor(rawLimit)) : 20;

  const dbPath = join(roomsDir, "_shared", "reflection.db");
  if (!existsSync(dbPath)) {
    const empty: TimelineResponse = { entries: [], page, limit, total: 0, totalPages: 0 };
    return json(empty);
  }

  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    const countRow = db
      .query("SELECT COUNT(*) AS n FROM reflection_observations WHERE agent_id = ?")
      .get(id) as { n: number } | null;
    const total = countRow?.n ?? 0;
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
    const offset = (page - 1) * limit;

    const rows = db
      .query(`
        SELECT tick_id, agent_id, ts, inbox_count, knocked, knock_intent,
               urgency_score, threshold, decision_type, decision_payload, observation
        FROM reflection_observations
        WHERE agent_id = ?
        ORDER BY ts DESC, rowid DESC
        LIMIT ? OFFSET ?
      `)
      .all(id, limit, offset) as Array<{
        tick_id: string;
        agent_id: string;
        ts: number;
        inbox_count: number;
        knocked: number;
        knock_intent: string | null;
        urgency_score: number;
        threshold: number;
        decision_type: string;
        decision_payload: string | null;
        observation: string | null;
      }>;

    const entries: TimelineEntry[] = rows.map((r) => ({
      tickId: r.tick_id,
      agentId: r.agent_id,
      ts: r.ts,
      inboxCount: r.inbox_count,
      knocked: r.knocked === 1,
      knockIntent: r.knock_intent,
      urgencyScore: r.urgency_score,
      threshold: r.threshold,
      decisionType: r.decision_type,
      decisionPayload: r.decision_payload,
      observation: r.observation,
    }));

    const payload: TimelineResponse = { entries, page, limit, total, totalPages };
    return json(payload);
  } catch {
    const empty: TimelineResponse = { entries: [], page, limit, total: 0, totalPages: 0 };
    return json(empty);
  } finally {
    db?.close();
  }
}
