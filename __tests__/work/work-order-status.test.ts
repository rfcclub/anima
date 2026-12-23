import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MeshJobsWorkConfig } from "../../src/mesh-jobs/config";
import type { GitHubReader, PullRequestReview } from "../../src/mesh-jobs/consumer";
import type { ReviewInfo } from "../../src/work/evidence";
import {
  ensureWorkOrdersSchema,
  readWorkOrderStatusV1,
  WorkOrderQueue,
  type WorkOrderAttemptReasonCode,
  type WorkOrderAttemptState,
} from "../../src/work/order-queue";
import { runNextWorkOrder } from "../../src/work/order-runner";
import type { OpenPrCandidate, PrFeedbackSummary } from "../../src/work/order-scanner";
import { createReviewOrderWorkerTick } from "../../src/work/review-order-worker";
import { SANDBOX_BINARY } from "../../src/work/sandbox";

// Host order workspace commit/cleanup runs git inside the write sandbox (`sandbox-exec` on macOS).
const hostTest = test.skipIf(!existsSync(SANDBOX_BINARY));

const HEAD1 = "1".repeat(40);
const HEAD2 = "2".repeat(40);

function makeBareRepo(root: string): string {
  const seedDir = join(root, "seed");
  const originDir = join(root, "origin.git");
  mkdirSync(seedDir, { recursive: true });
  const run = (cwd: string, args: string[]) => {
    const proc = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: root,
        GIT_AUTHOR_NAME: "Test Author",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test Author",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    });
    if (proc.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
    }
  };
  run(seedDir, ["init", "-q", "-b", "master"]);
  writeFileSync(join(seedDir, "README.md"), "# Seed\n", "utf-8");
  run(seedDir, ["add", "README.md"]);
  run(seedDir, ["commit", "-q", "-m", "initial"]);
  run(root, ["clone", "-q", "--bare", seedDir, originDir]);
  return originDir;
}

