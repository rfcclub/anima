#!/usr/bin/env bun
/**
 * Manual diagnostic for Hindsight session write-backs that failed while the server was down.
 *
 * **Status: manual diagnostic, report only.** Run it yourself when you suspect sessions were
 * lost during an outage. It reads the `retain_failed` diagnostics the third-party Hindsight
 * coding-agent plugin leaves behind and lists every failed session with what is still on disk:
 * the failure times, the project the failure belongs to, and whether its transcript survives.
 *
 * It deliberately does **not** recover anything:
 *
 * - Nothing invokes it at session start or on a schedule, and nothing displays its output, so a
 *   result here is only what the operator reads.
 * - Replaying a raw harness transcript under the plugin's live document id would send a body the
 *   plugin's own formatter (and its operation-level retry identity) never produced. That code is
 *   not in this repository, so this script cannot match it; a replay could overwrite good data.
 * - The diagnostics are global while banks are per project (`coding-agent::<project>`), so a
 *   replay must know the originating project. A row that does not carry one, and whose session
 *   has no plugin cursor or transcript cwd to derive it from, is reported as unknown rather
 *   than guessed from the working directory.
 *
 * Locations (the installed plugin's, `@vectorize-io/hindsight-coding-agents`):
 *
 * - Diagnostics default to `$HINDSIGHT_DIAG_FILE` or
 *   `~/.hindsight/coding-agents-logs/diag.jsonl`.
 * - Transcript survival is checked against the plugin's per-session cursor
 *   (`$TMPDIR/hindsight-<harness>/<session>.retain.json`), which names the bank this session
 *   retained into and the transcript paths it used. Sessions without a cursor fall back to
 *   Claude Code transcripts (`~/.claude/projects/<encoded-cwd>/<session>.jsonl`). Only file
 *   sizes and a bounded prefix read are used — a transcript is never loaded whole.
 *
 * Usage: bun scripts/hindsight-session-recovery.ts [--diagnostics <path>] [--transcripts <dir>]
 * `--transcripts <dir>` replaces the default search with one explicit directory holding
 * `<session>.jsonl` transcripts and/or `<session>.retain.json` cursors.
 * Exit code 0 when the report was produced (failures or not), 2 when it could not be read
 * (a missing diagnostics file counts as could not be read).
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/** One `retain_failed` diagnostic the plugin wrote, with the timestamp it actually carried. */
export interface RetainFailure {
  sessionId: string;
  /** Epoch milliseconds, or undefined when the row carried no usable timestamp. */
  at: number | undefined;
  /** The harness that ran the session (e.g. `claude-code`), when the row names one. */
  harness: string | undefined;
  /** Raw working directory the row carried, when it carried one. */
  cwd: string | undefined;
  /** The project the failure belongs to, when the row names one explicitly. */
  project: string | undefined;
}

export interface DiagnosticsReport {
  /** Parse problems that would otherwise hide a failure: unreadable rows, bad session ids. */
  problems: string[];
  failures: RetainFailure[];
}

/** What still exists on disk for one failed session. */
export interface SessionLookup {
  /** Existing transcript path, or undefined when the transcript is gone. */
  path: string | undefined;
  /** Transcript size in bytes, when it exists. */
  sizeBytes: number | undefined;
  /** The exact bank the plugin retained this session into, when its cursor survives. */
  bank: string | undefined;
  /** Working directory recorded for the session (cursor root file or transcript row). */
  cwd: string | undefined;
}

export interface ReportDeps {
  /** The plugin's diagnostics. */
  readDiagnostics(): string;
  /** What survives on disk for a session: transcript, its size, its bank/cwd when known. */
  lookupSession(sessionId: string, harness: string | undefined): SessionLookup;
}

const EVENT_NAMES = new Set(["retain_failed", "retain-failed"]);
const SESSION = /^[A-Za-z0-9._:-]{1,200}$/;
const PROJECT = /^[A-Za-z0-9._-]{1,200}$/;
const BANK = /^[A-Za-z0-9._:-]{1,200}$/;
/** Largest |epoch ms| a JS Date can hold; anything beyond is not a usable timestamp. */
const MAX_DATE_MS = 8.64e15;
/** How much of a transcript to look at when hunting for its cwd row. */
const TRANSCRIPT_PREFIX_BYTES = 1024 * 1024;

