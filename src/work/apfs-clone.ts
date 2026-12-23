/**
 * APFS copy-on-write directory cloning helpers for macOS.
 *
 * Uses `cp -Rc` (clonefile(2)) on macOS only and fails loudly with
 * ApfsCloneError rather than falling back to a plain copy.
 */

import { lstatSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export class ApfsCloneError extends Error {
  readonly aborted?: boolean;

  constructor(message: string, opts?: { cause?: unknown; aborted?: boolean }) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "ApfsCloneError";
    if (opts?.aborted) this.aborted = true;
  }
}

export interface CloneApfsSyncOptions {
  cpBinary?: string;
  platform?: NodeJS.Platform;
}

export interface CloneApfsOptions extends CloneApfsSyncOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export function isMacOs(platform?: NodeJS.Platform): boolean {
  return (platform ?? process.platform) === "darwin";
}

/**
 * True only when `dir` is an existing directory whose `.git` entry is a real
 * directory (not a file and not a symlink).
 */
export function isNormalRepository(dir: string): boolean {
  try {
    if (!statSync(dir).isDirectory()) return false;
    return lstatSync(join(dir, ".git")).isDirectory();
  } catch {
    return false;
  }
}

/**
 * True when `join(dir, ".git")` exists and is a regular file (a linked git worktree).
 */
export function isLinkedWorktree(dir: string): boolean {
  try {
    return lstatSync(join(dir, ".git")).isFile();
  } catch {
    return false;
  }
}

/**
 * Asserts that `dir` is a normal git repository with a real `.git` directory.
 * Throws ApfsCloneError for missing paths, bare repos, symlinked `.git`, or linked worktrees.
 */
export function assertNormalRepository(dir: string): void {
  let dirStat;
  try {
    dirStat = statSync(dir);
  } catch (err) {
    throw new ApfsCloneError(`APFS clone source does not exist: ${dir}`, { cause: err });
  }
  if (!dirStat.isDirectory()) {
    throw new ApfsCloneError(`APFS clone source is not a directory: ${dir}`);
  }

  const dotGit = join(dir, ".git");
  let gitStat;
  try {
    gitStat = lstatSync(dotGit);
  } catch (err) {
    throw new ApfsCloneError(
      `APFS clone source is not a normal repository (missing .git directory; bare repos are not supported): ${dir}`,
      { cause: err },
    );
  }

  if (gitStat.isSymbolicLink()) {
    throw new ApfsCloneError(
      `APFS clone source .git is a symlink; a normal repository with a real .git directory is required: ${dir}`,
    );
  }
  if (gitStat.isFile()) {
    throw new ApfsCloneError(
      `APFS clone source is a linked worktree (.git is a file); a normal repository with a .git directory is required: ${dir}`,
    );
  }
  if (!gitStat.isDirectory()) {
    throw new ApfsCloneError(
      `APFS clone source .git is not a directory; a normal repository is required: ${dir}`,
    );
  }
}

/**
 * Asserts that `src` and `destParent` reside on the same filesystem/volume.
 */
export function assertSameDevice(src: string, destParent: string): void {
  let srcDev: number;
  let destDev: number;
  try {
    srcDev = statSync(src).dev;
  } catch (err) {
    throw new ApfsCloneError(`Cannot stat APFS clone source: ${src}`, { cause: err });
  }
  try {
    destDev = statSync(destParent).dev;
  } catch (err) {
    throw new ApfsCloneError(`Cannot stat APFS clone destination parent: ${destParent}`, { cause: err });
  }
  if (srcDev !== destDev) {
    throw new ApfsCloneError(
      `APFS copy-on-write clone requires source and destination on the same volume (src dev ${srcDev}, dest dev ${destDev})`,
    );
  }
}

