/**
 * anima#711: one shared definition of host-generated files, used by host publish, stop recording and operator
 * recovery. Generated files are reproducible, so they never make a checkpoint dirty and never block recovery;
 * every other path still blocks. The classifier is checked against real Git fixtures, so it cannot drift from
 * the policy Git itself applies.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TreeRead } from "../../src/work/stops";
import {
  HOST_GENERATED_PATTERNS,
  isCleanStopStatus,
  isHostGeneratedPath,
  planGeneratedCleanup,
  removePlannedGeneratedPaths,
  withoutGeneratedStatus,
} from "../../src/work/generated-excludes";

describe("host-generated files (anima#711)", () => {
  test("the shared list holds the publish policy plus the build caches seen in practice", () => {
    expect([...HOST_GENERATED_PATTERNS]).toEqual(["__pycache__/", "*.pyc", "node_modules/", ".venv/", ".DS_Store", "*.tsbuildinfo"]);
  });

  test.each([
    ["node_modules/x/i.js", "file"],
    ["tsconfig.tsbuildinfo", "file"],
    ["a/b/x.tsbuildinfo", "file"],
    [".DS_Store", "file"],
    ["__pycache__/m.pyc", "file"],
    ["pkg/__pycache__/m.pyc", "file"],
    [".venv/lib/x.py", "file"],
    ["a.pyc", "file"],
    // `*.pyc` also covers a directory, exactly as gitignore does.
    ["dircache.pyc/sub/f", "file"],
  ] as const)("matches generated %p as a %s", (path, kind) => {
    expect(isHostGeneratedPath(path, kind)).toBe(true);
  });

  test.each([
    ["", "file"],
    ["/", "file"],
    [".", "file"],
    ["..", "file"],
    ["../x", "file"],
    ["a/../b.ts", "file"],
    ["state/s.json", "file"],
    ["rooms/r1.json", "file"],
    ["src/a.ts", "file"],
    ["node_modules-file.txt", "file"],
    ["a.tsbuildinfo.bak", "file"],
    ["a.pyc.txt", "file"],
    ["node_modulesx/a.js", "file"],
    // A regular file named like a directory pattern is not generated (gitignore's trailing-slash rule).
    ["node_modules", "file"],
    [".venv", "file"],
    ["__pycache__", "file"],
    // A directory named like a suffix pattern is generated, but `.DS_Store` is a plain file pattern.
    [".DS_Store", "directory"],
  ] as const)("does not match other %p as a %s", (path, kind) => {
    expect(isHostGeneratedPath(path, kind)).toBe(false);
  });

  test("status filtering drops only untracked generated entries, byte for byte otherwise", () => {
    const status = " M a.ts\n?? node_modules/x/i.js\n?? tsconfig.tsbuildinfo\nA  b.ts\n?? pending.txt\n";
    expect(withoutGeneratedStatus(status)).toBe(" M a.ts\nA  b.ts\n?? pending.txt\n");
    expect(withoutGeneratedStatus("?? node_modules/x/i.js\n?? tsconfig.tsbuildinfo\n")).toBe("");
    // A quoted path is never matched: it is left in place, so it still blocks.
    expect(withoutGeneratedStatus('?? "a b/node_modules/x i.js"\n')).toBe('?? "a b/node_modules/x i.js"\n');
    // A tracked change to a generated-looking path is still a change.
    expect(withoutGeneratedStatus(" M node_modules/x/i.js\n")).toBe(" M node_modules/x/i.js\n");
    // A bare directory-named file is a file, not a generated directory.
    expect(withoutGeneratedStatus("?? node_modules\n")).toBe("?? node_modules\n");
    expect(withoutGeneratedStatus("")).toBe("");
  });

  test("status filtering drops ignored generated entries too", () => {
    // A stop recorded with `--ignored` marks an ignored entry with `!!`: it is as reproducible as `??`.
    expect(withoutGeneratedStatus("!! node_modules/x/i.js\n!! tsconfig.tsbuildinfo\n")).toBe("");
    const status = " M a.ts\n!! node_modules/x/i.js\n?? pending.txt\n!! state/s.json\n";
    expect(withoutGeneratedStatus(status)).toBe(" M a.ts\n?? pending.txt\n!! state/s.json\n");
    // A quoted ignored path is never matched, and neither is an ignored path no host pattern covers.
    expect(withoutGeneratedStatus('!! "a b/node_modules/x i.js"\n')).toBe('!! "a b/node_modules/x i.js"\n');
    expect(withoutGeneratedStatus("!! state/s.json\n")).toBe("!! state/s.json\n");
  });

  test("a status is clean only when nothing but generated files was dropped", () => {
    expect(isCleanStopStatus("")).toBe(true);
    expect(isCleanStopStatus("\n")).toBe(true);
    expect(isCleanStopStatus("?? node_modules/x/i.js\n?? tsconfig.tsbuildinfo\n")).toBe(true);
    expect(isCleanStopStatus("!! node_modules/x/i.js\n!! tsconfig.tsbuildinfo\n")).toBe(true);
    expect(isCleanStopStatus("?? pending.txt\n")).toBe(false);
    expect(isCleanStopStatus("!! state/s.json\n")).toBe(false);
    expect(isCleanStopStatus(" M a.ts\n")).toBe(false);
  });
});

describe("planning and removing untracked generated paths for explicit recovery (anima#711)", () => {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

  /** A throwaway repository plus real, sandbox-free Git reads: the classifier must agree with Git itself. */
  function repo(paths: readonly string[], ignored: readonly string[]): {
    tree: string;
    read: TreeRead;
    sh: (args: string[]) => string;
  } {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "generated-plan-")));
    const tree = join(root, "tree");
    mkdirSync(tree);
    const sh = (args: string[]): string => {
      const r = Bun.spawnSync(["git", ...args], { cwd: tree, env: { ...env, HOME: root } });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
      return r.stdout.toString();
    };
    sh(["init", "-q", "-b", "main"]);
    sh(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base"]);
    if (ignored.length) writeFileSync(join(tree, ".gitignore"), `${ignored.join("\n")}\n`);
    for (const path of paths) {
      mkdirSync(join(tree, path, ".."), { recursive: true });
      writeFileSync(join(tree, path), "generated\n");
    }
    const read: TreeRead = (_at, args) => sh(args);
    return { tree, read, sh };
  }

  test("plans exactly the paths Git calls host-generated, ignored directory or not", () => {
    const { tree, read } = repo(
      ["node_modules/x/i.js", "tsconfig.tsbuildinfo", "a.pyc", "__pycache__/m.pyc", ".DS_Store",
       "pending.txt", "state/s.json", "node_modulesfile"],
      ["node_modules/", "state/", "tsconfig.tsbuildinfo"],
    );
    try {
      // `node_modules/` is listed in the repository's own .gitignore, so Git hides it from plain status; the
      // plan still finds it. A repository's own ignored `state/` is never the host's to remove.
      const expected = [".DS_Store", "__pycache__/m.pyc", "a.pyc", "node_modules/x/i.js", "tsconfig.tsbuildinfo"];
      expect(planGeneratedCleanup(tree, read)).toEqual(expected);
      expect(removePlannedGeneratedPaths(tree, planGeneratedCleanup(tree, read))).toEqual(expected);
      // Git lists the files under a generated directory individually; the empty directory it leaves is invisible
      // to Git, so it never blocks the checkpoint either.
      expect(existsSync(join(tree, "node_modules", "x", "i.js"))).toBe(false);
      expect(existsSync(join(tree, "pending.txt"))).toBe(true);
      expect(existsSync(join(tree, "state", "s.json"))).toBe(true);
      expect(existsSync(join(tree, "node_modulesfile"))).toBe(true);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  test("a regular file named like a directory pattern is not planned", () => {
    const { tree, read } = repo(["node_modules", ".venv"], []);
    try {
      expect(planGeneratedCleanup(tree, read)).toEqual([]);
      expect(existsSync(join(tree, "node_modules"))).toBe(true);
      expect(existsSync(join(tree, ".venv"))).toBe(true);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  test("a generated path under a symlinked parent is left in place so it still blocks", () => {
    const { tree, read } = repo([], []);
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "generated-outside-")));
    try {
      mkdirSync(join(outside, "node_modules", "x"), { recursive: true });
      writeFileSync(join(outside, "node_modules", "x", "i.js"), "keep\n");
      symlinkSync(join(outside, "node_modules"), join(tree, "node_modules"));
      expect(planGeneratedCleanup(tree, read)).toEqual([]);
      expect(removePlannedGeneratedPaths(tree, ["node_modules/x/i.js"])).toEqual([]);
      expect(existsSync(join(outside, "node_modules", "x", "i.js"))).toBe(true);
    } finally {
      rmSync(tree, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
