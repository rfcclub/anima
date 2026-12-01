/**
 * The real bindings of the host checkpoint commit (rfcclub/anima#682).
 *
 * `runHostCheckpoint` (publish-checkpoint.ts) takes every effect as a function; this module builds them for one work.
 * It reuses the host publish plumbing — the host-owned staging repository, the isolated Git invocation, the generated
 * excludes, the checks, the secret scan and the neutral identity — but it never pushes and never opens a pull request.
 * The commit is created in the staging repository and then adopted into the author's tree: the work branch is moved to
 * it and the work tree is left clean at it, so the next session starts from the committed work.
 *
 * Two write boundaries, both applied explicitly rather than left to the caller's runner. Every command that fills the
 * staging area (the bare repository, its index, the isolated commit) runs under a profile whose writable roots are the
 * work root and the staging area, because the staging area lives next to the work root, not inside it. Only the
 * adoption into the author's tree runs under the narrower profile: the work root alone.
 */

import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHostCommit } from "./publish-commit";
import { judgeCheckpointTree, runHostCheckpoint, type CheckpointResult, type HostCheckpointCommit } from "./publish-checkpoint";
import { fetchBase, fetchCommit, recordHostBranch, type GitRun } from "./publish-stage";
import { GENERATED_EXCLUDES, isolatedGit, snapshotChange, type IsolatedGit } from "./publish-snapshot";
import { spawnGitSync } from "./publish-host";
import { sandboxCommand } from "./sandbox";
import type { WorkRecord } from "./store";

const MAX_READ_BYTES = 2_000_000;
/** Tries for the tip read-and-stage pair: a branch moved or deleted between them is a transient race. */
const TIP_ATTEMPTS = 3;
/** Options that stop the author's repository configuration from naming a program for Git to run. */
const NEUTRAL = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never"];

export interface HostCheckpointDeps {
  /**
   * A raw runner for `git <args>` in `cwd` with exactly `env`; throws on a non-zero exit. Tests inject it to observe or
   * perturb a command. Production leaves it absent so every command goes through the staging write sandbox below.
   */
  spawnGit?: (args: string[], options: { cwd: string; env: Record<string, string> }) => string;
  /** The commit the work branched from, read from the author's Git directory (the diff baseline only). */
  baseSha: (work: WorkRecord) => string;
  /** Roots the sandboxed calls may not read (credentials, agent substrate secrets). */
  denyReadRoots?: string[];
  /**
   * Wraps an argv in the write sandbox that confines the adoption to the work root. Tests inject the identity, because
   * `sandbox-exec` cannot apply a profile on every host (the binary exists but exits 71 there).
   */
  wrap?: (argv: string[]) => string[];
  /**
   * Wraps an argv in the write sandbox of the staging area: the work root and the two host directories beside it. The
   * staging area must exist before this is used, which `createHostCheckpoint` makes sure of. Tests inject the identity.
   */
  stagingWrap?: (argv: string[]) => string[];
}

/** Runs a fully-formed argv (already naming the binary) without a shell; failures throw a generic error. */
function spawnArgv(argv: string[], args: string[], options: { cwd: string; env: Record<string, string> }): string {
  const child = Bun.spawnSync(argv, { cwd: options.cwd, env: options.env, stdout: "pipe", stderr: "pipe" });
  if (child.exitCode !== 0) throw new Error(`git ${args[0] ?? ""} failed (${child.exitCode})`);
  return child.stdout.toString();
}

