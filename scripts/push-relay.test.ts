import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { relay, type Manifest, type RelayConfig, type Runner } from "./push-relay.ts";

const BOT = "1+bot@users.noreply.github.com";
const AGENT = "2+kit@users.noreply.github.com";
let root: string;
let gh: string[][];

const sh = (cwd: string, ...args: string[]) => {
  const p = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(args.join(" ") + ": " + p.stderr.toString());
  return p.stdout.toString().trim();
};
const run: Runner = (cmd, args, cwd) => {
  if (cmd === "gh") { gh.push(args); return { code: 0, out: args[1] === "create" ? "https://example.test/pull/1\n" : "ok\n" }; }
  const p = Bun.spawnSync([cmd, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? 1, out: p.stdout.toString() + p.stderr.toString() };
};
const cfg = (): RelayConfig => ({ botEmail: BOT, mergeBot: "mergebot", identities: { kit: [AGENT] }, logPath: join(root, "relay.log"), maxBundleBytes: 1e6, remoteBase: join(root, "remote"), run });
const manifest = (over: Partial<Manifest> = {}): Manifest => ({ sender: "kit", repo: "o/r", branch: "agent/kit/topic", title: "Add a file", body: "Adds a file.", ...over });
const logLines = () => readFileSync(join(root, "relay.log"), "utf8").trim().split("\n");
const remoteBranches = () => sh(join(root, "remote/o/r.git"), "branch", "--format=%(refname:short)").split("\n").sort();

/** A sender checkout with one new commit by `email` on `branch`, bundled. */
function send(opts: { branch?: string; email?: string; text?: string; from?: string } = {}) {
  const w = join(root, "sender-" + Math.random().toString(36).slice(2));
  sh(root, "clone", "-q", join(root, "remote/o/r.git"), w);
  const email = opts.email ?? AGENT;
  sh(w, "config", "user.email", email);
  sh(w, "config", "user.name", "kit");
  if (opts.from) sh(w, "checkout", "-q", opts.from);
  sh(w, "checkout", "-q", "-B", opts.branch ?? "agent/kit/topic");
  writeFileSync(join(w, "new.txt"), opts.text ?? "hello\n");
  sh(w, "add", "new.txt");
  sh(w, "commit", "-q", "-m", "add file");
  const b = join(root, "out.bundle");
  sh(w, "bundle", "create", b, opts.branch ?? "agent/kit/topic");
  return b;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "relay-test-"));
  gh = [];
  const bare = join(root, "remote/o/r.git");
  mkdirSync(bare, { recursive: true });
  sh(bare, "init", "-q", "--bare", "-b", "main");
  const seed = join(root, "seed");
  sh(root, "init", "-q", "-b", "main", seed);
  sh(seed, "config", "user.email", BOT);
  sh(seed, "config", "user.name", "bot");
  writeFileSync(join(seed, "README.md"), "seed\n");
  sh(seed, "add", ".");
  sh(seed, "commit", "-q", "-m", "seed");
  sh(seed, "push", "-q", bare, "main");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("a clean bundle is pushed, a draft pull request opened with assignee and auto-merge, one log line", () => {
  const r = relay(send(), manifest(), cfg());
  expect(r.ok).toBe(true);
  expect(r.detail).toBe("https://example.test/pull/1");
  expect(remoteBranches()).toContain("agent/kit/topic");
  expect(gh[0]).toContain("--draft");
  expect(gh[0][gh[0].indexOf("--assignee") + 1]).toBe("mergebot");
  expect(gh[1]).toContain("--auto");
  expect(logLines()).toHaveLength(1);
  expect(JSON.parse(logLines()[0]).outcome).toBe("pushed");
});

const refused = (r: { ok: boolean; detail: string }, text: string) => {
  expect(r.ok).toBe(false);
  expect(r.detail).toContain(text);
  expect(remoteBranches()).toEqual(["main"]);
  expect(gh).toHaveLength(0);
  expect(logLines()).toHaveLength(1);
  expect(JSON.parse(logLines()[0]).outcome).toBe("refused");
};

test("a branch outside agent/<sender>/ is refused", () => {
  refused(relay(send({ branch: "feature/x" }), manifest({ branch: "feature/x" }), cfg()), "branch must be");
});

test("the default branch is refused", () => {
  refused(relay(send({ branch: "main" }), manifest({ branch: "main" }), cfg()), "branch must be");
});

test("a bundle carrying a second ref is refused", () => {
  const w = join(root, "two");
  sh(root, "clone", "-q", join(root, "remote/o/r.git"), w);
  sh(w, "config", "user.email", AGENT);
  sh(w, "config", "user.name", "kit");
  sh(w, "checkout", "-q", "-b", "agent/kit/topic");
  writeFileSync(join(w, "a"), "a\n");
  sh(w, "add", "a");
  sh(w, "commit", "-q", "-m", "a");
  sh(w, "branch", "other");
  const b = join(root, "two.bundle");
  sh(w, "bundle", "create", b, "agent/kit/topic", "other");
  refused(relay(b, manifest(), cfg()), "exactly refs/heads");
});

test("an existing remote branch is never updated", () => {
  sh(join(root, "remote/o/r.git"), "branch", "agent/kit/topic", "main");
  const r = relay(send(), manifest(), cfg());
  expect(r.ok).toBe(false);
  expect(r.detail).toContain("already exists");
  expect(gh).toHaveLength(0);
});

test("a personal email in a commit is refused", () => {
  const r = relay(send({ email: "person@example.com" }), manifest(), cfg());
  expect(r.detail).toContain("identity not allowed");
  expect(remoteBranches()).toEqual(["main"]);
});

test("a secret shape fails the publish guard and nothing is pushed", () => {
  const key = "-----BEGIN " + "RSA PRIVATE KEY-----\n";
  refused(relay(send({ text: key }), manifest(), cfg()), "publish guard");
});

test("non-English text in a file fails the guard; in the manifest it is refused", () => {
  refused(relay(send({ text: "\u3053\u3093\u306b\u3061\u306f\u4e16\u754c\n" }), manifest(), cfg()), "publish guard");
  expect(relay(send(), manifest({ title: "Ajouter \u00e9t\u00e9" }), cfg()).detail).toContain("English");
});

test("an oversized bundle is refused", () => {
  const c = { ...cfg(), maxBundleBytes: 10 };
  expect(relay(send(), manifest(), c).detail).toContain("larger than");
});

test("a bundle not built on the default branch is refused", () => {
  const w = join(root, "stale");
  sh(root, "clone", "-q", join(root, "remote/o/r.git"), w);
  sh(w, "config", "user.email", AGENT);
  sh(w, "config", "user.name", "kit");
  sh(w, "checkout", "-q", "--orphan", "agent/kit/topic");
  writeFileSync(join(w, "z"), "z\n");
  sh(w, "add", "z");
  sh(w, "commit", "-q", "-m", "z");
  const b = join(root, "orphan.bundle");
  sh(w, "bundle", "create", b, "agent/kit/topic");
  expect(relay(b, manifest(), cfg()).ok).toBe(false);
  expect(remoteBranches()).toEqual(["main"]);
});

test("a failed pull request removes the pushed branch from the remote", () => {
  const failing: Runner = (cmd, args, cwd) =>
    cmd === "gh" ? { code: 1, out: "boom\n" } : run(cmd, args, cwd);
  const r = relay(send(), manifest(), { ...cfg(), run: failing });
  expect(r.ok).toBe(false);
  expect(r.detail).toContain("removed");
  expect(remoteBranches()).toEqual(["main"]);
});
