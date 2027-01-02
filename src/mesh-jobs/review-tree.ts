/**
 * The two host-side pieces a review job needs beyond the turn itself (#725): a read-only checkout of the
 * repository at exactly the reviewed head, and a way to post a review the agent wrote but never submitted.
 *
 * Both use only mechanisms the agent already has: git against the same clone source a work uses, and the review
 * action of the agent's own GitHub App, so authorship and the evidence check are unchanged.
 */
import { chownSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleGithubTool } from "../tools/github-app";
import { ApfsCloneError, cloneDirectoryApfs, isLinkedWorktree, isMacOs, isNormalRepository } from "../work/apfs-clone";
import { runFovea, type FoveaConfig } from "../work/fovea";
import { runFoveaLogged, type CodeMapRunRecord } from "../work/code-map-log";
import { redactSecrets } from "../work/publish-secrets";
import type { ReviewEvent } from "./consumer";

const FULL_SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_BRANCH_REF = /^[A-Za-z0-9._/-]{1,128}$/;
/** Stop a repository's own configuration from naming a program for Git to run, as the work workspace does. */
const NEUTRAL = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never"];

function gitEnv(home: string, allowProtocol = "https:ssh:file", extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: allowProtocol,
    ...extra,
  };
}

function basicAuth(token: string): string {
  return Buffer.from(`x-access-token:${token}`).toString("base64");
}

function redactGit(text: string, secrets: string[]): string {
  let clean = text;
  for (const s of secrets) {
    if (s) clean = clean.replaceAll(s, "[REDACTED]");
  }
  return redactSecrets(clean);
}

export function classifyGitFailure(stderr: string): "authentication refused" | "commit not found" | "network failure" | "git failed" {
  if (/authentication failed|could not read username|invalid username or password|access denied|\b401\b|\b403\b|repository .* not found|permission to .* denied/i.test(stderr)) {
    return "authentication refused";
  }
  if (/couldn't find remote ref|not our ref|did not send all necessary objects|bad object|not a valid object name|reference is not a tree|unable to read tree/i.test(stderr)) {
    return "commit not found";
  }
  if (/could not resolve host|failed to connect|connection refused|timed out|network is unreachable|\bssl\b|\btls\b/i.test(stderr)) {
    return "network failure";
  }
  return "git failed";
}

