import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentLoader, type LoadedAgent } from "../src/agents/loader";
import { AgentSession } from "../src/agents/session";
import { AnimaProjectionCompiler } from "../src/identity-runtime/anima-projection-compiler";
import { CartridgeLoader } from "../src/cartridge/loader";
import { CartridgeRegistry } from "../src/cartridge/registry";
import { previewCartridgeComposition } from "../src/cartridge/preview";
import { JsonlStore } from "../src/memory/jsonl-store";
import { NullMemoryAdapter } from "../src/memory/null-adapter";
import type { Provider, ProviderRequest, ProviderResponse } from "../src/providers/interface";
import { emptySubstratePair } from "./fixtures/substrate-pair";

let tempDir: string;
let roomsDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "anima-room-cart-"));
  roomsDir = join(tempDir, "rooms");
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

async function writeCartridge(file: string, frontmatter: string, body: string, scope = "shared"): Promise<void> {
  const dir = join(tempDir, "cartridges", scope);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, file), `---\ntype: cartridge\n${frontmatter}\n---\n\n${body}\n`);
}

async function writeRoom(name: string, cartridgesBlock: string): Promise<string> {
  const roomDir = join(roomsDir, name);
  await mkdir(roomDir, { recursive: true });
  await writeFile(join(roomDir, "PREFACE.md"), "I am the primary boot file.");
  await writeFile(join(roomDir, "AGENTS.md"), "Session instructions live here.");
  await writeFile(join(roomDir, "config.yaml"), `
identity:
  name: ${name}
  label: ${name}
provider:
  type: claude
policy:
  allowedRoots: ["${roomDir}"]
session:
  defaultMode: plan
  autoModeOptIn: false
boot:
  gene: PREFACE.md
  soul: PREFACE.md
  sessionContext:
    - AGENTS.md
${cartridgesBlock}
`);
  return roomDir;
}

function provider(requests: ProviderRequest[]): Provider {
  return {
    name: "claude",
    async query(request: ProviderRequest): Promise<ProviderResponse> {
      requests.push(request);
      return { message: { role: "assistant", content: "ok" } };
    },
  };
}

