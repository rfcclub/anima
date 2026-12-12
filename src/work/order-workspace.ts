/**
 * Shared object-store worktrees and Backops cleanup for pullable work orders (#917).
 *
 * Instead of cloning the repository and installing dependencies per work directory,
 * orders share:
 *   <workRootBase>/_shared/repos/<owner>/<repo>.git   (shared bare object store)
 *   <workRootBase>/_shared/pkg-store                   (shared package store/cache dir)
 *   <workRootBase>/orders/<orderId>/tree               (lightweight git worktree)
 *   <workRootBase>/orders/<orderId>/tmp
 *   <workRootBase>/orders/<orderId>/home
 *
 * Backops removes a worktree directory once its order transitions to `done` or `dropped`.
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { WorkOrderQueue } from "./order-queue";

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ORDER_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const NEUTRAL_GIT = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "protocol.ext.allow=never",
];

export interface PrepareOrderWorkspaceInput {
  workRootBase: string;
  orderId: string;
  repo: string;
  /** Clone URL or local bare/repo path used to populate/refresh the shared object store. */
  source: string;
  branch: string;
  base?: string;
  /**
   * When true, require `origin/<branch>` to exist and start from it (used by `resolve-review`).
   * When omitted, still prefers `origin/<branch>` when present so existing PR commits are preserved.
   */
  resumeBranch?: boolean;
  /** Optional existing node_modules directory to symlink into the new worktree. */
  sharedNodeModulesDir?: string;
}

export interface OrderWorkspace {
  orderId: string;
  sharedObjectStore: string;
  sharedPackageStore: string;
  root: string;
  tree: string;
  tmp: string;
  home: string;
  branch: string;
  env: Record<string, string>;
}

export interface CleanupWorktreesResult {
  removed: string[];
  skipped: string[];
  errors: string[];
}

function runGit(cwd: string, home: string, args: string[]): { ok: boolean; out: string; err: string } {
  const proc = Bun.spawnSync(["git", ...NEUTRAL_GIT, ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ALLOW_PROTOCOL: "https:ssh:file",
    },
  });
  return {
    ok: proc.exitCode === 0,
    out: proc.stdout.toString().trim(),
    err: proc.stderr.toString().trim(),
  };
}

function validateRepo(repo: string): [string, string] {
  if (!REPO_RE.test(repo)) throw new RangeError(`invalid repository: ${repo}`);
  const parts = repo.split("/");
  if (parts.length !== 2 || parts[0] === ".." || parts[1] === "..") {
    throw new RangeError(`invalid repository: ${repo}`);
  }
  return [parts[0]!, parts[1]!];
}

function validateOrderId(orderId: string): void {
  if (!ORDER_ID_RE.test(orderId) || orderId === "." || orderId === ".." || orderId.includes("..")) {
    throw new RangeError(`invalid orderId: ${orderId}`);
  }
}

function validateBranch(branch: string): void {
  if (!BRANCH_RE.test(branch) || branch.includes("..") || branch.endsWith(".lock")) {
    throw new RangeError(`invalid branch name: ${branch}`);
  }
}

/** Shared bare object store path for a repository under `<workRootBase>/_shared/repos`. */
export function sharedObjectStorePath(workRootBase: string, repo: string): string {
  const [owner, name] = validateRepo(repo);
  return join(resolve(workRootBase), "_shared", "repos", owner, `${name}.git`);
}

/** Shared package store/cache directory shared across all orders under `<workRootBase>/_shared/pkg-store`. */
export function sharedPackageStorePath(workRootBase: string): string {
  return join(resolve(workRootBase), "_shared", "pkg-store");
}

/** Directory housing lightweight per-order worktree roots (`<workRootBase>/orders/<orderId>`). */
export function orderWorktreeRoot(workRootBase: string, orderId: string): string {
  validateOrderId(orderId);
  return join(resolve(workRootBase), "orders", orderId);
}

/**
 * Initializes or refreshes the shared bare Git object store for `repo`
 * so multiple order worktrees share objects without duplicating repository clones.
 */