function isGithubHttpsUrl(url: string): boolean {
  return url.startsWith("https://github.com/");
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
async function git(
  cwd: string,
  home: string,
  args: string[],
  signal?: AbortSignal,
  opts?: { extraEnv?: Record<string, string>; allowProtocol?: string; secrets?: string[] },
): Promise<{ ok: boolean; out: string; err: string }> {
  const { drop: _drop, ...privileges } = gitPrivileges();
  const proc = Bun.spawn(["git", ...NEUTRAL, ...args], {
    cwd,
    env: gitEnv(home, opts?.allowProtocol, opts?.extraEnv),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal,
    ...privileges,
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const secrets = opts?.secrets ?? [];
  return { ok: code === 0, out: out.trim(), err: redactGit(err.trim(), secrets) };
}

export interface ReviewTree {
  dir: string;
  dispose(): void;
}

export interface ReviewTreePreparerOptions {
  baseDir?: string;
  platform?: NodeJS.Platform;
  cpBinary?: string;
  onCloneError?: (error: Error) => void;
  /** Mints a contents-read GitHub App installation token for a private clone (#1336). */
  tokenForRepo?: (input: { agent?: string; repo: string }) => Promise<string | null>;
  /** URLs eligible to receive the GitHub token via `http.extraheader`. Defaults to `https://github.com/`. */
  authUrlMatch?: (url: string) => boolean;
  /** Allowed Git protocols. Defaults strictly to `https:ssh:file`. */
  gitAllowProtocol?: string;
}

/**
 * A checkout of `repo` at exactly `headSha`, made fresh for one review turn and removed afterwards. Any failure
 * returns null: the review then runs from the diff alone, which is what it did before #725.
 *
 * The clone source is the work loop's `cloneUrl` (an https URL or a local path). For `https://github.com/...` URLs
 * a read-only installation token is passed via child environment (`http.extraheader`), never written to the URL,
 * `.git/config`, command arguments, or logs (#1336). The turn may only read the checkout.
 */
export function reviewTreePreparer(
  cloneUrl: (repo: string) => string,
  options: ReviewTreePreparerOptions = {},
): (input: {
  agent?: string;
  repo: string;
  headSha: string;
  baseRef?: string;
  signal?: AbortSignal;
  onError?: (message: string) => void;
}) => Promise<ReviewTree | null> {
  const allowProtocol = options.gitAllowProtocol ?? "https:ssh:file";
  const authUrlMatch = options.authUrlMatch ?? isGithubHttpsUrl;
  return async ({ agent, repo, headSha, baseRef, signal, onError }) => {
    if (!REPO.test(repo) || !FULL_SHA.test(headSha)) return null;
    let root: string;
    try {
      root = mkdtempSync(join(options.baseDir ?? tmpdir(), "anima-review-tree-"));
    } catch {
      onError?.("could not create temporary review directory");
      return null;
    }
    const dir = join(root, "tree");
    const home = join(root, "home");
    const dispose = () => rmSync(root, { recursive: true, force: true });
    const giveUp = (message?: string): null => {
      if (message) onError?.(message);
      try { dispose(); } catch { /* the tree is unusable either way */ }
      return null;
    };
    const secrets: string[] = [];
    let fetchEnv: Record<string, string> = {};
    const reportGit = (step: string, res: { err: string }): string => {
      const kind = classifyGitFailure(res.err);
      const detail = res.err.replace(/\s+/g, " ").trim().slice(0, 240);
      return detail ? `${kind} (${step}: ${detail})` : `${kind} (${step})`;
    };
    try {
      const url = cloneUrl(repo);
      const useMacOs = isMacOs(options.platform);
      const localExists = existsSync(url);
      if (options.tokenForRepo && authUrlMatch(url)) {
        try {
          const token = await options.tokenForRepo({ ...(agent ? { agent } : {}), repo });
          if (token) {
            const headerVal = basicAuth(token);
            secrets.push(token, headerVal);
            fetchEnv = {
              GIT_CONFIG_COUNT: "1",
              GIT_CONFIG_KEY_0: "http.extraheader",
              GIT_CONFIG_VALUE_0: `Authorization: Basic ${headerVal}`,
            };
          }
        } catch (err) {
          onError?.(`authentication refused (token error: ${redactGit(err instanceof Error ? err.message : String(err), secrets).slice(0, 200)})`);
        }
      }
      const gitOpts = { allowProtocol, secrets };
      const fetchOpts = { allowProtocol, extraEnv: fetchEnv, secrets };
      if (useMacOs && localExists && isLinkedWorktree(url)) {
        options.onCloneError?.(
          new ApfsCloneError("APFS clone requires a normal repository (.git directory), not a linked worktree"),
        );
        return giveUp("source repository is a linked worktree");
      }
      const fetchHead = async (): Promise<{ ok: boolean; err: string }> => {
        const first = await git(dir, home, ["fetch", "-q", "--no-tags", "--depth", "1", "--", url, headSha], signal, fetchOpts);
        if (first.ok) return first;
        const firstKind = classifyGitFailure(first.err);
        if (firstKind === "authentication refused" || firstKind === "network failure") return first;
        const second = await git(dir, home, ["fetch", "-q", "--no-tags", "--", url, "+refs/heads/*:refs/remotes/anima/*"], signal, fetchOpts);
        if (second.ok) return second;
        return { ok: false, err: second.err || first.err };
      };
      if (useMacOs && localExists && isNormalRepository(url)) {
        mkdirSync(home, { recursive: true, mode: 0o700 });
        try {
          await cloneDirectoryApfs(realpathSync(url), dir, {
            platform: options.platform,
            cpBinary: options.cpBinary,
            signal,
          });
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          options.onCloneError?.(error);
          return giveUp(redactGit(error.message, secrets).slice(0, 240));
        }
        rmSync(join(dir, ".git", "worktrees"), { recursive: true, force: true });
        if (gitPrivileges().drop) {
          for (const owned of [root, dir, home]) chownSync(owned, NOBODY.uid, NOBODY.gid);
        }
        const hasHead = (await git(dir, home, ["cat-file", "-e", `${headSha}^{tree}`], signal, gitOpts)).ok;
        if (!hasHead) {
          const fetched = await fetchHead();
          if (!fetched.ok) return giveUp(reportGit("fetch", fetched));
        }
        const config = await git(dir, home, ["config", "--null", "--list"], signal, gitOpts);
        if (!config.ok) return giveUp(reportGit("config", config));
        const hasExternalFilter = config.out.split("\0").some((entry) => {
          const key = entry.split("\n", 1)[0] ?? "";
          return /^filter\..+\.(?:clean|smudge|process)$/i.test(key);
        });
        if (hasExternalFilter) return giveUp("external git filter configured in source repository");
        const checked = await git(dir, home, ["checkout", "-q", "-f", "--detach", headSha], signal, gitOpts);
        if (!checked.ok) return giveUp(reportGit("checkout", checked));
        const cleaned = await git(dir, home, ["clean", "-qfd"], signal, gitOpts);
        if (!cleaned.ok) return giveUp(reportGit("clean", cleaned));
      } else {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        mkdirSync(home, { recursive: true, mode: 0o700 });
        // A root host runs Git as `nobody`: the tree, the home and the temporary root are that identity's, so the
        // child can still write its own clone — and nothing outside it (#725).
        if (gitPrivileges().drop) {
          for (const owned of [root, dir, home]) chownSync(owned, NOBODY.uid, NOBODY.gid);
        }
        const initRes = await git(dir, home, ["init", "-q", "--template="], signal, gitOpts);
        if (!initRes.ok) return giveUp(reportGit("init", initRes));
        // A server that allows fetching a commit by id needs one round trip; otherwise take the branches and pick
        // the job's head out of them. Either way the checkout is detached at exactly `headSha`.
        const fetched = await fetchHead();
        if (!fetched.ok) return giveUp(reportGit("fetch", fetched));
        const checked = await git(dir, home, ["checkout", "-q", "--detach", headSha], signal, gitOpts);
        if (!checked.ok) {
          const kind = classifyGitFailure(checked.err);
          const msg = kind === "git failed" ? `commit not found (checkout: ${checked.err.replace(/\s+/g, " ").trim().slice(0, 240)})` : reportGit("checkout", checked);
          return giveUp(msg);
        }
      }
      // The reviewer must read the reviewed revision or nothing: a tree at another commit would be worse than none.
      const rev = await git(dir, home, ["rev-parse", "HEAD"], signal, gitOpts);
      if (rev.out !== headSha) return giveUp("commit not found (HEAD did not match reviewed SHA)");
      // Best-effort base ref fetch so code-map `impact` has a local comparison target when opted in (#278).
      if (baseRef && SAFE_BRANCH_REF.test(baseRef) && !baseRef.includes("..") && !baseRef.startsWith("-") && !baseRef.startsWith("/") && !baseRef.endsWith(".")) {
        await git(dir, home, ["fetch", "-q", "--no-tags", "--depth", "1", "--", url, `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`], signal, fetchOpts).catch(() => {});
      }
      return { dir, dispose };
    } catch (err) {
      return giveUp(redactGit(err instanceof Error ? err.message : String(err), secrets).slice(0, 240));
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

/** Posts one plain comment on a pull request through the agent's own GitHub App (#1535). */
export function prCommenter(handle: typeof handleGithubTool = handleGithubTool): (input: { agent: string; repo: string; pr: number; body: string }) => Promise<void> {
  return async ({ agent, repo, pr, body }) => {
    const out = await handle(
      { action: "issue_comment", repo, issue: pr, body },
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
  /** Receives one record per code-map run. Defaults to a JSON line on console.info. */
  logCodeMap?: (record: CodeMapRunRecord) => void;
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
      const out = await runFoveaLogged(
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
        { caller: "review-impact", ...(options.logCodeMap ? { log: options.logCodeMap } : {}) },
        run,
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
