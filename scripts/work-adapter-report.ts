#!/usr/bin/env bun
/**
 * Read-only adapter comparison metrics for the work adapter trial (rfcclub/anima#420).
 *
 * Reads a scratch snapshot of the work database and an injected read-only PR/review port. Session metrics are
 * attributed to the adapter stored on each session; work-level PR/review outcomes are attributed once per work,
 * with explicit `unknown` and `mixed` buckets. No actor names, raw issue/PR text, repository paths or
 * credential-shaped values are emitted.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Database, constants } from "bun:sqlite";
import { spawnGh } from "../src/mesh-jobs/github";
import type { WorkGitHub } from "../src/work/evidence";
import { ghWorkGitHub } from "../src/work/gh-adapter";

/** Read-only remote port: the report never receives a merge, push or review-writing capability. */
export type AdapterReportGitHub = Pick<WorkGitHub, "pullRequest" | "reviews">;

export interface AdapterReportOptions {
  /**
   * A scratch copy of the work database, checkpointed so that no `-wal` sidecar holds pending frames. The report
   * opens it read-only and never writes to it.
   */
  dbPath: string;
  github: AdapterReportGitHub;
  now?: () => number;
}

export interface AdapterMetrics {
  sessions: number;
  iterations: number;
  execMs: number;
  stopReasons: Record<string, number>;
}

export interface WorkOutcome {
  works: number;
  openedPrs: number;
  mergedPrs: number;
  reviewRounds: number;
  requestedChanges: number;
  /** Works whose recorded PR could not be read from the remote port. */
  unknownEvidence: number;
}

export interface AdapterComparisonReport {
  generatedAt: string;
  snapshotHash: string;
  works: number;
  sessions: number;
  adapterMetrics: Record<string, AdapterMetrics>;
  workOutcomes: Record<string, WorkOutcome>;
}

function emptyMetrics(): AdapterMetrics {
  return { sessions: 0, iterations: 0, execMs: 0, stopReasons: Object.create(null) as Record<string, number> };
}

function emptyOutcome(): WorkOutcome {
  return { works: 0, openedPrs: 0, mergedPrs: 0, reviewRounds: 0, requestedChanges: 0, unknownEvidence: 0 };
}

/**
 * A snapshot must be checkpointed before it is used. SQLite in WAL mode (which is how `WorkStore` opens the
 * database, `src/work/store.ts`) keeps committed frames in `<db>-wal`; a snapshot copied without that sidecar,
 * or taken while frames are pending, silently reports stale rows. An empty `-wal` (or none at all) means the
 * main file is the whole snapshot.
 */
function assertCheckpointedSnapshot(path: string): void {
  const wal = `${path}-wal`;
  if (!existsSync(wal)) return;
  const { size } = statSync(wal);
  if (size === 0) return;
  throw new Error(
    `work db snapshot has ${size} uncheckpointed WAL bytes (${wal}); checkpoint it (e.g. VACUUM INTO) before reporting`,
  );
}

/**
 * Open the snapshot without letting SQLite write anything next to it. A plain `readonly` handle on a database
 * whose header declares WAL mode still wants a shared-memory sidecar: in a writable directory it silently
 * creates `<db>-shm`, and in a read-only one it fails to open at all, so "never writes to it" would not hold.
 * Opening the file through an `immutable` URI pins the snapshot as a finished, unchanging database: SQLite
 * then neither creates nor consults the sidecars, and the report only reads the bytes it hashed.
 */
function openSnapshot(path: string): Database {
  return new Database(
    `${pathToFileURL(path).href}?immutable=1`,
    constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
  );
}

/** The snapshot digest covers every file the rows can come from: the main database and a checkpointed WAL. */
function snapshotHash(path: string): string {
  if (!existsSync(path)) throw new Error(`work db not found: ${path}`);
  const hash = createHash("sha256").update(readFileSync(path));
  const wal = `${path}-wal`;
  if (existsSync(wal)) hash.update(readFileSync(wal));
  return hash.digest("hex");
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * ASCII lowercasing for identifiers (adapter and stop labels, logins, repo names, object ids). `String.prototype
 * .toLowerCase` applies Unicode locale mappings, so in a Turkish locale `I` becomes the dotless i and `Low` or
 * `Istanbul` would not normalize to `low`/`istanbul`. GitHub identifiers are ASCII, and an ASCII-only fold is stable under
 * every locale.
 */
function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 32));
}

/** Adapter labels are identifiers, never free text: unknown and malformed historical values share `unknown`. */
function adapterKey(adapter: unknown): string {
  if (typeof adapter !== "string") return "unknown";
  const value = asciiLower(adapter.trim());
  return /^[a-z][a-z0-9_-]{0,31}$/.test(value) ? value : "unknown";
}

function stopKey(stop: unknown): string {
  if (typeof stop !== "string") return "unknown";
  const value = asciiLower(stop.trim());
  return /^[a-z][a-z0-9_-]{0,31}$/.test(value) ? value : "unknown";
}

/** One work-level outcome bucket: a single adapter when every session agrees, otherwise `mixed` or `unknown`. */
function workAdapterBucket(sessionAdapters: unknown[]): string {
  const keys = sessionAdapters.map(adapterKey);
  const known = new Set(keys.filter((key) => key !== "unknown"));
  if (known.size === 0) return "unknown";
  if (known.size > 1 || keys.some((key) => key === "unknown")) return "mixed";
  return [...known][0]!;
}

function sortedEntries<T>(record: Record<string, T>): Array<[string, T]> {
  return Object.entries(record).sort(([a], [b]) => a.localeCompare(b));
}

/**
 * A review round is a distinct reviewed head with eligible review evidence. Eligible evidence is a verdict by
 * someone other than the PR author: approvals, change requests and dismissals count; comments and pending reviews
 * do not. Requested changes counts the change-request verdicts in that evidence.
 */
