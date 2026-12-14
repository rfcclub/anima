import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoader, type LoadedAgent } from "../agents/loader";
import { CartridgeLoader } from "../cartridge/loader";
import { CartridgeRegistry } from "../cartridge/registry";
import { createAnimaProjectionCompiler } from "./anima-projection-compiler";
import { AgentSourceReloader } from "./agent-source-reload";

/**
 * The join path a served agent actually takes (rfcclub/anima#829): one long-lived
 * reloader per agent, re-reading its identity sources only when a stamp changed.
 * A real room directory and the real loader are used so the test fails if the
 * loader stops reporting a source file it read.
 */

let root: string;
let roomsDir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-reload-join-"));
  roomsDir = join(root, "rooms");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function writeRoom(name: string, soul: string, instructions: string): Promise<void> {
  const roomDir = join(roomsDir, name);
  await mkdir(roomDir, { recursive: true });
  await writeFile(join(roomDir, "SOUL.md"), soul, "utf-8");
  await writeFile(join(roomDir, "AGENTS.md"), instructions, "utf-8");
  await writeFile(join(roomDir, "config.yaml"), `identity:
  name: ${name}
  label: ${name}
provider:
  type: claude
  model: test-model
policy:
  allowedRoots: ["${roomDir}"]
session:
  defaultMode: plan
  autoModeOptIn: false
boot:
  gene: AGENTS.md
  soul: SOUL.md
  sessionContext:
    - AGENTS.md
`, "utf-8");
  // The projection compiler fails closed without a substrate pair, so the room carries a
  // real substrate map; it is itself a tracked identity source (rfcclub/anima#829).
  await writeFile(join(roomDir, "substrate.map.yaml"), `version: 1
agent_id: ${name}
substrate_type: files
root: ${roomDir}
scopes:
  identity_core:
    description: identity core
    required: true
    sources:
      - type: paths
        paths: ["SOUL.md"]
        trust: high
        weight: 1.0
`, "utf-8");
}

/** A reloader wired exactly like the composition root: real loader, real compiler. */
function serveJoins(agentId: string) {
  const loader = new AgentLoader({ roomsDir, log: () => {} });
  const cartridgeRegistry = new CartridgeRegistry({ projectRoot: root, globalRoot: "/nonexistent", colonyRoot: "/nonexistent" });
  const reloader = new AgentSourceReloader<LoadedAgent, ReturnType<typeof createAnimaProjectionCompiler>>({
    load: async (previous) => {
      const agent = await loader.load(agentId, { reuseFrom: previous });
      return { agent, sourceFiles: agent.sourceFiles ?? [], stamps: agent.sourceStamps };
    },
    compilerFor: (agent) => createAnimaProjectionCompiler({ agent, cartridgeRegistry, cartridgeLoader: new CartridgeLoader() }),
  });
  const join = async (message: string) => (await reloader.current()).compiler.compile({
    identity: agentId,
    surfaceId: "anima",
    mode: "plan",
    message,
  });
  return { join, reloader };
}

/** Touch the file far enough ahead that a coarse filesystem clock cannot hide the edit. */
async function edit(path: string, content: string): Promise<void> {
  await writeFile(path, content, "utf-8");
  const stamp = new Date(Date.now() + 5_000);
  await utimes(path, stamp, stamp);
}

test("join serves an edited boot line without restarting the server", async () => {
  await writeRoom("cleo", "old soul line\n", "old instructions line\n");
  const served = serveJoins("cleo");

  const before = await served.join("who are you?");
  expect(before.prompt).toContain("old soul line");
  expect(before.prompt).toContain("old instructions line");

  await edit(join(roomsDir, "cleo", "SOUL.md"), "new soul line\n");
  await edit(join(roomsDir, "cleo", "AGENTS.md"), "new instructions line\n");

  const after = await served.join("who are you?");
  expect(after.prompt).toContain("new soul line");
  expect(after.prompt).toContain("new instructions line");
  expect(after.prompt).not.toContain("old soul line");
  expect(after.prompt).not.toContain("old instructions line");
});

