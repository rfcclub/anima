#!/usr/bin/env bun
/**
 * Apply the memory retention policy to the colony's stores.
 *
 * Run: bun scripts/memory-retention.ts [--apply]
 *
 * Dry run by default: prints what would be purged, writes nothing. Run it from a
 * cron/timer next to `rotate-sessions.ts`; it is not started by the server, so a
 * running server is never holding these deletes mid-turn.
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
  RETENTION_EXEMPT_SCOPES,
  daysAgo,
  type RetentionPolicy,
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
const turnCutoff = daysAgo(now, policy.deletedTurnDays);
const neuronCutoff = daysAgo(now, policy.neuronDays);

const { sessions, memories } = databasePaths();
const report = { turns: 0, neurons: 0, embeddings: 0 };

for (const path of sessions) {
  const store = new SessionStore(path);
  try {
    if (apply) report.turns += store.purgeDeletedTurns(turnCutoff);
  } finally {
    store.close();
  }
}

for (const path of memories) {
  const store = new AnimaEntityStore(path);
  await store.initialize();
  try {
    if (apply) {
      report.neurons += store.purgeStaleNeurons(neuronCutoff, RETENTION_EXEMPT_SCOPES);
      report.embeddings += store.purgeDisallowedEmbeddings(RETENTION_EXEMPT_SCOPES);
    }
  } finally {
    store.close();
  }
}

console.log(JSON.stringify({
  level: "info",
  msg: apply ? "memory-retention: applied" : "memory-retention: dry run (pass --apply to write)",
  policy,
  turnCutoff,
  neuronCutoff,
  sessionDatabases: sessions.length,
  memoryDatabases: memories.length,
  ...report,
}));
