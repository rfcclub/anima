/**
 * Shared per-agent operational stop/resume controls (#33).
 *
 * Persisted at `<roomsDir>/_shared/agent-controls.json` alongside reflection.db
 * and memory.db so both the UI API (`/api/agents/:id/stop|resume`) and runtime
 * autonomous loops (`TickRunner.tick()`) share one source of truth.
 *
 * Writes are serialized per file path and published atomically (`tmp` + `rename`).
 * A corrupt controls file never silently resets to `{}`: mutating calls throw so
 * other agents' state cannot be wiped, and runtime `isAgentStopped()` fails closed.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export interface AgentControlEntry {
  stopped: boolean;
  updatedAt: string;
}

export type AgentControlsMap = Record<string, AgentControlEntry>;

const writeChains = new Map<string, Promise<unknown>>();

export function agentControlsPath(roomsDir: string): string {
  return join(roomsDir, "_shared", "agent-controls.json");
}

/**
 * Strictly reads `<roomsDir>/_shared/agent-controls.json`.
 * Returns `{}` when absent; throws on malformed JSON or invalid shape.
 */
export function readAgentControls(roomsDir: string): AgentControlsMap {
  const filePath = agentControlsPath(roomsDir);
  if (!existsSync(filePath)) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf-8"));
  } catch (err) {
    throw new Error(`corrupt agent-controls.json: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("corrupt agent-controls.json: root must be a JSON object");
  }

  const out: AgentControlsMap = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (
      !value
      || typeof value !== "object"
      || Array.isArray(value)
      || typeof (value as Record<string, unknown>).stopped !== "boolean"
    ) {
      throw new Error(`corrupt agent-controls.json: invalid entry for "${key}"`);
    }
    const entry = value as Record<string, unknown>;
    out[key] = {
      stopped: entry.stopped as boolean,
      updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : "",
    };
  }
  return out;
}

/**
 * Runtime check for autonomous loops (`TickRunner.tick()`).
 * Fails closed (`true`) if the controls file exists but is unreadable or corrupt.
 */
export function isAgentStopped(agentId: string, roomsDir: string): boolean {
  try {
    const controls = readAgentControls(roomsDir);
    return controls[agentId]?.stopped === true;
  } catch (err) {
    console.error(`[agent-controls] failing closed for ${agentId}:`, err);
    return true;
  }
}

async function writeAtomic(filePath: string, content: string): Promise<void> {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    await writeFile(tmp, content, { encoding: "utf-8", mode: 0o600 });
    await rename(tmp, filePath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Serialized, atomic read-modify-write for an agent's stopped flag.
 * Concurrent toggles for different agents never overwrite each other,
 * and a corrupt file fails loudly without being replaced.
 */
export function setAgentStopped(
  roomsDir: string,
  agentId: string,
  stopped: boolean,
): Promise<AgentControlsMap> {
  const filePath = agentControlsPath(roomsDir);
  const key = resolve(filePath);
  const prev = writeChains.get(key) ?? Promise.resolve();

  const next = prev
    .catch(() => {})
    .then(async () => {
      const controls = readAgentControls(roomsDir);
      controls[agentId] = { stopped, updatedAt: new Date().toISOString() };
      await writeAtomic(filePath, `${JSON.stringify(controls, null, 2)}\n`);
      return controls;
    });

  const tail = next
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      if (writeChains.get(key) === tail) {
        writeChains.delete(key);
      }
    });
  writeChains.set(key, tail);
  return next;
}
