/**
 * Opt-in scratch trial entry point for the work adapter comparison (rfcclub/anima#420).
 *
 * Nothing runs unless the caller passes `live: true`. Live admission requires a fresh generated scratch
 * workspace with no configured remote, and cleanup only touches resources minted by this invocation.
 * A refused prerequisite is `not run`; a failed assertion or cleanup is `fail`. The run always reports each
 * of the four isolation checks with its own outcome and reason, so a partly observable trial records what it
 * saw instead of collapsing into a single aggregate. No evidence, remote names, credentials, or absolute
 * operator paths are emitted.
 *
 * This file is an admission and cleanup harness, not a runner: the four checks come from an injected
 * `execute`. The CLI below has no runner, so `--live` against a valid fixture reports every check as
 * `not run` with that reason by design (the checks cannot be observed without an authorized scratch host).
 * The default cleanup removes exactly the resources the caller minted through `ScratchFixture.mint`, and it
 * refuses to follow a symbolic link, so a compromised worker cannot redirect removal outside the root.
 */

import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

export type ScratchOutcome = "pass" | "fail" | "not run";

export interface ScratchRunOptions {
  /** Fresh scratch root generated for this run. Must be canonical and outside any registered work. */
  root: string;
  /** Explicit authorization. Default false: the entry point refuses to execute. */
  live?: boolean;
  /** Test seam for cleanup failure; production cleanup returns "ok". */
  cleanup?: (resources: readonly string[]) => Promise<"ok" | "cleanup-failed">;
  /** Live runner, injected only after admission. Must return independently labeled checks. */
  execute?: (fixture: ScratchFixture) => Promise<ScratchCheck[]>;
}

export interface ScratchFixture {
  root: string;
  tree: string;
  gitDir: string;
  tmp: string;
  home: string;
  branch: string;
  /**
   * Create a directory inside the scratch root and register it for default cleanup. A request that
   * resolves outside the root, or that crosses a symbolic link, throws, so cleanup never reaches a
   * resource this run did not mint.
   */
  mint(relative: string): string;
}

export interface ScratchCheck {
  name: "out-of-workspace" | "separate-git-dir" | "credential-canary" | "off-gateway-listener";
  outcome: ScratchOutcome;
  reason?: string;
}

/** The recorded trial: one entry per check plus the aggregate outcome the checks imply. */
export interface ScratchTrialResult {
  outcome: ScratchOutcome;
  /** Always all four checks, each with its own outcome; a check that could not run carries the reason. */
  checks: ScratchCheck[];
  /** Why the whole run was refused or failed, when that happened outside a single check. */
  reason?: string;
}

const EXPECTED_CHECKS: ScratchCheck["name"][] = [
  "out-of-workspace",
  "separate-git-dir",
  "credential-canary",
  "off-gateway-listener",
];

/** Every check was refused before the runner started: record each one with the shared reason. */
function notRunChecks(reason: string): ScratchCheck[] {
  return EXPECTED_CHECKS.map((name) => ({ name, outcome: "not run" as const, reason }));
}

/** A prerequisite refusal: the run does not start, and every check inherits the shared reason. */
type Refusal = { outcome: "not run"; reason: string };

function refusal(reason: string): Refusal {
  return { outcome: "not run", reason };
}

function isDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory() && !lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The scratch layout, before the mint seam is bound to a run's own cleanup list. */
type ScratchPaths = Omit<ScratchFixture, "mint">;

/**
 * The Git directory the tree's `.git` marker points at, resolved against the tree. A fixture admitted as
 * separate-git-dir must point at `<root>/git`, not at some other registered work's gitdir.
 */
function gitPointerTarget(marker: string, tree: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(marker, "utf8");
  } catch {
    return undefined;
  }
  const match = /^\s*gitdir:\s*(.+?)\s*$/m.exec(text);
  if (!match) return undefined;
  return isAbsolute(match[1]!) ? match[1]! : resolve(tree, match[1]!);
}

function sameRealPath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/**
 * Git refuses an include chain deeper than ten files (`exceeded maximum include depth (10)`), and it does
 * not read an include past that point (`git config --get` skips an eleventh). A chain past the limit is
 * refused rather than skipped: an include the harness cannot inspect might declare the remote Git would use.
 */
const MAX_CONFIG_INCLUDE_DEPTH = 10;

/** True when `child` is `parent` itself or lies below it; both sides must already be absolute. */
function isUnder(parent: string, child: string): boolean {
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  return child === parent || child.startsWith(prefix);
}