function removePartial(dest: string): void {
  try {
    rmSync(dest, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup; keep the original ApfsCloneError.
  }
}

/**
 * Synchronously clones `src` to `dest` using APFS copy-on-write (`cp -Rc`).
 * Never falls back to a plain copy; removes partial `dest` on failure.
 */
export function cloneDirectoryApfsSync(src: string, dest: string, opts?: CloneApfsSyncOptions): void {
  if (!isMacOs(opts?.platform)) {
    throw new ApfsCloneError("APFS copy-on-write clone is only supported on macOS (darwin)");
  }

  const destParent = dirname(dest);
  mkdirSync(destParent, { recursive: true });
  assertSameDevice(src, destParent);

  const cpBinary = opts?.cpBinary ?? "cp";
  let result;
  try {
    result = Bun.spawnSync([cpBinary, "-Rc", src, dest], { stdout: "pipe", stderr: "pipe" });
  } catch (err) {
    removePartial(dest);
    throw new ApfsCloneError(`APFS clone failed to run ${cpBinary} -Rc: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }

  if (result.exitCode !== 0) {
    removePartial(dest);
    const stderr = result.stderr.toString().trim();
    throw new ApfsCloneError(
      `APFS clone (${cpBinary} -Rc) failed with exit code ${result.exitCode}${stderr ? `: ${stderr}` : ""}`,
    );
  }
}

/**
 * Asynchronously clones `src` to `dest` using APFS copy-on-write (`cp -Rc`).
 * Supports AbortSignal and timeout; cleans up partial `dest` on failure/abort/timeout.
 */
export async function cloneDirectoryApfs(src: string, dest: string, opts?: CloneApfsOptions): Promise<void> {
  if (!isMacOs(opts?.platform)) {
    throw new ApfsCloneError("APFS copy-on-write clone is only supported on macOS (darwin)");
  }

  if (opts?.signal?.aborted) {
    throw new ApfsCloneError("APFS clone aborted before start", { aborted: true });
  }

  const destParent = dirname(dest);
  mkdirSync(destParent, { recursive: true });
  assertSameDevice(src, destParent);

  const cpBinary = opts?.cpBinary ?? "cp";
  let proc;
  try {
    proc = Bun.spawn([cpBinary, "-Rc", src, dest], { stdout: "pipe", stderr: "pipe" });
  } catch (err) {
    removePartial(dest);
    throw new ApfsCloneError(`APFS clone failed to spawn ${cpBinary} -Rc: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }

  let aborted = false;
  let timedOut = false;

  const killProc = () => {
    try {
      proc.kill();
    } catch {
      // Process may already have exited.
    }
  };

  const onAbort = () => {
    aborted = true;
    killProc();
  };

  if (opts?.signal) {
    opts.signal.addEventListener("abort", onAbort, { once: true });
    if (opts.signal.aborted) {
      onAbort();
    }
  }

  const timer =
    opts?.timeoutMs !== undefined
      ? setTimeout(() => {
          timedOut = true;
          killProc();
        }, opts.timeoutMs)
      : undefined;

  let exitCode: number;
  let stderr = "";
  try {
    const [code, errText] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    exitCode = code;
    stderr = errText.trim();
  } catch (err) {
    removePartial(dest);
    throw new ApfsCloneError(
      `APFS clone (${cpBinary} -Rc) failed while waiting for process: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err, aborted },
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (opts?.signal) opts.signal.removeEventListener("abort", onAbort);
  }

  if (aborted) {
    removePartial(dest);
    throw new ApfsCloneError(`APFS clone (${cpBinary} -Rc) aborted`, { aborted: true });
  }
  if (timedOut) {
    removePartial(dest);
    throw new ApfsCloneError(`APFS clone (${cpBinary} -Rc) timed out after ${opts?.timeoutMs}ms`, { aborted: true });
  }
  if (exitCode !== 0) {
    removePartial(dest);
    throw new ApfsCloneError(
      `APFS clone (${cpBinary} -Rc) failed with exit code ${exitCode}${stderr ? `: ${stderr}` : ""}`,
    );
  }
}

/**
 * Separates a cloned working tree's `.git` directory into `gitDir`,
 * strips any copied `.git/worktrees` metadata, and writes a `gitdir:` pointer file.
 */
export function separateGitDir(tree: string, gitDir: string): void {
  const treeGit = join(tree, ".git");
  rmSync(join(treeGit, "worktrees"), { recursive: true, force: true });
  rmSync(gitDir, { recursive: true, force: true });
  mkdirSync(dirname(gitDir), { recursive: true });
  renameSync(treeGit, gitDir);
  writeFileSync(treeGit, `gitdir: ${realpathSync(gitDir)}\n`);
}
