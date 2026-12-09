#!/usr/bin/env bun
/**
 * Apply the memory retention policy to the colony's stores.
 *
 * Run: bun scripts/memory-retention.ts [--apply]
 *
 * Dry run by default: it opens every database read-only (no WAL switch, no schema
 * creation, no migration) and prints what would be purged, using the same
 * predicates the apply path uses. Run it from a cron/timer next to
 * `rotate-sessions.ts`; it is not started by the server, so a running server is
 * never holding these deletes mid-turn.
 *
 * One busy or unreadable database does not stop the sweep: every store is
 * attempted, each failure is reported, and the process exits nonzero at the end
 * when any store failed.
 *
 * Policy defaults live in `src/memory/retention.ts`; the two day counts can be
 * overridden with ANIMA_MEMORY_DELETED_TURN_DAYS and ANIMA_MEMORY_NEURON_DAYS.
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { AnimaEntityStore } from "../src/memory/anima-entity-store";
import { SessionStore } from "../src/memory/session-store";
import {
  DEFAULT_RETENTION,
  type RetentionFailure,
  type RetentionPolicy,
  previewMemoryRetention,
  runMemoryRetention,
} from "../src/memory/retention";

function dayCount(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Every database under `~/.anima` that holds turns or neurons. */
function databasePaths(): { sessions: string[]; memories: string[] } {
  const home = Bun.env.ANIMA_HOME ?? join(homedir(), ".anima");
  const sessions = [Bun.env.ANIMA_SESSIONS_DB ?? join(home, "sessions.db")].filter((p) => existsSync(p));

  const memories: string[] = [];
  const agentsDir = join(home, "agents");
  if (existsSync(agentsDir)) {
    for (const agent of readdirSync(agentsDir)) {
      const db = join(agentsDir, agent, "memory.db");
      if (existsSync(db)) memories.push(db);
    }
  }
  return { sessions, memories };
}

const apply = process.argv.includes("--apply");
const policy: RetentionPolicy = {
  deletedTurnDays: dayCount(Bun.env.ANIMA_MEMORY_DELETED_TURN_DAYS, DEFAULT_RETENTION.deletedTurnDays),
  neuronDays: dayCount(Bun.env.ANIMA_MEMORY_NEURON_DAYS, DEFAULT_RETENTION.neuronDays),
};
const now = Date.now();

const { sessions, memories } = databasePaths();

/** Open every store the mode allows, keeping the ones that opened. Failures are recorded. */
const failures: RetentionFailure[] = [];
const sessionStores: SessionStore[] = [];
const memoryStores: AnimaEntityStore[] = [];

for (const path of sessions) {
  let store: SessionStore | undefined;
  try {
    store = apply ? new SessionStore(path) : SessionStore.openReadOnly(path);
    sessionStores.push(store);
  } catch (error) {
    try { store?.close(); } catch { /* nothing left to close */ }
    failures.push({ kind: "sessions", store: path, error: error instanceof Error ? error.message : String(error) });
  }
}

for (const path of memories) {
  let store: AnimaEntityStore | undefined;
  try {
    // Construction and initialization are both inside the try: a store that fails to open is
    // closed here, not handed on to the sweep, so no half-initialized handle outlives this loop.
    store = apply ? new AnimaEntityStore(path) : AnimaEntityStore.openReadOnly(path);
    if (apply) await store.initialize();
    memoryStores.push(store);
  } catch (error) {
    try { store?.close(); } catch { /* nothing left to close */ }
    failures.push({ kind: "memory", store: path, error: error instanceof Error ? error.message : String(error) });
  }
}

try {
  const options = { sessionStores, memoryStores, now, policy };
  const result = apply ? await runMemoryRetention(options) : previewMemoryRetention(options);
  const allFailures = [...failures, ...result.failures];

  console.log(JSON.stringify({
    level: allFailures.length > 0 ? "error" : "info",
    msg: apply ? "memory-retention: applied" : "memory-retention: dry run (pass --apply to write)",
    policy,
    sessionDatabases: sessions.length,
    memoryDatabases: memories.length,
    turns: result.turns,
    neurons: result.neurons,
    embeddings: result.embeddings,
    failedStores: allFailures.length,
    failures: allFailures,
  }));

  if (allFailures.length > 0) process.exitCode = 1;
} finally {
  for (const store of sessionStores) {
    try { store.close(); } catch { /* already closed */ }
  }
  for (const store of memoryStores) {
    try { store.close(); } catch { /* already closed */ }
  }
}