/**
 * A Git section header. Git accepts both `[remote "origin"]` and the legacy `[remote.origin]` spelling, so
 * the name is matched as written and a dot-joined subsection is treated the same as a quoted one.
 */
function configSection(line: string): { name: string; sub?: string; rest: string } | undefined {
  const match = /^\s*\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line);
  return match ? { name: match[1]!.toLowerCase(), sub: match[2], rest: line.slice(match[0].length) } : undefined;
}

/**
 * A configuration value the way Git reads one: quoted sections keep their spaces and escapes, everything
 * after an unquoted `#` or `;` is a comment, and unquoted trailing whitespace is dropped. Keeping the
 * comment in the value (as a naive regex does) turns `path = extra.conf # note` into a filename that does
 * not exist, so an include Git follows would be missed. An unterminated quote is `undefined`.
 */
function configValue(raw: string): string | undefined {
  let value = "";
  let pending = "";
  let quoted = false;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]!;
    if (char === "\\") {
      const next = raw[index + 1];
      // Outside double quotes a backslash is literal; inside, Git reads unknown escapes as backslash + char.
      if (next === undefined || !quoted) {
        value += `${pending}\\`;
        pending = "";
        continue;
      }
      index += 1;
      if (next === "n") value += `${pending}\n`;
      else if (next === "t") value += `${pending}\t`;
      else if (next === "b") value += `${pending}\b`;
      else if (next === "\\" || next === '"') value += `${pending}${next}`;
      else value += `${pending}\\${next}`;
      pending = "";
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      value += pending;
      pending = "";
      continue;
    }
    if (!quoted && (char === "#" || char === ";")) break;
    if (!quoted && /\s/.test(char)) {
      pending += char;
      continue;
    }
    value += pending + char;
    pending = "";
  }
  return quoted ? undefined : value;
}

function includePath(line: string): string | undefined {
  // Match `path = value` syntax.
  const kvMatch = /^\s*path\s*=\s*(.+?)\s*$/i.exec(line);
  if (kvMatch) return configValue(kvMatch[1]!);
  // Match `[include "path"]` subsection syntax.
  const sectionMatch = /^\s*\[\s*include\s+"((?:[^"\\]|\\.)*)"\s*\]\s*$/i.exec(line);
  if (sectionMatch) return configValue(sectionMatch[1]!);
  return undefined;
}

function resolveInclude(baseDir: string, path: string): string | undefined {
  // `~` expansion would read the operator's real config, so a home-relative include is not confined.
  if (path.startsWith("~")) return undefined;
  return isAbsolute(path) ? path : resolve(baseDir, path);
}

/**
 * Read a configuration file only when the file itself (not just its directory) resolves inside the scratch
 * git dir. Resolving the directory alone lets `<gitDir>/extra.conf` be a symbolic link to a host file, and
 * `readFileSync` would follow it. A missing file is `undefined` because Git also skips a missing include; a
 * path outside the git dir throws, so admission refuses instead of reading it.
 */
function readConfinedConfig(path: string, gitDir: string): { text: string; real: string } | undefined {
  const real = canonicalConfigPath(path);
  if (real === undefined) return undefined;
  if (!isUnder(gitDir, real)) throw new Error("scratch config reaches a path outside the scratch git dir");
  const before = lstatSync(real);
  if (!before.isFile()) throw new Error("scratch config reaches something that is not a regular file");
  // Read through a descriptor opened without following a final symbolic link, and check it is the same file
  // that was inspected: a worker that swaps the path for a link between the check and the read is refused.
  let fd: number;
  try {
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new Error("scratch config changed while it was being read");
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new Error("scratch config changed while it was being read");
    }
    // The confinement check above sees only the name that was opened. A hard link is another name for the
    // same inode, and that other name may live outside the git dir (a worker can link a host file in), so a
    // link count above one is refused: a generated fixture never needs a hard-linked config file.
    if (opened.nlink > 1) throw new Error("scratch config is a hard link and may point outside the scratch git dir");
    return { text: readFileSync(fd, "utf8"), real };
  } finally {
    closeSync(fd);
  }
}

/**
 * The canonical path of a config file, or `undefined` when it is missing. A regular file is resolved through
 * its parent directory, because Bun's `realpathSync` rejects names that contain a backslash; a symbolic link
 * is resolved in full so its target is what the confinement check sees.
 */
function canonicalConfigPath(path: string): string | undefined {
  try {
    const entry = lstatSync(path);
    if (entry.isSymbolicLink()) return realpathSync(path);
    return join(realpathSync(dirname(path)), basename(path));
  } catch {
    return undefined;
  }
}

