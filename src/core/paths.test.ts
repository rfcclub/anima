import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRoomConfig } from "../config/types";
import { resolveMemoryBackend, createAgentMemoryStore } from "../memory/store-registry";
import { handleLcmTool } from "../tools/executor";
import { AnimaPaths, animaPaths } from "./paths";

function roomYaml(name: string, extra = ""): string {
  return `identity:
  name: ${name}
  label: ${name}
provider:
  type: anthropic
policy:
  allowedRoots: []
session:
  defaultMode: plan
boot:
  gene: gene.md
  sessionContext: [session.md]
${extra}`;
}

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "anima-paths-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  delete process.env.ANIMA_ROOMS_DIR;
});

describe("AnimaPaths", () => {
  test("defaults to ~/.anima/rooms and honours ANIMA_ROOMS_DIR", () => {
    expect(new AnimaPaths({ home, env: {} }).roomsDir).toBe(join(home, ".anima", "rooms"));
    expect(new AnimaPaths({ home, env: { ANIMA_ROOMS_DIR: join(home, "r") } }).roomsDir).toBe(join(home, "r"));
  });

  test("honours ANIMA_STATE_DIR", () => {
    expect(new AnimaPaths({ home, env: { ANIMA_STATE_DIR: join(home, "st") } }).sessionsDb()).toBe(join(home, "st", "sessions.db"));
  });
});

describe("characterization: abel, bruno, eli resolve as before", () => {
  const paths = () => new AnimaPaths({ home, env: {} });
  const fixtures = [
    { name: "abel", extra: "memory:\n  backend: abel-mem\n", backend: "abel-mem", substrate: undefined },
    { name: "bruno", extra: `memory:\n  backend: bruno-entity\n  substrateDir: ~/substrate\n`, backend: "bruno-entity", substrate: "substrate" },
    { name: "eli", extra: "memory:\n  backend: entity-store\n", backend: "entity-store", substrate: undefined },
  ];
  for (const f of fixtures) {
    test(f.name, () => {
      const config = loadRoomConfig(roomYaml(f.name, f.extra));
      const p = paths();
      expect(resolveMemoryBackend(config)).toBe(f.backend as never);
      expect(p.memoryDb(f.name)).toBe(join(home, ".anima", "agents", f.name, "memory.db"));
      expect(p.contextDb(f.name)).toBe(join(home, ".anima", "rooms", f.name, "context.db"));
      expect(p.substrateDir(f.name, config.memory?.substrateDir)).toBe(join(home, "substrate"));
    });
  }
});

describe("config validation", () => {
  test("rejects a malformed memory.backend", () => {
    expect(() => loadRoomConfig(roomYaml("x", "memory:\n  backend: Not_A_Slug\n"))).toThrow(/memory\.backend/);
  });

  test("refuses to build a store for an unknown memory.backend", async () => {
    await expect(createAgentMemoryStore(loadRoomConfig(roomYaml("x", "memory:\n  backend: nope\n")), "/unused")).rejects.toThrow(/unknown memory\.backend/);
  });

  // The slug check at config load must not turn a configured backend into a
  // startup abort: `abel-mem` and `bruno-entity` were valid before the check
  // was loosened, and `module`/`custom` are served by the room's MemoryAdapter.
  for (const [backend, adapter] of [
    ["abel-mem", "HttpMemoryAdapter"],
    ["bruno-entity", "GraphMemoryAdapter"],
  ] as const) {
    test(`still builds the adapter for memory.backend ${backend}`, async () => {
      const config = loadRoomConfig(roomYaml("x", `memory:\n  backend: ${backend}\n`));
      const store = await createAgentMemoryStore(config, "/unused");
      expect(store?.constructor.name).toBe(adapter);
    });
  }

  for (const backend of ["module", "custom"] as const) {
    test(`leaves memory.backend ${backend} to the room MemoryAdapter`, async () => {
      const config = loadRoomConfig(roomYaml("x", `memory:\n  backend: ${backend}\n`));
      await expect(createAgentMemoryStore(config, "/unused")).resolves.toBeUndefined();
    });
  }

  test("reads continuity.tenant", () => {
    expect(loadRoomConfig(roomYaml("x", "continuity:\n  tenant: acme\n")).continuity?.tenant).toBe("acme");
  });

  test("without a backend, legacy fields decide", () => {
    expect(resolveMemoryBackend(loadRoomConfig(roomYaml("x")))).toBeUndefined();
    expect(resolveMemoryBackend(loadRoomConfig(roomYaml("x", "memory:\n  crossSessionBootstrap: true\n")))).toBe("entity-store");
  });
});

describe("testagent with memory.backend entity-store", () => {
  test("loads and runs a memory tool with no code change", async () => {
    const config = loadRoomConfig(roomYaml("testagent", "memory:\n  backend: entity-store\n"));
    const store = await createAgentMemoryStore(config, join(home, "room"), undefined, new AnimaPaths({ home, env: {} }));
    expect(store).toBeDefined();
    await store!.remember({ content: "pelicans fly", scope: "fact", tags: [], confidence: 1, source: "test" });
    const hits = await store!.recall("pelicans");
    expect(hits.some((e) => e.content === "pelicans fly")).toBe(true);
  });
});

describe("handleLcmTool", () => {
  test("honours ANIMA_ROOMS_DIR", async () => {
    process.env.ANIMA_ROOMS_DIR = join(home, "custom-rooms");
      const out = JSON.parse(await handleLcmTool("lcm_grep", { pattern: "x" }, "testagent"));
    expect(out.message).toContain(join(animaPaths().roomsDir, "testagent", "context.db"));
    expect(out.message).toContain("custom-rooms");
  });
});