test("join does not re-read unchanged sources", async () => {
  await writeRoom("cleo", "steady soul\n", "steady instructions\n");
  const loads: string[] = [];
  const loader = new AgentLoader({ roomsDir, log: () => {} });
  const reloader = new AgentSourceReloader<LoadedAgent, LoadedAgent>({
    load: async (previous) => {
      loads.push("load");
      const agent = await loader.load("cleo", { reuseFrom: previous });
      return { agent, sourceFiles: agent.sourceFiles ?? [], stamps: agent.sourceStamps };
    },
    compilerFor: (agent) => agent,
  });

  const first = await reloader.current();
  const second = await reloader.current();
  const third = await reloader.current();

  expect(loads).toHaveLength(1);
  expect(second.agent).toBe(first.agent);
  expect(third.agent).toBe(first.agent);
});

test("one agent's reload leaves another agent's projection untouched", async () => {
  await writeRoom("cleo", "cleo soul\n", "cleo instructions\n");
  await writeRoom("dana", "dana soul\n", "dana instructions\n");
  const cleo = serveJoins("cleo");
  const dana = serveJoins("dana");

  const danaBefore = await dana.join("hello");
  await cleo.join("hello");

  await edit(join(roomsDir, "cleo", "SOUL.md"), "cleo soul v2\n");
  const cleoAfter = await cleo.join("hello");
  const danaAfter = await dana.join("hello");

  expect(cleoAfter.prompt).toContain("cleo soul v2");
  expect(danaAfter.prompt).toContain("dana soul");
  expect(danaAfter.prompt).not.toContain("cleo soul");
  expect(danaAfter.prompt).toBe(danaBefore.prompt);
});

test("a substrate map added later makes the projection stale", async () => {
  // The room only has the lower-priority source map, in the agent source tree.
  const sourceDir = join(root, "familia");
  await mkdir(join(sourceDir, "cleo"), { recursive: true });
  await writeFile(join(sourceDir, "cleo", "substrate.map.yaml"), `version: 1
agent_id: cleo
substrate_type: files
root: ${join(roomsDir, "cleo")}
scopes:
  identity_core:
    description: identity core
    required: true
    sources:
      - type: paths
        paths: ["SOUL.md"]
        trust: high
        weight: 1.0
`, "utf-8");
  await writeRoom("cleo", "cleo soul\n", "cleo instructions\n");
  const roomMap = join(roomsDir, "cleo", "substrate.map.yaml");
  await rm(roomMap);

  const loader = new AgentLoader({ roomsDir, agentSourceDir: sourceDir, log: () => {} });
  let loads = 0;
  const reloader = new AgentSourceReloader<LoadedAgent, LoadedAgent>({
    load: async (previous) => {
      loads++;
      const agent = await loader.load("cleo", { reuseFrom: previous });
      return { agent, sourceFiles: agent.sourceFiles ?? [], stamps: agent.sourceStamps };
    },
    compilerFor: (agent) => agent,
  });

  const first = await reloader.current();
  // A candidate that does not exist yet is still tracked, so its appearance is noticed.
  expect(first.sourceFiles).toContain(roomMap);
  expect(first.stamps?.[roomMap]).toBeUndefined();

  await writeFile(roomMap, `version: 1
agent_id: cleo
substrate_type: files
root: ${join(roomsDir, "cleo")}
scopes:
  identity_core:
    description: identity core
    required: true
    sources:
      - type: paths
        paths: ["SOUL.md"]
        trust: high
        weight: 1.0
`, "utf-8");
  await edit(roomMap, await Bun.file(roomMap).text());

  const second = await reloader.current();
  expect(loads).toBe(2);
  expect(second.stamps?.[roomMap]).toBeDefined();
});
