#!/usr/bin/env bun
/**
 * CI entry point for agent provenance and cross-agent review.
 *
 *   bun scripts/agent-provenance.ts generate        # rewrite allowed_signers from data/agent-signers.json
 *   bun scripts/agent-provenance.ts signers         # fail when the committed file is out of date
 *   bun scripts/agent-provenance.ts commits <branch> <base>[ <remote>]
 *   bun scripts/agent-provenance.ts review <branch> <paths-file> <approvals-json>
 *
 * The policy itself lives in src/review-loop/agent-provenance.ts. This file only reads Git and
 * GitHub-provided facts and prints findings; it never holds a key and never prints a secret.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyReviewPath } from "../src/review-loop/eligibility";
import {
  agentOfBranch, auditAgentReview, auditAllowedSigners, auditCommits, renderAllowedSigners,
  type AgentSigners, type CommitFacts,
} from "../src/review-loop/agent-provenance";

export interface Context { root: string; registry: AgentSigners; signersPath: string }
const ROOT = join(import.meta.dir, "..");
export const context: Context = {
  root: ROOT,
  registry: JSON.parse(readFileSync(join(ROOT, "data/agent-signers.json"), "utf8")) as AgentSigners,
  signersPath: join(ROOT, "allowed_signers"),
};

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

/** Read the commits a branch adds on top of `base`, with their signature facts. */
export function readCommits(ctx: Context, range: string): CommitFacts[] {
  const shas = git(ctx, ["rev-list", "--reverse", range]).split("\n").filter(Boolean);
  return shas.map((sha) => {
    const status = git(ctx, ["log", "-1", "--format=%G?", sha]).trim();
    const signature = status === "G" ? "good" : status === "N" ? "none" : "bad";
    const message = git(ctx, ["log", "-1", "--format=%B", sha]);
    const key = git(ctx, ["log", "-1", "--format=%GK", sha]).trim();
    return { sha, message, signature, fingerprint: signature === "good" && key ? key : null } as CommitFacts;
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

/** The committed file must be exactly what the registry renders; a stale copy is a failure, never a rewrite. */
function signers(): number {
  let current = "";
  try { current = readFileSync(context.signersPath, "utf8"); } catch { current = ""; }
  const result = auditAllowedSigners(current, context.registry);
  if (!result.ok) console.error("allowed_signers is out of date; run: bun scripts/agent-provenance.ts generate");
  return report(result.problems);
}

/** The plain branch name behind `origin/x`, `refs/remotes/origin/x` or `x`. */
export function branchName(ref: string): string {
  return ref.replace(/^refs\/remotes\//, "").replace(/^origin\//, "");
}

function commits(branch: string, base: string, head: string): number {
  const name = branchName(branch);
  const agent = agentOfBranch(name);
  if (!agent) { console.log(`agent-provenance: ${branch} is not an agent branch; nothing to check`); return 0; }
  const signer = context.registry.agents[agent];
  const facts = readCommits(context, `${base}..${head}`);
  const result = auditCommits(agent, signer?.publicKey ?? null, facts);
  console.log(`agent-provenance: ${facts.length} commit(s) on ${branch} for ${agent}`);
  return report(result.problems);
}

function review(branch: string, pathsFile: string, approvalsFile: string): number {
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
  if (!result.required) { console.log(`agent-review: ${branch} is not an agent branch; nothing to check`); return 0; }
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
      : command === "signers" ? signers()
      : command === "commits" ? commits(arg(0), arg(1), rest[2])
      : command === "review" ? review(arg(0), arg(1), arg(2))
      : 2;
    if (code === 2) { console.error("usage: agent-provenance.ts generate|signers|commits|review"); }
    process.exitCode = code;
  } catch (error) {
    console.error(`agent-provenance: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
