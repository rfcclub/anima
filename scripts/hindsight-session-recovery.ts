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
 * - The diagnostics and transcripts are global (`~/.hindsight/...`) while banks are per project
 *   (`coding-agent::<project>`), so a replay must know the originating project. A row that does
 *   not carry one is reported as unknown rather than guessed from the working directory.
 *
 * Usage: bun scripts/hindsight-session-recovery.ts [--diagnostics <path>] [--transcripts <dir>]
 *
 * By default it reads the installed plugin's own paths: its diagnostics at
 * `~/.hindsight/coding-agents-logs/diag.jsonl`, and its per-session journals, which the plugin
 * writes under `$TMPDIR/hindsight-<harness>/<session id>.journal.jsonl` (older builds wrote
 * `<session id>.jsonl`). `--transcripts <dir>` / `HINDSIGHT_TRANSCRIPTS_DIR` restrict the
 * transcript search to one directory.
 *
 * Exit code 0 when the report was produced (failures or not), 2 when it could not be read.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";

/** One `retain_failed` diagnostic the plugin wrote, with the timestamp it actually carried. */
export interface RetainFailure {
  sessionId: string;
  /** Epoch milliseconds, or undefined when the row carried no usable timestamp. */
  at: number | undefined;
  /** The project the failure belongs to, when the row (or its transcript) says. */
  project: string | undefined;
}

export interface DiagnosticsReport {
  /** Parse problems that would otherwise hide a failure: unreadable rows, bad session ids. */
  problems: string[];
  failures: RetainFailure[];
}

export interface ReportDeps {
  /** The plugin's diagnostics. A missing file reads as empty. */
  readDiagnostics(): string;
  /** The session's transcript, or undefined when it is gone. */
  readTranscript(sessionId: string): string | undefined;
}

const EVENT_NAMES = new Set(["retain_failed", "retain-failed"]);
const SESSION = /^[A-Za-z0-9._:-]{1,200}$/;
const PROJECT = /^[A-Za-z0-9._-]{1,200}$/;

/** The largest value `new Date()` accepts; anything above it is not a usable time. */
const MAX_EPOCH_MS = 8.64e15;

/**
 * Epoch ms from a number (seconds or ms), a numeric string, or a parseable date string.
 * Values outside the range `Date` can represent (a nanosecond timestamp, say) are unusable and
 * return undefined instead of becoming an Invalid Date that would abort the whole report.
 */
function readTimestamp(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return normalizeEpoch(raw);
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) return normalizeEpoch(Number(trimmed));
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function normalizeEpoch(value: number): number | undefined {
  const ms = value > 1e11 ? value : value * 1000;
  return Number.isFinite(ms) && ms >= 0 && ms <= MAX_EPOCH_MS ? ms : undefined;
}

function readProject(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const name = basename(raw.trim().replace(/[/\\]+$/, ""));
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
    const project = readProject(row.project) ?? readProject(row.project_name) ?? readProject(row.cwd);
    failures.push({ sessionId, at, project });
  }
  return {
    problems,
    failures: failures.sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity)),
  };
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
  if (at === undefined) return "no timestamp";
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
    const transcript = deps.readTranscript(failure.sessionId);
    const project = failure.project ?? (transcript === undefined ? undefined : projectFromTranscript(transcript));
    const bank = project ? `coding-agent::${project}` : undefined;
    const route = bank ? `bank ${bank}` : "project unknown (not guessed from the working directory)";
    const kept =
      transcript === undefined
        ? "transcript gone: nothing left to retry"
        : `transcript present (${transcript.length} chars): not replayed by this script`;
    lines.push(`hindsight diagnostic: ${stamp(failure.at)} ${failure.sessionId}: ${route}; ${kept}`);
  }

  const sessions = new Set(failures.map((failure) => failure.sessionId));
  lines.push(
    `hindsight diagnostic: ${failures.length} failed write-back${failures.length === 1 ? "" : "s"} across ${sessions.size} session${sessions.size === 1 ? "" : "s"}; nothing was sent`,
  );
  return lines;
}

// ── CLI ──────────────────────────────────────────────────────────────────────

/** Where the installed plugin writes its diagnostics. */
const DEFAULT_DIAGNOSTICS_PATH = join(homedir(), ".hindsight", "coding-agents-logs", "diag.jsonl");

function arg(name: string): string | undefined {
  const i = Bun.argv.indexOf(`--${name}`);
  return i >= 0 ? Bun.argv[i + 1] : undefined;
}

/**
 * The session's journal file. The plugin keeps it at `$TMPDIR/hindsight-<harness>/<session>.journal.jsonl`
 * (older builds used `<session>.jsonl`), so both names are tried in every `hindsight-*` directory.
 * An explicit `--transcripts <dir>` is searched on its own; otherwise the temp directory is scanned.
 */
export function findTranscript(sessionId: string, transcriptsDir?: string): string | undefined {
  const dirs = transcriptsDir === undefined ? pluginJournalDirs() : [transcriptsDir];
  for (const dir of dirs) {
    for (const name of [`${sessionId}.journal.jsonl`, `${sessionId}.jsonl`]) {
      const path = join(dir, name);
      if (existsSync(path)) return path;
    }
  }
  return undefined;
}

/** Every `$TMPDIR/hindsight-*` directory the plugin may have used for a harness. */
function pluginJournalDirs(): string[] {
  let names: string[];
  try {
    names = readdirSync(tmpdir()).filter((name) => name.startsWith("hindsight-"));
  } catch {
    return [];
  }
  return names.sort().map((name) => join(tmpdir(), name));
}

if (import.meta.main) {
  const diagnosticsPath = arg("diagnostics") ?? Bun.env.HINDSIGHT_DIAGNOSTICS ?? DEFAULT_DIAGNOSTICS_PATH;
  const transcriptsDir = arg("transcripts") ?? Bun.env.HINDSIGHT_TRANSCRIPTS_DIR;

  const deps: ReportDeps = {
    readDiagnostics: () => (existsSync(diagnosticsPath) ? readFileSync(diagnosticsPath, "utf8") : ""),
    readTranscript: (sessionId: string) => {
      const path = findTranscript(sessionId, transcriptsDir);
      return path === undefined ? undefined : readFileSync(path, "utf8");
    },
  };

  if (!existsSync(diagnosticsPath)) {
    console.log("hindsight diagnostic: diagnostics file not found");
    process.exit(0);
  }

  try {
    for (const line of reportDiagnostics(deps)) console.log(line);
  } catch (error) {
    console.error(`hindsight diagnostic: could not read diagnostics: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
}
