/**
 * The two host-side pieces a review job needs beyond the turn itself (#725): a read-only checkout of the
 * repository at exactly the reviewed head, and a way to post a review the agent wrote but never submitted.
 *
 * Both use only mechanisms the agent already has: git against the same clone source a work uses, and the review
 * action of the agent's own GitHub App, so authorship and the evidence check are unchanged.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleGithubTool } from "../tools/github-app";
import type { ReviewEvent } from "./consumer";

const FULL_SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** Stop a repository's own configuration from naming a program for Git to run, as the work workspace does. */
const NEUTRAL = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never"];

function gitEnv(home: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "https:ssh:file",
  };
}

function git(cwd: string, home: string, args: string[]): { ok: boolean; out: string } {
  const result = Bun.spawnSync(["git", ...NEUTRAL, ...args], { cwd, env: gitEnv(home) });
  return { ok: result.exitCode === 0, out: result.stdout.toString().trim() };
}

export interface ReviewTree {
  dir: string;
  dispose(): void;
}

/**
 * A checkout of `repo` at exactly `headSha`, made fresh for one review turn and removed afterwards. Any failure
 * returns null: the review then runs from the diff alone, which is what it did before #725.
 *
 * The clone source is the work loop's `cloneUrl` (an https URL or a local path), so no new credential or network
 * path is introduced. The turn may only read it: the CLI adds it to `readOnlyRoots` and blocks writes.
 */
export function reviewTreePreparer(cloneUrl: (repo: string) => string): (input: { repo: string; headSha: string }) => Promise<ReviewTree | null> {
  return async ({ repo, headSha }) => {
    if (!REPO.test(repo) || !FULL_SHA.test(headSha)) return null;
    let root: string;
    try {
      root = mkdtempSync(join(tmpdir(), "anima-review-tree-"));
    } catch {
      return null;
    }
    const dir = join(root, "tree");
    const home = join(root, "home");
    const dispose = () => rmSync(root, { recursive: true, force: true });
    const giveUp = (): null => {
      try { dispose(); } catch { /* the tree is unusable either way */ }
      return null;
    };
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const url = cloneUrl(repo);
      if (!git(dir, home, ["init", "-q", "--template="]).ok) return giveUp();
      // A server that allows fetching a commit by id needs one round trip; otherwise take the branches and pick
      // the job's head out of them. Either way the checkout is detached at exactly `headSha`.
      const fetched = git(dir, home, ["fetch", "-q", "--no-tags", "--depth", "1", "--", url, headSha]).ok
        || git(dir, home, ["fetch", "-q", "--no-tags", "--", url, "+refs/heads/*:refs/remotes/anima/*"]).ok;
      if (!fetched) return giveUp();
      if (!git(dir, home, ["checkout", "-q", "--detach", headSha]).ok) return giveUp();
      if (git(dir, home, ["rev-parse", "HEAD"]).out !== headSha) return giveUp();
      return { dir, dispose };
    } catch {
      return giveUp();
    }
  };
}

export interface PostReviewInput {
  agent: string;
  repo: string;
  pr: number;
  headSha: string;
  event: ReviewEvent;
  body: string;
}

/**
 * Posts a review through the claiming agent's own GitHub App, with the same review action its tool would call.
 * Only text the agent wrote in the turn reaches this function, unchanged; a refusal or an error is thrown so the
 * consumer can record the failure reason. The body is never logged here.
 */
export function reviewPoster(handle: typeof handleGithubTool = handleGithubTool): (input: PostReviewInput) => Promise<void> {
  return async ({ agent, repo, pr, event, body }) => {
    const out = await handle(
      { action: "review", repo, pr, event, body },
      { agentName: agent, policy: { allowedTools: ["anima_github"], allowedRoots: [], readOnlyRoots: [] } },
    );
    let status: unknown;
    try {
      status = (JSON.parse(out) as { status?: unknown }).status;
    } catch {
      status = undefined;
    }
    if (status !== "ok") throw new Error(String(out).slice(0, 300));
  };
}
