/**
 * Quarantine for an operator recovery whose checkpoint holds untracked work (rfcclub/anima#738).
 *
 * The stop record captured "an untracked path existed"; the tree may have changed since, so the only recoverable
 * statement is about the paths that record names. The operator names each one; recovery moves it out of the tree
 * (never deletes it) to `<work root>/quarantine/<recovery event sequence>/`, keeping the layout, and records the
 * path, size and SHA-256 of every file so a plain move restores it.
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join, relative, isAbsolute, sep } from "node:path";
import { isHostGeneratedStatusPath } from "./generated-excludes";

export interface QuarantinedFile {
  /** Repository-relative path, always with `/` separators. */
  path: string;
  size: number;
  sha256: string;
}

/**
 * One `??`/`!!` entry of the recorded status split into its code and path, or null for any other line. The path is
 * unquoted the way Git quotes it: a C-quoted path (spaces, quotes, escapes, non-ASCII) is returned as the real
 * name, so the operator names the file as it exists in the tree; a plain path is returned unchanged.
 */
function untrackedEntry(line: string): { code: string; path: string; quoted: boolean } | null {
  const match = /^(\?\?|!!) (.+)$/.exec(line);
  if (!match) return null;
  const raw = match[2]!;
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return { code: match[1]!, path: unquoteGitPath(raw.slice(1, -1)), quoted: true };
  }
  return { code: match[1]!, path: raw, quoted: false };
}

/**
 * Decode the escape sequences Git writes inside a quoted status path (`quotePath`): `\\` is a backslash, `\"` a
 * quote, `\t`, `\n` their control characters, `\xNN` and `\uNNNN` (octal `\NNN` is git's own form; it emits
 * `\xNN` only in some contexts, octal in status) a byte. Octal sequences decode to one UTF-8 byte each and are
 * joined before decoding, which is how the name exists on disk.
 */
function unquoteGitPath(quoted: string): string {
  let out = "";
  let bytes: number[] = [];
  const flush = () => {
    if (bytes.length) {
      out += Buffer.from(bytes).toString("utf8");
      bytes = [];
    }
  };
  for (let i = 0; i < quoted.length;) {
    const ch = quoted[i]!;
    if (ch === "\\") {
      const next = quoted[i + 1];
      if (next === "x") {
        const hex = quoted.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) { bytes.push(parseInt(hex, 16)); i += 4; continue; }
      } else if (next && /[0-7]/.test(next)) {
        const oct = quoted.slice(i + 1, i + 4).match(/^[0-7]{3}/)?.[0];
        if (oct) { bytes.push(parseInt(oct, 8)); i += 4; continue; }
      } else if (next === "n") { flush(); out += "\n"; i += 2; continue; }
      else if (next === "t") { flush(); out += "\t"; i += 2; continue; }
      else if (next === '"') { flush(); out += '"'; i += 2; continue; }
      else if (next === "\\") { flush(); out += "\\"; i += 2; continue; }
      // An escape git does not emit: keep it verbatim, the way the path would read.
      flush(); out += ch; i += 1; continue;
    }
    flush(); out += ch; i += 1;
  }
  flush();
  return out;
}

/**
 * The untracked paths in a recorded stop status that are NOT host-generated, i.e. exactly the ones an operator has
 * to name before recovery may proceed. Sorted and de-duplicated so a refusal lists them in a stable order.
 */
export function recordedUntrackedPaths(status: string): string[] {
  const out = new Set<string>();
  for (const line of status.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const entry = untrackedEntry(line.endsWith("\n") ? line.slice(0, -1) : line);
    if (!entry || isHostGeneratedStatusPath(entry.path)) continue;
    out.add(entry.path);
  }
  return [...out].sort();
}

/** A repository-relative path with no `.`/`..`/empty part and no trailing slash, or null. */
function plainPath(path: string): string[] | null {
  if (path.includes("\\") || isAbsolute(path)) return null;
  const cleaned = path.replace(/\/+$/, "");
  const parts = cleaned.split("/");
  if (!cleaned || parts.some((part) => !part || part === "." || part === "..")) return null;
  return parts;
}

/** `true` when `named` is `path` itself or one of its parent directories. */
function covers(named: string, path: string): boolean {
  return path === named || path.startsWith(`${named}/`);
}

export interface QuarantinePlan {
  /** Recorded paths the operator named, sorted; the only ones that may be moved. */
  matched: string[];
  /** Recorded untracked paths the operator did not name, sorted. */
  unnamed: string[];
  /** Named paths that are not a recorded untracked path, sorted. */
  unknown: string[];
}

/**
 * Decide what the operator named. A named path must be plain and repository-relative; it covers itself and every
 * recorded path under it, so naming a directory names the files the record lists beneath it.
 */
export function planQuarantine(status: string, named: readonly string[]): QuarantinePlan | { invalid: string[] } {
  const invalid = new Set<string>();
  const accepted: string[] = [];
  for (const path of named) {
    const parts = plainPath(path);
    if (!parts) invalid.add(path);
    else accepted.push(parts.join("/"));
  }
  if (invalid.size) return { invalid: [...invalid].sort() };

  const recorded = recordedUntrackedPaths(status);
  const matched = recorded.filter((path) => accepted.some((piece) => covers(piece, path)));
  return {
    matched,
    unnamed: recorded.filter((path) => !matched.includes(path)),
    unknown: accepted.filter((piece) => !recorded.some((path) => covers(piece, path))).sort(),
  };
}