/** Epoch ms from a number (seconds or ms), a numeric string, or a parseable date string. */
function readTimestamp(raw: unknown): number | undefined {
  const toMs = (value: number): number | undefined => {
    if (!Number.isFinite(value)) return undefined;
    const ms = value > 1e11 ? value : value * 1000;
    return Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS ? ms : undefined;
  };
  if (typeof raw === "number") return toMs(raw);
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) return toMs(Number(trimmed));
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && Math.abs(parsed) <= MAX_DATE_MS ? parsed : undefined;
  }
  return undefined;
}

function readProject(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const name = basename(raw.trim().replace(/[/\\]+$/, ""));
  return name && PROJECT.test(name) ? name : undefined;
}

function readHarness(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const name = raw.trim();
  return name && PROJECT.test(name) ? name : undefined;
}

function looksLikeBareRepository(dir: string): boolean {
  try {
    return (
      statSync(join(dir, "HEAD")).isFile() &&
      statSync(join(dir, "objects")).isDirectory() &&
      statSync(join(dir, "refs")).isDirectory()
    );
  } catch {
    return false;
  }
}

/** The `.git` common dir for a worktree gitdir: follow its `commondir` pointer when present. */
function commonDirOf(gitDir: string): string {
  const pointerFile = join(gitDir, "commondir");
  try {
    if (statSync(pointerFile).isFile()) {
      const pointer = readFileSync(pointerFile, "utf8").trim();
      if (pointer) return isAbsolute(pointer) ? pointer : resolve(gitDir, pointer);
    }
  } catch {
    // No readable commondir pointer: the gitdir itself is the common dir.
  }
  return gitDir;
}

/**
 * Walk up from `directory` to the `.git` common dir, the way the plugin probes: a `.git`
 * directory, a `.git` pointer file (worktrees), or a bare repository directory itself.
 */
function probeCommonDir(directory: string): string | undefined {
  let current = resolve(directory);
  for (;;) {
    const dotGit = join(current, ".git");
    try {
      const st = statSync(dotGit);
      if (st.isDirectory()) return commonDirOf(dotGit);
      if (st.isFile()) {
        const match = /^\s*gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"));
        if (match) {
          const gitDir = isAbsolute(match[1]!) ? match[1]! : resolve(current, match[1]!);
          return commonDirOf(gitDir);
        }
      }
    } catch {
      // No `.git` readable here; keep walking up.
    }
    if (looksLikeBareRepository(current)) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/**
 * The project name the plugin would derive for a directory: the basename of the main
 * worktree root (so a linked worktree reports the main repository's name, never its own),
 * falling back to the directory's own basename outside any repository.
 */
export function gitProjectName(directory: string): string | undefined {
  const trimmed = directory.trim();
  if (!trimmed) return undefined;
  const commonDir = probeCommonDir(trimmed);
  let root: string;
  if (!commonDir) root = resolve(trimmed);
  else if (basename(commonDir) === ".git") root = dirname(commonDir);
  else if (basename(commonDir).startsWith(".") && looksLikeBareRepository(commonDir)) root = dirname(commonDir);
  else root = commonDir;
  const name = basename(root);
  return name && PROJECT.test(name) ? name : undefined;
}

/**
 * Every failure the diagnostics contain, oldest first, plus a problem line for every row this
 * script could not attribute. A timestamp-less failure is kept (not dropped) with `at: undefined`.
 */
export function parseRetainFailures(text: string): DiagnosticsReport {
  const problems: string[] = [];
  const failures: RetainFailure[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!.trim();
    if (!line) continue;
    const where = `diagnostics line ${index + 1}`;
    if (!line.startsWith("{")) {
      problems.push(`${where}: not JSON, skipped`);
      continue;
    }
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      problems.push(`${where}: unparseable JSON, skipped`);
      continue;
    }
    const event = row.event ?? row.type ?? row.kind;
    if (typeof event !== "string" || !EVENT_NAMES.has(event)) continue;
    const sessionId = row.session_id ?? row.sessionId ?? row.session;
    if (typeof sessionId !== "string" || !SESSION.test(sessionId)) {
      problems.push(`${where}: a retain_failed row with no usable session id, skipped`);
      continue;
    }
    // The plugin writes `ts`; the others are accepted in case a version differs.
    const raw = row.ts ?? row.timestamp ?? row.at ?? row.time;
    const at = readTimestamp(raw);
    if (raw !== undefined && at === undefined) {
      problems.push(`${where}: unusable timestamp ${JSON.stringify(raw)} for session ${sessionId}`);
    }
    const cwdRaw = row.cwd;
    const cwd = typeof cwdRaw === "string" && cwdRaw.trim() ? cwdRaw.trim() : undefined;
    const project = readProject(row.project) ?? readProject(row.project_name);
    failures.push({ sessionId, at, harness: readHarness(row.harness), cwd, project });
  }
  return {
    problems,
    failures: failures.sort((a, b) => {
      if (a.at === undefined || b.at === undefined) return a.at === undefined ? (b.at === undefined ? 0 : 1) : -1;
      return a.at - b.at;
    }),
  };
}

/** The raw cwd a transcript's own rows name, when they carry one; undefined otherwise. */
export function cwdFromTranscript(transcript: string): string | undefined {
  for (const line of transcript.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const row = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof row.cwd === "string" && row.cwd.trim()) return row.cwd.trim();
    } catch {
      // A transcript row we cannot read says nothing about the cwd.
    }
  }
  return undefined;
}

