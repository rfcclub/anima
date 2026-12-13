/**
 * The two host-side pieces a review job needs beyond the turn itself (#725): a read-only checkout of the
 * repository at exactly the reviewed head, and a way to post a review the agent wrote but never submitted.
 *
 * Both use only mechanisms the agent already has: git against the same clone source a work uses, and the review
 * action of the agent's own GitHub App, so authorship and the evidence check are unchanged.
 */
import { chownSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleGithubTool } from "../tools/github-app";
import { runFovea, type FoveaConfig } from "../work/fovea";
import type { ReviewEvent } from "./consumer";

const FULL_SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_BRANCH_REF = /^[A-Za-z0-9._/-]{1,128}$/;
/** Stop a repository's own configuration from naming a program for Git to run, as the work workspace does. */
const NEUTRAL = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never"];

function gitEnv(home: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "https:ssh:file",
  };
}

/** The unprivileged identity the Git child drops to when the host runs as root: `nobody`. */
const NOBODY = { uid: 65534, gid: 65534 } as const;

/**
 * The identity the Git child runs as (#725). Never implicit: the spawn names it explicitly, so a Git child cannot
 * inherit more privilege than the checkout needs. A host that is not root runs Git as itself, which is the same
 * identity that owns the tree; a root host drops to `nobody`, so the fetch and the checkout can write only inside
 * the tree handed to them and not `/tmp`, `/` or the host's own files.
 *
 * Parameterised on the host id so the decision is testable without a root account.
 */
export function gitPrivileges(getuid = process.getuid?.(), getgid = process.getgid?.()): { uid?: number; gid?: number; drop: boolean } {
  if (getuid === 0) return { ...NOBODY, drop: true };
  return {
    ...(getuid === undefined ? {} : { uid: getuid }),
    ...(getgid === undefined ? {} : { gid: getgid }),
    drop: false,
  };
}

