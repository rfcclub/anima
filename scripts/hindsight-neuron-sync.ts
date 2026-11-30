#!/usr/bin/env bun
/**
 * Copy a Hindsight bank into an agent's episodic memory (one way).
 *
 * Run: bun scripts/hindsight-neuron-sync.ts --bank <bank> --agent <agent> [--apply] [--db <path>]
 *        [--config <config.yaml>] [--fact-type experience]
 *
 * The destination follows the agent's room config: when `memory.dedicatedStore`
 * is set, the sync writes into that dedicated backend and never into a
 * per-agent `memory.db`. `--db` overrides the configured dedicated path.
 * Dry run by default: nothing is written without --apply.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadRoomConfig } from "../src/config/types";
import { AnimaEntityStore } from "../src/memory/anima-entity-store";
import { DedicatedEpisodicStore } from "../src/memory/dedicated-episodic-store";
import { createDedicatedHindsightSink } from "../src/memory/hindsight-dedicated-sink";
import { syncHindsightBank, HindsightSyncError, type SyncSink } from "../src/memory/hindsight-neuron-sync";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const bank = arg("bank");
const agent = arg("agent");
if (!bank || !agent) {
  console.error("usage: hindsight-neuron-sync.ts --bank <bank> --agent <agent> [--apply] [--db <path>] [--config <config.yaml>] [--fact-type <t>]");
  process.exit(2);
}
const apply = process.argv.includes("--apply");

/** The agent's room config, if it is present on this machine. */
function roomConfig() {
  const path = arg("config") ?? join(homedir(), ".anima", "rooms", agent!, "config.yaml");
  if (!existsSync(path)) return { path, config: undefined };
  return { path, config: loadRoomConfig(readFileSync(path, "utf8")) };
}

const room = roomConfig();
const dedicated = room.config?.memory?.dedicatedStore;
if (dedicated && !arg("db") && dedicated.agent !== agent) {
  console.error(`hindsight-neuron-sync.ts: config routes ${agent} to the dedicated store for ${dedicated.agent}`);
  process.exit(2);
}

let apiUrl = "http://localhost:8891";
let apiToken: string | undefined;
try {
  const cfg = JSON.parse(readFileSync(join(homedir(), ".hindsight", "coding-agent.json"), "utf8")) as { apiUrl?: string; apiToken?: string };
  if (cfg.apiUrl) apiUrl = cfg.apiUrl;
  apiToken = cfg.apiToken;
} catch {
  // fall back to the local default without a token
}

const dedicatedPath = arg("db") ?? dedicated?.dbPath;
let dbPath: string;
let sink: SyncSink;
let closeStore: () => Promise<void> | void;

if (dedicatedPath) {
  const store = new DedicatedEpisodicStore({ dbPath: dedicatedPath, agentName: dedicated?.agent ?? agent });
  dbPath = dedicatedPath;
  sink = createDedicatedHindsightSink(store);
  closeStore = () => store.close();
} else {
  // No dedicated backend configured for this agent: keep the legacy store.
  dbPath = join(homedir(), ".anima", "agents", agent, "memory.db");
  const store = new AnimaEntityStore(dbPath);
  await store.initialize();
  sink = {
    transaction: (fn) => store.transaction(fn),
    flush: () => store.flushEmbeddings(),
    existing: () => {
      const prefix = "hindsight:";
      return new Map([...store.sourceIndex(prefix)].map(([source, id]) => [source.slice(prefix.length), id]));
    },
    addNeuron: (n) => store.addNeuronRecord(n),
    addSynapse: (a, b, type, weight, metadata) => {
      store.addSynapse(a, b, type, weight, metadata);
    },
  };
  closeStore = () => store.close();
}

try {
  const report = await syncHindsightBank({ bank, agent, apiUrl, apiToken, sink, apply, factType: arg("fact-type"), fetchFn: fetch });
  console.log(JSON.stringify({ bank, agent, db: dbPath, dedicated: Boolean(dedicatedPath), ...report }));
} catch (err) {
  console.error(err instanceof HindsightSyncError ? err.message : `sync failed: ${err instanceof Error ? err.name : "error"}`);
  process.exitCode = 1;
} finally {
  await closeStore();
}
