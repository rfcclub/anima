/**
 * Push relay: a remote agent hands over a git bundle and a manifest; this trusted host verifies the change, pushes the
 * branch under the bot identity and opens a draft pull request. Every check fails closed: a refusal pushes nothing.
 *
 * Usage: bun scripts/push-relay.ts <bundle> <manifest.json>
 *        bun scripts/push-relay.ts --dir <exchange-dir>      (every <name>.manifest.json with a <name>.bundle beside it)
 * Manifest: { sender, repo: "owner/name", branch: "agent/<sender>/<topic>", title, body }
 * Environment (trusted host only): RELAY_BOT_EMAIL (noreply identity of the bot), RELAY_MERGE_BOT (assignee login),
 * RELAY_IDENTITIES (path to JSON { "<sender>": ["<noreply email>"] }), RELAY_LOG (log file), RELAY_MAX_BUNDLE_BYTES.
 * The git and gh credentials come from the host's own environment and are never read or printed here.
 */
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GuardError, runGuard } from "./publish-guard.ts";

export interface Manifest { sender: string; repo: string; branch: string; title: string; body: string }
export type Runner = (cmd: string, args: string[], cwd?: string) => { code: number; out: string };
export interface RelayConfig {
  botEmail: string;
  mergeBot: string;
  identities: Record<string, string[]>;
  logPath: string;
  maxBundleBytes: number;
  /** Where target repositories are fetched from: `<remoteBase>/<owner/name>.git`. */
  remoteBase: string;
  run?: Runner;
}
export interface Result { ok: boolean; detail: string; checks: string[] }

const SAFE_NAME = /^[a-z0-9][a-z0-9-]*$/;
const SAFE_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_BRANCH = /^[A-Za-z0-9._\/-]+$/;
const GIT = ["-c", "core.hooksPath=/dev/null", "-c", "transfer.fsckObjects=true"];