/** Build the checkpoint commit factory. */
export function createHostCheckpoint(deps: HostCheckpointDeps): HostCheckpointCommit {
  const raw = deps.spawnGit ?? spawnGitSync;
  return (input) => {
    const { work } = input;
    const tree = join(work.root, "tree");
    const authorGitDir = join(work.root, "git");
    const bare = `${work.root}.push.git`;
    const emptyHooks = `${work.root}.empty-hooks`;
    const baseEnv = { PATH: process.env.PATH ?? "", LANG: process.env.LANG ?? "C" };
    const plainEnv = { ...baseEnv, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
    const denyRead = deps.denyReadRoots ?? [];
    // The staging area is a sibling of the work root, so it needs its own writable root: the work-root-only profile
    // would refuse every write into it. Both directories are created before the profile is built.
    const stagingWrap = deps.stagingWrap ??
      ((argv: string[]) => sandboxCommand({ writableRoots: [work.root, bare, emptyHooks], denyReadRoots: denyRead }, argv));
    // The adoption only ever writes inside the work root, and it runs the author's Git with the neutral options that
    // keep its hooks and fsmonitor out of the way: a `reference-transaction` hook would otherwise run on the update-ref.
    const wrap = deps.wrap ??
      ((argv: string[]) => sandboxCommand({ writableRoots: [work.root], denyReadRoots: denyRead }, argv));
    // The default runner sandboxes every staging command; an injected runner is raw and used as it is.
    const spawn = deps.spawnGit ??
      ((args: string[], options: { cwd: string; env: Record<string, string> }) => spawnArgv(stagingWrap(["git", ...args]), args, options));
    const plain: GitRun = (args) => spawn(args, { cwd: work.root, env: plainEnv });
    // The wrapped argv already names the binary, so it goes to the raw runner: `spawn` adds `git` itself.
    const inTree = (args: string[]): string => spawnArgv(wrap(["git", ...NEUTRAL, ...args]), args, { cwd: tree, env: plainEnv });

    let base = "";
    /** The branch tip the checkpoint is parented on and that adoption may still see when it moves the branch. */
    let tip = "";
    let iso: IsolatedGit | undefined;
    let scannedTree = "";
    const run = (isolated: IsolatedGit, args: string[]): string =>
      spawn([...isolated.args, ...args], { cwd: tree, env: { ...isolated.env, ...baseEnv } });

    const checkpoint = async (guard: () => Promise<void>): Promise<CheckpointResult> => {
      try {
        // Both staging directories exist before the profile naming them is built (a profile refuses a missing root).
        if (!existsSync(bare)) {
          mkdirSync(bare, { recursive: true });
          plain(["init", "--bare", "-q", "--template=", bare]);
        }
        mkdirSync(emptyHooks, { recursive: true });
        if (readdirSync(emptyHooks).length > 0) throw new Error("hooks directory is not empty");
        base = deps.baseSha(work);
        fetchBase(plain, { bare, authorGitDir, base });
        iso = isolatedGit({ gitDir: bare, indexFile: join(bare, "host-index"), tree, emptyHooksDir: emptyHooks });
      } catch {
        return { checked: false, reason: "error", pushed: false };
      }

      let sha = "";
      return runHostCheckpoint({
        guard,
        ...(input.onCommitted ? { onCommitted: input.onCommitted } : {}),
        ...(input.onAdopted ? { onAdopted: input.onAdopted } : {}),
        fetchBase: () => {},
        judge: () => judgeCheckpointTree({
          snapshot: () => {
            const kept = snapshotChange(run, iso!, base, { exclude: GENERATED_EXCLUDES });
            // The scan reads the tree object the commit will hold, never the host index again.
            scannedTree = kept.treeHash;
            return kept;
          },
          readText: (path) => {
            try {
              if (!scannedTree) return undefined;
              const size = Number(run(iso!, ["cat-file", "-s", `${scannedTree}:${path}`]).trim());
              if (!Number.isSafeInteger(size) || size > MAX_READ_BYTES) return undefined;
              return run(iso!, ["cat-file", "blob", `${scannedTree}:${path}`]);
            } catch {
              return undefined;
            }
          },
        }),
        commit: (treeHash) => {
          // The parent is the branch tip, not the clone base: an earlier worker commit or checkpoint must stay an
          // ancestor of the work branch. `base` stays the diff baseline the snapshot and the checks are taken against.
          // The tip is read here, before the commit exists, so adoption can require the branch to still be at it.
          // The read and the staging are two commands: the branch may be moved or deleted between them by another
          // writer, which is a transient race, not a reason to block the work. A bounded retry re-reads the tip.
          for (let attempt = 1; ; attempt += 1) {
            try {
              tip = inTree(["rev-parse", "--verify", `refs/heads/${work.branch}^{commit}`]).trim();
              fetchCommit(plain, { bare, authorGitDir, sha: tip, name: "tip" });
              break;
            } catch (error) {
              // Only the last attempt is terminal: an absent branch after the retries is a refused checkpoint.
              if (attempt >= TIP_ATTEMPTS) throw error;
            }
          }
          sha = createHostCommit(run, { iso: iso!, treeHash, base: tip, issue: work.issue, workId: work.workId });
          return sha;
        },
        adopt: (commit, record) => {
          // The head is recorded in the staging repository, then the object is fetched back into the author's Git
          // directory under a host ref (a fetch may not update the branch it has checked out), and only then are the
          // work branch and the work tree moved to it. No push: the remote never sees this commit.
          recordHostBranch(plain, { bare, branch: work.branch, sha: commit });
          inTree(["-c", "protocol.file.allow=always", "fetch", "-q", "--no-tags", "--no-write-fetch-head", bare,
            `+refs/heads/${work.branch}:refs/host/checkpoint`]);
          // Compare and swap: a branch that moved under the commit is not overwritten (the caller blocks the work).
          inTree(["update-ref", `refs/heads/${work.branch}`, commit, tip]);
          // The branch holds the commit from here on: record it durably before the tree is reset, so a host that
          // dies in the rest of the adoption leaves the event the next session recognises (rfcclub/anima#682).
          record(commit);
          inTree(["reset", "-q", "--mixed", commit]);
          const head = inTree(["rev-parse", "HEAD"]).trim();
          if (head !== commit) throw new Error("checkpoint not adopted");
        },
      });
    };
    return checkpoint(input.guard);
  };
}
