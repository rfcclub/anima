/**
 * The real bindings of the host checkpoint commit (rfcclub/anima#682): real Git in temporary directories, and the
 * adoption into the author's tree. Nothing is pushed and no pull request is opened: the checkpoint has no publisher.
 *
 * These tests inject `wrap: (argv) => argv` instead of the default write sandbox. The sandbox binary exists on this
 * host but cannot apply a profile here (`sandbox-exec: sandbox_apply: Operation not permitted`, exit 71), so a test
 * that went through it would test the host's sandbox rather than the adoption; the presence of the sandbox binary is
 * therefore not a usable skip predicate. The adoption itself only writes inside the work root.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostCheckpoint } from "../../src/work/publish-checkpoint-host";
import { spawnGitSync } from "../../src/work/publish-host";
import type { WorkRecord } from "../../src/work/store";

const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", PATH: process.env.PATH ?? "" };
const run = (cwd: string, args: string[]): string => spawnGitSync(args, { cwd, env: GIT_ENV });
const COMMITTER = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];

let tmp: string;
let root: string;
let tree: string;
let bare: string;
let base: string;
let work: WorkRecord;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "publish-checkpoint-host-")));
  const origin = join(tmp, "origin");
  mkdirSync(origin);
  run(origin, ["init", "-q", "."]);
  writeFileSync(join(origin, "base.txt"), "base\n");
  run(origin, ["add", "."]);
  run(origin, [...COMMITTER, "commit", "-q", "-m", "base"]);
  base = run(origin, ["rev-parse", "HEAD"]).trim();

  root = join(tmp, "work", "w0123456");
  bare = `${root}.push.git`;
  mkdirSync(join(tmp, "work"), { recursive: true });
  run(tmp, ["clone", "-q", "--separate-git-dir", join(root, "git"), origin, join(root, "tree")]);
  tree = join(root, "tree");
  run(tree, ["checkout", "-q", "-b", "work/7-w0123456"]);
  work = {
    workId: "w0123456", repo: "rfcclub/anima", issue: 7, branch: "work/7-w0123456", root,
    execMsUsed: 1_801_000, sessionsUsed: 3,
    caps: { maxSessions: 9, maxIterationsPerSession: 40, sessionWallMs: 600_000, workWallMs: 1_800_000 },
  } as unknown as WorkRecord;
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const checkpoint = () => createHostCheckpoint({ baseSha: () => base, denyReadRoots: [], wrap: (argv) => argv });
const input = (guard: () => Promise<void> = async () => {}) => ({ work, stopCause: "deadline" as const, guard });

function writeChange(): void {
  mkdirSync(join(tree, "src"), { recursive: true });
  mkdirSync(join(tree, "__tests__"), { recursive: true });
  mkdirSync(join(tree, "openspec", "changes", "c1"), { recursive: true });
  writeFileSync(join(tree, "src", "x.ts"), "export const x = 1;\n");
  writeFileSync(join(tree, "__tests__", "x.test.ts"), "// test\n");
  writeFileSync(join(tree, "openspec", "changes", "c1", ".orca-verify.json"), "{}\n");
}

describe("createHostCheckpoint (real Git)", () => {
  test("a dirty tree is committed on the work branch and the tree is left clean at the new head", async () => {
    writeChange();
    const result = await checkpoint()(input());

    expect(result).toMatchObject({ checked: true });
    if (!result.checked) throw new Error("expected a checkpoint");
    // The work branch of the author's repository is at the checkpoint commit, whose parent is the base.
    expect(run(tree, ["rev-parse", "HEAD"]).trim()).toBe(result.sha);
    expect(run(tree, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe("work/7-w0123456");
    expect(run(tree, ["rev-parse", `${result.sha}^`]).trim()).toBe(base);
    expect(run(tree, ["log", "-1", "--format=%cn|%s", result.sha]).trim())
      .toBe("ANIMA host publish|Host-published work for #7 (w0123456)");
    // Everything the host staged is committed; the generated file stays out of the commit and out of the index.
    const committed = run(tree, ["ls-tree", "-r", "--name-only", result.sha]).trim().split("\n").sort();
    expect(committed).toEqual(["__tests__/x.test.ts", "base.txt", "src/x.ts"]);
    // Only the generated file is left out of the commit, so every status entry is untracked: no change is lost.
    const status = run(tree, ["status", "--porcelain"]).trim().split("\n");
    expect(status.length).toBeGreaterThan(0);
    for (const entry of status) expect(entry.startsWith("?? ")).toBe(true);
    expect(existsSync(join(tree, "openspec", "changes", "c1", ".orca-verify.json"))).toBe(true);
    expect(existsSync(join(tree, "src", "x.ts"))).toBe(true);
    expect(readFileSync(join(tree, "src", "x.ts"), "utf8")).toBe("export const x = 1;\n");
    // Nothing was pushed: the staging repository holds the commit, no remote ref learned about it.
    expect(run(bare, ["rev-parse", "refs/heads/work/7-w0123456"]).trim()).toBe(result.sha);
    const absent = (ref: string): boolean => {
      try {
        run(tree, ["rev-parse", "--verify", "-q", ref]);
        return false;
      } catch {
        return true;
      }
    };
    expect(absent("refs/remotes/origin/work/7-w0123456")).toBe(true);
    expect(absent("refs/remotes/origin/work/7-w0123456^{commit}")).toBe(true);
  });

  test("a secret in the change is refused and nothing is committed", async () => {
    writeFileSync(join(tree, "leak.txt"), "token ghp_012345678901234567890123\n");
    const result = await checkpoint()(input());

    expect(result).toMatchObject({ checked: false, pushed: false });
    if (result.checked) throw new Error("expected a refusal");
    expect(result.reason).toBe("secret-found");
    expect(run(tree, ["rev-parse", "HEAD"]).trim()).toBe(base);
  });

  test("a binary change is refused with the check name", async () => {
    writeFileSync(join(tree, "big.bin"), Buffer.from([0, 1, 2, 3]));
    const result = await checkpoint()(input());

    expect(result).toMatchObject({ checked: false });
    if (result.checked) throw new Error("expected a refusal");
    expect(result.reason).toBe("too-large");
    expect(run(tree, ["rev-parse", "HEAD"]).trim()).toBe(base);
  });

  test("an unchanged tree is refused as no-change", async () => {
    const result = await checkpoint()(input());

    expect(result).toEqual({ checked: false, reason: "no-change", pushed: false });
    expect(run(tree, ["rev-parse", "HEAD"]).trim()).toBe(base);
  });

  test("a guard that throws propagates: a writer that lost the lease leaves no commit", async () => {
    writeChange();
    await expect(checkpoint()(input(async () => { throw new Error("lease lost"); }))).rejects.toThrow("lease lost");
    expect(run(tree, ["rev-parse", "HEAD"]).trim()).toBe(base);
  });
});
