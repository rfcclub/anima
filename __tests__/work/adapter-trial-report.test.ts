import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWorkConfig } from "../../src/work/config";
import { WorkStore } from "../../src/work/store";
import {
  type AdapterReportGitHub,
  buildAdapterComparisonReport,
  formatAdapterReport,
} from "../../scripts/work-adapter-report";

const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

function fixtureDb(): { root: string; dbPath: string } {
  const root = mkdtempSync(join(tmpdir(), "adapter-report-"));
  const dbPath = join(root, "work.db");
  const store = WorkStore.open(dbPath, { rootBase: join(root, "roots") });
  try {
    // A handover: per-session metrics belong to the adapter that actually ran each session.
    const handover = store.createWork({
      repo: "rfcclub/anima",
      issue: 7,
      approvedDigest: "d1d1d1d1d1d1",
      config: loadWorkConfig({}),
    }).work;
    const first = store.reserveSession(handover.workId, { jobId: "job-1", claimId: "claim-1" }, "loop");
    if (!first.ok) throw new Error("first reserve failed");
    store.closeSession(first.session.sessionId, { iterations: 2, execMs: 1100, stopCause: "done" });
    const second = store.reserveSession(handover.workId, { jobId: "job-2", claimId: "claim-2" }, "low");
    if (!second.ok) throw new Error("second reserve failed");
    store.closeSession(second.session.sessionId, { iterations: 1, execMs: 500, stopCause: "max_reached" });
    store.recordPullRequest(handover.workId, {
      number: 12,
      head: "b".repeat(40),
      url: "https://example.invalid/rfcclub/anima/pull/12",
    });

    // A historical session with no stored adapter kind.
    const historical = store.createWork({
      repo: "rfcclub/anima",
      issue: 8,
      approvedDigest: "d2d2d2d2d2d2",
      config: loadWorkConfig({}),
    }).work;
    const old = store.reserveSession(historical.workId, { jobId: "job-3", claimId: "claim-3" });
    if (!old.ok) throw new Error("historical reserve failed");
    store.closeSession(old.session.sessionId, { iterations: 3, execMs: 700, stopCause: "question" });

    // A recorded PR whose remote evidence cannot be read.
    const unavailable = store.createWork({
      repo: "rfcclub/anima",
      issue: 9,
      approvedDigest: "d3d3d3d3d3d3",
      config: loadWorkConfig({}),
    }).work;
    const third = store.reserveSession(unavailable.workId, { jobId: "job-4", claimId: "claim-4" }, "low");
    if (!third.ok) throw new Error("third reserve failed");
    store.closeSession(third.session.sessionId, { iterations: 4, execMs: 900, stopCause: "deadline" });
    store.recordPullRequest(unavailable.workId, {
      number: 13,
      head: "c".repeat(40),
      url: "https://example.invalid/rfcclub/anima/pull/13",
    });
  } finally {
    store.close();
  }
  return { root, dbPath };
}

const pr = (repo: string, number: number) => ({
  repo,
  number,
  url: `https://example.invalid/${repo}/pull/${number}`,
  state: "closed" as const,
  merged: true,
  headSha: "b".repeat(40),
  headRef: "work/7-w",
  baseRef: "master",
  body: "raw-pr-body-secret",
  authorLogin: "author-login-secret",
});

const review = (state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED", commitId: string, authorLogin: string) => ({
  id: 1,
  state,
  commitId,
  authorLogin,
  authorType: "User",
  url: "https://example.invalid/review/1",
  submittedAt: "2026-11-08T12:00:00Z",
  body: "raw-review-body-secret",
});

function remotePort(overrides: Partial<AdapterReportGitHub> = {}): AdapterReportGitHub {
  return {
    pullRequest: async (repo, number) => {
      if (number === 13) throw new Error("network blocked");
      return pr(repo, number);
    },
    reviews: async (_repo, number) => {
      if (number === 13) return [];
      // Eligible evidence covers three distinct heads (c, d and e), so there are three review rounds:
      // two reviews on c are one round, and d and e are one each.
      return [
        review("CHANGES_REQUESTED", "c".repeat(40), "reviewer-one-secret"),
        review("APPROVED", "c".repeat(40), "reviewer-two-secret"),
        review("CHANGES_REQUESTED", "d".repeat(40), "reviewer-one-secret"),
        review("DISMISSED", "e".repeat(40), "reviewer-two-secret"),
        // Not eligible evidence: comments, self-review, and a review with no head.
        review("COMMENTED", "f".repeat(40), "reviewer-two-secret"),
        review("APPROVED", "f".repeat(40), "author-login-secret"),
        review("CHANGES_REQUESTED", "", "reviewer-one-secret"),
      ];
    },
    ...overrides,
  };
}

