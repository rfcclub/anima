import { test, expect, beforeEach } from "bun:test";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seatbeltTest } from "../helpers/seatbelt";
import { prepareWorkspace, syncToPullRequestHead } from "../../src/work/workspace";
import { OWN_PUSH_REFUSED } from "../../src/work/consumer";

let tmp: string, remote: string, source: string, other: string;
function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    cwd, env: { PATH: process.env.PATH ?? "", HOME: tmp, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (r.exitCode) throw new Error(`git ${args[0]}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "work-sync-head-")));
  remote = join(tmp, "remote.git"); source = join(tmp, "source"); other = join(tmp, "other");
  git(tmp, "init", "--bare", "-q", "-b", "main", remote);
  git(tmp, "clone", "-q", remote, other);
  writeFileSync(join(other, "a.txt"), "one");
  git(other, "add", "a.txt"); git(other, "commit", "-qm", "one"); git(other, "push", "-q", "origin", "main");
  git(tmp, "clone", "-q", remote, source);
});

/** A second writer moves the pull request branch in the source after the work tree was made. */
function otherWriterPushes(branch: string): string {
  git(other, "checkout", "-qb", branch);
  writeFileSync(join(other, "b.txt"), "newer");
  git(other, "add", "b.txt"); git(other, "commit", "-qm", "newer");
  git(other, "push", "-q", "origin", branch);
  return git(other, "rev-parse", "HEAD");
}

const prepare = () => prepareWorkspace({ root: join(tmp, "w"), source, branch: "work/983-w", base: "main" });

seatbeltTest("a tree behind the pull request head is brought to it", async () => {
  const ws = await prepare();
  const head = otherWriterPushes("work/983-w");
  const result = await syncToPullRequestHead(ws, source, head);
  expect(result).toEqual({ ok: true });
  expect(git(ws.tree, "rev-parse", "HEAD")).toBe(head);
});

seatbeltTest("a dirty tree behind the head is refused, not overwritten", async () => {
  const ws = await prepare();
  const head = otherWriterPushes("work/983-w");
  writeFileSync(join(ws.tree, "a.txt"), "local edit");
  const result = await syncToPullRequestHead(ws, source, head);
  expect(result.ok).toBe(false);
  expect(git(ws.tree, "rev-parse", "HEAD")).not.toBe(head);
});

seatbeltTest("a head the source does not have is refused", async () => {
  const ws = await prepare();
  const result = await syncToPullRequestHead(ws, source, "1".repeat(40));
  expect(result.ok).toBe(false);
});

test("a refused own push is recognised from the sandbox error", () => {
  expect(OWN_PUSH_REFUSED.test("! [remote rejected] topic -> topic (unpacker error)")).toBe(true);
  expect(OWN_PUSH_REFUSED.test("need a design decision")).toBe(false);
});

seatbeltTest("a tree whose git config names a program is refused before the host fetch", async () => {
  const ws = await prepare();
  const head = otherWriterPushes("work/983-w");
  git(source, "fetch", "-q", "origin");
  git(ws.tree, "config", "core.sshCommand", "touch planted");
  const result = await syncToPullRequestHead(ws, source, head);
  expect(result.ok).toBe(false);
  git(ws.tree, "config", "--unset", "core.sshCommand");
  git(ws.tree, "config", `url.${tmp}/evil.insteadOf`, source);
  expect((await syncToPullRequestHead(ws, source, head)).ok).toBe(false);
});
