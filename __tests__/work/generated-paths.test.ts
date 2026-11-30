/**
 * rfcclub/anima#711: one host-owned definition of generated files for publish, stop recording and recovery.
 * A checkpoint that only holds host output stays recoverable; anything a session authored does not.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filterGeneratedStatus, isCleanCheckpointStatus, isGeneratedPath } from "../../src/work/generated-excludes";
import { removeGeneratedPaths } from "../../src/work/generated-paths";
import type { TreeRead } from "../../src/work/stops";

let tree: string;
beforeEach(() => { tree = realpathSync(mkdtempSync(join(tmpdir(), "work-generated-"))); });
afterEach(() => rmSync(tree, { recursive: true, force: true }));

function read(untracked: string[]): TreeRead {
  return (_tree, args) => {
    if (args.join(" ") === "ls-files --others -z") return untracked.map((path) => `${path}\0`).join("");
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
}

function write(rel: string, content = "generated\n"): void {
  const full = join(tree, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

describe("generated paths (rfcclub/anima#711)", () => {
  test("generated-paths-are-host-output: the shared list covers build caches, not authored files", () => {
    for (const path of [
      "tsconfig.tsbuildinfo", "node_modules/x/package.json", "__pycache__/a.pyc", "src/a.pyc", ".venv/bin/bun",
      ".DS_Store", "nested/node_modules/.cache",
    ]) {
      expect([path, isGeneratedPath(path)]).toEqual([path, true]);
    }
    for (const path of ["src/a.ts", "pending.txt", "dist/y.tsbuildinfo.bak", ".pyc", "docs/.DS_Store.md"]) {
      expect([path, isGeneratedPath(path)]).toEqual([path, false]);
    }
  });

  test("checkpoint-status-with-generated-only: generated paths never make a recorded status dirty", () => {
    expect(isCleanCheckpointStatus("")).toBe(true);
    expect(isCleanCheckpointStatus("?? tsconfig.tsbuildinfo\n?? node_modules/\n")).toBe(true);
    expect(isCleanCheckpointStatus(" M src/a.ts\n")).toBe(false);
    expect(isCleanCheckpointStatus("?? pending.txt\n")).toBe(false);
    expect(isCleanCheckpointStatus("nonsense line\n")).toBe(false);
    expect(filterGeneratedStatus("?? tsconfig.tsbuildinfo\n?? node_modules/\n")).toBe("");
    expect(filterGeneratedStatus(" M src/a.ts\n?? tsconfig.tsbuildinfo\n")).toBe(" M src/a.ts\n");
    expect(filterGeneratedStatus("")).toBe("");
  });

  test("recovery-removes-generated-only: only untracked generated paths are removed, and they are listed", () => {
    write("tsconfig.tsbuildinfo");
    write("node_modules/x/package.json");
    write("__pycache__/a.pyc");
    write("pending.txt");
    const removed = removeGeneratedPaths(tree, read([
      "tsconfig.tsbuildinfo", "node_modules/x/package.json", "__pycache__/a.pyc", "pending.txt",
    ]));
    expect(removed.sort()).toEqual(["__pycache__/a.pyc", "node_modules/x/package.json", "tsconfig.tsbuildinfo"]);
    expect(existsSync(join(tree, "tsconfig.tsbuildinfo"))).toBe(false);
    expect(existsSync(join(tree, "node_modules", "x", "package.json"))).toBe(false);
    // Work the checkpoint did not establish is not generated, so recovery leaves it for the tree check to refuse.
    expect(existsSync(join(tree, "pending.txt"))).toBe(true);
  });

  test("recovery-removal-is-traversal-safe: a generated name cannot escape the tree", () => {
    expect(removeGeneratedPaths(tree, read(["../escape.tsbuildinfo", "nested/../../escape.tsbuildinfo"]))).toEqual([]);
    expect(existsSync(join(tree, "..", "escape.tsbuildinfo"))).toBe(false);
  });
});