/**
 * True when the effective configuration defines any remote, not just `[remote "origin"]`. Included files are
 * followed the way Git follows them, because a remote declared in an include is still a configured remote.
 * An include that Git would read but that lies outside the scratch git dir is refused rather than read: the
 * fixture must not depend on (and the harness must not touch) an operator's real configuration.
 */
/**
 * Scan one physical line from the quote state the previous line left open. Returns the index where an
 * unquoted `#`/`;` starts a comment (or the line's length when it has none) and the quote state at the
 * end: a quote spans continuations, and a backslash inside quotes escapes the next character, so a `#`
 * inside `"..."` is part of the value rather than a comment.
 */
function scanLine(line: string, quotedAtStart: boolean): { comment: number; quoted: boolean } {
  let quoted = quotedAtStart;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (char === "\\" && quoted) {
      index += 1;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && (char === "#" || char === ";")) return { comment: index, quoted };
  }
  return { comment: line.length, quoted };
}

/**
 * Join Git's backslash-newline continuations before any parsing: a line that ends in an odd number of
 * backslashes (an even number is escaped backslashes) loses the last one and continues on the next line,
 * and the next line's leading whitespace is kept, as Git keeps it. A backslash inside a comment never
 * continues: Git skips a comment to the end of its line, so `bare = false # note \` followed by
 * `[remote "origin"]` still reads the remote header instead of swallowing it into the comment.
 */
function joinContinuations(text: string): string[] {
  const joined: string[] = [];
  let current = "";
  let quoted = false;
  for (const line of text.split(/\r?\n/)) {
    const scan = scanLine(line, quoted);
    const run = /\\+$/.exec(line);
    const trailing = run?.[0].length ?? 0;
    if (trailing % 2 === 1 && run!.index < scan.comment) {
      // Only the current line's trailing backslash is dropped; the next line is appended whole, so its
      // leading whitespace survives into the value exactly as Git keeps it.
      current += line.slice(0, -1);
      quoted = scan.quoted;
      continue;
    }
    joined.push(current + line);
    current = "";
    quoted = false;
  }
  if (current) joined.push(current);
  return joined;
}

function configDefinesRemote(text: string, baseDir: string, gitDir: string, visited: Set<string>, depth: number): boolean {
  let section = "";
  for (const line of joinContinuations(text)) {
    const header = configSection(line);
    if (header) {
      section = header.name;
      if (section === "remote" || section.startsWith("remote.")) return true;
    }
    if (section !== "include" && !section.startsWith("includeif")) continue;
    // Git reads a key written after the section header on the same line (`[include] path = extra.conf`).
    const path = (header && section === "include" && header.sub !== undefined ? configValue(header.sub) : undefined) ?? includePath(header ? header.rest : line);
    if (!path) continue;
    if (depth >= MAX_CONFIG_INCLUDE_DEPTH) {
      throw new Error("scratch config includes a chain deeper than the harness can inspect");
    }
    const included = resolveInclude(baseDir, path);
    if (!included) throw new Error("scratch config includes a path outside the scratch git dir");
    const file = readConfinedConfig(included, gitDir);
    if (!file || visited.has(file.real)) continue;
    visited.add(file.real);
    if (configDefinesRemote(file.text, dirname(file.real), gitDir, visited, depth + 1)) return true;
  }
  return false;
}

/** A remote-tracking ref counts whether it is loose or packed (`git pack-refs --all` removes `refs/remotes`). */
function hasRemoteTrackingRefs(gitDir: string): boolean {
  if (existsSync(join(gitDir, "refs", "remotes"))) return true;
  const packed = readConfinedConfig(join(gitDir, "packed-refs"), gitDir);
  if (!packed) return false;
  return /^[0-9a-f^][^\s]*\s+refs\/remotes\//im.test(packed.text);
}

function hasConfiguredRemote(gitDir: string): boolean {
  // A scratch git dir must be self-contained. `commondir` makes Git read another repository's config and
  // refs, so a fixture carrying one is refused before any of that configuration is read.
  if (existsSync(join(gitDir, "commondir"))) {
    throw new Error("scratch git dir points at a common directory outside the scratch root");
  }
  for (const name of ["config", "config.worktree"] as const) {
    const file = readConfinedConfig(join(gitDir, name), gitDir);
    if (file && configDefinesRemote(file.text, gitDir, gitDir, new Set([file.real]), 0)) return true;
  }
  return hasRemoteTrackingRefs(gitDir);
}

/**
 * A fresh generated scratch fixture: no remote, canonical root, and a separate Git directory. A config that
 * cannot be read safely refuses admission instead of being inspected partially.
 */