/** The project a transcript's own rows name, when they carry a cwd; undefined otherwise. */
export function projectFromTranscript(transcript: string): string | undefined {
  for (const line of transcript.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const row = JSON.parse(trimmed) as Record<string, unknown>;
      const project = readProject(row.cwd) ?? readProject(row.project);
      if (project) return project;
    } catch {
      // A transcript row we cannot read says nothing about the project.
    }
  }
  return undefined;
}

const stamp = (at: number | undefined): string => {
  if (at === undefined || !Number.isFinite(at) || Math.abs(at) > MAX_DATE_MS) return "no timestamp";
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "no timestamp" : date.toISOString();
};

/**
 * The whole report, one line per finding. Sessions that failed more than once are listed once per
 * failure instance: an earlier failure does not settle a later one.
 */
export function reportDiagnostics(deps: ReportDeps): string[] {
  const text = deps.readDiagnostics();
  const { problems, failures } = parseRetainFailures(text);
  const lines = problems.map((problem) => `hindsight diagnostic: ${problem}`);
  if (failures.length === 0) {
    lines.push("hindsight diagnostic: no retain_failed events");
    return lines;
  }

  for (const failure of failures) {
    const session = deps.lookupSession(failure.sessionId, failure.harness);
    const project =
      failure.project ??
      (failure.cwd !== undefined ? gitProjectName(failure.cwd) : undefined) ??
      (session.cwd !== undefined ? gitProjectName(session.cwd) : undefined);
    const bank = session.bank ?? (project ? `coding-agent::${project}` : undefined);
    const route = bank ? `bank ${bank}` : "project unknown (not guessed from the working directory)";
    const kept =
      session.path === undefined
        ? "transcript gone: nothing left to retry"
        : `transcript present${session.sizeBytes === undefined ? "" : ` (${session.sizeBytes} bytes)`}: not replayed by this script`;
    lines.push(`hindsight diagnostic: ${stamp(failure.at)} ${failure.sessionId}: ${route}; ${kept}`);
  }

  const sessions = new Set(failures.map((failure) => failure.sessionId));
  lines.push(
    `hindsight diagnostic: ${failures.length} failed write-back${failures.length === 1 ? "" : "s"} across ${sessions.size} session${sessions.size === 1 ? "" : "s"}; nothing was sent`,
  );
  return lines;
}

// ── CLI ──────────────────────────────────────────────────────────────────────

const DEFAULT_DIAGNOSTICS_PATH = join(homedir(), ".hindsight", "coding-agents-logs", "diag.jsonl");

function arg(name: string): string | undefined {
  const i = Bun.argv.indexOf(`--${name}`);
  return i >= 0 ? Bun.argv[i + 1] : undefined;
}

function statSize(path: string): number | undefined {
  try {
    const st = statSync(path);
    return st.isFile() ? st.size : undefined;
  } catch {
    return undefined;
  }
}

function firstExisting(paths: string[]): string | undefined {
  for (const path of paths) {
    if (statSize(path) !== undefined) return path;
  }
  return undefined;
}

