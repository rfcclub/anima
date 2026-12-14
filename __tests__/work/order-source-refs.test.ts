import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareOrderWorkspace } from "../../src/work/order-workspace";
import { SANDBOX_BINARY } from "../../src/work/sandbox";

// With a working clone as the source, an order's origin/* must stay the branches of the clone's origin: the clone's own
// branches can be weeks old.

const hostTest = test.skipIf(!existsSync(SANDBOX_BINARY));
let dir: string;
function git(cwd: string, args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], { cwd, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir,
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" } });
  if (p.exitCode !== 0) throw new Error("git " + args.join(" ") + ": " + p.stderr.toString());
  return p.stdout.toString().trim();
}
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "anima-order-refs-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function setup() {
  const seed = join(dir, "seed"); const upstream = join(dir, "upstream.git"); const clone = join(dir, "clone");
  mkdirSync(seed);
  git(seed, ["init", "-b", "master"]);
  const commit = (name: string): string => {
    writeFileSync(join(seed, name), name); git(seed, ["add", "."]); git(seed, ["commit", "-m", name]);
    return git(seed, ["rev-parse", "HEAD"]);
  };
  commit("one");
  git(dir, ["clone", "--bare", seed, upstream]);
  git(dir, ["clone", upstream, clone]);
  git(seed, ["remote", "add", "origin", upstream]);
  // master moves upstream; the clone's own master stays where it was
  const advance = (name: string): string => { const sha = commit(name); git(seed, ["push", "-q", "origin", "master"]); return sha; };
  const workRootBase = join(dir, "work-root"); mkdirSync(workRootBase);
  const prepare = () => prepareOrderWorkspace({ workRootBase, repo: "org/anima", source: clone, orderId: "ord_refs", branch: "europa/1-ord_refs" });
  return { advance, prepare };
}
const originMaster = (tree: string): string => git(tree, ["rev-parse", "refs/remotes/origin/master"]);

test("fetching in an order's tree does not move origin/master back to the clone's stale master", () => {
  const { advance, prepare } = setup();
  const latest = advance("two");
  const { tree } = prepare();
  expect(originMaster(tree)).toBe(latest);
  git(tree, ["fetch", "-q", "origin", "master"]);
  expect(originMaster(tree)).toBe(latest);
  git(tree, ["fetch", "-q", "--prune", "origin"]);
  expect(originMaster(tree)).toBe(latest);
});

hostTest("a reused tree sees the base as it is now", () => {
  const { advance, prepare } = setup();
  const { tree } = prepare();
  const latest = advance("two");
  prepare();
  expect(originMaster(tree)).toBe(latest);
});
