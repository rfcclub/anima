#!/usr/bin/env bun
/**
 * CI entry point for agent provenance and cross-agent review.
 *
 *   bun scripts/agent-provenance.ts generate        # rewrite allowed_signers from data/agent-signers.json
 *   bun scripts/agent-provenance.ts signers [<file>] [<registry>] # fail when a committed file is out of date
 *   bun scripts/agent-provenance.ts commits <branch> <base>[ <head>]
 *   bun scripts/agent-provenance.ts review <branch> <paths-file> <approvals-json>
 *
 * Run this from the trusted base revision, not from the pull request: the registry and the policy are
 * read from the checkout this file lives in, and the pull request only supplies the commits, paths and
 * reviews being inspected. The policy itself lives in src/review-loop/agent-provenance.ts. This file
 * only reads Git and GitHub-provided facts and prints findings; it never holds a key and never prints a
 * secret.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { classifyReviewPath } from "../src/review-loop/eligibility";
import {
  agentOfBranch, auditAgentReview, auditAllowedSigners, auditCommits, renderAllowedSigners,
  type AgentSigners, type CommitFacts,
} from "../src/review-loop/agent-provenance";

export interface Context { root: string; registry: AgentSigners; signersPath: string }
const ROOT = join(import.meta.dir, "..");

/**
 * Load the trust root: the registry (`data/agent-signers.json`) of the checkout this script lives in.
 * `root` is the repository Git facts are read from; CI points it at the candidate head while the script
 * itself, the policy it imports and the registry stay in the trusted base checkout. A pull request is
 * then only inspected data: its commits are fetched into that repository and read, never executed.
 */
export function loadContext(trustRoot: string, root = trustRoot): Context {
  return {
    root,
    registry: JSON.parse(readFileSync(join(trustRoot, "data/agent-signers.json"), "utf8")) as AgentSigners,
    signersPath: join(trustRoot, "allowed_signers"),
  };
}
export const context: Context = loadContext(ROOT);

/**
 * A candidate checkout to inspect alongside the trusted context: the pull request's own repository and
 * registry are never trusted, so only `root` moves. The registry and the policy stay the trusted ones.
 */
export function withCandidate(base: Context, root: string): Context {
  return { ...base, root };
}

/**
 * The repository the Git facts are read from: the trusted checkout by default. CI sets
 * `AGENT_PROVENANCE_REPO` to the candidate head's checkout, which is then inspected as data only.
 */
export function inspectedContext(env: Record<string, string | undefined> = process.env): Context {
  const root = env.AGENT_PROVENANCE_REPO;
  return root ? withCandidate(context, resolve(ROOT, root)) : context;
}

/**
 * The signer file verification trusts: rendered from the registry this run loaded, never the copy the
 * pull request carries. A committed `allowed_signers` can only be a report (see `signers`), because a
 * pull request that edits it could otherwise vouch for its own key.
 */
const trusted = new WeakMap<Context, { dir: string; path: string }>();
export function trustedSigners(ctx: Context): string {
  const existing = trusted.get(ctx);
  if (existing) return existing.path;
  const dir = mkdtempSync(join(tmpdir(), "anima-provenance-"));
  const path = join(dir, "allowed_signers");
  writeFileSync(path, renderAllowedSigners(ctx.registry));
  trusted.set(ctx, { dir, path });
  return path;
}

/** Remove the verification file a finished run rendered; tests call it, CI exits anyway. */
export function releaseTrustedSigners(ctx: Context): void {
  const entry = trusted.get(ctx);
  if (!entry) return;
  trusted.delete(ctx);
  rmSync(entry.dir, { recursive: true, force: true });
}

/** Git without ambient configuration; verification trusts the registry, not the committed file. */
export function git(ctx: Context, args: string[], allowFailure = false): string {
  const result = Bun.spawnSync(
    ["git", "-c", `gpg.ssh.allowedSignersFile=${trustedSigners(ctx)}`, ...args],
    { cwd: ctx.root, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } },
  );
  const out = result.stdout.toString();
  if (result.exitCode !== 0 && !allowFailure) {
    throw new Error(`git ${args[0]} failed: ${result.stderr.toString().trim().split("\n")[0] ?? ""}`);
  }
  return out;
}

