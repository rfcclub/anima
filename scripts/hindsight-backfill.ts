#!/usr/bin/env bun
/**
 * One-time backfill of an agent's active local memories into its configured Hindsight bank.
 *
 * Run: bun scripts/hindsight-backfill.ts --agent <agent> [--apply] [--rooms-dir <dir>]
 *        [--config <hindsight.json>] [--state-path <path>] [--bank <bank>]
 *
 * Dry-run by default: nothing is written without --apply.
 */
import { dirname, join } from "node:path";
import { AnimaEntityStore } from "../src/memory/anima-entity-store";
import { DedicatedEpisodicStore } from "../src/memory/dedicated-episodic-store";
import { backfillHindsightMemories } from "../src/memory/hindsight-backfill";
import { HindsightRetainStateStore } from "../src/memory/hindsight-primary";
import { resolveHindsightRoute, HindsightRouteError } from "./hindsight-route";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const agent = arg("agent");
if (!agent) {
  console.error("usage: hindsight-backfill.ts --agent <agent> [--apply] [--rooms-dir <dir>] [--config <hindsight.json>] [--state-path <path>] [--bank <bank>]");
  process.exit(2);
}
const apply = process.argv.includes("--apply");
const roomsDir = arg("rooms-dir");
const env = roomsDir ? { ...process.env, ANIMA_ROOMS_DIR: roomsDir } : process.env;

let route: ReturnType<typeof resolveHindsightRoute>;
try {
  route = resolveHindsightRoute({ agent, env });
} catch (err) {
  console.error(err instanceof HindsightRouteError ? err.message : `routing failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}

const bank = arg("bank") ?? route.config?.memory?.hindsightBank;
if (!bank) {
  console.error(`hindsight-backfill.ts: no hindsightBank configured for agent "${agent}" (pass --bank or set memory.hindsightBank)`);
  process.exit(2);
}

const statePath = arg("state-path") ?? join(dirname(route.dbPath), "hindsight-retain-state.json");
const stateStore = new HindsightRetainStateStore(statePath);

let closeStore: () => void;
let store: AnimaEntityStore | DedicatedEpisodicStore;

if (route.dedicated) {
  const dedicated = new DedicatedEpisodicStore({ dbPath: route.dbPath, agentName: route.agentName });
  store = dedicated;
  closeStore = () => dedicated.close();
} else {
  const entity = new AnimaEntityStore(route.dbPath);
  await entity.initialize();
  store = entity;
  closeStore = () => entity.close();
}

try {
  const report = await backfillHindsightMemories({
    bank,
    agent,
    store,
    stateStore,
    apply,
    configPath: arg("config"),
    timeoutMs: route.config?.memory?.hindsightTimeoutMs,
    log: (level, msg, fields) => {
      if (level !== "info") console.warn(JSON.stringify({ msg, ...fields }));
    },
  });
  console.log(JSON.stringify(report));
  if (report.failed > 0) process.exitCode = 1;
} finally {
  closeStore();
}
