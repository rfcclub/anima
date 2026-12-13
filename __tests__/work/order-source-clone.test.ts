import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureSharedObjectStore } from "../../src/work/order-workspace";

// The production source for the shared object store is a working clone of the repository, not a bare mirror. Its own
// branches are only the ones somebody checked out; the pull request branches live in its remote-tracking refs, and
// they are as old as its last fetch. An order for an open pull request needs that branch, so the store must read the
// clone's remote-tracking refs after refreshing the clone from its own origin.

let dir: string;
function git(cwd: string, args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], { cwd, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir,
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" } });
  if (p.exitCode !== 0) throw new Error("git " + args.join(" ") + ": " + p.stderr.toString());
  return p.stdout.toString().trim();
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "anima-order-src-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("ensureSharedObjectStore reads a working clone", () => {
  test("a branch pushed upstream after the clone was last fetched is in the store", () => {
    const seed = join(dir, "seed"); const upstream = join(dir, "upstream.git"); const clone = join(dir, "clone");
    mkdirSync(seed);
    git(seed, ["init", "-b", "master"]); writeFileSync(join(seed, "a.txt"), "a\n"); git(seed, ["add", "."]); git(seed, ["commit", "-m", "one"]);
    git(dir, ["clone", "--bare", seed, upstream]);
    git(dir, ["clone", upstream, clone]);
    // a pull request branch appears upstream after the clone's last fetch
    git(seed, ["remote", "add", "origin", upstream]);
    git(seed, ["checkout", "-b", "work/771-wabc"]); writeFileSync(join(seed, "b.txt"), "b\n"); git(seed, ["add", "."]); git(seed, ["commit", "-m", "pr"]);
    git(seed, ["push", "origin", "work/771-wabc"]);

    const workRootBase = join(dir, "work-root"); mkdirSync(workRootBase);
    const store = ensureSharedObjectStore({ workRootBase, repo: "org/anima", source: clone });
    expect(git(store, ["rev-parse", "--verify", "refs/remotes/origin/work/771-wabc^{commit}"])).toMatch(/^[0-9a-f]{40}$/);
    expect(git(store, ["rev-parse", "--verify", "refs/remotes/origin/master^{commit}"])).toMatch(/^[0-9a-f]{40}$/);
  });

  test("an unreachable origin of the clone does not stop the store from using what the clone already has", () => {
    const seed = join(dir, "seed"); const clone = join(dir, "clone2");
    mkdirSync(seed);
    git(seed, ["init", "-b", "master"]); writeFileSync(join(seed, "a.txt"), "a\n"); git(seed, ["add", "."]); git(seed, ["commit", "-m", "one"]);
    git(dir, ["clone", seed, clone]);
    git(clone, ["remote", "set-url", "origin", join(dir, "gone.git")]);
    const workRootBase = join(dir, "work-root2"); mkdirSync(workRootBase);
    const store = ensureSharedObjectStore({ workRootBase, repo: "org/anima", source: clone });
    expect(git(store, ["rev-parse", "--verify", "refs/remotes/origin/master^{commit}"])).toMatch(/^[0-9a-f]{40}$/);
  });
});
