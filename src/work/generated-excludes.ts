import { lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TreeGit } from "./complete";
import type { TreeRead } from "./stops";

/**
 * Host-generated files: rewritten by a build, an install or a tool run, never the work itself. This is the one
 * definition used by host publish (staging and checks), stop recording and operator recovery (anima #711).
 */
export const HOST_GENERATED_PATTERNS: readonly string[] = [
  "__pycache__/",
  "*.pyc",
  "node_modules/",
  ".venv/",
  ".DS_Store",
  "*.tsbuildinfo",
];

/** The excludes file that encodes the list for Git (`core.excludesFile`), with gitignore's own semantics. */
export const HOST_GENERATED_EXCLUDES = `${HOST_GENERATED_PATTERNS.join("\n")}\n`;

const GENERATED_DIRECTORIES = new Set(["__pycache__", "node_modules", ".venv"]);
const GENERATED_NAMES = new Set([".DS_Store"]);
const GENERATED_SUFFIXES = [".pyc", ".tsbuildinfo"] as const;

/**
 * The same policy as `HOST_GENERATED_EXCLUDES`, for one repository-relative path as Git prints it. A trailing
 * `/` marks a directory. Anything that is not a plain relative path is not generated, so it still blocks.
 */
export function isHostGeneratedPath(path: string): boolean {
  const trimmed = path.replace(/\/+$/, "");
  const parts = trimmed.split("/");
  if (!trimmed || parts.some((part) => !part || part === "." || part === "..")) return false;
  if (parts.some((part) => GENERATED_DIRECTORIES.has(part))) return true;
  const name = parts[parts.length - 1]!;
  return GENERATED_NAMES.has(name) || GENERATED_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

/**
 * Stop and continuation compare Git's `status --porcelain` output. Generated files are never part of the work, so
 * they must not make a checkpoint look dirty; every other line is kept byte for byte.
 */
export function withoutGeneratedStatus(status: string): string {
  let kept = "";
  for (const line of status.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const body = line.endsWith("\n") ? line.slice(0, -1) : line;
    if (body === "") continue;
    // An untracked entry Git had to quote (spaces, escapes) is never matched: left in place, so it still blocks.
    const untracked = /^\?\? (.+)$/.exec(body);
    if (untracked && !/["\\]/.test(untracked[1]!) && isHostGeneratedPath(untracked[1]!)) continue;
    kept += line.endsWith("\n") ? line : `${line}\n`;
  }
  return kept;
}

/** True when the recorded checkpoint status holds nothing but Git-untracked generated files. */
export function isCleanStopStatus(status: string): boolean {
  return withoutGeneratedStatus(status).trim() === "";
}

/**
 * Remove the tree's untracked generated paths, so `verifyRecoveryTree` can run unchanged. Only explicit operator
 * recovery calls this: the files are reproducible, and leaving them would let a later session run on bytes no
 * checkpoint established. A path whose parent is a symlink is left in place, so it still blocks. Returns the
 * removed paths, sorted.
 */
export function removeGeneratedPaths(tree: string, read: TreeRead): string[] {
  const removed: string[] = [];
  for (const path of read(tree, ["ls-files", "--others", "-z"]).split("\0")) {
    if (!path || !isHostGeneratedPath(path)) continue;
    const parts = path.split("/");
    const target = join(tree, ...parts);
    let safe = true;
    let parent = tree;
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      try {
        const info = lstatSync(parent);
        if (!info.isDirectory() || info.isSymbolicLink()) safe = false;
      } catch {
        safe = false;
      }
      if (!safe) break;
    }
    if (!safe) continue;
    try {
      if (lstatSync(target).isDirectory()) continue;
      rmSync(target, { force: true });
      removed.push(path);
    } catch {
      // Already gone or unreadable: the tree check decides.
    }
  }
  return removed.sort();
}

/** Apply the same host-owned policy when staging and checking a low worker's tree. */
export function gitWithGeneratedExcludes(git: TreeGit, tree: string, args: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "anima-host-excludes-"));
  try {
    const excludes = join(dir, "excludes");
    writeFileSync(excludes, HOST_GENERATED_EXCLUDES, { mode: 0o600 });
    return git(tree, ["-c", `core.excludesFile=${excludes}`, ...args]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