const defaultRun: Runner = (cmd, args, cwd) => {
  const p = Bun.spawnSync([cmd, ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return { code: p.exitCode ?? 1, out: p.stdout.toString() + p.stderr.toString() };
};

class Refuse extends Error {}

export function relay(bundle: string, m: Manifest, cfg: RelayConfig): Result {
  const run = cfg.run ?? defaultRun;
  const checks: string[] = [];
  let head = "-";
  let result: Result;
  const work = mkdtempSync(join(tmpdir(), "push-relay-"));
  const git = (args: string[], cwd = work) => run("git", [...GIT, ...args], cwd);
  const must = (args: string[], what: string, cwd = work) => {
    const r = git(args, cwd);
    if (r.code !== 0) throw new Refuse(what + ": " + r.out.trim().split("\n").slice(-3).join(" | "));
    return r.out.trim();
  };
  try {
    if (!m || [m.sender, m.repo, m.branch, m.title, m.body].some((v) => typeof v !== "string" || v === "")) throw new Refuse("manifest needs sender, repo, branch, title and body");
    if (!SAFE_NAME.test(m.sender)) throw new Refuse("invalid sender name");
    if (!SAFE_REPO.test(m.repo)) throw new Refuse("invalid repository");
    const prefix = "agent/" + m.sender + "/";
    if (!m.branch.startsWith(prefix) || m.branch.length === prefix.length || !SAFE_BRANCH.test(m.branch) || m.branch.includes("..") || m.branch.endsWith(".lock") || m.branch.endsWith("/") || m.branch.includes("//")) {
      throw new Refuse("branch must be " + prefix + "<topic>");
    }
    checks.push("manifest");
    if (/[^\x00-\x7f]/.test(m.title + m.body)) throw new Refuse("title and body must be English (ASCII) text");
    checks.push("english-text");
    if (!existsSync(bundle) || statSync(bundle).size > cfg.maxBundleBytes) throw new Refuse("bundle missing or larger than " + cfg.maxBundleBytes + " bytes");
    checks.push("size");

    must(["clone", "--quiet", "--no-tags", cfg.remoteBase + "/" + m.repo + ".git", "."], "cannot fetch the target repository");
    const base = must(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], "cannot find the default branch");
    const baseName = base.replace(/^origin\//, "");
    if (m.branch === baseName) throw new Refuse("the default branch is never pushed");
    if (git(["ls-remote", "--exit-code", "--heads", "origin", m.branch]).code === 0) throw new Refuse("branch already exists on the remote; no update or force");
    must(["bundle", "verify", bundle], "bundle does not verify");
    const heads = must(["bundle", "list-heads", bundle], "cannot list bundle refs").split("\n").filter(Boolean).map((l) => l.split(" ")[1]);
    if (heads.length !== 1 || heads[0] !== "refs/heads/" + m.branch) throw new Refuse("bundle must update exactly refs/heads/" + m.branch);
    checks.push("refs");
    must(["fetch", "--quiet", bundle, "refs/heads/" + m.branch + ":refs/relay/incoming"], "cannot read the bundle");
    head = must(["rev-parse", "refs/relay/incoming"], "cannot read the bundle head");
    if (git(["merge-base", "--is-ancestor", base, "refs/relay/incoming"]).code !== 0) throw new Refuse("bundle is not built on the current default branch");
    if (must(["rev-list", "--count", base + "..refs/relay/incoming"], "cannot count commits") === "0") throw new Refuse("bundle adds no commits");
    checks.push("fast-forward");

    const changes = must(["diff", "--raw", "--no-renames", base, "refs/relay/incoming"], "cannot diff").split("\n").filter(Boolean);
    for (const c of changes) {
      const path = c.split("\t")[1] ?? "";
      const modes = c.split("\t")[0].split(" ");
      if (modes[0] === ":160000" || modes[1] === "160000" || /(^|\/)\.gitmodules$/.test(path) || /(^|\/)(\.githooks|\.husky|\.git)\//.test(path)) throw new Refuse("submodule or hook change refused: " + path);
    }
    checks.push("no-submodule-or-hook");

    const allowed = new Set([cfg.botEmail, ...(cfg.identities[m.sender] ?? [])]);
    for (const e of must(["log", base + "..refs/relay/incoming", "--format=%ae%n%ce"], "cannot read commit identities").split("\n").filter(Boolean)) {
      if (!allowed.has(e)) throw new Refuse("commit identity not allowed for " + m.sender);
    }
    checks.push("identity");

    must(["checkout", "--quiet", "--detach", "refs/relay/incoming"], "cannot check out the bundle");
    let findings;
    try { findings = runGuard({ repo: work, publicMode: true, history: true }); } catch (e) { throw new Refuse("publish guard could not run: " + (e instanceof GuardError || e instanceof Error ? e.message : String(e))); }
    const errors = findings.filter((f) => f.level === "error");
    if (errors.length > 0) throw new Refuse("publish guard: " + errors.map((f) => f.rule + " " + f.where + " - " + f.detail).join("; "));
    checks.push("publish-guard");

    must(["push", "--porcelain", "origin", "refs/relay/incoming:refs/heads/" + m.branch], "push failed");
    checks.push("pushed");
    const pr = run("gh", ["pr", "create", "--draft", "--repo", m.repo, "--base", baseName, "--head", m.branch, "--title", m.title, "--body", m.body, "--assignee", cfg.mergeBot], work);
    if (pr.code !== 0) {
      const del = git(["push", "origin", "--delete", m.branch]);
      checks.push(del.code === 0 ? "branch-removed" : "branch-removal-failed");
      throw new Refuse("the pull request failed, " + (del.code === 0 ? "pushed branch removed: " : "pushed branch could NOT be removed: ") + pr.out.trim().split("\n").slice(-2).join(" | "));
    }
    const url = pr.out.trim().split("\n").pop() ?? "";
    checks.push("draft-pr");
    const auto = run("gh", ["pr", "merge", "--auto", "--squash", "--repo", m.repo, url], work);
    checks.push(auto.code === 0 ? "auto-merge" : "auto-merge-failed");
    result = { ok: true, detail: url, checks };
  } catch (e) {
    result = { ok: false, detail: e instanceof Refuse ? e.message : "internal error: " + (e instanceof Error ? e.message : String(e)), checks };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  const line = JSON.stringify({ at: new Date().toISOString(), sender: m?.sender ?? "-", branch: m?.branch ?? "-", head, checks: result.checks, outcome: result.ok ? "pushed" : "refused", detail: result.detail });
  appendFileSync(cfg.logPath, line + "\n");
  return result;
}

function configFromEnv(): RelayConfig {
  const need = (k: string) => process.env[k] ?? (console.error("missing environment variable " + k), process.exit(2));
  const idFile = process.env.RELAY_IDENTITIES;
  return {
    botEmail: need("RELAY_BOT_EMAIL"),
    mergeBot: need("RELAY_MERGE_BOT"),
    identities: idFile ? (() => { try { return JSON.parse(readFileSync(idFile, "utf8")); } catch { console.error("RELAY_IDENTITIES is not readable JSON"); return process.exit(2); } })() : {},
    logPath: process.env.RELAY_LOG ?? "push-relay.log",
    maxBundleBytes: Number(process.env.RELAY_MAX_BUNDLE_BYTES ?? 20 * 1024 * 1024),
    remoteBase: process.env.RELAY_REMOTE_BASE ?? "https://github.com",
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const cfg = configFromEnv();
  const handle = (bundle: string, manifestPath: string) => {
    let m: Manifest;
    try { m = JSON.parse(readFileSync(manifestPath, "utf8")); } catch { m = {} as Manifest; }
    return relay(bundle, m, cfg);
  };
  if (args[0] === "--dir" && args[1]) {
    for (const f of readdirSync(args[1]).filter((n) => n.endsWith(".manifest.json"))) {
      const stem = join(args[1], f.slice(0, -".manifest.json".length));
      const r = handle(stem + ".bundle", join(args[1], f));
      writeFileSync(stem + ".result.json", JSON.stringify(r));
      renameSync(join(args[1], f), stem + ".manifest.done");
    }
  } else if (args.length === 2) {
    const r = handle(args[0], args[1]);
    console.log(r.ok ? r.detail : "refused: " + r.detail);
    process.exit(r.ok ? 0 : 1);
  } else {
    console.error("usage: bun scripts/push-relay.ts <bundle> <manifest.json> | --dir <exchange-dir>");
    process.exit(2);
  }
}
