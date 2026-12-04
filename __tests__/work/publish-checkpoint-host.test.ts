/**
 * The real bindings of the host checkpoint commit (rfcclub/anima#682): real Git in temporary directories, and the
 * adoption into the author's tree. Nothing is pushed and no pull request is opened: the checkpoint has no publisher.
 *
 * These tests inject `wrap: (argv) => argv` and `stagingWrap: (argv) => argv` instead of the default write sandboxes.
 * The sandbox binary exists on this host but cannot apply a profile here (`sandbox-exec: sandbox_apply: Operation not
 * permitted`, exit 71), so a test that went through it would test the host's sandbox rather than the adoption; the
 * presence of the sandbox binary is therefore not a usable skip predicate. Two boundaries are in place in production:
 * the staging area (`<root>.push.git`, `<root>.empty-hooks`) is a sibling of the work root, so the commands that fill
 * it run under a profile that also allows those two directories, and only the adoption into the author's tree runs
 * under the work-root-only profile.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostCheckpoint } from "../../src/work/publish-checkpoint-host";
import { spawnGitSync } from "../../src/work/publish-host";
import type { WorkRecord } from "../../src/work/store";
import type { WorkStore } from "../../src/work/store";
import { checkContinuation, isExcludedStatusLine, type TreeRead } from "../../src/work/stops";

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

const checkpoint = () => createHostCheckpoint({ baseSha: () => base, denyReadRoots: [], wrap: (argv) => argv,
  stagingWrap: (argv) => argv });
const input = (guard: () => Promise<void> = async () => {}) => ({ work, stopCause: "deadline" as const,
  expectedHead: run(tree, ["rev-parse", "HEAD"]).trim(), guard });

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

  test("a checkpoint is parented on the branch tip, so an earlier worker commit stays an ancestor", async () => {
    // The worker committed something itself before it ran out of time.
    writeFileSync(join(tree, "worker.txt"), "kept\n");
    run(tree, ["add", "worker.txt"]);
    run(tree, [...COMMITTER, "commit", "-q", "-m", "worker commit"]);
    const workerCommit = run(tree, ["rev-parse", "HEAD"]).trim();
    expect(workerCommit).not.toBe(base);

    writeChange();
    const result = await checkpoint()(input());

    expect(result).toMatchObject({ checked: true });
    if (!result.checked) throw new Error("expected a checkpoint");
    expect(run(tree, ["rev-parse", "HEAD"]).trim()).toBe(result.sha);
    expect(run(tree, ["rev-parse", `${result.sha}^`]).trim()).toBe(workerCommit);
    expect(run(tree, ["merge-base", "--is-ancestor", workerCommit, result.sha]).trim()).toBe("");
    // The snapshot is still the change against the clone base: the worker's own file is not re-committed as new.
    expect(run(tree, ["ls-tree", "-r", "--name-only", result.sha]).trim().split("\n").sort())
      .toEqual(["__tests__/x.test.ts", "base.txt", "src/x.ts", "worker.txt"]);
  });

  test("two successive checkpoints chain: the second is parented on the first", async () => {
    writeChange();
    const first = await checkpoint()(input());
    if (!first.checked) throw new Error("expected a checkpoint");
    expect(run(tree, ["rev-parse", `${first.sha}^`]).trim()).toBe(base);

    writeFileSync(join(tree, "src", "y.ts"), "export const y = 2;\n");
    const second = await checkpoint()(input());
    if (!second.checked) throw new Error("expected a checkpoint");
    expect(second.sha).not.toBe(first.sha);
    expect(run(tree, ["rev-parse", `${second.sha}^`]).trim()).toBe(first.sha);
    expect(run(tree, ["rev-parse", "HEAD"]).trim()).toBe(second.sha);
    expect(run(tree, ["merge-base", "--is-ancestor", first.sha, second.sha]).trim()).toBe("");
    expect(run(tree, ["merge-base", "--is-ancestor", base, second.sha]).trim()).toBe("");
  });

  test("#722 generated untracked tsbuildinfo stays outside the checkpoint", async () => {
    writeChange();
    writeFileSync(join(tree, "tsconfig.tsbuildinfo"), "build cache\n");
    const result = await checkpoint()(input());
    expect(result.checked).toBe(true);
    if (!result.checked) throw new Error("expected a checkpoint");
    const files = run(tree, ["ls-tree", "-r", "--name-only", result.sha]).trim().split("\n");
    expect(files).not.toContain("tsconfig.tsbuildinfo");
    expect(readFileSync(join(tree, "tsconfig.tsbuildinfo"), "utf8")).toBe("build cache\n");
  });

  test.each(["other-branch", "detached"])('#722 checkpoint refuses %s HEAD before changing the work branch or index', async (kind) => {
    if (kind === "other-branch") run(tree, ["checkout", "-q", "-b", "other"]);
    else run(tree, ["checkout", "-q", "--detach", base]);
    writeChange();
    const beforeHead = run(tree, ["rev-parse", "HEAD"]).trim();
    const beforeBranch = run(tree, ["rev-parse", `refs/heads/${work.branch}`]).trim();
    const beforeIndex = run(tree, ["ls-files", "--stage", "-z"]);
    const beforeStatus = run(tree, ["status", "--porcelain", "--untracked-files=all"]);
    const result = await checkpoint()(input());
    expect(result.checked).toBe(false);
    expect(run(tree, ["rev-parse", "HEAD"]).trim()).toBe(beforeHead);
    expect(run(tree, ["rev-parse", `refs/heads/${work.branch}`]).trim()).toBe(beforeBranch);
    expect(run(tree, ["ls-files", "--stage", "-z"])).toBe(beforeIndex);
    expect(run(tree, ["status", "--porcelain", "--untracked-files=all"])).toBe(beforeStatus);
    expect(readFileSync(join(tree, "src", "x.ts"), "utf8")).toBe("export const x = 1;\n");
  });

  test("#722 a branch changed since the trusted stop is refused before ref or index changes", async () => {
    writeFileSync(join(tree, "other-commit.txt"), "an intervening commit\n");
    run(tree, ["add", "other-commit.txt"]);
    run(tree, [...COMMITTER, "commit", "-q", "-m", "intervening"]);
    const current = run(tree, ["rev-parse", "HEAD"]).trim();
    expect(current).not.toBe(base);
    writeChange();
    const index = run(tree, ["ls-files", "--stage", "-z"]);
    const status = run(tree, ["status", "--porcelain", "--untracked-files=all"]);
    const result = await checkpoint()({ ...input(), expectedHead: base });
    expect(result.checked).toBe(false);
    if (!result.checked) expect(result.reason).toBe("work-head-changed");
    expect(run(tree, ["rev-parse", "HEAD"]).trim()).toBe(current);
    expect(run(tree, ["ls-files", "--stage", "-z"])).toBe(index);
    expect(run(tree, ["status", "--porcelain", "--untracked-files=all"])).toBe(status);
  });

  test("#722 generated untracked node_modules does not refuse the checkpoint", async () => {
    writeChange();
    mkdirSync(join(tree, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(tree, "node_modules", "pkg", "index.js"), "cached\n");
    const result = await checkpoint()(input());
    expect(result.checked).toBe(true);
    if (!result.checked) throw new Error("expected a checkpoint");
    const files = run(tree, ["ls-tree", "-r", "--name-only", result.sha]).trim().split("\n");
    expect(files).not.toContain("node_modules/pkg/index.js");
    expect(readFileSync(join(tree, "node_modules", "pkg", "index.js"), "utf8")).toBe("cached\n");
  });

  test("#722 generated-looking file tracked by the worker remains in the checkpoint", async () => {
    writeFileSync(join(tree, "tsconfig.tsbuildinfo"), "worker version\n");
    run(tree, ["add", "tsconfig.tsbuildinfo"]);
    run(tree, [...COMMITTER, "commit", "-q", "-m", "worker tracked file"]);
    const worker = run(tree, ["rev-parse", "HEAD"]).trim();
    writeFileSync(join(tree, "tsconfig.tsbuildinfo"), "worker update\n");
    writeChange();
    const result = await checkpoint()(input());
    expect(result.checked).toBe(true);
    if (!result.checked) throw new Error("expected a checkpoint");
    expect(run(tree, ["show", `${result.sha}:tsconfig.tsbuildinfo`])).toBe("worker update\n");
    expect(run(tree, ["merge-base", "--is-ancestor", worker, result.sha])).toBe("");
  });

  test("#722 generated-looking file explicitly staged by the worker is kept or refused without moving refs", async () => {
    writeFileSync(join(tree, "tsconfig.tsbuildinfo"), "explicit worker content\n");
    run(tree, ["add", "tsconfig.tsbuildinfo"]);
    writeChange();
    const index = run(tree, ["ls-files", "--stage", "-z"]);
    const result = await checkpoint()(input());
    if (!result.checked) {
      expect(run(tree, ["rev-parse", "HEAD"]).trim()).toBe(base);
      expect(run(tree, ["ls-files", "--stage", "-z"])).toBe(index);
      expect(readFileSync(join(tree, "tsconfig.tsbuildinfo"), "utf8")).toBe("explicit worker content\n");
    } else {
      expect(run(tree, ["show", `${result.sha}:tsconfig.tsbuildinfo`])).toBe("explicit worker content\n");
    }
  });

  test.each(["staged-new-deleted", "staged-version-differs"])('#722 %s preserves the staged blob and leaves branch and index unchanged', async (kind) => {
    const path = kind === "staged-new-deleted" ? "staged-new.txt" : "base.txt";
    const staged = "valuable staged content\n";
    writeFileSync(join(tree, path), staged);
    run(tree, ["add", "--", path]);
    if (kind === "staged-new-deleted") rmSync(join(tree, path));
    else writeFileSync(join(tree, path), "a different working copy\n");
    writeChange();
    const beforeIndex = run(tree, ["ls-files", "--stage", "-z"]);
    const beforeRef = run(tree, ["rev-parse", `refs/heads/${work.branch}`]).trim();
    expect(run(tree, ["show", `:${path}`])).toBe(staged);
    const result = await checkpoint()(input());
    expect(result.checked).toBe(false);
    if (!result.checked) expect(result.reason).toBe("staged-changes");
    expect(run(tree, ["rev-parse", `refs/heads/${work.branch}`]).trim()).toBe(beforeRef);
    expect(run(tree, ["ls-files", "--stage", "-z"])).toBe(beforeIndex);
    expect(run(tree, ["show", `:${path}`])).toBe(staged);
  });

  test("#722 a staged change matching the working tree is checkpointed", async () => {
    writeFileSync(join(tree, "staged.txt"), "same staged and working bytes\n");
    run(tree, ["add", "staged.txt"]);
    const result = await checkpoint()(input());
    expect(result.checked).toBe(true);
    if (!result.checked) throw new Error("expected a checkpoint");
    expect(run(tree, ["show", `${result.sha}:staged.txt`])).toBe("same staged and working bytes\n");
  });

  test.each(["staged-mode", "staged-deletion"])('#722 %s preserves the staged index when the working tree differs', async (kind) => {
    const path = "base.txt";
    if (kind === "staged-mode") run(tree, ["update-index", "--chmod=+x", path]);
    else run(tree, ["rm", "--cached", "--", path]);
    writeChange();
    const beforeIndex = run(tree, ["ls-files", "--stage", "-z"]);
    const beforeRef = run(tree, ["rev-parse", `refs/heads/${work.branch}`]).trim();
    if (kind === "staged-mode") expect(beforeIndex).toContain("100755 ");
    else expect(beforeIndex).not.toContain("base.txt");
    const result = await checkpoint()(input());
    expect(result.checked).toBe(false);
    if (!result.checked) expect(result.reason).toBe("staged-changes");
    expect(run(tree, ["rev-parse", `refs/heads/${work.branch}`]).trim()).toBe(beforeRef);
    expect(run(tree, ["ls-files", "--stage", "-z"])).toBe(beforeIndex);
    expect(readFileSync(join(tree, path), "utf8")).toBe("base\n");
  });

  test("#722 generated-looking file deleted by the worker stays deleted", async () => {
    writeFileSync(join(tree, "tsconfig.tsbuildinfo"), "worker version\n");
    run(tree, ["add", "tsconfig.tsbuildinfo"]);
    run(tree, [...COMMITTER, "commit", "-q", "-m", "worker tracked file"]);
    const worker = run(tree, ["rev-parse", "HEAD"]).trim();
    rmSync(join(tree, "tsconfig.tsbuildinfo"));
    writeChange();
    const result = await checkpoint()(input());
    expect(result.checked).toBe(true);
    if (!result.checked) throw new Error("expected a checkpoint");
    expect(run(tree, ["ls-tree", "-r", "--name-only", result.sha])).not.toContain("tsconfig.tsbuildinfo");
    expect(run(tree, ["merge-base", "--is-ancestor", worker, result.sha])).toBe("");
  });

  test("#722 generated present at stop is excluded, permits continuation, and a later new one blocks", async () => {
    writeChange();
    writeFileSync(join(tree, "tsconfig.tsbuildinfo"), "old cache\n");
    const read: TreeRead = (_tree, args) => run(tree, args);
    const before = read(tree, ["status", "--porcelain", "--untracked-files=all", "--ignored"]);
    expect(before).toContain("?? tsconfig.tsbuildinfo");
    const result = await checkpoint()(input());
    expect(result.checked).toBe(true);
    if (!result.checked) throw new Error("expected a checkpoint");
    const after = read(tree, ["status", "--porcelain", "--untracked-files=all", "--ignored"]);
    expect(after).toContain("?? tsconfig.tsbuildinfo");
    const statusActuallyRead = read(tree, ["status", "--porcelain", "--untracked-files=all"]);
    expect(statusActuallyRead.split("\n").filter((line) => line.trim() && isExcludedStatusLine(line)))
      .toEqual(before.split("\n").filter((line) => line.trim() && isExcludedStatusLine(line)));
    expect(run(tree, ["ls-tree", "-r", "--name-only", result.sha])).not.toContain("tsconfig.tsbuildinfo");
    const store = {
      latestEndedSession: () => ({ sessionId: "s1", no: 1 }),
      getStop: () => ({ sessionId: "s1", trusted: true, head: base, status: before }),
      listEvents: () => [{ kind: "limit-checkpoint", detail: { sessionId: "s1", sha: result.sha } }],
    } as unknown as WorkStore;
    expect(checkContinuation(store, work, read)).toEqual({ ok: true });
    writeFileSync(join(tree, "later.tsbuildinfo"), "new cache\n");
    expect(read(tree, ["status", "--porcelain", "--untracked-files=all", "--ignored"])).toContain("?? later.tsbuildinfo");
    expect(checkContinuation(store, work, read).ok).toBe(false);
  });

  test("a branch moved under the commit is not overwritten: the adoption refuses", async () => {
    writeChange();
    let moved = false;
    const spawnGit = (args: string[], options: { cwd: string; env: Record<string, string> }): string => {
      const out = spawnGitSync(args, options);
      // The commit is created, then someone else moves the branch before adoption: the compare-and-swap must fail.
      if (!moved && args.includes("commit-tree")) {
        moved = true;
        run(tree, ["update-ref", "refs/heads/work/7-w0123456", base]);
        writeFileSync(join(tree, "racer.txt"), "racer\n");
        run(tree, ["add", "racer.txt"]);
        run(tree, [...COMMITTER, "commit", "-q", "-m", "racer"]);
      }
      return out;
    };
    const result = await createHostCheckpoint({ baseSha: () => base, denyReadRoots: [], wrap: (argv) => argv,
      stagingWrap: (argv) => argv, spawnGit })(input());

    expect(moved).toBe(true);
    expect(result).toMatchObject({ checked: false, pushed: false });
    if (result.checked) throw new Error("expected a refusal");
    expect(result.reason).toBe("error");
    // The racer owns the branch: the checkpoint did not overwrite it.
    expect(run(tree, ["rev-parse", "refs/heads/work/7-w0123456"]).trim())
      .toBe(run(tree, ["rev-parse", "refs/heads/work/7-w0123456"]).trim());
    expect(run(tree, ["log", "-1", "--format=%s", "refs/heads/work/7-w0123456"]).trim()).toBe("racer");
  });

  test("a branch that vanishes between the tip read and the fetch is retried, not refused", async () => {
    writeChange();
    let fetches = 0;
    const spawnGit = (args: string[], options: { cwd: string; env: Record<string, string> }): string => {
      // The tie between reading the tip and staging it is a race: the branch is gone for a moment, then back.
      if (args.includes("fetch") && args.some((arg) => arg.includes("refs/host/tip"))) {
        fetches += 1;
        if (fetches === 1) throw new Error("git fetch failed (128)");
      }
      return spawnGitSync(args, options);
    };
    const result = await createHostCheckpoint({ baseSha: () => base, denyReadRoots: [], wrap: (argv) => argv,
      stagingWrap: (argv) => argv, spawnGit })(input());

    expect(fetches).toBeGreaterThanOrEqual(1);
    expect(result).toMatchObject({ checked: true });
    if (!result.checked) throw new Error("expected a checkpoint");
    expect(run(tree, ["rev-parse", "HEAD"]).trim()).toBe(result.sha);
    expect(run(tree, ["status", "--porcelain"]).trim().split("\n").every((entry) => entry.startsWith("?? "))).toBe(true);
  });

  test("a failure after the branch moved leaves the commit on it and the recorded sha is passed on", async () => {
    writeChange();
    const recorded: string[] = [];
    let failed = false;
    // The adoption holds the injection point: the branch has moved to the checkpoint, then the reset of the work tree
    // fails. The adoption is half done, but the commit is on the branch and the host recorded its sha before moving it.
    const wrap = (argv: string[]): string[] => {
      if (!failed && argv.includes("reset")) {
        failed = true;
        throw new Error("git reset failed (128)");
      }
      return argv;
    };
    const result = await createHostCheckpoint({ baseSha: () => base, denyReadRoots: [], wrap,
      stagingWrap: (argv) => argv })({ ...input(), onCommitted: (sha: string) => { recorded.push(sha); } });

    expect(failed).toBe(true);
    expect(result).toMatchObject({ checked: false, pushed: false });
    expect(recorded).toHaveLength(1);
    // The commit the caller recorded is exactly the one the work branch holds, so reconciliation can adopt it.
    expect(run(tree, ["rev-parse", "refs/heads/work/7-w0123456"]).trim()).toBe(recorded[0]!);
    expect(run(tree, ["merge-base", "--is-ancestor", recorded[0]!, "refs/heads/work/7-w0123456"]).trim()).toBe("");
  });

  test("#722 the adoption is recorded after the branch holds the commit and the index is reset", async () => {
    writeChange();
    const observed: Array<{ sha: string; branchHead: string; reset: boolean }> = [];
    let resets = 0;
    const wrap = (argv: string[]): string[] => {
      if (argv.includes("reset")) resets++;
      return argv;
    };
    const result = await createHostCheckpoint({ baseSha: () => base, denyReadRoots: [], wrap,
      stagingWrap: (argv) => argv })({ ...input(), onAdopted: (sha: string) => {
      // Completion is recorded only after the reset has returned successfully.
      observed.push({ sha, branchHead: run(tree, ["rev-parse", "refs/heads/work/7-w0123456"]).trim(), reset: resets > 0 });
    } });

    expect(result).toMatchObject({ checked: true });
    if (!result.checked) throw new Error("expected a checkpoint");
    expect(observed).toEqual([{ sha: result.sha, branchHead: result.sha, reset: true }]);
  });

  test("#722 an audit error after update-ref is reported as an uncertain adoption", async () => {
    writeChange();
    let committed = "";
    const result = await checkpoint()({ ...input(), onCommitted: (sha) => { committed = sha; },
      onAdopted: () => { throw new Error("audit unavailable"); } });
    expect(committed).not.toBe("");
    expect(run(tree, ["rev-parse", "refs/heads/work/7-w0123456"]).trim()).toBe(committed);
    expect(result).toMatchObject({ checked: false, reason: "error", adoptionUncertain: true });
  });

  test("#722 a failed tree reset does not record completed adoption", async () => {
    writeChange();
    const recorded: string[] = [];
    let failed = false;
    const wrap = (argv: string[]): string[] => {
      if (!failed && argv.includes("reset")) {
        failed = true;
        throw new Error("git reset failed (128)");
      }
      return argv;
    };
    const result = await createHostCheckpoint({ baseSha: () => base, denyReadRoots: [], wrap,
      stagingWrap: (argv) => argv })({ ...input(), onAdopted: (sha: string) => { recorded.push(sha); } });

    expect(result).toMatchObject({ checked: false });
    expect(recorded).toHaveLength(0);
    expect(run(tree, ["rev-parse", "refs/heads/work/7-w0123456"]).trim()).not.toBe(base);
  });

  test("the staging commands do not run under the work-root-only profile", async () => {
    writeChange();
    const staging: string[][] = [];
    const adoption: string[][] = [];
    const result = await createHostCheckpoint({ baseSha: () => base, denyReadRoots: [],
      stagingWrap: (argv) => { staging.push(argv); return argv; },
      wrap: (argv) => { adoption.push(argv); return argv; } })(input());

    expect(result).toMatchObject({ checked: true });
    // Every command that fills the staging repository went through the wider profile ...
    expect(staging.length).toBeGreaterThan(0);
    expect(staging.some((argv) => argv.includes("fetch"))).toBe(true);
    expect(staging.some((argv) => argv.includes("commit-tree") || argv.includes("write-tree"))).toBe(true);
    // ... and only the adoption into the author's tree used the work-root-only one.
    // The adoption still fetches the object back into the author's Git directory, but it never builds the commit.
    expect(adoption.some((argv) => argv.includes("update-ref"))).toBe(true);
    expect(adoption.every((argv) => argv.includes("commit-tree") === false && argv.includes("init") === false)).toBe(true);
  });

  test("a secret in the change is refused and nothing is committed", async () => {
    writeFileSync(join(tree, "leak.txt"), "token ghp_012345678901234567890123\n");
    const result = await checkpoint()(input());

    expect(result).toMatchObject({ checked: false, pushed: false });
    if (result.checked) throw new Error("expected a refusal");
    expect(result.reason).toBe("secret-found");
    expect(run(tree, ["rev-parse", "HEAD"]).trim()).toBe(base);
  });

  test("a forbidden path cannot alter the work branch or the author's index", async () => {
    writeFileSync(join(tree, "base.txt"), "staged change\n");
    run(tree, ["add", "base.txt"]);
    mkdirSync(join(tree, ".github", "workflows"), { recursive: true });
    const forbidden = join(tree, ".github", "workflows", "ci.yml");
    writeFileSync(forbidden, "on: push\n");
    const index = run(tree, ["ls-files", "--stage", "-z"]);
    const status = run(tree, ["status", "--porcelain", "--untracked-files=all"]);

    const result = await checkpoint()(input());

    expect(result).toEqual({ checked: false, reason: "denied-path", pushed: false });
    expect(run(tree, ["rev-parse", "HEAD"]).trim()).toBe(base);
    expect(run(tree, ["ls-files", "--stage", "-z"])).toBe(index);
    expect(run(tree, ["status", "--porcelain", "--untracked-files=all"])).toBe(status);
    expect(readFileSync(forbidden, "utf8")).toBe("on: push\n");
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