/** The receipt of one move, plus the undo that puts every byte back exactly where it was. */
export interface QuarantineMove {
  files: QuarantinedFile[];
  undo(): void;
}

/**
 * Move the planned paths from `tree` into `dest`, keeping the layout. Only regular files are moved: a symlink, a
 * socket, or a path whose parent is not a plain directory refuses, so nothing leaves the tree by surprise. A
 * directory that held them is removed only when it is empty afterwards.
 */
export function moveToQuarantine(tree: string, dest: string, paths: readonly string[]): QuarantineMove | { reason: string } {
  const files: QuarantinedFile[] = [];
  const moved: Array<{ from: string; to: string }> = [];
  const emptied: string[] = [];
  /** The quarantine root this call created, if it created it: an undo removes it again. */
  const destExisted = existsSync(dest);

  const refuse = (reason: string): { reason: string } => {
    // Undo in reverse: the deepest file first, then the directories re-created for it.
    for (const entry of [...moved].reverse()) {
      mkdirSync(dirname(entry.from), { recursive: true, mode: 0o700 });
      renameSync(entry.to, entry.from);
    }
    for (const dir of [...emptied].reverse()) mkdirSync(dir, { recursive: true, mode: 0o700 });
    return { reason };
  };

  for (const path of paths) {
    const parts = plainPath(path);
    if (!parts) return refuse(`quarantine path ${path} is not a plain repository-relative path`);
    let parent = tree;
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      const info = (() => { try { return lstatSync(parent); } catch { return null; } })();
      if (!info || !info.isDirectory() || info.isSymbolicLink()) {
        return refuse(`quarantine path ${path} is not inside the work tree`);
      }
    }
    const from = join(tree, ...parts);
    const info = (() => { try { return lstatSync(from); } catch { return null; } })();
    if (!info) return refuse(`quarantine path ${path} is not present in the work tree`);
    if (info.isSymbolicLink() || !info.isFile()) {
      return refuse(`quarantine path ${path} is not a regular file (a symlink or a special file is refused)`);
    }
    let body: Buffer;
    try {
      body = readFileSync(from);
    } catch {
      return refuse(`quarantine path ${path} cannot be read`);
    }
    const to = join(dest, ...parts);
    try {
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      renameSync(from, to);
    } catch {
      return refuse(`quarantine path ${path} could not be moved`);
    }
    moved.push({ from, to });
    files.push({ path: parts.join("/"), size: body.byteLength, sha256: createHash("sha256").update(body).digest("hex") });
    // Remember the directories this move emptied, so the undo re-creates exactly what it removed.
    for (let dir = dirname(from); dir.startsWith(tree) && dir !== tree; dir = dirname(dir)) {
      try { rmSync(dir, { recursive: false }); emptied.push(dir); } catch { break; }
    }
  }
  return {
    files,
    undo: () => {
      for (const dir of [...emptied].reverse()) mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const entry of [...moved].reverse()) {
        mkdirSync(dirname(entry.from), { recursive: true, mode: 0o700 });
        if (lstatSync(entry.to, { throwIfNoEntry: false })) renameSync(entry.to, entry.from);
      }
      // A retry reuses this event sequence, so the directory must be gone: otherwise a half-restored run leaves
      // files where the next attempt would rename over them.
      if (!destExisted) {
        try { rmSync(dest, { recursive: true, force: true }); } catch { /* a directory we cannot remove is left named in the error */ }
        // `dest` is `<work root>/quarantine/<seq>`; removing it alone would leave an empty parent that a later
        // reader takes for "a quarantine still exists". Remove the empty parents, never the work root itself.
        const workRoot = dirname(dirname(dest));
        for (let dir = dirname(dest); dir !== workRoot && dir !== dirname(dir); dir = dirname(dir)) {
          try { rmdirSync(dir); } catch { break; }
        }
      }
    },
  };
}

/**
 * The recorded status with the operator-quarantined untracked entries taken out, so the ordinary clean-status rule
 * can judge what is left: a tracked change still refuses, and generated paths stay generated.
 */
export function withoutQuarantinedStatus(status: string, quarantined: readonly string[]): string {
  const named = new Set(quarantined);
  let kept = "";
  for (const line of status.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const body = line.endsWith("\n") ? line.slice(0, -1) : line;
    const entry = untrackedEntry(body);
    // An ignored ('!!') entry the operator named is covered exactly like a '??' one: both were demanded by
    // recordedUntrackedPaths, so both must leave the status the clean check reads.
    if (entry && (entry.code === "??" || entry.code === "!!") && named.has(entry.path)) continue;
    kept += line.endsWith("\n") ? line : `${line}\n`;
  }
  return kept;
}

/** The quarantine directory for one recovery event, below the work root and outside the tree. */
export function quarantineDir(workRoot: string, recoverySeq: number): string {
  return join(workRoot, "quarantine", String(recoverySeq));
}

/** `true` when `path` is the work tree itself or outside it; used to refuse an obviously wrong destination. */
export function outsideTree(tree: string, path: string): boolean {
  const rel = relative(tree, path);
  return rel === "" || rel.startsWith("..") || isAbsolute(rel) || rel.split(sep)[0] === "..";
}