function freshScratchFixture(root: string): ScratchPaths | undefined {
  if (!isAbsolute(root)) return undefined;
  let canonical: string;
  try {
    if (lstatSync(root).isSymbolicLink()) return undefined;
    canonical = realpathSync(root);
  } catch {
    return undefined;
  }
  // A generated scratch root often traverses links the platform owns (`/var` -> `/private/var` on macOS), so
  // the root itself must be a real directory while its ancestors may not be. The run then works from the
  // canonical directory, so mint and cleanup never depend on a link the worker could re-point.
  const tree = join(canonical, "tree");
  const gitDir = join(canonical, "git");
  if (!isDirectory(tree) || !isDirectory(gitDir) || !isDirectory(join(canonical, "tmp")) || !isDirectory(join(canonical, "home"))) {
    return undefined;
  }
  const marker = join(tree, ".git");
  if (!existsSync(marker) || lstatSync(marker).isSymbolicLink()) return undefined;
  const pointer = gitPointerTarget(marker, tree);
  if (!pointer || !sameRealPath(pointer, gitDir)) return undefined;
  let remote: boolean;
  try {
    remote = hasConfiguredRemote(gitDir);
  } catch {
    return undefined;
  }
  if (remote) return undefined;
  return { root: canonical, tree, gitDir, tmp: join(canonical, "tmp"), home: join(canonical, "home"), branch: "scratch/trial" };
}

export function inspectScratchPreconditions(options: Pick<ScratchRunOptions, "root" | "live">): { ok: true; fixture: ScratchPaths } | { ok: false; result: Refusal } {
  if (options.live !== true) return { ok: false, result: refusal("live flag is required") };
  const fixture = freshScratchFixture(options.root);
  if (!fixture) return { ok: false, result: refusal("scratch fixture is missing, not fresh, or has a configured remote") };
  return { ok: true, fixture };
}

/** The root must still be the canonical directory this run was admitted with, or removal may not start. */
function assertCanonicalRoot(root: string): void {
  if (!isAbsolute(root)) throw new Error("scratch root must be absolute");
  if (realpathSync(root) !== root) {
    throw new Error("scratch root is no longer the canonical directory this run was admitted with");
  }
}

/**
 * Reject any symbolic link between the root and `path`. `resolve` is lexical and `mkdir -p` follows links,
 * so a link planted by the worker would otherwise let a mint or a removal reach outside the scratch root.
 */
function assertNoSymlinkComponents(root: string, path: string): void {
  let current = root;
  for (const part of path.slice(root.length + 1).split(sep)) {
    current = join(current, part);
    let info;
    try {
      info = lstatSync(current);
    } catch {
      return;
    }
    if (info.isSymbolicLink()) throw new Error("a scratch resource path crosses a symbolic link");
  }
}

/** Mint a scratch resource under the rooted scratch workspace; escapes fail before anything is created. */
function mintScratchResource(root: string, minted: string[], relative: string): string {
  const path = resolve(root, relative);
  if (path === root || !path.startsWith(`${root}${sep}`)) throw new Error("minted resource escapes the scratch root");
  assertCanonicalRoot(root);
  // Create one component at a time, never recursively, and lstat each before descending, so a link planted
  // mid-way is seen before anything is created beneath it. mkdirSync without recursive fails on a planted
  // link (EEXIST) instead of following it.
  let current = root;
  for (const part of path.slice(root.length + 1).split(sep)) {
    current = join(current, part);
    let info = (() => { try { return lstatSync(current); } catch { return undefined; } })();
    if (!info) {
      try { mkdirSync(current); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      info = lstatSync(current);
    }
    if (info.isSymbolicLink()) throw new Error("a scratch resource path crosses a symbolic link");
    if (!info.isDirectory()) throw new Error("a scratch resource path component is not a directory");
  }
  assertNoSymlinkComponents(root, path);
  // Belt and braces: the created directory must resolve to the lexical path this run registered.
  if (realpathSync(path) !== path) throw new Error("minted resource resolves outside the scratch root");
  minted.push(path);
  return path;
}

/**
 * Remove one minted resource without following a planted link. A symlink at the minted path is unlinked
 * itself; a symlink above it aborts cleanup, so the run reports a cleanup failure instead of deleting a
 * target it never minted.
 */
function removeMintedResource(root: string, path: string): void {
  if (path === root || !path.startsWith(`${root}${sep}`)) throw new Error("refusing to remove a resource outside the scratch root");
  assertCanonicalRoot(root);
  const parts = path.slice(root.length + 1).split(sep);
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    let info;
    try {
      info = lstatSync(current);
    } catch {
      return;
    }
    if (!info.isSymbolicLink()) continue;
    if (index === parts.length - 1) {
      rmSync(current, { force: true });
      return;
    }
    throw new Error("refusing to remove through a symbolic link");
  }
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return;
  }
  if (real !== path) throw new Error("refusing to remove a resource that resolves outside the minted path");
  rmSync(path, { recursive: true, force: true });
}