describe("adapter comparison report (#420 Task 12)", () => {
  test("reports exact per-adapter totals and work outcomes across handover, unknown, and unavailable evidence", async () => {
    const { root, dbPath } = fixtureDb();
    try {
      const before = hash(dbPath);
      const report = await buildAdapterComparisonReport({
        dbPath,
        github: remotePort(),
        now: () => Date.parse("2026-11-08T12:10:00Z"),
      });
      const after = hash(dbPath);

      expect(after).toBe(before);
      expect(report.snapshotHash).toBe(before);
      expect(report.works).toBe(3);
      expect(report.sessions).toBe(4);
      expect(report.adapterMetrics).toEqual({
        loop: { sessions: 1, iterations: 2, execMs: 1100, stopReasons: { done: 1 } },
        low: { sessions: 2, iterations: 5, execMs: 1400, stopReasons: { max_reached: 1, deadline: 1 } },
        unknown: { sessions: 1, iterations: 3, execMs: 700, stopReasons: { question: 1 } },
      });
      expect(report.workOutcomes).toEqual({
        mixed: { works: 1, openedPrs: 1, mergedPrs: 1, reviewRounds: 3, requestedChanges: 2, unknownEvidence: 0 },
        unknown: { works: 1, openedPrs: 0, mergedPrs: 0, reviewRounds: 0, requestedChanges: 0, unknownEvidence: 0 },
        low: { works: 1, openedPrs: 1, mergedPrs: 0, reviewRounds: 0, requestedChanges: 0, unknownEvidence: 1 },
      });

      const text = formatAdapterReport(report);
      expect(text).toContain("adapter comparison: 2026-11-08T12:10:00.000Z");
      expect(text).toContain("works=3 sessions=4");
      expect(text).toContain("snapshotHash=");
      expect(text).toContain("mixed");
      expect(text).toContain("unknown");
      // No actor names, raw PR/review text, repository names, URLs, or local paths.
      for (const secret of [
        root,
        "rfcclub/anima",
        "author-login-secret",
        "reviewer-one-secret",
        "reviewer-two-secret",
        "raw-pr-body-secret",
        "raw-review-body-secret",
        "https://example.invalid",
      ]) {
        expect(text).not.toContain(secret);
        expect(JSON.stringify(report)).not.toContain(secret);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("uses only a read-only remote port and leaves the snapshot bytes unchanged", async () => {
    const { root, dbPath } = fixtureDb();
    try {
      const before = readFileSync(dbPath);
      const accessed: string[] = [];
      const port = new Proxy(remotePort(), {
        get(target, property, receiver) {
          accessed.push(String(property));
          if (property !== "pullRequest" && property !== "reviews") {
            throw new Error(`unexpected remote capability: ${String(property)}`);
          }
          return Reflect.get(target, property, receiver);
        },
      }) as AdapterReportGitHub;

      const report = await buildAdapterComparisonReport({ dbPath, github: port });
      expect(report.sessions).toBe(4);
      expect([...new Set(accessed)].sort()).toEqual(["pullRequest", "reviews"]);
      expect(readFileSync(dbPath).equals(before)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a merged PR is still counted when its reviews cannot be read", async () => {
    const { root, dbPath } = fixtureDb();
    try {
      const report = await buildAdapterComparisonReport({
        dbPath,
        github: remotePort({
          reviews: async () => {
            throw new Error("reviews offline");
          },
        }),
      });
      expect(report.workOutcomes.mixed).toEqual({
        works: 1,
        openedPrs: 1,
        mergedPrs: 1,
        reviewRounds: 0,
        requestedChanges: 0,
        unknownEvidence: 1,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a missing PR reader is reported as unknown evidence rather than invented", async () => {
    const { root, dbPath } = fixtureDb();
    try {
      const report = await buildAdapterComparisonReport({
        dbPath,
        github: remotePort({
          pullRequest: async () => {
            throw new Error("offline");
          },
        }),
      });
      expect(report.workOutcomes.mixed).toEqual({
        works: 1,
        openedPrs: 1,
        mergedPrs: 0,
        reviewRounds: 0,
        requestedChanges: 0,
        unknownEvidence: 1,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("adapter and stop labels that collide with object prototype keys stay ordinary buckets", async () => {
    const root = mkdtempSync(join(tmpdir(), "adapter-report-prototype-"));
    try {
      const dbPath = join(root, "work.db");
      const store = WorkStore.open(dbPath, { rootBase: join(root, "roots") });
      try {
        const work = store.createWork({
          repo: "rfcclub/anima",
          issue: 10,
          approvedDigest: "d4d4d4d4d4d4",
          config: loadWorkConfig({}),
        }).work;
        const session = store.reserveSession(work.workId, { jobId: "job-5", claimId: "claim-5" }, "constructor");
        if (!session.ok) throw new Error("reserve failed");
        store.closeSession(session.session.sessionId, { iterations: 1, execMs: 1, stopCause: "toString" });
      } finally {
        store.close();
      }

      const report = await buildAdapterComparisonReport({ dbPath, github: remotePort() });
      expect(report.adapterMetrics["constructor"]).toEqual({
        sessions: 1,
        iterations: 1,
        execMs: 1,
        stopReasons: { tostring: 1 },
      });
      expect(report.workOutcomes["constructor"]?.works).toBe(1);
      expect(formatAdapterReport(report)).toContain("constructor");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
describe("adapter comparison report snapshot integrity (#420)", () => {
  function sidecarFixtures(name: string, frames: boolean): { root: string; dbPath: string } {
    const root = mkdtempSync(join(tmpdir(), `adapter-report-${name}-`));
    const dbPath = join(root, "work.db");
    const store = WorkStore.open(dbPath, { rootBase: join(root, "roots") });
    try {
      const work = store.createWork({
        repo: "rfcclub/anima",
        issue: 11,
        approvedDigest: "d5d5d5d5d5d5",
        config: loadWorkConfig({}),
      }).work;
      const session = store.reserveSession(work.workId, { jobId: "job-6", claimId: "claim-6" }, "low");
      if (!session.ok) throw new Error("reserve failed");
      store.closeSession(session.session.sessionId, { iterations: 1, execMs: 10, stopCause: "done" });
    } finally {
      store.close();
    }
    // A `-wal` sidecar: empty when the snapshot was checkpointed, non-empty when frames are pending.
    writeFileSync(join(root, "work.db-wal"), frames ? Buffer.from("pending frames\n") : Buffer.alloc(0));
    return { root, dbPath };
  }

  test("refuses a snapshot with uncheckpointed WAL frames", async () => {
    const { root, dbPath } = sidecarFixtures("pending", true);
    try {
      await expect(buildAdapterComparisonReport({ dbPath, github: remotePort() })).rejects.toThrow(/checkpoint/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("accepts a checkpointed snapshot whose WAL sidecar is empty", async () => {
    const { root, dbPath } = sidecarFixtures("checkpointed", false);
    try {
      const report = await buildAdapterComparisonReport({ dbPath, github: remotePort() });
      expect(report.sessions).toBe(1);
      expect(report.adapterMetrics.low?.sessions).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /** A copied snapshot: the main file (WAL header) plus an empty checkpointed `-wal`, and no `-shm`. */
  function snapshotCopy(name: string): { root: string; dbPath: string } {
    const { root: source, dbPath: sourceDb } = sidecarFixtures(name, false);
    try {
      const root = mkdtempSync(join(tmpdir(), `adapter-report-${name}-snapshot-`));
      const dbPath = join(root, "work.db");
      copyFileSync(sourceDb, dbPath);
      writeFileSync(`${dbPath}-wal`, Buffer.alloc(0));
      return { root, dbPath };
    } finally {
      rmSync(source, { recursive: true, force: true });
    }
  }

  test("opens a WAL snapshot in a read-only directory without a shared-memory sidecar", async () => {
    const { root, dbPath } = snapshotCopy("readonly");
    try {
      // No `-shm` exists and the directory cannot grow one: a plain read-only handle fails to open here.
      chmodSync(join(root, "work.db"), 0o444);
      chmodSync(root, 0o555);
      const report = await buildAdapterComparisonReport({ dbPath, github: remotePort() });
      expect(report.sessions).toBe(1);
      expect(report.adapterMetrics.low?.sessions).toBe(1);
    } finally {
      chmodSync(root, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("leaves a WAL snapshot without creating a shared-memory sidecar", async () => {
    const { root, dbPath } = snapshotCopy("noshim");
    try {
      const before = readdirSync(root).sort();
      await buildAdapterComparisonReport({ dbPath, github: remotePort() });
      expect(readdirSync(root).sort()).toEqual(before);
      expect(existsSync(`${dbPath}-shm`)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
