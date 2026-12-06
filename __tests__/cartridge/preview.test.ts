import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { previewCartridgeComposition } from "../../src/cartridge/preview";
import { CartridgeLoader } from "../../src/cartridge/loader";
import { CartridgeRegistry } from "../../src/cartridge/registry";
import { loadRoomConfig } from "../../src/config/types";

function cartridge(name: string, kind: string, category: string, triggers: string, body: string, memory?: string) {
  return `---
type: cartridge
category: ${category}
kind: ${kind}
name: ${name}
${triggers}${memory ?? ""}---
${body}
`;
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "cart-preview-"));
  const shared = join(root, "cartridges", "shared");
  const pluggable = join(root, "cartridges", "pluggable");
  await mkdir(shared, { recursive: true });
  await mkdir(pluggable, { recursive: true });
  await writeFile(join(shared, "house-style.md"), cartridge("house-style", "kernel", "craft", "", "# House style", "memory:\n  write_scopes: [decision, fact]\n"));
  await writeFile(join(shared, "warmth.md"), cartridge("warmth", "persona", "think", "", "# Warmth"));
  await writeFile(join(shared, "programming.md"),
    cartridge("programming", "role", "craft", "triggers:\n  task: [fix, code]\n", "# Programming", "memory:\n  write_scopes: [decision]\n"));
  await writeFile(join(pluggable, "typescript.md"),
    cartridge("typescript", "language", "craft", "triggers:\n  task: [typescript]\n", "# TypeScript"));
  return root;
}

/**
 * Path -> content snapshot, sorted by path with a code-unit comparison.
 * `readdir` order is not stable across platforms, and locale collation is not
 * either, so the snapshot sorts explicitly and asserts contents, not order.
 */
async function snapshot(root: string, prefix = ""): Promise<Array<[string, string]>> {
  const entries: Array<[string, string]> = [];
  const dirents = await readdir(join(root, prefix), { withFileTypes: true });
  for (const dirent of dirents) {
    const relative = prefix ? `${prefix}/${dirent.name}` : dirent.name;
    if (dirent.isDirectory()) {
      entries.push(...await snapshot(root, relative));
    } else if (dirent.isFile()) {
      entries.push([relative, await readFile(join(root, relative), "utf8")]);
    }
  }
  return entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

const roomYaml = (agent: string) => `
identity:
  name: ${agent}
  label: ${agent}
provider:
  type: claude
policy:
  allowedRoots: ["/tmp"]
session:
  defaultMode: edit
boot:
  gene: gene.md
  sessionContext:
    - AGENTS.md
cartridges:
  universal: [house-style, missing-kernel]
  defaults: [warmth]
  defaultRole: programming
`;

describe("cartridge preview", () => {
  test("shows both compositions for an agent without writing anything", async () => {
    const root = await setup();
    const rooms = join(root, "rooms", "cleo");
    await mkdir(rooms, { recursive: true });
    const config = loadRoomConfig(roomYaml("cleo"));
    const before = await snapshot(root);

    const preview = await previewCartridgeComposition({
      agent: "cleo",
      config,
      registry: new CartridgeRegistry({ projectRoot: root, globalRoot: "/nonexistent", colonyRoot: "/nonexistent" }),
      loader: new CartridgeLoader(),
      mode: "edit",
      message: "fix the typescript parser",
    });

    expect(preview.honored.blocks.map((b) => b.name)).toContain("house-style");
    expect(preview.honored.blocks.map((b) => b.name)).toContain("programming");
    expect(preview.honored.blocks.map((b) => b.name)).toContain("typescript");
    expect(preview.honored.blocks.map((b) => b.name)).not.toContain("missing-kernel");

    // Ignored: every shared cartridge as a base block, no universal/layer split.
    expect(preview.ignored.blocks.map((b) => b.name)).toContain("house-style");
    expect(preview.ignored.blocks.map((b) => b.name)).toContain("warmth");

    expect(preview.honored.estimatedTokens).toBeGreaterThan(0);
    expect(preview.ignored.estimatedTokens).toBeGreaterThan(0);

    // Write scopes: the honored plan intersects persona/role/task policies.
    expect(preview.ignored.writeScopes.length).toBeGreaterThan(0);
    expect(preview.honored.writeScopes).toEqual(["decision"]);

    expect(preview.warnings).toEqual([
      { field: "cartridges.universal", name: "missing-kernel" },
    ]);

    const after = await snapshot(root);
    // Nothing was written.
    expect(after).toEqual(before);
  });

  const previewFor = async (block: string, message = "hello") => {
    const root = await setup();
    const config = loadRoomConfig(roomYaml("cleo").replace(/cartridges:[\s\S]*$/, block));
    return previewCartridgeComposition({
      agent: "cleo",
      config,
      registry: new CartridgeRegistry({ projectRoot: root, globalRoot: "/nonexistent", colonyRoot: "/nonexistent" }),
      loader: new CartridgeLoader(),
      mode: "edit",
      message,
    });
  };

  test("a room without the block previews the same composition on both sides", async () => {
    const preview = await previewFor("");
    expect(preview.honored).toEqual(preview.ignored);
    expect(preview.honored.blocks.map((b) => b.name)).toContain("house-style");
  });

  test("a block with only budgetTokens keeps the legacy composition, as the runtime does", async () => {
    // Only `budgetTokens` does not name a cartridge, so both surfaces stay on legacy activation.
    const preview = await previewFor("cartridges:\n  budgetTokens: 2000\n");
    expect(preview.honored.blocks.map((b) => b.name)).toEqual(preview.ignored.blocks.map((b) => b.name));
    expect(preview.honored.blocks.map((b) => b.name)).toContain("house-style");
    expect(preview.honored.writeScopes).toEqual(preview.ignored.writeScopes);
    expect(preview.warnings).toEqual([]);
  });

  test("empty universal and defaults lists keep the legacy composition", async () => {
    const preview = await previewFor("cartridges:\n  universal: []\n  defaults: []\n  defaultRole: programming\n");
    // defaultRole still names a cartridge, so the execution plan is the configured path.
    expect(preview.honored.blocks.map((b) => b.name)).toContain("programming");

    const empty = await previewFor("cartridges:\n  universal: []\n  defaults: []\n");
    expect(empty.honored).toEqual(empty.ignored);
  });
});
