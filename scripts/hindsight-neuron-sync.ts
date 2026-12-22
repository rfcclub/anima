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
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AnimaEntityStore } from "../src/memory/anima-entity-store";
import { DedicatedEpisodicStore } from "../src/memory/dedicated-episodic-store";
import { createDedicatedHindsightSink } from "../src/memory/hindsight-dedicated-sink";
import { syncHindsightBank, hindsightSourcesForBank, isRetainTargetBank, HindsightSyncError, type SyncSink } from "../src/memory/hindsight-neuron-sync";
import { resolveHindsightRoute, HindsightRouteError } from "./hindsight-route";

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

let apiUrl = "http://localhost:8891";
let apiToken: string | undefined;
try {
  const cfg = JSON.parse(readFileSync(join(homedir(), ".hindsight", "coding-agent.json"), "utf8")) as { apiUrl?: string; apiToken?: string };
  if (cfg.apiUrl) apiUrl = cfg.apiUrl;
  apiToken = cfg.apiToken;
} catch {
  // fall back to the local default without a token
}

// Routing follows the deployment's room root and the agent's room config, so a
// routed agent's sync lands in its dedicated backend and a retired per-agent
// memory.db is never re-created.
let route: ReturnType<typeof resolveHindsightRoute>;
try {
  route = resolveHindsightRoute({
    agent,
    configPath: arg("config"),
    dbPath: arg("db"),
  });
} catch (err) {
  console.error(err instanceof HindsightRouteError ? err.message : `routing failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}

if (isRetainTargetBank(bank, route.config?.memory)) {
  console.error(`refusing sync: bank "${bank}" is configured as a retain target for agent "${agent}"`);
  process.exit(1);
}

const dbPath = route.dbPath;
let sink: SyncSink;
let closeStore: () => Promise<void> | void;

if (route.dedicated) {
  const store = new DedicatedEpisodicStore({ dbPath, agentName: route.agentName });
  sink = createDedicatedHindsightSink(store);
  closeStore = () => store.close();
} else {
  // No dedicated backend configured for this agent: keep the legacy store.
  const store = new AnimaEntityStore(dbPath);
  await store.initialize();
  sink = {
    transaction: (fn) => store.transaction(fn),
    flush: () => store.flushEmbeddings(),
    existing: (selectedBank) => hindsightSourcesForBank(store.sourceIndex("hindsight"), selectedBank),
    addNeuron: (n) => store.addNeuronRecord(n),
    addSynapse: (a, b, type, weight, metadata) => {
      store.addSynapse(a, b, type, weight, metadata);
    },
  };
  closeStore = () => store.close();
}

try {
  const report = await syncHindsightBank({
    bank,
    agent,
    apiUrl,
    apiToken,
    sink,
    apply,
    factType: arg("fact-type"),
    fetchFn: fetch,
    memoryConfig: route.config?.memory,
  });
  console.log(JSON.stringify({ bank, agent, db: dbPath, dedicated: route.dedicated, ...report }));
} catch (err) {
  console.error(err instanceof HindsightSyncError ? err.message : `sync failed: ${err instanceof Error ? err.name : "error"}`);
  process.exitCode = 1;
} finally {
  await closeStore();
}