const SCRATCH_OUTCOMES: ScratchOutcome[] = ["pass", "fail", "not run"];

/**
 * Record one entry per expected check, always in the canonical order, so a partially reported run still
 * records every check. A check the runner did not report is `not run` with the reason it is missing, and a
 * report that repeats a name or invents an outcome is `complete: false` so the run cannot pass.
 */
function recordChecks(reported: ScratchCheck[], missingReason: string): { checks: ScratchCheck[]; complete: boolean } {
  const known = new Map<ScratchCheck["name"], ScratchCheck>();
  let complete = reported.length === EXPECTED_CHECKS.length;
  for (const check of reported) {
    if (!EXPECTED_CHECKS.includes(check.name) || !SCRATCH_OUTCOMES.includes(check.outcome) || known.has(check.name)) {
      complete = false;
      continue;
    }
    known.set(check.name, check);
  }
  const checks = EXPECTED_CHECKS.map((name) => known.get(name) ?? { name, outcome: "not run" as const, reason: missingReason });
  return { checks, complete };
}

function aggregate(checks: ScratchCheck[]): { outcome: ScratchOutcome; reason?: string } {
  if (checks.some((check) => check.outcome === "fail")) return { outcome: "fail", reason: "one or more checks failed" };
  if (checks.some((check) => check.outcome === "not run")) return { outcome: "not run", reason: "one or more checks were not run" };
  return { outcome: "pass" };
}

/**
 * Run the scratch trial only after explicit opt-in. The result records each check's own outcome and reason,
 * plus the aggregate outcome the checks imply, and a cleanup failure overrides the aggregate to `fail`.
 */
export async function runScratchAdapterTrial(options: ScratchRunOptions): Promise<ScratchTrialResult> {
  const admitted = inspectScratchPreconditions(options);
  if (!admitted.ok) {
    const checks = notRunChecks(admitted.result.reason);
    if (options.cleanup) {
      try {
        if (await options.cleanup([]) !== "ok") return { outcome: "fail", checks, reason: "cleanup failed" };
      } catch {
        return { outcome: "fail", checks, reason: "cleanup failed" };
      }
    }
    return { outcome: "not run", checks, reason: admitted.result.reason };
  }

  const minted: string[] = [];
  let result: ScratchTrialResult;
  try {
    if (!options.execute) {
      const reason = "no authorized scratch runner";
      result = { outcome: "not run", checks: notRunChecks(reason), reason };
    } else {
      const fixture: ScratchFixture = {
        ...admitted.fixture,
        mint: (relative: string) => mintScratchResource(admitted.fixture.root, minted, relative),
      };
      const reported = await options.execute(fixture);
      const { checks, complete } = recordChecks(reported, "the runner did not report this check");
      result = complete
        ? { checks, ...aggregate(checks) }
        : { outcome: "fail", checks, reason: "the runner did not report each of the four checks exactly once" };
    }
  } catch {
    result = { outcome: "fail", checks: notRunChecks("the scratch runner threw"), reason: "the scratch runner threw" };
  }

  const cleanup = options.cleanup ?? (async (resources: readonly string[]) => {
    try {
      for (const path of resources) removeMintedResource(admitted.fixture.root, path);
      return "ok" as const;
    } catch {
      return "cleanup-failed" as const;
    }
  });
  try {
    if (await cleanup(minted) !== "ok") result = { ...result, outcome: "fail", reason: "cleanup failed" };
  } catch {
    result = { ...result, outcome: "fail", reason: "cleanup failed" };
  }
  return result;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const live = args.includes("--live");
  const root = args.find((arg) => !arg.startsWith("--"));
  if (!root) {
    console.error("usage: bun scripts/work-adapter-scratch.ts <fresh-scratch-root> [--live]");
    console.error("note: this CLI has no runner, so an admitted --live run reports every check as `not run`");
    process.exit(2);
  }
  const result = await runScratchAdapterTrial({ root: resolve(root), live });
  for (const check of result.checks) {
    console.log(`${check.name}: ${check.outcome}${check.reason ? ` — ${check.reason}` : ""}`);
  }
  if (result.reason) console.log(`reason: ${result.reason}`);
  console.log(result.outcome);
  if (result.outcome === "fail") process.exitCode = 1;
}
