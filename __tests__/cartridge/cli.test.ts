import { test, expect } from "bun:test";
import { writeFileSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCartridgeCli } from "../../src/cartridge/cli";
import { makeRoots, writeCartridge, writeSkill } from "./registry.test";

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out, err,
    io: { write: (s: string) => out.push(s), error: (s: string) => err.push(s) },
  };
}

test("SC-012 validate passes clean registry with per-tier counts", async () => {
  const roots = makeRoots();
  writeCartridge(roots.projectRoot, "shared", "prog.md",
    "type: cartridge\nname: prog\ncategory: craft", "Body.");
  const { out, io } = capture();
  const code = await runCartridgeCli(["validate"], { ...roots, ...io });
  expect(code).toBe(0);
  expect(out.join("")).toContain("shared: 1");
});

test("SC-011 validate reports malformed cartridge and exits non-zero", async () => {
  const roots = makeRoots();
  const dir = join(roots.projectRoot, "cartridges", "shared");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "broken.md"), "---\ntype: cartridge\ncategory: craft\n---\n\nNo name.\n");
  const { err, io } = capture();
  const code = await runCartridgeCli(["validate"], { ...roots, ...io });
  expect(code).toBe(1);
  expect(err.join("")).toContain("broken.md");
});

test("SC-062 expand prints inlined skills + body, no frontmatter", async () => {
  const roots = makeRoots();
  writeSkill(roots.projectRoot, "qa-code", "QA SKILL");
  writeCartridge(roots.projectRoot, "shared", "prog.md",
    "type: cartridge\nname: prog\ncategory: craft\nskills:\n  - qa-code", "PROG BODY");
  const { out, io } = capture();
  const code = await runCartridgeCli(["expand", "prog"], { ...roots, ...io });
  expect(code).toBe(0);
  const text = out.join("");
  expect(text).toContain("QA SKILL");
  expect(text).toContain("PROG BODY");
  expect(text.indexOf("QA SKILL")).toBeLessThan(text.indexOf("PROG BODY"));
  expect(text).not.toContain("type: cartridge");
});

test("SC-063 expand unknown cartridge fails with named tiers", async () => {
  const roots = makeRoots();
  const { err, io } = capture();
  const code = await runCartridgeCli(["expand", "nonexistent"], { ...roots, ...io });
  expect(code).toBe(1);
  expect(err.join("")).toContain("nonexistent");
  expect(err.join("")).toContain("colony");
});

test("preview prints both compositions for an agent and writes nothing", async () => {
  const roots = makeRoots();
  writeCartridge(roots.projectRoot, "shared", "house-style.md",
    "type: cartridge\nname: house-style\ncategory: craft\nkind: kernel\nmemory:\n  write_scopes: [decision, fact]", "HOUSE BODY");
  writeCartridge(roots.projectRoot, "shared", "programming.md",
    "type: cartridge\nname: programming\ncategory: craft\nkind: role\ntriggers:\n  task: [fix]\nmemory:\n  write_scopes: [decision]", "PROGRAMMING BODY");
  mkdirSync(join(roots.projectRoot, "rooms", "cleo"), { recursive: true });
  writeFileSync(join(roots.projectRoot, "rooms", "cleo", "config.yaml"), `
identity:
  name: cleo
  label: cleo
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
  universal: [house-style]
  defaultRole: programmer
`);
  const before = readdirSync(join(roots.projectRoot, "rooms", "cleo")).sort();

  const { out, io } = capture();
  const code = await runCartridgeCli(["preview", "cleo", "--message", "fix it", "--mode", "edit"], {
    ...roots,
    roomsDir: join(roots.projectRoot, "rooms"),
    ...io,
  });
  const text = out.join("");

  expect(code).toBe(0);
  expect(text).toContain("ignored");
  expect(text).toContain("honored");
  expect(text).toContain("house-style");
  expect(text).toContain("programming");
  expect(text).toContain("decision");
  expect(text).toContain("cartridges.defaultRole");
  expect(text).toContain("programmer");
  expect(readdirSync(join(roots.projectRoot, "rooms", "cleo")).sort()).toEqual(before);
});

test("preview resolves the room through ANIMA_ROOMS_DIR, not a stale ./rooms in the checkout", async () => {
  const roots = makeRoots();
  writeCartridge(roots.projectRoot, "shared", "house-style.md",
    "type: cartridge\nname: house-style\ncategory: craft\nkind: kernel", "HOUSE BODY");
  writeCartridge(roots.projectRoot, "shared", "warmth.md",
    "type: cartridge\nname: warmth\ncategory: think\nkind: persona", "WARMTH BODY");

  const roomConfig = (universal: string) => `
identity:
  name: cleo
  label: cleo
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
  universal: [${universal}]
`;

  // A stale same-named room where the old implementation looked: <projectRoot>/rooms.
  mkdirSync(join(roots.projectRoot, "rooms", "cleo"), { recursive: true });
  writeFileSync(join(roots.projectRoot, "rooms", "cleo", "config.yaml"), roomConfig("stale-only"));

  // The room the runtime will actually load lives under ANIMA_ROOMS_DIR.
  const deployedRooms = mkdtempSync(join(tmpdir(), "anima-deployed-rooms-"));
  mkdirSync(join(deployedRooms, "cleo"), { recursive: true });
  writeFileSync(join(deployedRooms, "cleo", "config.yaml"), roomConfig("house-style"));

  const previous = process.env.ANIMA_ROOMS_DIR;
  process.env.ANIMA_ROOMS_DIR = deployedRooms;
  try {
    const { out, io } = capture();
    const code = await runCartridgeCli(["preview", "cleo", "--message", "hello", "--mode", "edit"], {
      projectRoot: roots.projectRoot,
      ...io,
    });
    const text = out.join("");

    expect(code).toBe(0);
    // The deployed room honors house-style; the stale checkout room would honor stale-only.
    const honored = text.slice(text.indexOf("## cartridges block honored"));
    expect(honored).toContain("blocks: house-style");
    expect(honored).not.toContain("stale-only");
  } finally {
    if (previous === undefined) delete process.env.ANIMA_ROOMS_DIR;
    else process.env.ANIMA_ROOMS_DIR = previous;
  }
});
