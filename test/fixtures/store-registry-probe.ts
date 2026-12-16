// Standalone subprocess fixture, not a discovered test file. Guard state before
// importing any module that resolves machine-default memory paths.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { RoomConfig } from "../../src/config/types";
const [root, configJson] = process.argv.slice(2);
if (!root || !isAbsolute(root) || homedir() !== root || process.env.ANIMA_HOME !== root) {
  throw Error("fixture root guard refused before import");
}
const allowed = new Set(["PATH", "TMPDIR", "HOME", "ANIMA_HOME", "ANIMA_COST_DB", "TZ", "NODE_ENV"]);
if (Object.keys(process.env).some((key) => !allowed.has(key))) {
  throw Error("forbidden parent environment before import");
}
globalThis.fetch = Object.assign(
  async () => { throw Error("fixture network forbidden"); },
  { preconnect: () => { throw Error("fixture network forbidden"); } },
);
if (configJson === "fixture-fail") throw Error("intentional fixture failure before import");
// The parent cannot know its temp root before it spawns us, so it writes
// `__ROOT__` into path fields and we resolve it here.
const config = JSON.parse(configJson.replaceAll("__ROOT__", root)) as RoomConfig;
const { createAgentMemoryStore } = await import("../../src/memory/store-registry");
const { DedicatedEpisodicStore } = await import("../../src/memory/dedicated-episodic-store");
const { BrunoEntityAdapter } = await import("../../src/memory/bruno-entity-adapter");
const { AnimaEntityStore } = await import("../../src/memory/anima-entity-store");
const { MemoryHealthRegistry } = await import("../../src/memory/health-registry");
const store = await createAgentMemoryStore(config, root);
const type = store === undefined ? "undefined"
  : store instanceof DedicatedEpisodicStore ? "DedicatedEpisodicStore"
  : store instanceof BrunoEntityAdapter ? "BrunoEntityAdapter"
  : store instanceof AnimaEntityStore ? "AnimaEntityStore" : "unexpected";
const dedicated = config.memory?.dedicatedStore;
console.log(JSON.stringify({
  type,
  home: homedir(),
  parentSecretPresent: Boolean(process.env.ANIMA_FIXTURE_PARENT_SECRET),
  healthRegistered: store !== undefined && MemoryHealthRegistry.getInstance().get(config.identity.name) === store,
  perAgentDbExists: existsSync(join(root, ".anima", "agents", config.identity.name, "memory.db")),
  dedicatedDbExists: dedicated === undefined
    ? false
    : existsSync(dedicated.dbPath.replaceAll("__ROOT__", root)),
}));