/** Git off the event loop: a fetch is network I/O, and the claim's heartbeats must keep running during it. */
async function git(cwd: string, home: string, args: string[], signal?: AbortSignal): Promise<{ ok: boolean; out: string; err: string }> {
  const { drop: _drop, ...privileges } = gitPrivileges();
  const proc = Bun.spawn(["git", ...NEUTRAL, ...args], {
    cwd, env: gitEnv(home), stdin: "ignore", stdout: "pipe", stderr: "pipe", signal, ...privileges,
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { ok: code === 0, out: out.trim(), err: err.trim() };
}

/** Why a checkout could not be prepared: the step that failed and Git's own message, safe to log. */
export interface ReviewTreeFailure { step: string; detail: string }

/** Git's message with every URL credential and token shape removed, and bounded: it goes to the server log. */
export function redactGitDetail(text: string): string {
  return text
    .replace(/\/\/[^/@\s]+@/g, "//***@")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g, "***")
    .replace(/\s+/g, " ")
    .slice(-300);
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
export function reviewTreePreparer(cloneUrl: (repo: string) => string, onFailure?: (reason: ReviewTreeFailure) => void): (input: { repo: string; headSha: string; baseRef?: string; signal?: AbortSignal }) => Promise<ReviewTree | null> {
  return async ({ repo, headSha, baseRef, signal }) => {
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
    const giveUp = (step = "unknown", detail = ""): null => {
      try { dispose(); } catch { /* the tree is unusable either way */ }
      try { onFailure?.({ step, detail: redactGitDetail(detail) || "no message" }); } catch { /* a logger must not change the outcome */ }
      return null;
    };
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      mkdirSync(home, { recursive: true, mode: 0o700 });
      // A root host runs Git as `nobody`: the tree, the home and the temporary root are that identity's, so the
      // child can still write its own clone — and nothing outside it (#725).
      if (gitPrivileges().drop) {
        for (const owned of [root, dir, home]) chownSync(owned, NOBODY.uid, NOBODY.gid);
      }
      const url = cloneUrl(repo);
      const init = await git(dir, home, ["init", "-q", "--template="], signal);
      if (!init.ok) return giveUp("init", init.err);
      // A server that allows fetching a commit by id needs one round trip; otherwise take the branches and pick
      // the job's head out of them. Either way the checkout is detached at exactly `headSha`.
      const byId = await git(dir, home, ["fetch", "-q", "--no-tags", "--depth", "1", "--", url, headSha], signal);
      if (!byId.ok) {
        const branches = await git(dir, home, ["fetch", "-q", "--no-tags", "--", url, "+refs/heads/*:refs/remotes/anima/*"], signal);
        if (!branches.ok) return giveUp("fetch", branches.err || byId.err);
      }
      const checkout = await git(dir, home, ["checkout", "-q", "--detach", headSha], signal);
      if (!checkout.ok) return giveUp("checkout", checkout.err);
      // The reviewer must read the reviewed revision or nothing: a tree at another commit would be worse than none.
      const at = await git(dir, home, ["rev-parse", "HEAD"], signal);
      if (at.out !== headSha) return giveUp("verify", "the checkout is not at the reviewed head");
      // Best-effort base ref fetch so code-map `impact` has a local comparison target when opted in (#278).
      if (baseRef && SAFE_BRANCH_REF.test(baseRef) && !baseRef.includes("..") && !baseRef.startsWith("-") && !baseRef.startsWith("/") && !baseRef.endsWith(".")) {
        await git(dir, home, ["fetch", "-q", "--no-tags", "--depth", "1", "--", url, `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`], signal).catch(() => {});
      }
      return { dir, dispose };
    } catch (error) {
      return giveUp("error", error instanceof Error ? error.message : String(error));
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
 *
 * The review is bound to the job's head (`commit_id`), and the tool refuses when the pull request has moved since
 * the claim: a verdict reached on the old checkout must never land on a newer revision.
 */
export function reviewPoster(handle: typeof handleGithubTool = handleGithubTool): (input: PostReviewInput) => Promise<void> {
  return async ({ agent, repo, pr, headSha, event, body }) => {
    if (!FULL_SHA.test(headSha)) throw new Error("the job head is not a full commit SHA; refusing to post a review against an unpinned revision");
    const out = await handle(
      { action: "review", repo, pr, event, body, commit_id: headSha },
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

export interface CreateReviewerImpactOptions {
  defaultBase?: string;
  repoBases?: Record<string, string>;
  tokens?: number;
  denyReadRoots?: string[];
  parentEnv?: Record<string, string | undefined>;
  sandboxBinary?: string;
  run?: typeof runFovea;
}

function verifyGitRef(cwd: string, ref: string): boolean {
  const proc = Bun.spawnSync(["git", ...NEUTRAL, "rev-parse", "--verify", "--quiet", "--end-of-options", ref], {
    cwd,
    env: gitEnv(cwd),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  return proc.exitCode === 0;
}

function resolveImpactBase(tree: string, rawBase: string): string {
  const tryOriginFirst = !rawBase.startsWith("origin/")
    && !rawBase.startsWith("refs/")
    && !rawBase.startsWith("HEAD")
    && !FULL_SHA.test(rawBase);
  if (tryOriginFirst && verifyGitRef(tree, `origin/${rawBase}`)) return `origin/${rawBase}`;
  if (verifyGitRef(tree, rawBase)) return rawBase;
  return tryOriginFirst ? `origin/${rawBase}` : rawBase;
}

/**
 * Compute an untrusted code-map `impact` summary for a prepared PR review checkout (#278).
 * Returns `null` when disabled, missing a valid base ref, or failing softly so reviews never abort.
 */
export function createReviewerImpact(
  codeMap: FoveaConfig,
  options: CreateReviewerImpactOptions = {},
): (input: { repo: string; pr: number; headSha: string; baseRef?: string; tree: string; signal?: AbortSignal }) => Promise<string | null> {
  const run = options.run ?? runFovea;
  const denyReadRoots = options.denyReadRoots ?? [];
  const parentEnv = options.parentEnv ?? process.env;
  const tokens = options.tokens ?? 900;
  return async ({ repo, baseRef, tree, signal }) => {
    if (!codeMap.enabled) return null;
    // Prefer the PR's actual base branch (fetched by reviewTreePreparer), then repoBases/defaultBase.
    const rawBase = baseRef ?? options.repoBases?.[repo.toLowerCase()] ?? options.defaultBase;
    if (!rawBase) return null;
    const targetBase = resolveImpactBase(tree, rawBase);
    let workRoot: string | null = null;
    try {
      workRoot = realpathSync(mkdtempSync(join(tmpdir(), "anima-review-impact-")));
      const tmp = join(workRoot, "tmp");
      const home = join(workRoot, "home");
      mkdirSync(tmp, { recursive: true, mode: 0o700 });
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const out = await run(
        { action: "impact", base: targetBase, tokens },
        {
          config: codeMap,
          tree,
          tmp,
          home,
          denyReadRoots,
          parentEnv,
          ...(signal ? { signal } : {}),
          ...(options.sandboxBinary ? { sandboxBinary: options.sandboxBinary } : {}),
        },
      );
      if (!out.trim() || out.startsWith("Error:")) return null;
      return out;
    } catch {
      return null;
    } finally {
      if (workRoot) {
        try { rmSync(workRoot, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  };
}