/** The first cwd a transcript names, read from a bounded prefix only — never the whole file. */
function cwdFromFilePrefix(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(TRANSCRIPT_PREFIX_BYTES);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return cwdFromTranscript(buffer.toString("utf8", 0, read));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The plugin's per-session cursor: the bank it retained into and the transcript paths it used. */
function readCursor(path: string): { bank: string | undefined; paths: string[] } | undefined {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const bank = typeof raw.bank === "string" && BANK.test(raw.bank) ? raw.bank : undefined;
    const paths = Array.isArray(raw.paths)
      ? raw.paths.filter((candidate): candidate is string => typeof candidate === "string" && candidate.length > 0)
      : [];
    return { bank, paths };
  } catch {
    return undefined;
  }
}

/** The cwd the plugin recorded for a session root, when its `.root` file survives. */
function readRootCwd(dir: string, sessionId: string): string | undefined {
  try {
    const first = readFileSync(join(dir, `${sessionId}.root`), "utf8").split("\n")[0]?.trim();
    return first ? first : undefined;
  } catch {
    return undefined;
  }
}

function lookupFromDir(dir: string, sessionId: string): SessionLookup {
  const cursor = readCursor(join(dir, `${sessionId}.retain.json`));
  const candidates = [
    ...(cursor?.paths ?? []).map((candidate) => (isAbsolute(candidate) ? candidate : join(dir, candidate))),
    // The plugin's per-session journal (older builds wrote `<session>.jsonl`).
    join(dir, `${sessionId}.journal.jsonl`),
    join(dir, `${sessionId}.jsonl`),
  ];
  const path = firstExisting(candidates);
  const rootCwd = readRootCwd(dir, sessionId);
  return {
    path,
    sizeBytes: path === undefined ? undefined : statSize(path),
    bank: cursor?.bank,
    // A surviving cursor bank is exact, so the transcript prefix (a cwd hunt) is only worth
    // reading when the bank is still unknown after the row and the root file.
    cwd: cursor?.bank !== undefined || path === undefined ? rootCwd : (cwdFromFilePrefix(path) ?? rootCwd),
  };
}

function findInClaudeProjects(sessionId: string): string | undefined {
  const root = join(homedir(), ".claude", "projects");
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = join(root, entry.name, `${sessionId}.jsonl`);
    if (statSize(candidate) !== undefined) return candidate;
  }
  return undefined;
}

if (import.meta.main) {
  const diagnosticsPath =
    arg("diagnostics") ?? (Bun.env.HINDSIGHT_DIAG_FILE || Bun.env.HINDSIGHT_DIAGNOSTICS || DEFAULT_DIAGNOSTICS_PATH);
  const explicitTranscriptsDir = arg("transcripts") ?? (Bun.env.HINDSIGHT_TRANSCRIPTS_DIR || undefined);

  function lookupSession(sessionId: string, harness: string | undefined): SessionLookup {
    if (explicitTranscriptsDir !== undefined) return lookupFromDir(explicitTranscriptsDir, sessionId);

    const dirs: string[] = [];
    if (harness !== undefined) {
      dirs.push(join(tmpdir(), `hindsight-${harness}`));
    } else {
      try {
        for (const entry of readdirSync(tmpdir(), { withFileTypes: true })) {
          if (entry.isDirectory() && entry.name.startsWith("hindsight-")) dirs.push(join(tmpdir(), entry.name));
        }
      } catch {
        // No tmp hindsight dirs to search.
      }
    }
    for (const dir of dirs) {
      const hit = lookupFromDir(dir, sessionId);
      if (hit.path !== undefined || hit.bank !== undefined || hit.cwd !== undefined) return hit;
    }

    if (harness === undefined || harness === "claude-code") {
      const claudePath = findInClaudeProjects(sessionId);
      if (claudePath !== undefined) {
        return { path: claudePath, sizeBytes: statSize(claudePath), bank: undefined, cwd: cwdFromFilePrefix(claudePath) };
      }
    }
    return { path: undefined, sizeBytes: undefined, bank: undefined, cwd: undefined };
  }

  const deps: ReportDeps = {
    readDiagnostics: () => readFileSync(diagnosticsPath, "utf8"),
    lookupSession,
  };

  if (!existsSync(diagnosticsPath)) {
    console.error(`hindsight diagnostic: diagnostics file not found: ${diagnosticsPath}`);
    process.exit(2);
  }

  try {
    for (const line of reportDiagnostics(deps)) console.log(line);
  } catch (error) {
    console.error(`hindsight diagnostic: could not read diagnostics: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
}