function reviewMetrics(
  reviews: Array<{ state: string; commitId: string; authorLogin: string }>,
  prAuthorLogin: string,
): { reviewRounds: number; requestedChanges: number } {
  const author = asciiLower(prAuthorLogin);
  const eligible = reviews.filter((review) =>
    review.commitId.length > 0
    && asciiLower(review.authorLogin) !== author
    && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state),
  );
  return {
    reviewRounds: new Set(eligible.map((review) => asciiLower(review.commitId))).size,
    requestedChanges: eligible.filter((review) => review.state === "CHANGES_REQUESTED").length,
  };
}

export function formatAdapterReport(report: AdapterComparisonReport): string {
  const lines = [
    `adapter comparison: ${report.generatedAt}`,
    `works=${report.works} sessions=${report.sessions} snapshotHash=${report.snapshotHash}`,
    "",
    "adapter              sessions  iterations  exec_ms  stop_reasons",
  ];
  for (const [adapter, metrics] of sortedEntries(report.adapterMetrics)) {
    lines.push([
      adapter.padEnd(20),
      String(metrics.sessions).padStart(8),
      String(metrics.iterations).padStart(10),
      String(metrics.execMs).padStart(8),
      stableStringify(metrics.stopReasons),
    ].join("  "));
  }
  lines.push("", "work outcomes by adapter: works  opened_prs  merged_prs  review_rounds  requested_changes  unknown_evidence");
  for (const [adapter, outcome] of sortedEntries(report.workOutcomes)) {
    lines.push([
      adapter.padEnd(20),
      String(outcome.works).padStart(5),
      String(outcome.openedPrs).padStart(10),
      String(outcome.mergedPrs).padStart(10),
      String(outcome.reviewRounds).padStart(14),
      String(outcome.requestedChanges).padStart(17),
      String(outcome.unknownEvidence).padStart(16),
    ].join("  "));
  }
  return `${lines.join("\n")}\n`;
}

export async function buildAdapterComparisonReport(options: AdapterReportOptions): Promise<AdapterComparisonReport> {
  assertCheckpointedSnapshot(options.dbPath);
  const beforeHash = snapshotHash(options.dbPath);
  const db = openSnapshot(options.dbPath);
  try {
    db.run("PRAGMA query_only = ON");
    const works = db.query("SELECT * FROM works").all() as Array<Record<string, unknown>>;
    const sessions = db.query("SELECT * FROM work_sessions").all() as Array<Record<string, unknown>>;
    const adapterMetrics = Object.create(null) as Record<string, AdapterMetrics>;
    const sessionsByWork = new Map<string, Array<Record<string, unknown>>>();

    for (const session of sessions) {
      const workId = String(session.work_id);
      const key = adapterKey(session.adapter);
      const metrics = adapterMetrics[key] ??= emptyMetrics();
      metrics.sessions += 1;
      metrics.iterations += Number(session.iterations ?? 0);
      metrics.execMs += Number(session.exec_ms ?? 0);
      const stop = stopKey(session.stop_cause);
      metrics.stopReasons[stop] = (metrics.stopReasons[stop] ?? 0) + 1;
      const list = sessionsByWork.get(workId) ?? [];
      list.push(session);
      sessionsByWork.set(workId, list);
    }

    const workOutcomes = Object.create(null) as Record<string, WorkOutcome>;
    for (const work of works) {
      const workId = String(work.work_id);
      const bucket = workAdapterBucket((sessionsByWork.get(workId) ?? []).map((session) => session.adapter));
      const outcome = workOutcomes[bucket] ??= emptyOutcome();
      outcome.works += 1;

      const prNumber = typeof work.pr_number === "number" ? work.pr_number : null;
      if (prNumber === null) continue;
      outcome.openedPrs += 1;
      try {
        const repo = String(work.repo);
        const pr = await options.github.pullRequest(repo, prNumber);
        if (pr.number !== prNumber || asciiLower(pr.repo) !== asciiLower(repo)) {
          throw new Error("pull request identity mismatch");
        }
        if (pr.merged) outcome.mergedPrs += 1;
        // Merged state is counted before reviews are read, so a review failure cannot drop a merged PR.
        const reviews = await options.github.reviews(repo, prNumber);
        const measured = reviewMetrics(reviews, pr.authorLogin);
        outcome.reviewRounds += measured.reviewRounds;
        outcome.requestedChanges += measured.requestedChanges;
      } catch {
        // The host recorded a PR but the remote evidence is unavailable: count it, never invent review data.
        outcome.unknownEvidence += 1;
      }
    }

    assertCheckpointedSnapshot(options.dbPath);
    const afterHash = snapshotHash(options.dbPath);
    if (beforeHash !== afterHash) throw new Error("read-only report mutated the source snapshot");
    return {
      generatedAt: new Date(options.now?.() ?? Date.now()).toISOString(),
      snapshotHash: afterHash,
      works: works.length,
      sessions: sessions.length,
      adapterMetrics,
      workOutcomes,
    };
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const dbPath = process.argv[2];
  if (!dbPath) {
    console.error("usage: bun scripts/work-adapter-report.ts <work.db>");
    process.exit(2);
  }
  // The CLI reads PR and review evidence through the same read-only `gh` adapter the reconciler uses, so a
  // recorded pull request is counted from real evidence instead of always landing in `unknown_evidence`.
  // Only `pullRequest` and `reviews` are visible here: the report cannot reach a merge or a push.
  const gh = ghWorkGitHub(spawnGh());
  const report = await buildAdapterComparisonReport({
    dbPath,
    github: { pullRequest: gh.pullRequest, reviews: gh.reviews },
  });
  process.stdout.write(formatAdapterReport(report));
}