describe("a room config's cartridges block reaches the prompt", () => {
  test("AgentSession composes the universal cartridge from config.yaml", async () => {
    await writeCartridge(
      "house-style.md",
      "category: craft\nkind: kernel\nname: house-style",
      "HOUSE STYLE BODY",
    );
    await writeCartridge(
      "warmth.md",
      "category: think\nkind: persona\nname: warmth",
      "WARMTH BODY",
    );
    await writeRoom("cleo", "cartridges:\n  universal: [house-style]\n  defaults: [warmth]\n");

    const agent = await new AgentLoader({ roomsDir, log: () => {} }).load("cleo");
    expect(agent.config.cartridges?.universal).toEqual(["house-style"]);

    const requests: ProviderRequest[] = [];
    const session = new AgentSession({
      store: new JsonlStore(join(tempDir, "store")),
      provider: provider(requests),
      cartridgeLoader: new CartridgeLoader(),
      cartridgeRegistry: new CartridgeRegistry({
        projectRoot: tempDir,
        globalRoot: "/nonexistent",
        colonyRoot: "/nonexistent",
      }),
      log: () => {},
    });

    await session.run({ agent, message: "hello", mode: "plan", sessionId: "room-cart" });

    expect(requests).toHaveLength(1);
    expect(requests[0].system).toContain("## Universal: house-style");
    expect(requests[0].system).toContain("HOUSE STYLE BODY");
  });

  test("the projection compiler composes the same universal cartridge", async () => {
    await writeCartridge(
      "house-style.md",
      "category: craft\nkind: kernel\nname: house-style",
      "HOUSE STYLE BODY",
    );
    await writeCartridge(
      "warmth.md",
      "category: think\nkind: persona\nname: warmth",
      "WARMTH BODY",
    );
    const roomDir = await writeRoom("eli", "cartridges:\n  universal: [house-style]\n  defaults: [warmth]\n");

    const loaded = await new AgentLoader({ roomsDir, log: () => {} }).load("eli");
    const agent: LoadedAgent = { ...loaded, ...emptySubstratePair("eli"), memoryAdapter: new NullMemoryAdapter() };
    expect(agent.roomDir).toBe(roomDir);

    const compiler = new AnimaProjectionCompiler({
      agent,
      cartridgeRegistry: new CartridgeRegistry({
        projectRoot: tempDir,
        globalRoot: "/nonexistent",
        colonyRoot: "/nonexistent",
      }),
      cartridgeLoader: new CartridgeLoader(),
    });

    const projection = await compiler.compile({
      identity: "eli",
      surfaceId: "anima",
      mode: "plan",
      message: "hello",
    });

    expect(projection.prompt).toContain("## Universal: house-style");
    expect(projection.prompt).toContain("HOUSE STYLE BODY");
  });

  test("a missing defaultRole is reported with the agent and the name", async () => {
    await writeCartridge("warmth.md", "category: think\nkind: persona\nname: warmth", "WARMTH BODY");
    await writeRoom("dana", "cartridges:\n  defaultRole: programmer\n");

    const logs: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
    await new AgentLoader({
      roomsDir,
      log: (_level, msg, fields) => logs.push({ msg, fields }),
    }).load("dana");

    const warning = logs.find((entry) => entry.msg === "config defaultRole references cartridge that does not exist");
    expect(warning).toBeDefined();
    expect(warning!.fields).toEqual(expect.objectContaining({ agent: "dana", defaultRole: "programmer" }));
  });

  test("preview describes the prompt the session actually composes", async () => {
    await writeCartridge("kernel.md", "category: craft\nkind: kernel\nname: shared-kernel", "SHARED KERNEL BODY");
    await writeCartridge("warmth.md", "category: think\nkind: persona\nname: warmth", "WARMTH BODY");
    await writeCartridge("programming.md", "category: craft\nkind: role\nname: programming\ntriggers:\n  task: [fix]", "PROGRAMMING BODY");

    const blocks = {
      absent: "",
      legacyOnly: "cartridges:\n  budgetTokens: 2000\n",
      emptyLists: "cartridges:\n  universal: []\n  defaults: []\n",
      plan: "cartridges:\n  universal: [shared-kernel]\n  defaultRole: programming\n",
    };

    for (const [label, block] of Object.entries(blocks)) {
      const agent = await new AgentLoader({ roomsDir, log: () => {} }).load(
        await (async () => {
          await writeRoom(label, block);
          return label;
        })(),
      );
      const registry = new CartridgeRegistry({
        projectRoot: tempDir,
        globalRoot: "/nonexistent",
        colonyRoot: "/nonexistent",
      });

      const requests: ProviderRequest[] = [];
      const session = new AgentSession({
        store: new JsonlStore(join(tempDir, `store-${label}`)),
        provider: provider(requests),
        cartridgeLoader: new CartridgeLoader(),
        cartridgeRegistry: registry,
        log: () => {},
      });
      await session.run({ agent, message: "hello", mode: "plan", sessionId: `parity-${label}` });

      const preview = await previewCartridgeComposition({
        agent: label,
        config: agent.config,
        registry,
        loader: new CartridgeLoader(),
        mode: "plan",
        message: "hello",
      });

      // The honored side of the preview must name exactly the cartridge blocks the
      // session puts in the prompt; on the legacy path that includes the shared kernel.
      for (const composition of [preview.honored]) {
        for (const cartridge of composition.blocks) {
          const present = requests[0].system.includes(cartridge.content.trim())
            || requests[0].system.includes(`## Cartridge: ${cartridge.scope}/${cartridge.category}/${cartridge.name}`);
          expect({ label, name: cartridge.name, present }).toEqual({ label, name: cartridge.name, present: true });
        }
      }
      if (label === "absent" || label === "legacyOnly" || label === "emptyLists") {
        expect(preview.honored.blocks.map((b) => b.name)).toContain("shared-kernel");
        expect(requests[0].system).toContain("SHARED KERNEL BODY");
        expect(requests[0].system).not.toContain("## Universal: shared-kernel");
      } else {
        expect(requests[0].system).toContain("## Universal: shared-kernel");
      }
    }
  });

  test("a room with no cartridges block behaves as before", async () => {
    await writeCartridge("warmth.md", "category: think\nkind: persona\nname: warmth", "WARMTH BODY");
    await writeRoom("plain", "");

    const agent = await new AgentLoader({ roomsDir, log: () => {} }).load("plain");
    expect(agent.config.cartridges).toBeUndefined();

    const requests: ProviderRequest[] = [];
    const session = new AgentSession({
      store: new JsonlStore(join(tempDir, "store")),
      provider: provider(requests),
      cartridgeLoader: new CartridgeLoader(),
      cartridgeRegistry: new CartridgeRegistry({
        projectRoot: tempDir,
        globalRoot: "/nonexistent",
        colonyRoot: "/nonexistent",
      }),
      log: () => {},
    });

    await session.run({ agent, message: "hello", mode: "plan", sessionId: "plain-room" });

    expect(requests[0].system).toContain("## Cartridge: shared/think/warmth");
  });
});

describe("preview parity on the legacy path", () => {
  test("a legacy-only block passes selfSelect, taskPatterns and budgetTokens to both sides", async () => {
    await writeCartridge("warmth.md", "category: think\nkind: persona\nname: warmth", "WARMTH BODY");
    await writeCartridge("coding.md", "category: craft\nkind: role\nname: coding", "CODING BODY", "pluggable");

    // No universal/defaults/defaultRole: the room stays on legacy activation, but the
    // other block values still change the composition, so both sides must apply them.
    await writeRoom("legacy-options",
      "cartridges:\n  selfSelect: craft\n  taskPatterns:\n    craft: [fix]\n  budgetTokens: 2000\n");

    const agent = await new AgentLoader({ roomsDir, log: () => {} }).load("legacy-options");
    const registry = new CartridgeRegistry({
      projectRoot: tempDir,
      globalRoot: "/nonexistent",
      colonyRoot: "/nonexistent",
    });

    const requests: ProviderRequest[] = [];
    const session = new AgentSession({
      store: new JsonlStore(join(tempDir, "store-legacy")),
      provider: provider(requests),
      cartridgeLoader: new CartridgeLoader(),
      cartridgeRegistry: registry,
      log: () => {},
    });
    await session.run({ agent, message: "hello", mode: "plan", sessionId: "legacy-options" });

    const preview = await previewCartridgeComposition({
      agent: "legacy-options",
      config: agent.config,
      registry,
      loader: new CartridgeLoader(),
      mode: "plan",
      message: "hello",
    });

    // The honored side applies selfSelect/taskPatterns/budgetTokens, and the session
    // applies the same values on its legacy branch, so the two must agree.
    expect(preview.honored.blocks.map((b) => b.name)).toContain("coding");
    expect(requests[0].system).toContain("CODING BODY");
    expect(preview.honored.writeScopes).toEqual(preview.ignored.writeScopes);

    // The ignored side is the block disabled entirely, so selfSelect cannot reach it.
    expect(preview.ignored.blocks.map((b) => b.name)).not.toContain("coding");
  });
});
