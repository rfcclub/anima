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

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { ApfsCloneError, assertNormalRepository, cloneDirectoryApfsSync, isMacOs, separateGitDir } from "./apfs-clone";
import type { WorkOrderQueue } from "./order-queue";
import { defaultDenyReadRoots, sandboxCommand } from "./sandbox";
import { treeGit } from "./workspace";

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
  /** Optional host-owned normal repository template to APFS-clone on macOS. */
  templateDir?: string;
  /** Override platform detection for testing (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Override `cp` binary path for APFS clone testing (defaults to `"cp"`). */
  cpBinary?: string;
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
  archived: string[];
  skipped: string[];
  errors: string[];
}

/** Default cadence (1 hour) for the periodic Backops workspace cleanup job (#917). */
export const ORDER_BACKOPS_INTERVAL_MS = 60 * 60_000;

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

/** Upper bound for refreshing a working-clone source from its origin before the store reads it. */
const SOURCE_REFRESH_TIMEOUT_MS = 120_000;

/**
 * A source that is somebody's working clone keeps the branches of its origin in remote-tracking refs; its own branches
 * are only as new as the last checkout.
 */
const isWorkingClone = (source: string): boolean => existsSync(join(source, ".git"));
const TRACKING_REFSPEC = "+refs/remotes/origin/*:refs/remotes/origin/*";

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
    if (isAbsolute(input.source) && !existsSync(input.source)) {
      throw new Error(
        `no local clone of ${input.repo} at the configured source ${input.source}; clone it there or remove the repository from the work sources`,
      );
    }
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

  // A working clone (the production source) holds the pull request branches in its remote-tracking refs, as old as
  // its last fetch. Refresh it from its own origin first, with the normal environment so its credentials apply; a
  // refresh that fails (offline, rejected) leaves the store reading what the clone already has.
  const sourceIsWorkingClone = isWorkingClone(input.source);
  if (sourceIsWorkingClone) {
    Bun.spawnSync(["git", "-C", input.source, "fetch", "--prune", "origin"], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      timeout: SOURCE_REFRESH_TIMEOUT_MS,
      stdout: "ignore",
      stderr: "ignore",
    });
  }
  // Ensure origin/<branch> refs stay populated inside the bare object store: a bare source offers its branches
  // directly, a working clone offers them through its remote-tracking refs.
  runGit(storePath, home, ["config", "gc.pruneExpire", "never"]);
  const fetched = runGit(storePath, home, [
    "fetch", "--prune", "origin",
    sourceIsWorkingClone ? TRACKING_REFSPEC : "+refs/heads/*:refs/remotes/origin/*",
  ]);
  if (!fetched.ok) {
    throw new Error(`failed to fetch shared object store for ${input.repo}: ${fetched.err || fetched.out}`);
  }
  return storePath;
}

/**
 * Makes the order's own repository: its Git directory is `<root>/git` and it borrows objects from the shared store.
 * Everything a commit or a merge writes is therefore under the order root, the only place the author may write, and
 * the publisher stages the branch from `<root>/git` as it does for any work.
 */
