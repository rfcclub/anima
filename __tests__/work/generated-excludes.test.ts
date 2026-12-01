/**
 * anima#711: one shared definition of host-generated files, used by host publish, stop recording and operator
 * recovery. Generated files are reproducible, so they never make a checkpoint dirty and never block recovery;
 * every other path still blocks.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TreeRead } from "../../src/work/stops";
import {
  HOST_GENERATED_PATTERNS,
  isCleanStopStatus,
  isHostGeneratedPath,
  removeGeneratedPaths,
  withoutGeneratedStatus,
} from "../../src/work/generated-excludes";

describe("host-generated files (anima#711)", () => {
  test("the shared list holds the publish policy plus the build caches seen in practice", () => {
    expect([...HOST_GENERATED_PATTERNS]).toEqual(["__pycache__/", "*.pyc", "node_modules/", ".venv/", ".DS_Store", "*.tsbuildinfo"]);
  });

  test.each([
    "node_modules/",
    "node_modules",
    "node_modules/x/i.js",
    "tsconfig.tsbuildinfo",
    "a/b/x.tsbuildinfo",
    ".DS_Store",
    ".DS_Store/",
    "__pycache__/m.pyc",
    "pkg/__pycache__/m.pyc",
    ".venv/lib/x.py",
  ])("matches generated path %p", (path) => {
    expect(isHostGeneratedPath(path)).toBe(true);
  });

  test.each([
    "",
    "/",
    ".",
    "..",
    "../x",
    "a/../b.ts",
    "state/",
    "rooms/r1.json",
    "src/a.ts",
    "node_modules-file.txt",
    "a.tsbuildinfo.bak",
    "a.pyc.txt",
    "node_modulesx/a.js",
  ])("does not match other path %p", (path) => {
    expect(isHostGeneratedPath(path)).toBe(false);
  });

  test("status filtering drops only untracked generated entries, byte for byte otherwise", () => {
    const status = " M a.ts\n?? node_modules/x/i.js\n?? tsconfig.tsbuildinfo\nA  b.ts\n?? pending.txt\n";
    expect(withoutGeneratedStatus(status)).toBe(" M a.ts\nA  b.ts\n?? pending.txt\n");
    expect(withoutGeneratedStatus("?? node_modules/x/i.js\n?? tsconfig.tsbuildinfo\n")).toBe("");
    // A quoted path is never matched: it is left in place, so it still blocks.
    expect(withoutGeneratedStatus('?? "a b/node_modules/x i.js"\n')).toBe('?? "a b/node_modules/x i.js"\n');
    // A tracked change to a generated-looking path is still a change.
    expect(withoutGeneratedStatus(" M node_modules/x/i.js\n")).toBe(" M node_modules/x/i.js\n");
    expect(withoutGeneratedStatus("")).toBe("");
  });

  test("a status is clean only when nothing but generated files was dropped", () => {
    expect(isCleanStopStatus("")).toBe(true);
    expect(isCleanStopStatus("\n")).toBe(true);
    expect(isCleanStopStatus("?? node_modules/x/i.js\n?? tsconfig.tsbuildinfo\n")).toBe(true);
    expect(isCleanStopStatus("?? pending.txt\n")).toBe(false);
    expect(isCleanStopStatus(" M a.ts\n")).toBe(false);
  });
});

describe("removing untracked generated paths before recovery verification (anima#711)", () => {
  function treeWith(paths: string[]): { tree: string; read: TreeRead } {
    const tree = realpathSync(mkdtempSync(join(tmpdir(), "generated-remove-")));
    for (const path of paths) {
      mkdirSync(join(tree, dirname(path)), { recursive: true });
      writeFileSync(join(tree, path), "generated\n");
    }
    // `ls-files --others -z` lists ignored files too, exactly as the recovery check sees them.
    return { tree, read: (_tree, args) => (args.includes("--others") ? paths.map((path) => `${path}\0`).join("") : "") };
  }

  test("removes only the generated paths, and reports them", () => {
    const { tree, read } = treeWith(["node_modules/x/i.js", "tsconfig.tsbuildinfo", "pending.txt", "src/a.ts"]);
    try {
      expect(removeGeneratedPaths(tree, read)).toEqual(["node_modules/x/i.js", "tsconfig.tsbuildinfo"]);
      expect(existsSync(join(tree, "node_modules", "x", "i.js"))).toBe(false);
      expect(existsSync(join(tree, "tsconfig.tsbuildinfo"))).toBe(false);
      // Everything else is left for the unchanged tree check to refuse.
      expect(existsSync(join(tree, "pending.txt"))).toBe(true);
      expect(existsSync(join(tree, "src", "a.ts"))).toBe(true);
      expect(existsSync(join(tree, "node_modules"))).toBe(true);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  test("a generated path under a symlinked parent is left in place so it still blocks", () => {
    const { tree, read } = treeWith([]);
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "generated-outside-")));
    try {
      mkdirSync(join(outside, "node_modules", "x"), { recursive: true });
      writeFileSync(join(outside, "node_modules", "x", "i.js"), "keep\n");
      symlinkSync(join(outside, "node_modules"), join(tree, "node_modules"));
      const linked: TreeRead = (_tree, args) => (args.includes("--others") ? "node_modules/x/i.js\0" : "");
      expect(removeGeneratedPaths(tree, linked)).toEqual([]);
      expect(existsSync(join(outside, "node_modules", "x", "i.js"))).toBe(true);
    } finally {
      rmSync(tree, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
    expect(read("", ["ls-files"])).toBe("");
  });
});