function makeReviewConfig(repoDir: string): MeshJobsWorkConfig {
  return {
    author: "finn",
    authorActor: "finn-bot",
    authorMeshId: "finn-anima@host",
    extraAuthors: [],
    maxConcurrentWorks: 2,
    enqueuer: "finn",
    base: "master",
    reviewers: [
      { agent: "carin", meshId: "carin-anima@host", login: "carin-bot" },
      { agent: "miriam", meshId: "miriam-anima@host", login: "miriam-bot" },
    ],
    externalReviewers: [],
    hostPublish: false,
    orderMode: "active",
    reviewOrderMode: "active",
    staleChangeRequestMs: 7_200_000,
    reviseStallMs: 7_200_000,
    releaseBackoffMs: 30_000,
    reconcileIntervalMs: 60_000,
    perToolCallMs: 120_000,
    cloneUrl: repoDir,
    provider: "anthropic",
    model: "sonnet",
  } as unknown as MeshJobsWorkConfig;
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000, intervalMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(intervalMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("work-order status durability & liveness (#1255)", () => {
  let dir: string;
  let dbPath: string;
  let originDir: string;
  let workRootBase: string;
  const openDbs: Database[] = [];
  const openQueues: WorkOrderQueue[] = [];

  const trackDb = (db: Database): Database => {
    openDbs.push(db);
    return db;
  };
  const trackQueue = (q: WorkOrderQueue): WorkOrderQueue => {
    openQueues.push(q);
    return q;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "anima-work-order-status-"));
    dbPath = join(dir, "work.db");
    workRootBase = join(dir, "work-root");
    mkdirSync(workRootBase, { recursive: true });
    originDir = makeBareRepo(dir);
  });

  afterEach(() => {
    while (openQueues.length > 0) {
      try {
        openQueues.pop()!.close();
      } catch {
        // Ignore already-closed handles.
      }
    }
    while (openDbs.length > 0) {
      try {
        openDbs.pop()!.close();
      } catch {
        // Ignore already-closed handles.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test("(a) uninitialized DB returns unavailable without DDL; initialized empty DB returns empty rows; ensureWorkOrdersSchema is idempotent", () => {
    const emptySeed = new Database(dbPath);
    emptySeed.run("CREATE TABLE unrelated_table (id INTEGER PRIMARY KEY)");
    emptySeed.close();

    const roDb = trackDb(new Database(dbPath, { readonly: true }));
    expect(readWorkOrderStatusV1(roDb)).toEqual({ ok: false, reason: "unavailable" });

    const objectsBefore = roDb
      .query("SELECT name FROM sqlite_master WHERE name IN ('work_orders', 'work_order_attempts', 'work_order_status_v1')")
      .all();
    expect(objectsBefore).toEqual([]);

    const queue = trackQueue(WorkOrderQueue.open(dbPath));
    // Repeat schema initialization on a separate RW handle to verify idempotency.
    const rwDb = trackDb(new Database(dbPath));
    expect(() => ensureWorkOrdersSchema(rwDb)).not.toThrow();
    expect(() => ensureWorkOrdersSchema(rwDb)).not.toThrow();

    expect(readWorkOrderStatusV1(roDb)).toEqual({
      ok: true,
      rows: [],
      activeCounts: { work: 0, review: 0, total: 0 },
    });
    expect(queue.list()).toEqual([]);
  });

  test("(b) SQL CHECK constraints enforce valid (state, reason_code), (kind, lane), and attempt >= 1", () => {
    const queue = trackQueue(WorkOrderQueue.open(dbPath));
    const ord = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 101, assignee: "finn" }).order;
    const rwDb = trackDb(new Database(dbPath));

    const allStates: WorkOrderAttemptState[] = [
      "claimed",
      "running",
      "succeeded",
      "failed",
      "cancelled",
      "expired",
      "unknown",
    ];
    const allReasons: Array<WorkOrderAttemptReasonCode | null | "bogus"> = [
      null,
      "preparation_failed",
      "runner_failed",
      "cancelled",
      "released",
      "lease_expired",
      "missing_evidence",
      "bogus",
    ];
    const allowedPairs = new Set<string>([
      "claimed:null",
      "running:null",
      "succeeded:null",
      "failed:preparation_failed",
      "failed:runner_failed",
      "cancelled:cancelled",
      "cancelled:released",
      "expired:lease_expired",
      "unknown:missing_evidence",
    ]);

    let attemptNum = 1;
    for (const state of allStates) {
      for (const reason of allReasons) {
        const key = `${state}:${reason === null ? "null" : reason}`;
        const insert = () =>
          rwDb.run(
            `INSERT INTO work_order_attempts (order_id, attempt, lane, kind, state, reason_code)
             VALUES (?, ?, 'work', 'implement', ?, ?)`,
            [ord.orderId, attemptNum++, state, reason],
          );
        if (allowedPairs.has(key)) {
          expect(insert).not.toThrow();
        } else {
          expect(insert).toThrow();
        }
      }
    }

    // (kind, lane) mismatch must be rejected
    expect(() =>
      rwDb.run(
        `INSERT INTO work_order_attempts (order_id, attempt, lane, kind, state, reason_code)
         VALUES (?, ?, 'review', 'implement', 'claimed', NULL)`,
        [ord.orderId, attemptNum++],
      ),
    ).toThrow();
    expect(() =>
      rwDb.run(
        `INSERT INTO work_order_attempts (order_id, attempt, lane, kind, state, reason_code)
         VALUES (?, ?, 'work', 'review', 'claimed', NULL)`,
        [ord.orderId, attemptNum++],
      ),
    ).toThrow();

    // attempt < 1 must be rejected
    expect(() =>
      rwDb.run(
        `INSERT INTO work_order_attempts (order_id, attempt, lane, kind, state, reason_code)
         VALUES (?, 0, 'work', 'implement', 'claimed', NULL)`,
        [ord.orderId],
      ),
    ).toThrow();
  });

  test("(c) legacy non-open orders without attempts render unknown/missing_evidence with null timestamps and is_current=1", () => {
    trackQueue(WorkOrderQueue.open(dbPath));
    const rwDb = trackDb(new Database(dbPath));
    const ts = "2026-12-20T00:00:00.000Z";

    rwDb.run(
      `INSERT INTO work_orders (
         order_id, unique_key, kind, repo, issue, review_round, assignee, priority, state, claimed_at, created_at, updated_at
       ) VALUES
         ('ord_legacy_claimed', 'implement:org/anima:issue:1', 'implement', 'org/anima', 1, 0, 'finn', 0, 'claimed', ?, ?, ?),
         ('ord_legacy_done', 'implement:org/anima:issue:2', 'implement', 'org/anima', 2, 0, 'finn', 0, 'done', ?, ?, ?)`,
      [ts, ts, ts, ts, ts, ts],
    );

    const roDb = trackDb(new Database(dbPath, { readonly: true }));
    const res = readWorkOrderStatusV1(roDb, { nowMs: Date.parse(ts) + 1_000 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.activeCounts).toEqual({ work: 0, review: 0, total: 0 });
    expect(res.rows).toHaveLength(2);
    for (const row of res.rows) {
      expect(row.attempt).toBeNull();
      expect(row.is_current).toBe(1);
      expect(row.state).toBe("unknown");
      expect(row.reason_code).toBe("missing_evidence");
      expect(row.liveness).toBe("unknown");
      expect(row.state_since).toBeNull();
      expect(row.execution_started_at).toBeNull();
      expect(row.lease_renewed_at).toBeNull();
      expect(row.lease_expires_at).toBeNull();
      expect(row.observed_at).toBeNull();
      expect(row.finished_at).toBeNull();
    }
  });

  hostTest("(d) work lane silent runner transitions queued -> claimed -> renewed during prep -> running -> succeeded via independent readonly connection", async () => {
    let nowMs = Date.parse("2026-12-22T10:00:00.000Z");
    const queue = trackQueue(WorkOrderQueue.open(dbPath, { now: () => nowMs }));
    const roDb = trackDb(new Database(dbPath, { readonly: true }));

    const ord = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 401, assignee: "finn" }).order;

    // 1. Queued before claim
    const queuedSnap = readWorkOrderStatusV1(roDb, { nowMs });
    expect(queuedSnap.ok).toBe(true);
    if (!queuedSnap.ok) return;
    expect(queuedSnap.activeCounts).toEqual({ work: 0, review: 0, total: 0 });
    expect(queuedSnap.rows).toHaveLength(1);
    expect(queuedSnap.rows[0]).toMatchObject({
      order_id: ord.orderId,
      attempt: null,
      is_current: 1,
      lane: "work",
      kind: "implement",
      state: "queued",
      reason_code: null,
      execution_started_at: null,
      liveness: "queued",
    });

    const prepEntered = deferred();
    const prepRelease = deferred();
    const runEntered = deferred();
    const runRelease = deferred();

    const runPromise = runNextWorkOrder({
      agent: "finn",
      claimSource: "lane_work_1",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      claimHeartbeatMs: 25,
      claimLeaseMs: 90_000,
      resolveContext: async () => {
        prepEntered.resolve();
        await prepRelease.promise;
        return {};
      },
      runSession: async () => {
        // Silent runner: emits no logs, messages, or progress events.
        runEntered.resolve();
        await runRelease.promise;
        return { status: "done", prNumber: 77, prHead: HEAD1 };
      },
      verifyDone: async ({ outcome }) => ({ ok: true, prNumber: outcome.prNumber, prHead: outcome.prHead }),
    });

    // 2. Claimed during preparation
    await prepEntered.promise;
    const claimedSnap = readWorkOrderStatusV1(roDb, { nowMs });
    expect(claimedSnap.ok).toBe(true);
    if (!claimedSnap.ok) return;
    expect(claimedSnap.activeCounts).toEqual({ work: 1, review: 0, total: 1 });
    const claimedRow = claimedSnap.rows.find((r) => r.order_id === ord.orderId && r.is_current === 1)!;
    expect(claimedRow).toMatchObject({
      attempt: 1,
      is_current: 1,
      state: "claimed",
      reason_code: null,
      execution_started_at: null,
      liveness: "active",
    });
    expect(claimedRow.state_since).toBe(new Date(nowMs).toISOString());
    expect(claimedRow.lease_renewed_at).toBeNull();
    const initialStateSince = claimedRow.state_since;
    const initialLeaseExpiresAt = claimedRow.lease_expires_at!;
    const initialObservedAt = claimedRow.observed_at!;

    // 3. Lease renewal during preparation updates lease_renewed_at, lease_expires_at, observed_at without changing state_since
    nowMs += 15_000;
    await waitFor(() => {
      const s = readWorkOrderStatusV1(roDb, { nowMs });
      if (!s.ok) return false;
      const r = s.rows.find((row) => row.order_id === ord.orderId && row.is_current === 1);
      return Boolean(r && r.lease_renewed_at !== null);
    });
    const renewedSnap = readWorkOrderStatusV1(roDb, { nowMs });
    expect(renewedSnap.ok).toBe(true);
    if (!renewedSnap.ok) return;
    const renewedRow = renewedSnap.rows.find((r) => r.order_id === ord.orderId && r.is_current === 1)!;
    expect(renewedRow.state).toBe("claimed");
    expect(renewedRow.execution_started_at).toBeNull();
    expect(renewedRow.state_since).toBe(initialStateSince);
    expect(renewedRow.lease_renewed_at).toBe(new Date(nowMs).toISOString());
    expect(renewedRow.lease_expires_at! > initialLeaseExpiresAt).toBe(true);
    expect(renewedRow.observed_at! > initialObservedAt).toBe(true);

    // 4. Advance clock and enter silent runSession -> running with execution_started_at set
    nowMs += 5_000;
    prepRelease.resolve();
    await runEntered.promise;

    const runningSnap = readWorkOrderStatusV1(roDb, { nowMs });
    expect(runningSnap.ok).toBe(true);
    if (!runningSnap.ok) return;
    expect(runningSnap.activeCounts).toEqual({ work: 1, review: 0, total: 1 });
    const runningRow = runningSnap.rows.find((r) => r.order_id === ord.orderId && r.is_current === 1)!;
    expect(runningRow.state).toBe("running");
    expect(runningRow.reason_code).toBeNull();
    expect(runningRow.execution_started_at).not.toBeNull();
    expect(runningRow.state_since).toBe(runningRow.execution_started_at);
    expect(runningRow.finished_at).toBeNull();
    expect(runningRow.liveness).toBe("active");
    const execStartedAt = runningRow.execution_started_at!;

    // 5. Complete -> succeeded
    nowMs += 10_000;
    runRelease.resolve();
    const res = await runPromise;
    expect(res.status).toBe("completed");

    const doneSnap = readWorkOrderStatusV1(roDb, { nowMs });
    expect(doneSnap.ok).toBe(true);
    if (!doneSnap.ok) return;
    expect(doneSnap.activeCounts).toEqual({ work: 0, review: 0, total: 0 });
    const doneRow = doneSnap.rows.find((r) => r.order_id === ord.orderId && r.is_current === 1)!;
    expect(doneRow).toMatchObject({
      attempt: 1,
      is_current: 1,
      state: "succeeded",
      reason_code: null,
      execution_started_at: execStartedAt,
      pr_number: 77,
      pr_head: HEAD1,
      liveness: "terminal",
    });
    expect(doneRow.finished_at).not.toBeNull();
  });

  test("(e) preparation failure after renewal records failed/preparation_failed with null execution_started_at", async () => {
    let nowMs = Date.parse("2026-12-22T11:00:00.000Z");
    const queue = trackQueue(WorkOrderQueue.open(dbPath, { now: () => nowMs }));
    const roDb = trackDb(new Database(dbPath, { readonly: true }));

    const ord = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 402, assignee: "finn" }).order;
    const prepEntered = deferred();
    const prepFail = deferred();

    const runPromise = runNextWorkOrder({
      agent: "finn",
      claimSource: "lane_work_prep",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      claimHeartbeatMs: 20,
      resolveContext: async () => {
        prepEntered.resolve();
        await prepFail.promise;
        throw new Error("secret-prep-failure-details");
      },
      runSession: async () => ({ status: "done" }),
    });

    await prepEntered.promise;
    const beforeRenew = readWorkOrderStatusV1(roDb, { nowMs });
    expect(beforeRenew.ok).toBe(true);
    if (!beforeRenew.ok) return;
    expect(beforeRenew.rows[0]!.lease_renewed_at).toBeNull();

    nowMs += 10_000;
    await waitFor(() => {
      const s = readWorkOrderStatusV1(roDb, { nowMs });
      return s.ok && s.rows[0]?.lease_renewed_at !== null;
    });

    nowMs += 2_000;
    prepFail.resolve();
    const res = await runPromise;
    expect(res.status).toBe("dropped");

    const snap = readWorkOrderStatusV1(roDb, { nowMs });
    expect(snap.ok).toBe(true);
    if (!snap.ok) return;
    expect(snap.activeCounts).toEqual({ work: 0, review: 0, total: 0 });
    const row = snap.rows.find((r) => r.order_id === ord.orderId && r.is_current === 1)!;
    expect(row).toMatchObject({
      attempt: 1,
      is_current: 1,
      state: "failed",
      reason_code: "preparation_failed",
      execution_started_at: null,
      liveness: "terminal",
    });
    expect(row.finished_at).not.toBeNull();
    // Raw error text must never leak into work_order_status_v1.
    expect(JSON.stringify(row)).not.toContain("secret-prep-failure-details");
  });

  test("(f) review lane keeps execution_started_at NULL until runTurn boundary, preserves concurrent reviewer metadata, and ignores review_claims", async () => {
    const queue = trackQueue(WorkOrderQueue.open(dbPath));
    const rwDb = trackDb(new Database(dbPath));
    const roDb = trackDb(new Database(dbPath, { readonly: true }));

    // Seed an unrelated review_claims table with an active claim row to prove work_order_status_v1 ignores it.
    rwDb.run(`
      CREATE TABLE review_claims (
        repo TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        agent TEXT NOT NULL,
        state TEXT NOT NULL
      )
    `);
    rwDb.run("INSERT INTO review_claims (repo, pr_number, agent, state) VALUES ('org/repo', 42, 'carin', 'running')");
    rwDb.run("INSERT INTO review_claims (repo, pr_number, agent, state) VALUES ('org/repo', 42, 'miriam', 'running')");

    // Sub-case 1: pre-turn stale-head failure keeps execution_started_at NULL and records preparation_failed.
    const staleRev = queue.enqueue({
      kind: "review",
      repo: "org/repo",
      prNumber: 99,
      prHead: HEAD1,
      assignee: "carin",
      reviewRound: 0,
    }).order;

    let staleTurnCalled = false;
    const stopStale = await createReviewOrderWorkerTick({
      config: makeReviewConfig(originDir),
      queue,
      workRootBase,
      intervalMs: 60_000,
      runOnStart: true,
      log: () => {},
      github: {
        pullRequest: async () => ({
          headSha: HEAD2,
          baseRef: "master",
          state: "open",
          merged: false,
          title: "Moved PR",
          body: "",
          author: "finn-bot",
        }),
        diff: async () => "",
        issue: async () => ({ title: "", body: "", labels: [] }),
        reviews: async () => [],
        repositoryVisibility: async () => "public",
      },
      listOpenPrs: async () => [],
      readPrFeedback: async () => ({
        headSha: HEAD2,
        state: "open",
        merged: false,
        authorLogin: "finn-bot",
        changeRequests: 0,
        unresolvedComments: 0,
        reviewRound: 0,
      }),
      readPrReviews: async () => [],
      postReview: async () => {},
      runTurn: async () => {
        staleTurnCalled = true;
        return { finalText: "" };
      },
    });

    await waitFor(() => queue.get(staleRev.orderId)?.state === "dropped");
    await stopStale();
    expect(staleTurnCalled).toBe(false);

    const staleSnap = readWorkOrderStatusV1(roDb);
    expect(staleSnap.ok).toBe(true);
    if (!staleSnap.ok) return;
    const staleRow = staleSnap.rows.find((r) => r.order_id === staleRev.orderId && r.is_current === 1)!;
    expect(staleRow).toMatchObject({
      lane: "review",
      kind: "review",
      state: "failed",
      reason_code: "preparation_failed",
      execution_started_at: null,
      liveness: "terminal",
    });

    // Sub-case 2: two concurrent silent reviewers on the same PR #42.
    const revCarin = queue.enqueue({
      kind: "review",
      repo: "org/repo",
      prNumber: 42,
      prHead: HEAD1,
      assignee: "carin",
      reviewRound: 1,
    }).order;
    const revMiriam = queue.enqueue({
      kind: "review",
      repo: "org/repo",
      prNumber: 42,
      prHead: HEAD1,
      assignee: "miriam",
      reviewRound: 2,
    }).order;

    let diffCount = 0;
    const bothInDiff = deferred();
    const releaseDiff = deferred();
    let turnCount = 0;
    const bothInTurn = deferred();
    const releaseTurn = deferred();

    const reviewsOnPr: PullRequestReview[] = [];
    const scannerReviews: ReviewInfo[] = [];

    const github: Pick<GitHubReader, "pullRequest" | "diff" | "issue" | "reviews" | "repositoryVisibility"> = {
      pullRequest: async () => ({
        headSha: HEAD1,
        baseRef: "master",
        state: "open",
        merged: false,
        title: "Concurrent PR",
        body: "",
        author: "finn-bot",
      }),
      diff: async () => {
        diffCount += 1;
        if (diffCount === 2) bothInDiff.resolve();
        await releaseDiff.promise;
        return "diff --git a/a.ts b/a.ts\n+export const y = 2;\n";
      },
      issue: async () => ({ title: "", body: "", labels: [] }),
      reviews: async () => reviewsOnPr,
      repositoryVisibility: async () => "public",
    };

    const stopConcurrent = await createReviewOrderWorkerTick({
      config: makeReviewConfig(originDir),
      queue,
      workRootBase,
      intervalMs: 60_000,
      concurrency: 2,
      runOnStart: true,
      log: () => {},
      github,
      listOpenPrs: async (): Promise<OpenPrCandidate[]> => [
        { repo: "org/repo", number: 42, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false },
      ],
      readPrFeedback: async (): Promise<PrFeedbackSummary> => ({
        headSha: HEAD1,
        state: "open",
        merged: false,
        authorLogin: "finn-bot",
        changeRequests: 0,
        unresolvedComments: 0,
        reviewRound: 0,
      }),
      readPrReviews: async () => scannerReviews,
      postReview: async ({ agent, body }) => {
        const now = new Date(Date.now() + 1_000).toISOString();
        reviewsOnPr.push({
          commitId: HEAD1,
          body,
          submittedAt: now,
          url: `https://github.com/org/repo/pull/42#${agent}`,
          authorType: "Bot",
        });
        scannerReviews.push({
          id: scannerReviews.length + 1,
          state: "APPROVED",
          commitId: HEAD1,
          authorLogin: `${agent}-bot`,
          authorType: "Bot",
          url: "",
          submittedAt: now,
          body,
        });
      },
      runTurn: async ({ agent }) => {
        turnCount += 1;
        if (turnCount === 2) bothInTurn.resolve();
        await releaseTurn.promise;
        return {
          finalText: `Reviewer: ${agent}\nAPPROVE\n\nLooks clean and well tested.`,
        };
      },
    });

    // Both reviewers are preparing (inside github.diff) -> claimed with NULL execution_started_at
    await bothInDiff.promise;
    const preTurnSnap = readWorkOrderStatusV1(roDb);
    expect(preTurnSnap.ok).toBe(true);
    if (!preTurnSnap.ok) return;
    expect(preTurnSnap.activeCounts).toEqual({ work: 0, review: 2, total: 2 });

    const preCarin = preTurnSnap.rows.find((r) => r.order_id === revCarin.orderId && r.is_current === 1)!;
    const preMiriam = preTurnSnap.rows.find((r) => r.order_id === revMiriam.orderId && r.is_current === 1)!;
    expect(preCarin).toMatchObject({
      lane: "review",
      assignee: "carin",
      pr_number: 42,
      pr_head: HEAD1,
      review_round: 1,
      state: "claimed",
      execution_started_at: null,
      liveness: "active",
    });
    expect(preMiriam).toMatchObject({
      lane: "review",
      assignee: "miriam",
      pr_number: 42,
      pr_head: HEAD1,
      review_round: 2,
      state: "claimed",
      execution_started_at: null,
      liveness: "active",
    });

    // Release diff -> both enter runTurn -> running with execution_started_at set
    releaseDiff.resolve();
    await bothInTurn.promise;
    const inTurnSnap = readWorkOrderStatusV1(roDb);
    expect(inTurnSnap.ok).toBe(true);
    if (!inTurnSnap.ok) return;
    expect(inTurnSnap.activeCounts).toEqual({ work: 0, review: 2, total: 2 });
    const runCarin = inTurnSnap.rows.find((r) => r.order_id === revCarin.orderId && r.is_current === 1)!;
    const runMiriam = inTurnSnap.rows.find((r) => r.order_id === revMiriam.orderId && r.is_current === 1)!;
    expect(runCarin.state).toBe("running");
    expect(runCarin.execution_started_at).not.toBeNull();
    expect(runMiriam.state).toBe("running");
    expect(runMiriam.execution_started_at).not.toBeNull();

    // Finish turns -> both succeeded even though review_claims rows remain active in DB
    releaseTurn.resolve();
    await waitFor(
      () => queue.get(revCarin.orderId)?.state === "done" && queue.get(revMiriam.orderId)?.state === "done",
    );
    await stopConcurrent();

    const retainedClaims = rwDb.query("SELECT COUNT(*) AS n FROM review_claims WHERE state = 'running'").get() as { n: number };
    expect(retainedClaims.n).toBe(2);

    const postSnap = readWorkOrderStatusV1(roDb);
    expect(postSnap.ok).toBe(true);
    if (!postSnap.ok) return;
    expect(postSnap.activeCounts).toEqual({ work: 0, review: 0, total: 0 });
    expect(postSnap.rows.find((r) => r.order_id === revCarin.orderId && r.is_current === 1)).toMatchObject({
      state: "succeeded",
      liveness: "terminal",
    });
    expect(postSnap.rows.find((r) => r.order_id === revMiriam.orderId && r.is_current === 1)).toMatchObject({
      state: "succeeded",
      liveness: "terminal",
    });
  });

  test("(g) releaseStaleClaim requeues with expired attempt 1, re-claim creates attempt 2, and delayed attempt 1 writes are fenced", () => {
    let nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const queue = trackQueue(WorkOrderQueue.open(dbPath, { now: () => nowMs }));
    const roDb = trackDb(new Database(dbPath, { readonly: true }));

    const ord = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 501, assignee: "finn" }).order;
    const claimed1 = queue.pullAndClaim("finn", "work", "lane_a", { leaseMs: 30_000 });
    expect(claimed1?.orderId).toBe(ord.orderId);
    expect(queue.markAttemptRunning(ord.orderId, "finn", 1, { source: "lane_a", leaseMs: 30_000 })).toBe(true);

    nowMs += 40_000;
    const released = queue.releaseStaleClaim(ord.orderId, "lease timed out");
    expect(released.ok).toBe(true);
    if (released.ok) expect(released.action).toBe("requeued");

    const requeuedSnap = readWorkOrderStatusV1(roDb, { nowMs });
    expect(requeuedSnap.ok).toBe(true);
    if (!requeuedSnap.ok) return;
    const rowsForOrd = requeuedSnap.rows.filter((r) => r.order_id === ord.orderId);
    expect(rowsForOrd).toHaveLength(2);
    expect(rowsForOrd.filter((r) => r.is_current === 1)).toHaveLength(1);
    expect(rowsForOrd.find((r) => r.attempt === 1)).toMatchObject({
      is_current: 0,
      state: "expired",
      reason_code: "lease_expired",
      liveness: "terminal",
    });
    expect(rowsForOrd.find((r) => r.attempt === null)).toMatchObject({
      is_current: 1,
      state: "queued",
      liveness: "queued",
    });

    // Re-claim by the SAME assignee creates attempt 2
    nowMs += 5_000;
    const claimed2 = queue.pullAndClaim("finn", "work", "lane_b", { leaseMs: 60_000 });
    expect(claimed2?.orderId).toBe(ord.orderId);
    expect(queue.latestAttempt(ord.orderId)?.attempt).toBe(2);

    // Delayed writes from attempt 1 must all be rejected (with or without claim_source)
    nowMs += 2_000;
    expect(queue.renewClaim(ord.orderId, "finn", "lane_a", { attempt: 1, leaseMs: 30_000 })).toBe(false);
    expect(queue.renewClaim(ord.orderId, "finn", undefined, { attempt: 1, leaseMs: 30_000 })).toBe(false);
    expect(queue.markAttemptRunning(ord.orderId, "finn", 1, { source: "lane_a" })).toBe(false);
    expect(queue.complete(ord.orderId, "finn", { attempt: 1, source: "lane_a", prNumber: 88 })).toEqual(
      expect.objectContaining({ ok: false, reason: "stale-attempt" }),
    );
    expect(queue.complete(ord.orderId, "finn", { attempt: 1, prNumber: 88 })).toEqual(
      expect.objectContaining({ ok: false, reason: "stale-attempt" }),
    );
    expect(queue.drop(ord.orderId, "late error", { attempt: 1, source: "lane_a", reasonCode: "runner_failed" })).toEqual(
      expect.objectContaining({ ok: false, reason: "stale-attempt" }),
    );
    expect(queue.handoff(ord.orderId, "finn", "late handoff", { attempt: 1, source: "lane_a" })).toEqual(
      expect.objectContaining({ ok: false, reason: "stale-attempt" }),
    );

    // Attempt 2 remains completely untouched and active
    const afterFenceSnap = readWorkOrderStatusV1(roDb, { nowMs });
    expect(afterFenceSnap.ok).toBe(true);
    if (!afterFenceSnap.ok) return;
    expect(afterFenceSnap.activeCounts).toEqual({ work: 1, review: 0, total: 1 });
    const att2 = afterFenceSnap.rows.find((r) => r.order_id === ord.orderId && r.attempt === 2)!;
    const att1 = afterFenceSnap.rows.find((r) => r.order_id === ord.orderId && r.attempt === 1)!;
    expect(att2).toMatchObject({ is_current: 1, state: "claimed", reason_code: null, liveness: "active" });
    expect(att1).toMatchObject({ is_current: 0, state: "expired", reason_code: "lease_expired", liveness: "terminal" });
  });

  test("(h) stale read before recovery marks expired claimed/running rows stale and null deadline unknown, excluding both from activeCounts", () => {
    const t0 = Date.parse("2026-12-22T13:00:00.000Z");
    const queue = trackQueue(WorkOrderQueue.open(dbPath, { now: () => t0 }));
    const rwDb = trackDb(new Database(dbPath));
    const roDb = trackDb(new Database(dbPath, { readonly: true }));

    const ordClaimed = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 601, assignee: "finn" }).order;
    const ordRunning = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 602, assignee: "aria" }).order;
    const ordNullExp = queue.enqueue({ kind: "review", repo: "org/anima", prNumber: 603, prHead: HEAD1, assignee: "carin" }).order;

    queue.claim(ordClaimed.orderId, "finn", "work", { leaseMs: 30_000 });
    queue.claim(ordRunning.orderId, "aria", "work", { leaseMs: 30_000 });
    queue.markAttemptRunning(ordRunning.orderId, "aria", 1, { leaseMs: 30_000 });
    queue.claim(ordNullExp.orderId, "carin", "review", { leaseMs: 30_000 });
    rwDb.run("UPDATE work_order_attempts SET lease_expires_at = NULL WHERE order_id = ?", [ordNullExp.orderId]);

    // 1ms before expiry: claimed & running are active; null deadline is unknown
    const beforeExp = readWorkOrderStatusV1(roDb, { nowMs: t0 + 29_999 });
    expect(beforeExp.ok).toBe(true);
    if (!beforeExp.ok) return;
    expect(beforeExp.activeCounts).toEqual({ work: 2, review: 0, total: 2 });
    expect(beforeExp.rows.find((r) => r.order_id === ordClaimed.orderId)?.liveness).toBe("active");
    expect(beforeExp.rows.find((r) => r.order_id === ordRunning.orderId)?.liveness).toBe("active");
    expect(beforeExp.rows.find((r) => r.order_id === ordNullExp.orderId)?.liveness).toBe("unknown");

    // At exact expiry boundary (nowMs >= lease_expires_at), before any recovery runs:
    const atExp = readWorkOrderStatusV1(roDb, { nowMs: t0 + 30_000 });
    expect(atExp.ok).toBe(true);
    if (!atExp.ok) return;
    expect(atExp.activeCounts).toEqual({ work: 0, review: 0, total: 0 });
    expect(atExp.rows.find((r) => r.order_id === ordClaimed.orderId)).toMatchObject({
      state: "claimed",
      liveness: "stale",
    });
    expect(atExp.rows.find((r) => r.order_id === ordRunning.orderId)).toMatchObject({
      state: "running",
      liveness: "stale",
    });
    expect(atExp.rows.find((r) => r.order_id === ordNullExp.orderId)).toMatchObject({
      state: "claimed",
      liveness: "unknown",
    });
  });

  test("(i) releaseOrphanedLaneClaims marks expired leases expired/lease_expired and unexpired/missing leases unknown/missing_evidence", () => {
    let nowMs = Date.parse("2026-12-22T14:00:00.000Z");
    const queue = trackQueue(WorkOrderQueue.open(dbPath, { now: () => nowMs }));
    const rwDb = trackDb(new Database(dbPath));
    const roDb = trackDb(new Database(dbPath, { readonly: true }));

    const ordExpired = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 701, assignee: "finn" }).order;
    const ordUnexpired = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 702, assignee: "aria" }).order;
    const ordMissingExp = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 703, assignee: "coda" }).order;

    queue.claim(ordExpired.orderId, "finn", "work", { source: "lane_old", leaseMs: 10_000 });
    queue.claim(ordUnexpired.orderId, "aria", "work", { source: "lane_old", leaseMs: 120_000 });
    queue.claim(ordMissingExp.orderId, "coda", "work", { source: "lane_old", leaseMs: 10_000 });
    rwDb.run("UPDATE work_order_attempts SET lease_expires_at = NULL WHERE order_id = ?", [ordMissingExp.orderId]);

    nowMs += 30_000;
    const releasedCount = queue.releaseOrphanedLaneClaims("lane_new", 20_000);
    expect(releasedCount).toBe(3);

    const snap = readWorkOrderStatusV1(roDb, { nowMs });
    expect(snap.ok).toBe(true);
    if (!snap.ok) return;
    expect(snap.activeCounts).toEqual({ work: 0, review: 0, total: 0 });

    const expAtt = snap.rows.find((r) => r.order_id === ordExpired.orderId && r.attempt === 1)!;
    expect(expAtt).toMatchObject({
      is_current: 0,
      state: "expired",
      reason_code: "lease_expired",
      liveness: "terminal",
    });
    expect(expAtt.finished_at).not.toBeNull();

    const unexpAtt = snap.rows.find((r) => r.order_id === ordUnexpired.orderId && r.attempt === 1)!;
    expect(unexpAtt).toMatchObject({
      is_current: 0,
      state: "unknown",
      reason_code: "missing_evidence",
      finished_at: null,
      liveness: "unknown",
    });

    const missingAtt = snap.rows.find((r) => r.order_id === ordMissingExp.orderId && r.attempt === 1)!;
    expect(missingAtt).toMatchObject({
      is_current: 0,
      state: "unknown",
      reason_code: "missing_evidence",
      finished_at: null,
      liveness: "unknown",
    });

    // All three orders now have synthetic queued current rows
    for (const id of [ordExpired.orderId, ordUnexpired.orderId, ordMissingExp.orderId]) {
      const currentRows = snap.rows.filter((r) => r.order_id === id && r.is_current === 1);
      expect(currentRows).toHaveLength(1);
      expect(currentRows[0]!.state).toBe("queued");
    }
  });

  hostTest("(j) handoff and transient review retry close the prior attempt as cancelled/released", async () => {
    const queue = trackQueue(WorkOrderQueue.open(dbPath));
    const roDb = trackDb(new Database(dbPath, { readonly: true }));

    // 1. Work lane handoff
    const workOrd = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 801, assignee: "finn" }).order;
    const handoffRes = await runNextWorkOrder({
      agent: "finn",
      claimSource: "lane_work_handoff",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      runSession: async () => ({ status: "limit", reason: "turn_limit", agentNote: "partial progress" }),
    });
    expect(handoffRes.status).toBe("handed-off");

    // 2. Review lane transient retry
    const revOrd = queue.enqueue({
      kind: "review",
      repo: "org/anima",
      prNumber: 802,
      prHead: HEAD1,
      assignee: "carin",
      reviewRound: 0,
    }).order;
    const retryRes = await runNextWorkOrder({
      agent: "carin",
      lane: "review",
      claimSource: "lane_review_retry",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      runSession: async () => ({ status: "retry", reason: "HTTP 429 rate limit", retryAfterMs: 5_000 }),
    });
    expect(retryRes.status).toBe("dropped");

    const snap = readWorkOrderStatusV1(roDb);
    expect(snap.ok).toBe(true);
    if (!snap.ok) return;

    const workPrev = snap.rows.find((r) => r.order_id === workOrd.orderId && r.attempt === 1)!;
    expect(workPrev).toMatchObject({
      is_current: 1,
      state: "cancelled",
      reason_code: "released",
      liveness: "terminal",
    });
    expect(workPrev.finished_at).not.toBeNull();

    if (handoffRes.status === "handed-off") {
      const workNext = snap.rows.find((r) => r.order_id === handoffRes.next.orderId && r.is_current === 1)!;
      expect(workNext).toMatchObject({ state: "queued", attempt: null, liveness: "queued" });
    }

    const revPrev = snap.rows.find((r) => r.order_id === revOrd.orderId && r.attempt === 1)!;
    expect(revPrev).toMatchObject({
      is_current: 1,
      state: "cancelled",
      reason_code: "released",
      liveness: "terminal",
    });
    expect(revPrev.finished_at).not.toBeNull();

    const deferredRev = snap.rows.find((r) => r.pr_number === 802 && r.review_round === 1 && r.is_current === 1)!;
    expect(deferredRev).toMatchObject({ state: "queued", attempt: null, liveness: "queued" });
  });

  hostTest("(k) fresh readonly query after missed notifications recovers authoritative current state", async () => {
    const queue = trackQueue(WorkOrderQueue.open(dbPath));
    const ord = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 901, assignee: "finn" }).order;

    // Initial reader only sees queued and closes without receiving any push notifications.
    const initialRo = new Database(dbPath, { readonly: true });
    const initialSnap = readWorkOrderStatusV1(initialRo);
    initialRo.close();
    expect(initialSnap.ok).toBe(true);
    if (initialSnap.ok) {
      expect(initialSnap.rows[0]?.state).toBe("queued");
    }

    // Order runs through claim -> running -> succeeded with no observer connected.
    const res = await runNextWorkOrder({
      agent: "finn",
      claimSource: "lane_quiet",
      queue,
      workRootBase,
      resolveRepoSource: () => originDir,
      runSession: async () => ({ status: "done", prNumber: 901, prHead: HEAD2 }),
      verifyDone: async ({ outcome }) => ({ ok: true, prNumber: outcome.prNumber, prHead: outcome.prHead }),
    });
    expect(res.status).toBe("completed");

    // Fresh readonly connection recovers authoritative terminal state without event replay.
    const freshRo = trackDb(new Database(dbPath, { readonly: true }));
    const freshSnap = readWorkOrderStatusV1(freshRo);
    expect(freshSnap.ok).toBe(true);
    if (!freshSnap.ok) return;
    expect(freshSnap.activeCounts).toEqual({ work: 0, review: 0, total: 0 });
    const row = freshSnap.rows.find((r) => r.order_id === ord.orderId && r.is_current === 1)!;
    expect(row).toMatchObject({
      order_id: ord.orderId,
      attempt: 1,
      is_current: 1,
      state: "succeeded",
      reason_code: null,
      pr_number: 901,
      pr_head: HEAD2,
      liveness: "terminal",
    });
    expect(row.execution_started_at).not.toBeNull();
    expect(row.finished_at).not.toBeNull();
  });
});
