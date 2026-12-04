import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

/** Patterns written with a trailing slash: they match a directory of that name, never a regular file (anima#711). */
const DIRECTORY_PATTERNS = new Set(["__pycache__", "node_modules", ".venv"]);

type PathKind = "file" | "directory";

/** A directory component matches a directory pattern, or `*.pyc`, which gitignore applies to directories too. */
function generatedDirectoryComponent(part: string): boolean {
  return DIRECTORY_PATTERNS.has(part) || part.endsWith(".pyc");
}

/** A regular file matches `.DS_Store`, `*.pyc` or `*.tsbuildinfo`; a directory only the patterns Git applies to both. */
function generatedLastComponent(name: string, kind: PathKind): boolean {
  if (kind === "directory") return generatedDirectoryComponent(name);
  return name === ".DS_Store" || name.endsWith(".pyc") || name.endsWith(".tsbuildinfo");
}

/** Split a plain repository-relative path; anything else (`..`, `.`, empty, absolute) is not recognised. */
function plainPath(path: string): string[] | null {
  const cleaned = path.replace(/\/+$/, "");
  const parts = cleaned.split("/");
  if (!cleaned || parts.some((part) => !part || part === "." || part === "..")) return null;
  return parts;
}

/**
 * The one host-generated classifier (anima#711), applied to a repository-relative path and what it actually is.
 * It follows gitignore's trailing-slash rule: `node_modules/` covers everything under a `node_modules` directory
 * but not a regular file of that name. `*.pyc` covers files and directories, as Git does. A path that is not plain
 * relative is never generated, so it still blocks recovery.
 */
export function isHostGeneratedPath(path: string, kind: PathKind): boolean {
  const parts = plainPath(path);
  if (!parts) return false;
  // Every parent component is a directory by construction, so the directory patterns apply to all of them.
  if (parts.slice(0, -1).some(generatedDirectoryComponent)) return true;
  return generatedLastComponent(parts[parts.length - 1]!, kind);
}

/**
 * The classifier applied to one path from `git status --porcelain --untracked-files=all`. Status lists untracked
 * *files*, never a directory, so the last component is a file: a bare `node_modules` entry is a regular file and
 * is not generated, while `node_modules/x/i.js` is. A path Git had to quote (spaces, escapes) is not matched, so
 * it still blocks. The same path applies to an ignored entry (`!!`): ignored generated files are just as
 * reproducible, and a repository whose `.gitignore` lists `node_modules/` must not stay unrecoverable.
 */
export function isHostGeneratedStatusPath(path: string): boolean {
  if (/["\\]/.test(path) || path.endsWith("/")) return false;
  return isHostGeneratedPath(path, "file");
}

/**
 * A stop record's generated-only view, for explicit operator recovery and retry (anima#711). Recovery compares this
 * with the tree while it holds the work lock; the normal continuation gate compares the raw status instead, so a
 * generated file written after the stop still refuses continuation.
 */
export function withoutGeneratedStatus(status: string): string {
  let kept = "";
  for (const line of status.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const body = line.endsWith("\n") ? line.slice(0, -1) : line;
    if (body === "") continue;
    // Only an untracked (`??`) or ignored (`!!`) entry can be generated: any other XY state is a tracked change,
    // which is always part of the work.
    const untracked = /^(?:\?\?|!!) (.+)$/.exec(body);
    if (untracked && isHostGeneratedStatusPath(untracked[1]!)) continue;
    kept += line.endsWith("\n") ? line : `${line}\n`;
  }
  return kept;
}

/** True when the recorded checkpoint status holds nothing but Git-untracked or Git-ignored generated files. */
export function isCleanStopStatus(status: string): boolean {
  return withoutGeneratedStatus(status).trim() === "";
}

/**
 * The read-only cleanup plan for explicit operator recovery: untracked paths (ignored ones included, because Git
 * lists them here too) that the shared classifier calls host-generated given what they actually are on disk.
 * Nothing is written. A path whose parent is not a plain directory, or that is neither a regular file nor a
 * directory (a symlink), is never planned, so the unchanged tree check still refuses it. Paths no host pattern
 * matches — a repository's own ignored `state/`, `rooms/`, test databases — are never planned either.
 */
export function planGeneratedCleanup(tree: string, read: TreeRead): string[] {
  const planned = new Set<string>();
  // Both queries, because the plan must see ignored generated paths too: plain `--others` lists only the ones
  // the repository's own `.gitignore` does not hide, and `--ignored --exclude-standard` only the hidden ones.
  const candidates = [
    ...read(tree, ["ls-files", "--others", "-z"]).split("\0"),
    ...read(tree, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]).split("\0"),
  ];
  for (const path of candidates) {
    if (!path) continue;
    const parts = plainPath(path);
    if (!parts) continue;
    let parent = tree;
    let plain = true;
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      try {
        const info = lstatSync(parent);
        if (!info.isDirectory() || info.isSymbolicLink()) plain = false;
      } catch {
        plain = false;
      }
      if (!plain) break;
    }
    if (!plain) continue;
    let kind: PathKind | null = null;
    try {
      const info = lstatSync(join(tree, ...parts));
      if (!info.isSymbolicLink() && info.isDirectory()) kind = "directory";
      else if (!info.isSymbolicLink() && info.isFile()) kind = "file";
    } catch {
      kind = null;
    }
    if (kind && isHostGeneratedPath(path, kind)) planned.add(path);
  }
  return [...planned].sort();
}

/**
 * Remove exactly the planned paths, after every check has passed. Only explicit operator recovery calls this: the
 * files are reproducible, and leaving them would let a later session run on bytes no checkpoint established.
 * Returns the removed paths; a path that was already gone is not reported.
 */
export function removePlannedGeneratedPaths(tree: string, paths: readonly string[]): string[] {
  const removed: string[] = [];
  for (const path of paths) {
    const parts = plainPath(path);
    if (!parts) continue;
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
    const target = join(tree, ...parts);
    try {
      if (lstatSync(target).isDirectory()) rmSync(target, { recursive: true, force: true });
      else rmSync(target, { force: true });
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