export function ensureSharedObjectStore(input: {
  workRootBase: string;
  repo: string;
  source: string;
  home?: string;
}): string {
  const storePath = sharedObjectStorePath(input.workRootBase, input.repo);
  const home = input.home ?? join(resolve(input.workRootBase), "_shared", "home");
  mkdirSync(dirname(storePath), { recursive: true, mode: 0o700 });
  mkdirSync(home, { recursive: true, mode: 0o700 });

  if (!existsSync(join(storePath, "HEAD"))) {
    const cloned = runGit(dirname(storePath), home, ["clone", "--bare", input.source, storePath]);
    if (!cloned.ok) {
      throw new Error(`failed to initialize shared object store for ${input.repo}: ${cloned.err || cloned.out}`);
    }
  } else {
    const setUrl = runGit(storePath, home, ["remote", "set-url", "origin", input.source]);
    if (!setUrl.ok) {
      runGit(storePath, home, ["remote", "add", "origin", input.source]);
    }
  }

  // Ensure origin/<branch> refs stay populated inside the bare object store.
  const fetched = runGit(storePath, home, [
    "fetch", "--prune", "origin", "+refs/heads/*:refs/remotes/origin/*",
  ]);
  if (!fetched.ok) {
    throw new Error(`failed to fetch shared object store for ${input.repo}: ${fetched.err || fetched.out}`);
  }
  return storePath;
}

/**
 * Creates (or reuses) a lightweight git worktree backed by the repo's shared object store
 * and configured with a shared package store path/symlink (#917).
 */