/**
 * A merge whose tree equals the automatic merge of its two parents added nothing of its own and is skipped.
 * Any other merge (a hand resolution, a conflicted merge, an octopus) can carry content nobody reviewed,
 * so it is audited like a normal commit.
 */
function isCleanMerge(ctx: Context, sha: string): boolean {
  const parents = git(ctx, ["rev-list", "--parents", "-n", "1", sha]).trim().split(" ").slice(1);
  if (parents.length !== 2) return false;
  // A conflicted automatic merge still prints a tree on the first line while exiting non-zero, so only a
  // merge-tree that exits 0 describes a merge that added nothing of its own.
  let merged: string;
  try { merged = git(ctx, ["merge-tree", "--write-tree", parents[0]!, parents[1]!]).split("\n")[0]!.trim(); }
  catch { return false; }
  const tree = git(ctx, ["rev-parse", `${sha}^{tree}`]).trim();
  return merged !== "" && merged === tree;
}

const HEX_OID = /^[a-f0-9]{40,64}$/i;

/**
 * Commits reachable from another agent's local or remote branch ref (excluding `base`).
 * A fast-forward merge creates no 2-parent merge commit, so sibling commits stay on the
 * first-parent chain; checking sibling `<other-agent>/*` refs catches them.
 */
function siblingBranchCommits(ctx: Context, range: string, expectedAgent?: string): Set<string> {
  if (range.startsWith("-") || range.includes("...")) return new Set();
  const parts = range.split("..");
  if (parts.length !== 2) return new Set();
  const [base, head] = parts;
  if (!base || !head || base.startsWith("-") || head.startsWith("-")) return new Set();
  const headAgent = expectedAgent ?? agentOfBranch(branchName(head));
  if (!headAgent) return new Set();
  const baseOid = git(ctx, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`], true).trim();
  if (!HEX_OID.test(baseOid)) return new Set();
  const refLines = git(ctx, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/remotes"], true)
    .split("\n")
    .filter(Boolean);
  const siblingOids = new Set<string>();
  for (const line of refLines) {
    const space = line.lastIndexOf(" ");
    if (space <= 0) continue;
    const ref = line.slice(0, space);
    const oid = line.slice(space + 1).trim();
    if (!HEX_OID.test(oid)) continue;
    const stripped = ref.replace(/^refs\/heads\//, "").replace(/^refs\/remotes\/[^/]+\//, "");
    const owner = agentOfBranch(stripped);
    if (owner && owner !== headAgent) siblingOids.add(oid);
  }
  if (siblingOids.size === 0) return new Set();
  const out = git(ctx, ["rev-list", ...siblingOids, `^${baseOid}`], true);
  return new Set(out.split("\n").filter(Boolean));
}

/** Read the commits a branch adds on top of `base`, with their signature facts. */
export function readCommits(ctx: Context, range: string, expectedAgent?: string): CommitFacts[] {
  const firstParent = new Set(git(ctx, ["rev-list", "--first-parent", range]).split("\n").filter(Boolean));
  const siblingCommits = siblingBranchCommits(ctx, range, expectedAgent);
  const shas = git(ctx, ["rev-list", "--reverse", range]).split("\n").filter(Boolean).filter((sha) => !isCleanMerge(ctx, sha));
  return shas.map((sha) => {
    const status = git(ctx, ["log", "-1", "--format=%G?", sha]).trim();
    const signature = status === "G" ? "good" : status === "N" ? "none" : "bad";
    const message = git(ctx, ["log", "-1", "--format=%B", sha]);
    const key = git(ctx, ["log", "-1", "--format=%GK", sha]).trim();
    const facts: CommitFacts = { sha, message, signature, fingerprint: signature === "good" && key ? key : null };
    if (!firstParent.has(sha) || siblingCommits.has(sha)) facts.viaMerge = true;
    if (firstParent.has(sha) && siblingCommits.has(sha)) facts.viaSiblingRef = true;
    return facts;
  });
}

function report(problems: unknown[]): number {
  if (problems.length === 0) return 0;
  for (const problem of problems) console.error(`  ${typeof problem === "string" ? problem : JSON.stringify(problem)}`);
  return 1;
}

function generate(): number {
  const text = renderAllowedSigners(context.registry);
  writeFileSync(context.signersPath, text);
  console.log(`allowed_signers: ${text.trim().split("\n").length - 1} entries`);
  return 0;
}

/**
 * The committed file must be exactly what the registry renders; a stale copy is a failure, never a rewrite.
 * Both paths default to this checkout's copy. CI passes the candidate head's copy of both, because the
 * question this check answers is "is the committed allowed_signers stale?", and only the candidate's own
 * registry can answer it: the pull request that provisions a key registers it in that same commit, so
 * comparing against the trusted base registry would fail exactly the correct change and pass a stale file.
 *
 * Taking the registry from the candidate trusts it only for this report, never for a verdict: the file is
 * inert (verification always renders from the trusted registry into a temp dir), and an edit to
 * `data/agent-signers.json` is not on the auto-merge allowlist, so the `review` job already requires a
 * human maintainer for the pull request that would make a lying registry reach `master`.
 */
export function signers(path: string, registryPath?: string): number {
  let registry = context.registry;
  if (registryPath) {
    try { registry = JSON.parse(readFileSync(registryPath, "utf8")) as AgentSigners; }
    catch { console.error(`agent-provenance: cannot read the candidate registry at ${registryPath}`); return 1; }
  }
  let current = "";
  try { current = readFileSync(path, "utf8"); } catch { current = ""; }
  const result = auditAllowedSigners(current, registry);
  if (!result.ok) console.error("allowed_signers is out of date; run: bun scripts/agent-provenance.ts generate");
  return report(result.problems);
}

/** The plain branch name behind `origin/x`, `refs/remotes/origin/x` or `x`. */
export function branchName(ref: string): string {
  return ref.replace(/^refs\/remotes\//, "").replace(/^origin\//, "");
}

function commits(branch: string, base: string, head = branch): number {
  const name = branchName(branch);
  const agent = agentOfBranch(name);
  if (!agent) { console.log(`agent-provenance: ${branch} is not an agent branch; nothing to check`); return 0; }
  const signer = context.registry.agents[agent];
  // The commits come from the inspected checkout; the key that must have signed them comes from the
  // trusted registry, so a pull request cannot register a key of its own.
  const facts = readCommits(inspectedContext(), `${base}..${head}`, agent);
  const result = auditCommits(agent, signer?.publicKey ?? null, facts);
  console.log(`agent-provenance: ${facts.length} commit(s) on ${branch} for ${agent}`);
  return report(result.problems);
}

export function review(branch: string, pathsFile: string, approvalsFile: string): number {
  const apps: Record<string, string> = {};
  for (const [agent, signer] of Object.entries(context.registry.agents)) {
    if (signer.githubApp) apps[`${signer.githubApp}[bot]`.toLowerCase()] = agent;
  }
  const paths = JSON.parse(readFileSync(pathsFile, "utf8")) as string[];
  for (const path of paths) {
    if (classifyReviewPath(path) === "invalid") { console.error(`  invalid path ${JSON.stringify(path)}`); return 1; }
  }
  const approvals = JSON.parse(readFileSync(approvalsFile, "utf8")) as Array<{ login: string; state: string }>;
  const result = auditAgentReview({ branch: branchName(branch), maintainers: context.registry.maintainers, apps, paths, approvals });
  if (!result.required && result.ok) { console.log(`agent-review: ${branch} changes no protected path; nothing to check`); return 0; }
  return report(result.problems);
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  const arg = (index: number): string => {
    const value = rest[index];
    if (!value) throw new Error(`${command} needs argument ${index + 1}`);
    return value;
  };
  try {
    const code =
      command === "generate" ? generate()
      : command === "signers" ? signers(rest[0] ?? context.signersPath, rest[1])
      : command === "commits" ? commits(arg(0), arg(1), rest[2] ?? arg(0))
      : command === "review" ? review(arg(0), arg(1), arg(2))
      : 2;
    if (code === 2) { console.error("usage: agent-provenance.ts generate|signers|commits|review"); }
    process.exitCode = code;
  } catch (error) {
    console.error(`agent-provenance: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