function createOrderTree(args: {
  input: PrepareOrderWorkspaceInput;
  base: string;
  root: string;
  tree: string;
  home: string;
  sharedObjectStore: string;
}): void {
  const { input, base, root, tree, home, sharedObjectStore } = args;
  const sha = (ref: string): string | null => {
    const found = runGit(sharedObjectStore, home, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
    return found.ok ? found.out : null;
  };
  const remote = sha(`refs/remotes/origin/${input.branch}`);
  if (input.resumeBranch && !remote) {
    throw new Error(`remote branch origin/${input.branch} not found in shared object store for ${input.repo}`);
  }
  const upstream = remote ?? sha(`refs/remotes/origin/${base}`) ?? sha(base);
  // Progress an earlier order of this chain saved. It wins over an unpushed branch, and over the remote branch only
  // while it is still ahead of it: once the two have diverged the remote is what the pull request is.
  const saved = sha(`refs/heads/${input.branch}`);
  const savedWins = saved !== null && (remote === null
    || runGit(sharedObjectStore, home, ["merge-base", "--is-ancestor", remote, saved]).ok);
  const start = savedWins ? saved : upstream;
  if (!start) throw new Error(`no start commit for ${input.branch} in the shared object store for ${input.repo}`);

  const gitDir = join(root, "git");
  rmSync(tree, { recursive: true, force: true });
  rmSync(gitDir, { recursive: true, force: true });
  const step = (cwd: string, gitArgs: string[]): void => {
    const done = runGit(cwd, home, gitArgs);
    if (done.ok) return;
    // A half-made tree would be taken for an existing one on the next attempt.
    rmSync(tree, { recursive: true, force: true });
    rmSync(gitDir, { recursive: true, force: true });
    throw new Error(`failed to create worktree for ${input.orderId}: ${done.err || done.out}`);
  };
  const apfsTemplate = isMacOs(input.platform)
    ? (input.templateDir ?? (isWorkingClone(input.source) ? input.source : undefined))
    : undefined;
  if (apfsTemplate !== undefined) {
    assertNormalRepository(apfsTemplate);
    try {
      cloneDirectoryApfsSync(realpathSync(apfsTemplate), tree, {
        platform: input.platform,
        cpBinary: input.cpBinary,
      });
    } catch (err) {
      rmSync(tree, { recursive: true, force: true });
      rmSync(gitDir, { recursive: true, force: true });
      throw err instanceof ApfsCloneError ? err : new ApfsCloneError(err instanceof Error ? err.message : String(err), { cause: err });
    }
    separateGitDir(tree, gitDir);
    runGit(gitDir, home, ["config", "--unset-all", "core.worktree"]);
    step(tree, ["fetch", "-q", "--prune", "--no-tags", sharedObjectStore, "+refs/remotes/origin/*:refs/remotes/origin/*"]);
    step(tree, ["config", "--replace-all", "remote.origin.url", input.source]);
    // Without this a fetch by the author would put the working clone's own, stale branches over origin/*.
    if (isWorkingClone(input.source)) step(tree, ["config", "--replace-all", "remote.origin.fetch", TRACKING_REFSPEC]);
    if (!runGit(tree, home, ["cat-file", "-e", `${start}^{commit}`]).ok) {
      step(tree, ["fetch", "-q", "--no-tags", sharedObjectStore, start]);
    }
    const cfg = runGit(tree, home, ["config", "--null", "--list"]);
    if (!cfg.ok) {
      rmSync(tree, { recursive: true, force: true });
      rmSync(gitDir, { recursive: true, force: true });
      throw new Error(`failed to inspect Git configuration for ${input.orderId}`);
    }
    const hasExternalFilter = cfg.out.split("\0").some((entry) => {
      const key = entry.split("\n", 1)[0] ?? "";
      return /^filter\..+\.(?:clean|smudge|process)$/i.test(key);
    });
    if (hasExternalFilter) {
      rmSync(tree, { recursive: true, force: true });
      rmSync(gitDir, { recursive: true, force: true });
      throw new Error("automatic checkout refused: external Git filter is configured");
    }
    step(tree, ["checkout", "-q", "-f", "-B", input.branch, start]);
    step(tree, ["clean", "-qfd"]);
    return;
  }
  step(root, ["clone", "-q", "--shared", "--no-checkout", "--separate-git-dir", gitDir, "--", sharedObjectStore, tree]);
  step(tree, ["fetch", "-q", "--prune", "--no-tags", sharedObjectStore, "+refs/remotes/origin/*:refs/remotes/origin/*"]);
  step(tree, ["remote", "set-url", "origin", input.source]);
  // Without this a fetch by the author would put the working clone's own, stale branches over origin/*.
  if (isWorkingClone(input.source)) step(tree, ["config", "--replace-all", "remote.origin.fetch", TRACKING_REFSPEC]);
  step(tree, ["checkout", "-q", "-B", input.branch, start]);
}

/** Brings one commit of an order's repository into the host-owned store. The order's repository is never trusted. */
export function saveOrderCommit(input: { sharedObjectStore: string; root: string; home: string; ref: string }): { ok: boolean; err: string } {
  // Fetch into a private ref: git refuses to fetch into a branch that another worktree has checked out (#1114).
  // `update-ref` has no such restriction.
  const progressRef = `refs/order-progress/${basename(resolve(input.root))}`;
  const run = (args: string[]) => {
    const argv = sandboxCommand({ writableRoots: [input.sharedObjectStore], denyReadRoots: defaultDenyReadRoots() }, [
      "git", ...NEUTRAL_GIT, "-c", "protocol.file.allow=always", "-c", "transfer.fsckObjects=true", ...args,
    ]);
    const proc = Bun.spawnSync(argv, {
      cwd: input.sharedObjectStore,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: input.home, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    return { ok: proc.exitCode === 0, err: proc.stderr.toString().trim() };
  };
  const fetched = run(["fetch", "-q", "--no-tags", "--no-write-fetch-head", join(input.root, "git"), `+HEAD:${progressRef}`]);
  if (!fetched.ok) return fetched;
  const saved = run(["update-ref", input.ref, progressRef]);
  // The private ref only carries the commit across; left behind it would pin every checkpoint against gc.
  run(["update-ref", "-d", progressRef]);
  return saved;
}

/** `treeGit` that answers a failed result when the sandboxed git cannot start (no sandbox binary, missing tree). */
function safeTreeGit(root: string, home: string, args: string[], denyReadRoots: string[]) {
  try {
    return treeGit(root, home, args, denyReadRoots);
  } catch (e) {
    return { ok: false, out: "", err: e instanceof Error ? e.message : String(e) };
  }
}

/** Whether the commit `sha` is in the history of the order tree's HEAD. An unreadable or unknown commit is not. */
export function orderTreeContains(workspace: Pick<OrderWorkspace, "root" | "home">, sha: string): boolean {
  if (!/^[0-9a-f]{40}$/i.test(sha)) return false;
  return safeTreeGit(workspace.root, workspace.home, ["merge-base", "--is-ancestor", sha, "HEAD"], defaultDenyReadRoots()).ok;
}

/** The commit the order's tree is on now, or null when git cannot say. */
export function orderTreeHead(workspace: Pick<OrderWorkspace, "root" | "home">): string | null {
  try {
    const res = treeGit(workspace.root, workspace.home, ["rev-parse", "--verify", "HEAD^{commit}"], defaultDenyReadRoots());
    const sha = res.ok ? res.out.trim().toLowerCase() : "";
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch {
    // The sandboxed git could not be started at all (no sandbox binary, missing tree): git cannot say.
    return null;
  }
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
    // The author has had this tree, so the host only looks at it from inside the sandbox.
    const headBranch = safeTreeGit(root, home, ["rev-parse", "--abbrev-ref", "HEAD"], defaultDenyReadRoots());
    if (!headBranch.ok || headBranch.out !== input.branch) {
      throw new Error(
        `existing worktree ${tree} is on "${headBranch.out || "unknown"}", expected "${input.branch}"`,
      );
    }
    if (!safeTreeGit(root, home, ["rev-parse", "--verify", "HEAD^{commit}"], defaultDenyReadRoots()).ok) {
      throw new Error(`existing worktree ${tree} has an unreadable HEAD commit`);
    }
    // The base has moved since the tree was made. Best effort: the tree stays usable with older refs.
    const denied = defaultDenyReadRoots();
    if (isWorkingClone(input.source)) safeTreeGit(root, home, ["config", "--replace-all", "remote.origin.fetch", TRACKING_REFSPEC], denied);
    safeTreeGit(root, home, ["-c", "protocol.file.allow=always", "fetch", "-q", "--no-tags", sharedObjectStore, TRACKING_REFSPEC], denied);
  } else {
    createOrderTree({ input, base, root, tree, home, sharedObjectStore });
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

function checkRefCommit(root: string, home: string, ref: string): boolean {
  return treeGit(root, home, ["rev-parse", "--verify", `${ref}^{commit}`], defaultDenyReadRoots()).ok;
}

function archiveUnpushedIfNeeded(input: {
  orderId: string;
  root: string;
  store: string;
  home: string;
  baseBranch: string;
  dryRun: boolean;
}): { ok: true; archiveRef?: string } | { ok: false; reason: string } {
  const head = treeGit(input.root, input.home, ["rev-parse", "--verify", "HEAD^{commit}"], defaultDenyReadRoots());
  if (!head.ok) return { ok: true };

  const branchRes = treeGit(input.root, input.home, ["rev-parse", "--abbrev-ref", "HEAD"], defaultDenyReadRoots());
  const currentBranch = branchRes.ok ? branchRes.out : "HEAD";

  let baselineRef: string | null = null;
  if (currentBranch !== "HEAD" && checkRefCommit(input.root, input.home, `refs/remotes/origin/${currentBranch}`)) {
    baselineRef = `refs/remotes/origin/${currentBranch}`;
  } else if (checkRefCommit(input.root, input.home, `refs/remotes/origin/${input.baseBranch}`)) {
    baselineRef = `refs/remotes/origin/${input.baseBranch}`;
  } else if (checkRefCommit(input.root, input.home, input.baseBranch)) {
    baselineRef = input.baseBranch;
  }

  const rangeArg = baselineRef ? `${baselineRef}..HEAD` : "HEAD";
  const countRes = treeGit(input.root, input.home, ["rev-list", "--count", rangeArg], defaultDenyReadRoots());
  if (!countRes.ok) {
    return { ok: false, reason: `cannot count unpushed commits (${rangeArg}): ${countRes.err || countRes.out}` };
  }
  const ahead = Number(countRes.out);
  if (!Number.isSafeInteger(ahead) || ahead <= 0) {
    return { ok: true };
  }

  const archiveRef = `archive/order-${input.orderId}`;
  if (input.dryRun) {
    return { ok: true, archiveRef };
  }
  // Pushed from the store, never from the tree: its configuration is the author's.
  if (!runGit(input.store, input.home, ["cat-file", "-e", `${head.out}^{commit}`]).ok) {
    const saved = saveOrderCommit({ sharedObjectStore: input.store, root: input.root, home: input.home, ref: `refs/heads/${archiveRef}` });
    if (!saved.ok) return { ok: false, reason: `failed to keep unpushed commits of ${input.orderId}: ${saved.err}` };
  }
  const pushed = runGit(input.store, input.home, ["push", "origin", `${head.out}:refs/heads/${archiveRef}`]);
  if (!pushed.ok) {
    return { ok: false, reason: `failed to push archive branch ${archiveRef}: ${pushed.err || pushed.out}` };
  }
  return { ok: true, archiveRef };
}

/**
 * Detaches HEAD of an order tree that cleanup keeps, so it holds no branch (#1114). Uncommitted edits stay in place.
 * A tree registered as a worktree of the shared store (the older layout) is detached from the store's side, through
 * its entry under `worktrees/`; the tree's own files are never trusted for that.
 */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function detachOrderTree(orderDir: string, store: string, home: string): void {
  treeGit(orderDir, home, ["switch", "-q", "--detach"], defaultDenyReadRoots());
  const registry = join(store, "worktrees");
  if (!existsSync(registry)) return;
  const dotGit = join(orderDir, "tree", ".git");
  for (const entry of readdirSync(registry, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const admin = join(registry, entry.name);
    let gitdir: string;
    try {
      gitdir = readFileSync(join(admin, "gitdir"), "utf-8").trim();
    } catch {
      continue;
    }
    if (realPath(gitdir) !== realPath(dotGit)) continue;
    const head = runGit(store, home, ["--git-dir", admin, "rev-parse", "--verify", "-q", "HEAD^{commit}"]);
    if (head.ok && /^[0-9a-f]{40}$/.test(head.out)) {
      runGit(store, home, ["--git-dir", admin, "update-ref", "--no-deref", "HEAD", head.out]);
    }
  }
}

/**
 * Backops cleanup (#917): removes worktree directories whose order state is `done` or `dropped`,
 * detaching each worktree cleanly from its repo's shared bare object store.
 * Archives unpushed commits to `origin/archive/order-<id>` before removal when `archiveUnpushed` is enabled.
 * Active (`open` / `claimed`) orders and unrecognized directories are left untouched.
 */
export function cleanupFinishedOrderWorktrees(deps: {
  queue: WorkOrderQueue;
  workRootBase: string;
  dryRun?: boolean;
  /** Required to delete a `dropped` worktree that still holds uncommitted edits. */
  force?: boolean;
  /** Push local commits that do not exist on origin/<branch> or base to archive/order-<id> before removal (default true). */
  archiveUnpushed?: boolean;
  baseBranch?: string;
}): CleanupWorktreesResult {
  const workRootBase = resolve(deps.workRootBase);
  const ordersDir = join(workRootBase, "orders");
  const removed: string[] = [];
  const archived: string[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];
  if (!existsSync(ordersDir)) return { removed, archived, skipped, errors };

  const baseBranch = deps.baseBranch ?? "master";
  validateBranch(baseBranch);
  const archiveUnpushed = deps.archiveUnpushed !== false;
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
    if (!deps.force && existsSync(tree)) {
      // A dropped order may hold the only copy of anything in its tree. A finished one has pushed; only a change to a
      // tracked file holds it back, not build output or the shared `node_modules` link.
      const untracked = order.state === "dropped" ? [] : ["--untracked-files=no"];
      const status = treeGit(orderDir, sharedHome, ["status", "--porcelain", ...untracked], defaultDenyReadRoots());
      if (!status.ok) {
        errors.push(`${orderId}: cannot inspect worktree status: ${status.err || status.out}`);
        continue;
      }
      if (status.out.length > 0) {
        // A skipped tree must not keep a branch checked out in the shared store (#1114). Detaching leaves the edits in place.
        if (!deps.dryRun) detachOrderTree(orderDir, sharedObjectStorePath(workRootBase, order.repo), sharedHome);
        errors.push(`${orderId}: ${order.state} worktree has uncommitted changes; pass force to delete`);
        continue;
      }
    }

    if (archiveUnpushed && existsSync(tree)) {
      const storePath = sharedObjectStorePath(workRootBase, order.repo);
      if (existsSync(join(storePath, "HEAD"))) {
        const arc = archiveUnpushedIfNeeded({
          orderId,
          root: orderDir,
          store: storePath,
          home: sharedHome,
          baseBranch,
          dryRun: Boolean(deps.dryRun),
        });
        if (!arc.ok) {
          errors.push(`${orderId}: ${arc.reason}`);
          continue;
        }
        if (arc.archiveRef) archived.push(`${orderId}->${arc.archiveRef}`);
      }
    }

    if (deps.dryRun) {
      removed.push(orderId);
      continue;
    }

    try {
      const storePath = sharedObjectStorePath(workRootBase, order.repo);
      if (existsSync(join(storePath, "HEAD"))) touchedStores.add(storePath);
      rmSync(orderDir, { recursive: true, force: true });
      removed.push(orderId);
    } catch (error) {
      errors.push(`${orderId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  for (const storePath of touchedStores) {
    runGit(storePath, sharedHome, ["worktree", "prune"]);
  }

  return { removed, archived, skipped, errors };
}

export interface StartWorkOrderBackopsOptions {
  queue: WorkOrderQueue;
  workRootBase: string;
  baseBranch?: string;
  force?: boolean;
  archiveUnpushed?: boolean;
  intervalMs?: number;
  runOnStart?: boolean;
  log?: (level: "info" | "error", msg: string, fields?: Record<string, unknown>) => void;
}

/**
 * Starts the periodic hourly Backops cleanup job (`ORDER_BACKOPS_INTERVAL_MS` default)
 * without overlapping ticks and waits for in-flight cleanup on shutdown.
 */
export function startWorkOrderBackops(options: StartWorkOrderBackopsOptions): () => Promise<void> {
  const intervalMs = Math.max(100, options.intervalMs ?? ORDER_BACKOPS_INTERVAL_MS);
  let inFlight: Promise<void> | null = null;
  let stopped = false;

  const runOnce = (): Promise<void> => {
    if (inFlight || stopped) return inFlight ?? Promise.resolve();
    const task = Promise.resolve().then(() => {
      try {
        const res = cleanupFinishedOrderWorktrees({
          queue: options.queue,
          workRootBase: options.workRootBase,
          ...(options.baseBranch !== undefined ? { baseBranch: options.baseBranch } : {}),
          ...(options.force !== undefined ? { force: options.force } : {}),
          ...(options.archiveUnpushed !== undefined ? { archiveUnpushed: options.archiveUnpushed } : {}),
        });
        if (stopped) return;
        if (res.removed.length > 0 || res.archived.length > 0) {
          options.log?.("info", "work order backops cleanup completed", {
            removed: res.removed.length,
            archived: res.archived.length,
            skipped: res.skipped.length,
          });
        }
        if (res.errors.length > 0) {
          options.log?.("error", "work order backops cleanup encountered errors", { errors: res.errors });
        }
      } catch (error) {
        if (!stopped) {
          options.log?.("error", "work order backops cleanup failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        inFlight = null;
      }
    });
    inFlight = task;
    return task;
  };

  if (options.runOnStart) void runOnce();
  const timer = setInterval(() => { void runOnce(); }, intervalMs);
  return async () => {
    stopped = true;
    clearInterval(timer);
    if (inFlight) await inFlight;
  };
}