export function prepareOrderWorkspace(input: PrepareOrderWorkspaceInput): OrderWorkspace {
  validateOrderId(input.orderId);
  validateBranch(input.branch);
  const base = input.base ?? "master";
  validateBranch(base);

  const workRootBase = resolve(input.workRootBase);
  const root = orderWorktreeRoot(workRootBase, input.orderId);
  const tree = join(root, "tree");
  const tmp = join(root, "tmp");
  const home = join(root, "home");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  mkdirSync(home, { recursive: true, mode: 0o700 });

  const sharedObjectStore = ensureSharedObjectStore({
    workRootBase,
    repo: input.repo,
    source: input.source,
    home,
  });
  const sharedPackageStore = sharedPackageStorePath(workRootBase);
  mkdirSync(sharedPackageStore, { recursive: true, mode: 0o700 });

  if (existsSync(tree)) {
    const headBranch = runGit(tree, home, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (!headBranch.ok || headBranch.out !== input.branch) {
      throw new Error(
        `existing worktree ${tree} is on "${headBranch.out || "unknown"}", expected "${input.branch}"`,
      );
    }
    const headCommit = runGit(tree, home, ["rev-parse", "--verify", "HEAD^{commit}"]);
    if (!headCommit.ok) {
      throw new Error(`existing worktree ${tree} has an unreadable HEAD commit`);
    }
  } else {
    const remoteBranchRef = `refs/remotes/origin/${input.branch}`;
    const hasRemoteBranch = runGit(sharedObjectStore, home, ["rev-parse", "--verify", `${remoteBranchRef}^{commit}`]).ok;
    if (input.resumeBranch && !hasRemoteBranch) {
      throw new Error(`remote branch origin/${input.branch} not found in shared object store for ${input.repo}`);
    }

    const startPoint = hasRemoteBranch
      ? remoteBranchRef
      : runGit(sharedObjectStore, home, ["rev-parse", "--verify", `refs/remotes/origin/${base}^{commit}`]).ok
        ? `refs/remotes/origin/${base}`
        : base;

    const hasLocalBranch = runGit(sharedObjectStore, home, ["rev-parse", "--verify", `refs/heads/${input.branch}^{commit}`]).ok;
    if (hasLocalBranch) {
      const targetTip = runGit(sharedObjectStore, home, ["rev-parse", "--verify", `${startPoint}^{commit}`]);
      const localTip = runGit(sharedObjectStore, home, ["rev-parse", "--verify", `refs/heads/${input.branch}^{commit}`]);
      if (targetTip.ok && localTip.ok && targetTip.out !== localTip.out) {
        const fastForward = runGit(sharedObjectStore, home, ["merge-base", "--is-ancestor", localTip.out, targetTip.out]);
        if (!fastForward.ok) {
          throw new Error(`local branch ${input.branch} diverged from ${startPoint}; refusing to reset`);
        }
      }
      const checkedOut = runGit(sharedObjectStore, home, ["worktree", "add", "--checkout", tree, input.branch]);
      if (!checkedOut.ok) {
        throw new Error(`failed to attach worktree for ${input.orderId}: ${checkedOut.err || checkedOut.out}`);
      }
      if (targetTip.ok && localTip.ok && targetTip.out !== localTip.out) {
        const updated = runGit(tree, home, ["merge", "--ff-only", startPoint]);
        if (!updated.ok) {
          throw new Error(`failed to fast-forward ${input.branch} to ${startPoint}: ${updated.err || updated.out}`);
        }
      }
    } else {
      const added = runGit(sharedObjectStore, home, [
        "worktree", "add", "-b", input.branch, tree, startPoint,
      ]);
      if (!added.ok) {
        throw new Error(`failed to create worktree for ${input.orderId}: ${added.err || added.out}`);
      }
    }
  }

  if (input.sharedNodeModulesDir) {
    const sourceMods = resolve(input.sharedNodeModulesDir);
    if (!isAbsolute(sourceMods) || !existsSync(sourceMods)) {
      throw new Error(`shared node_modules source does not exist: ${input.sharedNodeModulesDir}`);
    }
    const targetMods = join(tree, "node_modules");
    if (!existsSync(targetMods) && !lstatSafeExists(targetMods)) {
      symlinkSync(sourceMods, targetMods);
    }
  }

  const pkgEnv: Record<string, string> = {
    PNPM_HOME: sharedPackageStore,
    PNPM_STORE_DIR: join(sharedPackageStore, "pnpm"),
    BUN_INSTALL_CACHE_DIR: join(sharedPackageStore, "bun-cache"),
  };
  mkdirSync(pkgEnv.PNPM_STORE_DIR!, { recursive: true, mode: 0o700 });
  mkdirSync(pkgEnv.BUN_INSTALL_CACHE_DIR!, { recursive: true, mode: 0o700 });

  return {
    orderId: input.orderId,
    sharedObjectStore,
    sharedPackageStore,
    root,
    tree,
    tmp,
    home,
    branch: input.branch,
    env: pkgEnv,
  };
}

function lstatSafeExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Backops cleanup (#917): removes worktree directories whose order state is `done` or `dropped`,
 * detaching each worktree cleanly from its repo's shared bare object store.
 * Active (`open` / `claimed`) orders and unrecognized directories are left untouched.
 */
export function cleanupFinishedOrderWorktrees(deps: {
  queue: WorkOrderQueue;
  workRootBase: string;
  dryRun?: boolean;
  /** Required to delete a `dropped` worktree that still holds uncommitted edits. */
  force?: boolean;
}): CleanupWorktreesResult {
  const workRootBase = resolve(deps.workRootBase);
  const ordersDir = join(workRootBase, "orders");
  const removed: string[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];
  if (!existsSync(ordersDir)) return { removed, skipped, errors };

  const sharedHome = join(workRootBase, "_shared", "home");
  mkdirSync(sharedHome, { recursive: true, mode: 0o700 });
  const touchedStores = new Set<string>();

  for (const entry of readdirSync(ordersDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const orderId = entry.name;
    if (!ORDER_ID_RE.test(orderId)) {
      skipped.push(orderId);
      continue;
    }
    const order = deps.queue.get(orderId);
    if (!order || (order.state !== "done" && order.state !== "dropped")) {
      skipped.push(orderId);
      continue;
    }

    const orderDir = join(ordersDir, orderId);
    const tree = join(orderDir, "tree");
    if (order.state === "dropped" && !deps.force && existsSync(tree)) {
      const status = runGit(tree, sharedHome, ["status", "--porcelain"]);
      if (!status.ok) {
        errors.push(`${orderId}: cannot inspect worktree status: ${status.err || status.out}`);
        continue;
      }
      if (status.out.length > 0) {
        errors.push(`${orderId}: dropped worktree has uncommitted changes; pass force to delete`);
        continue;
      }
    }

    if (deps.dryRun) {
      removed.push(orderId);
      continue;
    }

    try {
      const storePath = sharedObjectStorePath(workRootBase, order.repo);
      if (existsSync(join(storePath, "HEAD"))) {
        if (existsSync(tree)) {
          const removeArgs = deps.force
            ? ["worktree", "remove", "--force", tree]
            : ["worktree", "remove", tree];
          const detach = runGit(storePath, sharedHome, removeArgs);
          if (!detach.ok) {
            errors.push(`${orderId}: git worktree remove failed: ${detach.err || detach.out}`);
            continue;
          }
        }
        touchedStores.add(storePath);
      }
      rmSync(orderDir, { recursive: true, force: true });
      removed.push(orderId);
    } catch (error) {
      errors.push(`${orderId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  for (const storePath of touchedStores) {
    runGit(storePath, sharedHome, ["worktree", "prune"]);
  }

  return { removed, skipped, errors };
}
