import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueDigest12 } from "../../src/work/approval";
import { loadWorkConfig } from "../../src/work/config";
import { DEFAULT_PROVIDED_CAPS } from "../../src/work/lane";
import { createWorkHandler } from "../../src/work/consumer";
import { Reconciler, type ReconcilerConfig } from "../../src/work/reconciler";
import { requestRevisionRetry } from "../../src/work/retry-revise";
import { recoverWork } from "../../src/work/recover";
import { probeSandbox } from "../../src/work/sandbox";
import { createStopRecorder, type TreeRead } from "../../src/work/stops";
import { REVISE_STALLED_REASON, WorkStore } from "../../src/work/store";
import type { WorkGitHub } from "../../src/work/evidence";
import { acquireWorkLock } from "../../src/work/supervisor";
import { dispatchApprovedIssues, type PipelineConfig } from "../../src/mesh-jobs/pipeline";
import type { MeshJobsWorkConfig } from "../../src/mesh-jobs/config";
import { approvedSnapshot, ownerGrantComment } from "../helpers/approved-issue";

const TEST_TIMEOUT_MS = 30_000;
const BODY = "approved intent body";
const JOB_STALLED = "11111111-2222-4333-8444-555555555555";
const JOB_EXPIRED_2 = "22222222-2222-4333-8444-555555555555";
const HEAD = "a".repeat(40);

function makeGit(root: string) {
  const run = (cwd: string, args: string[], stdin?: string): string => {
    const p = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
      cwd,
      stdin: stdin !== undefined ? Buffer.from(stdin, "utf8") : "ignore",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString() || `git ${args[0]} failed`);
    return p.stdout.toString().replace(/\n$/, "");
  };
  return run;
}

function makeReconcilerConfig(overrides: Partial<ReconcilerConfig> = {}): ReconcilerConfig {
  return {
    base: "master",
    authorMeshIds: ["finn@anima", "jade@anima"],
    authorMeshIdByAgent: { finn: "finn@anima", jade: "jade@anima" },
    authorActorByAgent: { finn: "finn-gotako[bot]", jade: "jade-gotako[bot]" },
    reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }],
    retryBackoffMs: 60_000,
    ...overrides,
  };
}

function makeWorkCfg(): MeshJobsWorkConfig {
  return {
    author: "finn",
    hostPublish: false,
    authorActor: "finn-gotako[bot]",
    authorMeshId: "finn@anima",
    extraAuthors: [{ agent: "jade", meshId: "jade@anima", actor: "jade-gotako[bot]" }],
    enqueuer: "enq",
    base: "master",
    reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }],
    externalReviewers: [],
    staleChangeRequestMs: 7_200_000,
    releaseBackoffMs: 60_000,
    reconcileIntervalMs: 60_000,
    perToolCallMs: 30_000,
    providedClaimers: [],
    providedCaps: DEFAULT_PROVIDED_CAPS,
    cloneUrl: "https://github.com/{repo}.git",
  };
}

function makePipelineCfg(): PipelineConfig {
  return {
    repos: ["test/anima"],
    reviewRepos: ["test/anima"],
    intervalMs: 60_000,
    issueLabel: "orca:approved",
    intentLabel: "orca:intent",
    notBefore: 0,
    maxPerPoll: 3,
    maxIntentPerPoll: 2,
    maxReviewPerPoll: 3,
  };
}

function seedRevisingWork(store: WorkStore, opts: { workId: string; issue?: number; author?: string; head?: string; jobId?: string }) {
  const author = opts.author ?? "finn";
  const head = opts.head ?? HEAD;
  const jobId = opts.jobId ?? JOB_STALLED;
  const created = store.createWork({
    repo: "test/anima", issue: opts.issue ?? 7, approvedDigest: issueDigest12(BODY),
    config: loadWorkConfig({ author }), workId: opts.workId,
  });
  if (created.refused) throw new Error(`fixture createWork refused: ${created.refused}`);
  const work = created.work;
  const prUrl = "https://github.com/test/anima/pull/12";
  store.recordPullRequest(work.workId, { number: 12, head, url: prUrl });
  const key = `revise:${work.workId}@${head}`;
  store.enqueueOutbox({ key, workId: work.workId, purpose: "revise", payload: { repo: work.repo, number: 12, head, reviews: [1] } });
  store.completeOutbox(key);
  store.setState(work.workId, "revising");
  store.appendEvent(work.workId, "revise-dispatched", { jobId, head, number: 12 });
  return work;
}

function makeGithub(work: { repo: string; branch: string; issue?: number }, head = HEAD, authorLogin = "finn-gotako[bot]") {
  const pr = {
    repo: work.repo, number: 12, url: "https://github.com/test/anima/pull/12",
    state: "open" as const, merged: false, headSha: head, headRef: work.branch, baseRef: "master",
    body: `Closes #${work.issue ?? 7}`, authorLogin,
  };
  const reviews = [
    { id: 1, state: "CHANGES_REQUESTED" as const, commitId: head, authorLogin: "cleo-gotako[bot]", authorType: "Bot", url: "u", submittedAt: "2026-12-06T00:00:00Z", body: "please fix" },
  ];
  return {
    pr,
    reviews,
    github: { findPullRequest: async () => pr, pullRequest: async () => pr, reviews: async () => reviews },
  };
}

test("[AC-1] parks stalled revising work with revise-stalled event, guards open sessions, and unblocks dispatcher", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "revise-stall-ac1-")));
  let clock = 1_700_000_000_000;
  const store = WorkStore.open(join(root, "work.db"), { rootBase: root, now: () => clock });
  try {
    const work = seedRevisingWork(store, { workId: "wstall01" });
    const { github } = makeGithub(work);
    const enqueued: Record<string, unknown>[] = [];
    const mesh = {
      enqueue: async (job: Record<string, unknown>) => { enqueued.push(job); return { id: `job-${enqueued.length}` }; },
      confirm: async () => {},
      getJob: async (id: string) => ({
        id, enqueuer: "enq@anima", type: "revise", slots: 1, state: "queued",
        target: { repo: work.repo, kind: "pr", number: 12, headSha: HEAD },
        eligible: ["finn@anima"], excluded: [], workRef: `${work.workId}.${issueDigest12(BODY)}`,
        expiresAt: clock + 60_000, createdAt: clock, claims: [],
      }),
    };
    const reconciler = new Reconciler({
      store, github, mesh: mesh as any,
      config: makeReconcilerConfig({ reviseStallMs: 1_000 } as any),
      now: () => clock,
    });

    const dispatched: Record<string, unknown>[] = [];
    const pollIssue = () => dispatchApprovedIssues({
      config: makePipelineCfg(),
      work: { ...makeWorkCfg(), extraAuthors: [] },
      store,
      mesh: { enqueue: async (job) => { dispatched.push(job); return { id: `start-${dispatched.length}`, state: "queued", createdAt: clock }; } },
      gh: async (args: string[]) => {
        // The label names no text, so the dispatcher reads the issue's comments for the approval evidence bound to it
        // (rfcclub/anima#780); the installed workflow records the owner's own hand label that way.
        if (args[0] === "api" && /\/comments/.test(args[1] ?? "")) {
          return JSON.stringify({ id: 900, user: { login: "github-actions[bot]" }, body: ownerGrantComment("", "next approved issue") });
        }
        return args[0] === "api"
          ? JSON.stringify(["orca:approved"])
          : JSON.stringify([{ number: 99, title: "", body: "next approved issue", createdAt: new Date(clock).toISOString(), labels: [{ name: "orca:approved" }] }]);
      },
      log: () => {},
      now: () => clock,
      reviseStallMs: 1_000,
    } as any);

    // 1. Before reviseStallMs: NOT parked, dispatcher defers issue #99.
    clock += 500;
    await reconciler.tick();
    expect(store.getWork(work.workId)!.state).toBe("revising");
    expect(await pollIssue()).toBe(0);
    expect(dispatched).toHaveLength(0);

    // 2. Progress event resets the stall timer; REAL reserveSession ("running") protects live/uncertain execution
    //    and parks only after trusted cessation (work lock free) + lease loss (Mesh claim no longer active) past limit.
    const openWork = seedRevisingWork(store, { workId: "wopen01", issue: 8, jobId: JOB_EXPIRED_2 });
    mkdirSync(openWork.root, { recursive: true });
    const reserved = store.reserveSession(openWork.workId, { jobId: JOB_EXPIRED_2, claimId: "c-open" }, undefined, 0, "revise");
    expect(reserved.ok).toBe(true);
    expect(store.getWork(openWork.workId)!.state).toBe("running"); // real reserveSession transition, no state rewrite
    const liveLock = acquireWorkLock(openWork.root);
    expect(liveLock).not.toBeNull();

    const abandonedWork = seedRevisingWork(store, { workId: "waband01", issue: 11, jobId: "66666666-2222-4333-8444-555555555555" });
    mkdirSync(abandonedWork.root, { recursive: true });
    const abandonedRes = store.reserveSession(abandonedWork.workId, { jobId: "66666666-2222-4333-8444-555555555555", claimId: "c-aband" }, undefined, 0, "revise");
    expect(abandonedRes.ok).toBe(true);
    expect(store.getWork(abandonedWork.workId)!.state).toBe("running");

    const progWork = seedRevisingWork(store, { workId: "wprog01", issue: 9, jobId: "33333333-2222-4333-8444-555555555555" });
    clock += 1_200; // wstall01 (1700ms), openWork (1200ms, live lock held), abandonedWork (1200ms, lock free + lost lease)
    store.appendEvent(progWork.workId, "lookup-retry", { jobId: "33333333-2222-4333-8444-555555555555", tries: 1 });

    // Reconciler with Mesh reporting abandonedWork's claim as "lost" and openWork's claim as "active".
    const meshWithRunning = {
      enqueue: async (job: Record<string, unknown>) => { enqueued.push(job); return { id: `job-${enqueued.length}` }; },
      confirm: async () => {},
      getJob: async (id: string) => ({
        id, enqueuer: "enq@anima", type: "revise", slots: 1, state: "queued",
        target: { repo: work.repo, kind: "pr", number: 12, headSha: HEAD },
        eligible: ["finn@anima"], excluded: [], workRef: `${work.workId}.${issueDigest12(BODY)}`,
        expiresAt: clock + 60_000, createdAt: clock,
        claims: id === "66666666-2222-4333-8444-555555555555"
          ? [{ id: "c-aband", jobId: id, worker: "finn@anima", state: "lost", leaseExpiresAt: 0, evidenceRef: null }]
          : id === JOB_EXPIRED_2
            ? [{ id: "c-open", jobId: id, worker: "finn@anima", state: "active", leaseExpiresAt: clock + 60_000, evidenceRef: null }]
            : [],
      }),
    };
    const recRun = new Reconciler({
      store, github, mesh: meshWithRunning as any,
      config: makeReconcilerConfig({ reviseStallMs: 1_000 } as any),
      now: () => clock,
    });
    await recRun.tick();
    const parked = store.getWork(work.workId)!;
    expect(parked.state).toBe("blocked");
    expect(parked.blockedReason).toBe("revise job stalled");
    const stalledEvents = store.listEvents(work.workId).filter((e) => e.kind === "revise-stalled");
    expect(stalledEvents).toHaveLength(1);
    expect(stalledEvents[0]!.detail).toMatchObject({ jobId: JOB_STALLED, head: HEAD });
    expect((stalledEvents[0]!.detail as { elapsedMs: number }).elapsedMs).toBeGreaterThanOrEqual(1_000);
    // Live running work (lock held + active claim) and freshly-progressed work must NOT be parked.
    expect(store.getWork(openWork.workId)!.state).toBe("running");
    expect(store.listEvents(openWork.workId).filter((e) => e.kind === "revise-stalled")).toHaveLength(0);
    expect(store.getWork(progWork.workId)!.state).toBe("revising");
    // Abandoned running work (lock free + Mesh claim lost + past reviseStallMs) IS closed as endedUnknown and parked.
    const parkedAband = store.getWork(abandonedWork.workId)!;
    expect(parkedAband.state).toBe("blocked");
    expect(parkedAband.blockedReason).toBe("revise job stalled");
    expect(store.listSessions(abandonedWork.workId)[0]!.endedUnknown).toBe(true);
    expect(store.listEvents(abandonedWork.workId).filter((e) => e.kind === "revise-stalled")).toHaveLength(1);
    liveLock?.release();

    // Also verify parkStalledRevision refuses to park a revising work that still has an open session.
    expect(store.parkStalledRevision({
      workId: openWork.workId, author: openWork.author, generation: store.getWork(openWork.workId)!.generation,
      head: HEAD, jobId: JOB_EXPIRED_2, elapsedMs: 5_000, eventSeq: store.latestEventSequence(openWork.workId),
    })).toBe(false);

    // Clean up openWork and progWork so only parked works remain, then confirm dispatcher starts issue #99 and no duplicate revise job is queued.
    if (reserved.ok) store.closeSession(reserved.session.sessionId, { stopCause: "done", iterations: 1, execMs: 1 });
    store.setState(openWork.workId, "accepted");
    store.setState(progWork.workId, "accepted");
    await recRun.tick();
    expect(enqueued).toHaveLength(0);
    expect(await pollIssue()).toBe(1);
    expect(dispatched).toHaveLength(1);

    // Belt-and-suspenders check: a stale revising work past limit does NOT block reviseWaiting even before reconciler parks it.
    const staleBeforeTick = seedRevisingWork(store, { workId: "wstale02", issue: 10, jobId: "44444444-2222-4333-8444-555555555555" });
    clock += 1_500;
    const dispatched2: Record<string, unknown>[] = [];
    const count2 = await dispatchApprovedIssues({
      config: makePipelineCfg(),
      work: { ...makeWorkCfg(), extraAuthors: [] },
      store,
      mesh: { enqueue: async (job) => { dispatched2.push(job); return { id: "start-belt", state: "queued", createdAt: clock }; } },
      gh: async (args: string[]) => {
        // The label names no text: the dispatcher reads the issue's comments for the approval evidence bound to it
        // (rfcclub/anima#780), which the installed workflow records as the owner's own hand grant.
        if (args[0] === "api" && /\/comments/.test(args[1] ?? "")) {
          return JSON.stringify({ id: 901, user: { login: "github-actions[bot]" }, body: ownerGrantComment("", "belt and suspenders issue") });
        }
        return args[0] === "api"
          ? JSON.stringify(["orca:approved"])
          : JSON.stringify([{ number: 100, title: "", body: "belt and suspenders issue", createdAt: new Date(clock).toISOString(), labels: [{ name: "orca:approved" }] }]);
      },
      log: () => {},
      now: () => clock,
      reviseStallMs: 1_000,
    } as any);
    expect(store.getWork(staleBeforeTick.workId)!.state).toBe("revising");
    expect(count2).toBe(1);
    expect(dispatched2).toHaveLength(1);

    // 3. Real wall-clock timing test (< 2s total, polling with deadline, no fixed long sleep).
    const realStore = WorkStore.open(join(root, "real-clock.db"), { rootBase: root });
    try {
      const tStart = Date.now();
      const realWork = seedRevisingWork(realStore, { workId: "wreal01", jobId: "55555555-2222-4333-8444-555555555555" });
      const { github: realGh } = makeGithub(realWork);
      const realRec = new Reconciler({
        store: realStore, github: realGh, mesh: mesh as any,
        config: makeReconcilerConfig({ reviseStallMs: 120 } as any),
      });
      // Immediately after dispatch (< 120ms), tick must not park it.
      await realRec.tick();
      expect(realStore.getWork(realWork.workId)!.state).toBe("revising");
      // Spawn a tiny real subprocess (~50ms) and poll with a short deadline until real wall clock crosses 120ms.
      const sleeper = Bun.spawn(["/bin/sleep", "0.05"], { stdout: "ignore", stderr: "ignore" });
      await sleeper.exited;
      const pollDeadline = Date.now() + 1_500;
      while (Date.now() < pollDeadline) {
        await realRec.tick();
        if (realStore.getWork(realWork.workId)!.state === "blocked") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(Date.now() - tStart).toBeLessThan(2_000);
      expect(realStore.getWork(realWork.workId)!.state).toBe("blocked");
      expect(realStore.getWork(realWork.workId)!.blockedReason).toBe("revise job stalled");
    } finally {
      realStore.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}, TEST_TIMEOUT_MS);

test("[AC-2] records late reports idempotently across ticks and restarts without reviving a parked work", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "revise-stall-ac2-")));
  const dbPath = join(root, "work.db");
  let clock = 1_700_000_000_000;
  let store = WorkStore.open(dbPath, { rootBase: root, now: () => clock });
  try {
    const work = seedRevisingWork(store, { workId: "wlate01" });
    const { github } = makeGithub(work);
    let jobState: "queued" | "reported" = "queued";
    const mesh = {
      enqueue: async () => ({ id: "unexpected" }),
      confirm: async () => {},
      getJob: async (id: string) => ({
        id, enqueuer: "enq@anima", type: "revise", slots: 1, state: jobState,
        target: { repo: work.repo, kind: "pr", number: 12, headSha: HEAD },
        eligible: ["finn@anima"], excluded: [], workRef: `${work.workId}.${issueDigest12(BODY)}`,
        expiresAt: clock + 60_000, createdAt: clock,
        claims: jobState === "reported"
          ? [{ id: "c1", jobId: id, worker: "finn@anima", state: "reported", leaseExpiresAt: 0, evidenceRef: "late-ref" }]
          : [],
      }),
    };
    const makeRec = (s: WorkStore) => new Reconciler({
      store: s, github, mesh: mesh as any,
      config: makeReconcilerConfig({ reviseStallMs: 1_000 } as any),
      now: () => clock,
    });

    // Park the work once past reviseStallMs.
    clock += 1_500;
    const rec1 = makeRec(store);
    await rec1.tick();
    expect(store.getWork(work.workId)!.state).toBe("blocked");
    expect(store.getWork(work.workId)!.blockedReason).toBe("revise job stalled");

    // Path A: Mesh job later transitions to "reported".
    jobState = "reported";
    await rec1.tick();
    const late1 = store.listEvents(work.workId).filter((e) => e.kind === "revise-late-report");
    expect(late1).toHaveLength(1);
    expect(late1[0]!.detail).toMatchObject({ jobId: JOB_STALLED, head: HEAD, jobState: "reported" });
    expect(store.getWork(work.workId)!.state).toBe("blocked");
    expect(store.getWork(work.workId)!.blockedReason).toBe("revise job stalled");

    // Idempotence across a second tick on the same Reconciler.
    await rec1.tick();
    expect(store.listEvents(work.workId).filter((e) => e.kind === "revise-late-report")).toHaveLength(1);

    // Idempotence across a process restart (close + reopen SQLite + new Reconciler).
    store.close();
    store = WorkStore.open(dbPath, { rootBase: root, now: () => clock });
    const rec2 = makeRec(store);
    await rec2.tick();
    expect(store.listEvents(work.workId).filter((e) => e.kind === "revise-late-report")).toHaveLength(1);
    expect(store.getWork(work.workId)!.state).toBe("blocked");
    expect(store.getWork(work.workId)!.blockedReason).toBe("revise job stalled");

    // Path B: Late revise claim arrives FIRST on parked work, then real Mesh report arrives LATER:
    // both distinct observations are recorded (neither suppresses the other), idempotent across ticks, restarts, and replays, and work stays blocked.
    jobState = "queued";
    const lateClaimWork = seedRevisingWork(store, { workId: "w0000000002", issue: 8, jobId: JOB_EXPIRED_2 });
    clock += 1_500;
    await makeRec(store).tick();
    expect(store.getWork(lateClaimWork.workId)!.state).toBe("blocked");
    let executorRuns = 0;
    const handler = createWorkHandler({
      store,
      executor: {
        ready: async () => ({ ok: true as const }),
        run: async () => { executorRuns += 1; return { outcome: "done" as const, iterations: 1, execMs: 1, stopCause: "done" }; },
      } as any,
      github: { issue: async () => ({ title: "t", body: BODY }), issueState: async () => approvedSnapshot("t", BODY) },
      heartbeatMs: 10_000,
      collectEvidence: async () => ({ ok: true, url: "u" }),
      config: loadWorkConfig({ author: "finn" }),
      authors: ["finn", "jade"],
      log: () => {},
    });
    const runLateClaim = () => handler.run({
      worker: "finn",
      claim: { id: "late-claim-1", jobId: JOB_EXPIRED_2 } as any,
      job: {
        id: JOB_EXPIRED_2, type: "revise", workRef: `${lateClaimWork.workId}.${issueDigest12(BODY)}`,
        target: { repo: lateClaimWork.repo, kind: "pr", number: 12, headSha: HEAD },
      } as any,
      jobs: { heartbeat: async () => ({}), release: async () => ({}) } as any,
    });
    expect(await runLateClaim()).toEqual({ kind: "report", report: { outcome: "failed" } });
    expect(executorRuns).toBe(0);
    expect(store.getWork(lateClaimWork.workId)!.state).toBe("blocked");
    expect(store.getWork(lateClaimWork.workId)!.blockedReason).toBe("revise job stalled");
    const afterClaim = store.listEvents(lateClaimWork.workId).filter((e) => e.kind === "revise-late-report");
    expect(afterClaim).toHaveLength(1);
    expect(afterClaim[0]!.detail).toMatchObject({ jobId: JOB_EXPIRED_2, head: HEAD, jobState: "late-claim", outcome: "refused-parked" });

    // Real Mesh report arrives later for the SAME jobId: must ALSO be recorded (not suppressed by prior late-claim).
    jobState = "reported";
    await makeRec(store).tick();
    const afterReport = store.listEvents(lateClaimWork.workId).filter((e) => e.kind === "revise-late-report");
    expect(afterReport).toHaveLength(2);
    expect(afterReport[1]!.detail).toMatchObject({ jobId: JOB_EXPIRED_2, head: HEAD, jobState: "reported" });
    expect(store.getWork(lateClaimWork.workId)!.state).toBe("blocked");

    // Restart + replay late claim + tick: still exactly 2 events, still blocked.
    store.close();
    store = WorkStore.open(dbPath, { rootBase: root, now: () => clock });
    await makeRec(store).tick();
    const handler2 = createWorkHandler({
      store,
      executor: { ready: async () => ({ ok: true as const }), run: async () => { executorRuns += 1; return { outcome: "done" as const, iterations: 1, execMs: 1, stopCause: "done" }; } } as any,
      github: { issue: async () => ({ title: "t", body: BODY }), issueState: async () => approvedSnapshot("t", BODY) },
      heartbeatMs: 10_000,
      collectEvidence: async () => ({ ok: true, url: "u" }),
      config: loadWorkConfig({ author: "finn" }),
      authors: ["finn", "jade"],
      log: () => {},
    });
    await handler2.run({
      worker: "finn",
      claim: { id: "late-claim-2", jobId: JOB_EXPIRED_2 } as any,
      job: {
        id: JOB_EXPIRED_2, type: "revise", workRef: `${lateClaimWork.workId}.${issueDigest12(BODY)}`,
        target: { repo: lateClaimWork.repo, kind: "pr", number: 12, headSha: HEAD },
      } as any,
      jobs: { heartbeat: async () => ({}), release: async () => ({}) } as any,
    });
    expect(store.listEvents(lateClaimWork.workId).filter((e) => e.kind === "revise-late-report")).toHaveLength(2);
    expect(store.getWork(lateClaimWork.workId)!.state).toBe("blocked");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}, TEST_TIMEOUT_MS);

test("[AC-3] retry-revise accepts configured extra authors and stalled-blocked works with expired jobs while refusing invalid retries", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "revise-stall-ac3-")));
  const dbPath = join(root, "work.db");
  const git = makeGit(root);
  let clock = 1_700_000_000_000;
  const store = WorkStore.open(dbPath, { rootBase: root, now: () => clock });
  try {
    const read: TreeRead = (cwd, args, stdin) => git(cwd, args, stdin);

    const setupWork = (workId: string, author: string, issueNum: number) => {
      const work = store.createWork({
        repo: "test/anima", issue: issueNum, approvedDigest: issueDigest12(BODY),
        config: loadWorkConfig({ author }), workId,
      }).work;
      const tree = join(work.root, "tree");
      mkdirSync(tree, { recursive: true });
      mkdirSync(join(work.root, "home"), { recursive: true });
      git(tree, ["init", "-q", "-b", work.branch, `--separate-git-dir=${join(work.root, "git")}`]);
      writeFileSync(join(tree, "tracked.txt"), "checkpoint\n");
      git(tree, ["add", "."]);
      git(tree, ["commit", "-qm", "checkpoint"]);
      const head = git(tree, ["rev-parse", "HEAD"]).trim().toLowerCase();
      store.recordPullRequest(work.workId, { number: 12, head, url: "https://github.com/test/anima/pull/12" });
      const sess = store.reserveSession(work.workId, { jobId: "orig-start", claimId: "orig-claim" });
      if (!sess.ok) throw new Error("reserve failed");
      store.closeSession(sess.session.sessionId, { stopCause: "done", iterations: 1, execMs: 1 });
      createStopRecorder({ store, read })({
        work, session: store.getSession(sess.session.sessionId)!,
        adapter: "loop", stopCause: "done", cessation: "proven", leaseHeld: true, generationCurrent: true,
      });
      return { work, tree, head };
    };

    const config = makeWorkCfg();
    const { work: jadeWork, tree: jadeTree, head: jadeHead } = setupWork("wjade01", "jade", 21);
    const { github: jadeGh, pr: jadePr, reviews: jadeReviews } = makeGithub(jadeWork, jadeHead, "jade-gotako[bot]");
    // Park jadeWork via reconciler stall rule.
    const revKey = `revise:${jadeWork.workId}@${jadeHead}`;
    store.enqueueOutbox({ key: revKey, workId: jadeWork.workId, purpose: "revise", payload: { repo: jadeWork.repo, number: 12, head: jadeHead, reviews: [1] } });
    store.completeOutbox(revKey);
    store.setState(jadeWork.workId, "revising");
    store.appendEvent(jadeWork.workId, "revise-dispatched", { jobId: JOB_STALLED, head: jadeHead, number: 12 });
    clock += 2_000;
    await new Reconciler({
      store, github: jadeGh,
      mesh: { enqueue: async () => ({ id: "x" }), confirm: async () => {} } as any,
      config: makeReconcilerConfig({ reviseStallMs: 1_000 } as any),
      now: () => clock,
    }).tick();
    expect(store.getWork(jadeWork.workId)!.state).toBe("blocked");
    expect(store.getWork(jadeWork.workId)!.blockedReason).toBe("revise job stalled");

    let currentBody = BODY;
    const baseDeps = {
      store, read, github: jadeGh, issue: async () => ({ title: "issue", body: currentBody }), config,
    };
    const retryInput = { workId: jadeWork.workId, head: jadeHead, failedJobId: JOB_STALLED, reviewers: [] as string[] };

    // 1. Refusal: blocked work with any reason OTHER than "revise job stalled" must be refused (even if an older revise-stalled event exists).
    const { work: otherBlocked, head: otherHead } = setupWork("wother01", "jade", 22);
    store.setState(otherBlocked.workId, "blocked", "approval changed");
    store.appendEvent(otherBlocked.workId, "revise-stalled", { jobId: JOB_STALLED, head: otherHead, elapsedMs: 2_000 });
    const { github: otherGh } = makeGithub(otherBlocked, otherHead, "jade-gotako[bot]");
    await expect(requestRevisionRetry({ ...baseDeps, github: otherGh }, { ...retryInput, workId: otherBlocked.workId, head: otherHead }))
      .rejects.toThrow(/refused/i);

    // 1b. Exact parked-job binding: an older historical terminal job on the same head must be refused when a different jobId is parked in revise-stalled.
    await expect(requestRevisionRetry(baseDeps, { ...retryInput, failedJobId: JOB_EXPIRED_2 }))
      .rejects.toThrow(/stalled|match|refused/i);

    // 2. Refusals on extra author checks: unconfigured author, missing actor, wrong head, tampered tree, changed digest, non-standing reviewer.
    const { work: strangerWork, head: strangerHead } = setupWork("wstranger", "stranger", 23);
    store.setState(strangerWork.workId, "blocked", "revise job stalled");
    store.appendEvent(strangerWork.workId, "revise-stalled", { jobId: JOB_STALLED, head: strangerHead, elapsedMs: 2_000 });
    await expect(requestRevisionRetry(baseDeps, { ...retryInput, workId: strangerWork.workId, head: strangerHead })).rejects.toThrow(/refused/i);

    await expect(requestRevisionRetry({
      ...baseDeps,
      config: { ...config, extraAuthors: [{ agent: "jade", meshId: "jade@anima" }] },
    }, retryInput)).rejects.toThrow(/actor/i);

    await expect(requestRevisionRetry(baseDeps, { ...retryInput, head: "b".repeat(40) })).rejects.toThrow(/head|does not match/i);
    await expect(requestRevisionRetry(baseDeps, { ...retryInput, reviewers: ["stranger"] })).rejects.toThrow(/review/i);
    currentBody = "changed intent";
    await expect(requestRevisionRetry(baseDeps, retryInput)).rejects.toThrow(/digest/i);
    currentBody = BODY;
    writeFileSync(join(jadeTree, "tracked.txt"), "tampered\n");
    await expect(requestRevisionRetry(baseDeps, retryInput)).rejects.toThrow(/tree|checkpoint/i);
    writeFileSync(join(jadeTree, "tracked.txt"), "checkpoint\n");

    // 3. Acceptance: stalled-blocked extra-author work accepted (via real CLI subprocess when sandbox permits, plus direct call idempotence).
    if (probeSandbox().ok) {
      const bin = join(root, "bin");
      mkdirSync(bin, { recursive: true });
      const fakeIssue = join(root, "issue.json");
      const fakePr = join(root, "pr.json");
      const fakeReviews = join(root, "reviews.json");
      const cfgPath = join(root, "mesh-jobs.json");
      writeFileSync(fakeIssue, JSON.stringify({ title: "issue", body: BODY, labels: [] }));
      writeFileSync(fakePr, JSON.stringify({
        number: jadePr.number, html_url: jadePr.url, state: jadePr.state, merged_at: null,
        head: { sha: jadeHead, ref: jadePr.headRef }, base: { ref: jadePr.baseRef, repo: { full_name: jadePr.repo } },
        body: jadePr.body, user: { login: jadePr.authorLogin },
      }));
      writeFileSync(fakeReviews, JSON.stringify(jadeReviews.map((r) => ({
        id: r.id, state: r.state, commit_id: r.commitId, user: { login: r.authorLogin, type: r.authorType },
        html_url: r.url, submitted_at: r.submittedAt, body: r.body,
      }))));
      writeFileSync(join(bin, "gh"), `#!/bin/sh
case "$*" in
  "issue view "*) /bin/cat "$RETRY_ISSUE" ;;
  "api repos/test/anima/pulls/12") /bin/cat "$RETRY_PR" ;;
  "api repos/test/anima/pulls/12/reviews?"*) /bin/cat "$RETRY_REVIEWS" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
      writeFileSync(cfgPath, JSON.stringify({
        gatewayUrl: "http://127.0.0.1:1526",
        workers: [{ agent: "finn" }, { agent: "jade" }, { agent: "cleo" }],
        work: { enabled: true, ...config, enqueuer: "finn" },
      }), { mode: 0o600 });
      const proc = Bun.spawnSync({
        cmd: [process.execPath, "src/cli.ts", "work", "retry-revise", jadeWork.workId, "--job", JOB_STALLED, "--head", jadeHead],
        env: {
          ...process.env, PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          ANIMA_WORK_DB: dbPath, ANIMA_WORK_ROOT: root, ANIMA_MESH_JOBS_CONFIG: cfgPath,
          RETRY_ISSUE: fakeIssue, RETRY_PR: fakePr, RETRY_REVIEWS: fakeReviews, NODE_ENV: "test",
        },
      });
      expect({ code: proc.exitCode, stderr: proc.stderr.toString() }).toEqual({ code: 0, stderr: "" });
      expect(proc.stdout.toString()).toContain("Revision retry requested");
      const again = await requestRevisionRetry(baseDeps, retryInput);
      expect(again.inserted).toBe(false);
    } else {
      const req = await requestRevisionRetry(baseDeps, retryInput);
      expect(req.inserted).toBe(true);
      const again = await requestRevisionRetry(baseDeps, retryInput);
      expect(again.inserted).toBe(false);
    }

    // 4. Security-sensitive Reconciler prior-job checks on jade's stalled retry outbox entry.
    const makePriorJob = (overrides: Record<string, unknown> = {}) => ({
      id: JOB_STALLED, enqueuer: "enq@anima", type: "revise", slots: 1, state: "expired",
      target: { repo: jadeWork.repo, kind: "pr", number: 12, headSha: jadeHead },
      eligible: ["jade@anima"], excluded: [], workRef: `${jadeWork.workId}.${issueDigest12(BODY)}`,
      expiresAt: clock - 1_000, createdAt: clock - 5_000, claims: [],
      ...overrides,
    });
    const refusalCases = [
      makePriorJob({ state: "queued", claims: [] }),
      makePriorJob({ state: "expired", claims: [{ id: "c", jobId: JOB_STALLED, worker: "jade@anima", state: "active", leaseExpiresAt: 0, evidenceRef: null }] }),
      makePriorJob({ state: "expired", claims: [{ id: "c", jobId: JOB_STALLED, worker: "jade@anima", state: "reported", leaseExpiresAt: 0, evidenceRef: null }] }),
      makePriorJob({ state: "expired", claims: [{ id: "c", jobId: JOB_STALLED, worker: "finn@anima", state: "failed", leaseExpiresAt: 0, evidenceRef: null }] }),
      makePriorJob({ eligible: ["finn@anima"] }),
      makePriorJob({ target: { repo: jadeWork.repo, kind: "pr", number: 12, headSha: "b".repeat(40) } }),
      makePriorJob({ workRef: `other.${issueDigest12(BODY)}` }),
      makePriorJob({ enqueuer: "other@anima" }),
    ];
    for (const badPrior of refusalCases) {
      const sent: Record<string, unknown>[] = [];
      const rec = new Reconciler({
        store, github: jadeGh,
        mesh: {
          enqueue: async () => ({ id: "bad" }), confirm: async () => {},
          retrySession: () => ({
            enqueuer: "enq@anima",
            getJob: async () => badPrior as any,
            enqueue: async (j: Record<string, unknown>) => { sent.push(j); return { id: "bad" }; },
          }),
        } as any,
        config: makeReconcilerConfig(),
        now: () => clock,
      });
      await rec.tick();
      expect(sent).toHaveLength(0);
      expect(store.getWork(jadeWork.workId)!.state).toBe("blocked");
      clock += 120_000; // advance past retry backoff for next case
    }

    // Accepted: expired prior job with empty claims dispatches 1 revise job eligible ONLY for jade@anima and unparks jadeWork -> revising.
    const sentOk: Record<string, unknown>[] = [];
    await new Reconciler({
      store, github: jadeGh,
      mesh: {
        enqueue: async () => ({ id: "bad" }), confirm: async () => {},
        retrySession: () => ({
          enqueuer: "enq@anima",
          getJob: async () => makePriorJob({ state: "expired", claims: [] }) as any,
          enqueue: async (j: Record<string, unknown>) => { sentOk.push(j); return { id: "retry-job-1" }; },
        }),
      } as any,
      config: makeReconcilerConfig(),
      now: () => clock,
    }).tick();
    expect(sentOk).toHaveLength(1);
    expect(sentOk[0]).toMatchObject({ type: "revise", eligible: ["jade@anima"] });
    expect(store.getWork(jadeWork.workId)!.state).toBe("revising");

    // 5. Fenced stalled->revising admission: if work state changes while port.enqueue is pending, the old outbox op must NOT revive it.
    const { work: raceWork, head: raceHead } = setupWork("w0000000099", "jade", 29);
    const { github: raceGh } = makeGithub(raceWork, raceHead, "jade-gotako[bot]");
    const raceKey = `revise:${raceWork.workId}@${raceHead}`;
    store.enqueueOutbox({ key: raceKey, workId: raceWork.workId, purpose: "revise", payload: { repo: raceWork.repo, number: 12, head: raceHead, reviews: [1] } });
    store.completeOutbox(raceKey);
    store.setState(raceWork.workId, "revising");
    store.appendEvent(raceWork.workId, "revise-dispatched", { jobId: JOB_STALLED, head: raceHead, number: 12 });
    clock += 2_000;
    await new Reconciler({
      store, github: raceGh,
      mesh: { enqueue: async () => ({ id: "x" }), confirm: async () => {} } as any,
      config: makeReconcilerConfig({ reviseStallMs: 1_000 } as any),
      now: () => clock,
    }).tick();
    expect(store.getWork(raceWork.workId)!.state).toBe("blocked");
    const raceRetry = await requestRevisionRetry(
      { store, read, github: raceGh, issue: async () => ({ title: "i", body: BODY }), config },
      { workId: raceWork.workId, head: raceHead, failedJobId: JOB_STALLED, reviewers: [] },
    );
    expect(raceRetry.inserted).toBe(true);
    await new Reconciler({
      store, github: raceGh,
      mesh: {
        enqueue: async () => ({ id: "bad" }), confirm: async () => {},
        retrySession: () => ({
          enqueuer: "enq@anima",
          getJob: async () => ({
            id: JOB_STALLED, enqueuer: "enq@anima", type: "revise", slots: 1, state: "expired",
            target: { repo: raceWork.repo, kind: "pr", number: 12, headSha: raceHead },
            eligible: ["jade@anima"], excluded: [], workRef: `${raceWork.workId}.${issueDigest12(BODY)}`,
            expiresAt: clock - 1_000, createdAt: clock - 5_000, claims: [],
          }) as any,
          enqueue: async () => {
            // Simulate operator stop / terminal change while enqueue is in flight.
            store.setState(raceWork.workId, "blocked", "operator stopped");
            return { id: "unadmitted-job" };
          },
        }),
      } as any,
      config: makeReconcilerConfig(),
      now: () => clock,
    }).tick();
    expect(store.getWork(raceWork.workId)!.state).toBe("blocked");
    expect(store.getWork(raceWork.workId)!.blockedReason).toBe("operator stopped");
    expect(store.listEvents(raceWork.workId).some((e) => e.kind === "revise-dispatched" && (e.detail as any)?.jobId === "unadmitted-job")).toBe(false);
    // And if work were later moved back to revising without admitting "unadmitted-job", consumer must refuse a claim for "unadmitted-job" (not the latest admitted jobId).
    store.setState(raceWork.workId, "revising");
    const raceHandler = createWorkHandler({
      store,
      executor: { ready: async () => ({ ok: true as const }), run: async () => ({ outcome: "done" as const, iterations: 1, execMs: 1, stopCause: "done" }) } as any,
      github: { issue: async () => ({ title: "i", body: BODY }) },
      heartbeatMs: 10_000,
      collectEvidence: async () => ({ ok: true, url: "u" }),
      config: loadWorkConfig({ author: "finn" }),
      authors: ["finn", "jade"],
      log: () => {},
    });
    const unadmittedOut = await raceHandler.run({
      worker: "jade",
      claim: { id: "c-unadm", jobId: "unadmitted-job" } as any,
      job: {
        id: "unadmitted-job", type: "revise", workRef: `${raceWork.workId}.${issueDigest12(BODY)}`,
        target: { repo: raceWork.repo, kind: "pr", number: 12, headSha: raceHead },
      } as any,
      jobs: { heartbeat: async () => ({}), release: async () => ({}) } as any,
    });
    expect(unadmittedOut).toEqual({ kind: "report", report: { outcome: "failed" } });

    // Also verify expired prior job with lost/released/failed claims by jade@anima + classic checkpointed recovery path for extra author.
    for (const claimState of ["lost", "released", "failed"] as const) {
      const { work: w2, head: h2 } = setupWork(`wjade-${claimState}`, "jade", 30 + claimState.length);
      const { github: gh2 } = makeGithub(w2, h2, "jade-gotako[bot]");
      store.setState(w2.workId, "blocked", "fixture");
      await recoverWork({ store, read }, { workId: w2.workId, base: h2, caps: {} });
      const res2 = await requestRevisionRetry(
        { store, read, github: gh2, issue: async () => ({ title: "i", body: BODY }), config },
        { workId: w2.workId, head: h2, failedJobId: JOB_EXPIRED_2, reviewers: [] },
      );
      expect(res2.inserted).toBe(true);
      const sent2: Record<string, unknown>[] = [];
      await new Reconciler({
        store, github: gh2,
        mesh: {
          enqueue: async () => ({ id: "bad" }), confirm: async () => {},
          retrySession: () => ({
            enqueuer: "enq@anima",
            getJob: async () => ({
              id: JOB_EXPIRED_2, enqueuer: "enq@anima", type: "revise", slots: 1, state: "expired",
              target: { repo: w2.repo, kind: "pr", number: 12, headSha: h2 },
              eligible: ["jade@anima"], excluded: [], workRef: `${w2.workId}.${issueDigest12(BODY)}`,
              expiresAt: clock - 1_000, createdAt: clock - 5_000,
              claims: [{ id: "c", jobId: JOB_EXPIRED_2, worker: "jade@anima", state: claimState, leaseExpiresAt: 0, evidenceRef: null }],
            }) as any,
            enqueue: async (j: Record<string, unknown>) => { sent2.push(j); return { id: `retry-${claimState}` }; },
          }),
        } as any,
        config: makeReconcilerConfig(),
        now: () => clock,
      }).tick();
      expect(sent2).toHaveLength(1);
      expect(sent2[0]).toMatchObject({ type: "revise", eligible: ["jade@anima"] });
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}, TEST_TIMEOUT_MS);

test("defers claims racing dispatch/admission and refuses unrecorded revise jobs", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "revise-race-")));
  let clock = 2_000_000;
  const store = WorkStore.open(join(root, "work.db"), { rootBase: root, now: () => clock });
  try {
    const baseHead = "a".repeat(40);
    const nextHead = "b".repeat(40);
    const JOB_PRIOR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const JOB_RETRY = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const JOB_REARM = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const JOB_FORGED = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

    const readFor = (branch: string): TreeRead => (_cwd, args) => {
      if (args[0] === "rev-parse" && args[1] === "HEAD") return baseHead;
      if (args[0] === "symbolic-ref") return `refs/heads/${branch}`;
      if (args[0] === "rev-parse" && args[1] === "--verify") return baseHead;
      return "";
    };

    // 1. Interleaved stalled-retry race: claim arrives after enqueue returns, before admitStalledRevisionRetry runs.
    const created = store.createWork({
      repo: "rfcclub/anima", issue: 41, approvedDigest: issueDigest12(BODY),
      config: loadWorkConfig({ author: "jade" }), workId: "waa11223344",
    });
    const work = created.work;
    const read = readFor(work.branch);
    mkdirSync(join(work.root, "tree"), { recursive: true });
    store.recordPullRequest(work.workId, { number: 41, head: baseHead, url: "https://github.com/rfcclub/anima/pull/41" });
    const reserved = store.reserveSession(work.workId, { jobId: "start-41", claimId: "c-41" });
    if (!reserved.ok) throw new Error("reserve failed");
    store.closeSession(reserved.session.sessionId, { stopCause: "done", iterations: 1, execMs: 100 });
    store.recordStop({
      sessionId: reserved.session.sessionId, workId: work.workId, adapter: "loop", head: baseHead, status: "",
      stopCause: "done", cessation: "proven", cessationCheck: null, evidence: "pr", interrupted: false, trusted: true,
    });
    store.enqueueOutbox({ key: `revise:${work.workId}@${baseHead}`, workId: work.workId, purpose: "revise", payload: { repo: work.repo, number: 41, head: baseHead } });
    store.completeOutbox(`revise:${work.workId}@${baseHead}`);
    store.setState(work.workId, "revising");
    store.appendEvent(work.workId, "revise-dispatched", { jobId: JOB_PRIOR, head: baseHead, number: 41 });
    clock += 10_000;

    let prHead = baseHead;
    const makeGh = (w: typeof work, issueNumber: number): WorkGitHub => ({
      async findPullRequest() { return this.pullRequest(); },
      async pullRequest() {
        return {
          repo: w.repo, number: issueNumber, url: `https://github.com/rfcclub/anima/pull/${issueNumber}`,
          state: "open", merged: false, headSha: prHead, headRef: w.branch,
          baseRef: "master", body: `Closes #${issueNumber}`, authorLogin: "jade-gotako[bot]",
        };
      },
      async reviews() {
        return [{
          id: 1, state: "CHANGES_REQUESTED", commitId: baseHead, authorLogin: "cleo-gotako[bot]",
          authorType: "Bot", url: `https://github.com/rfcclub/anima/pull/${issueNumber}#r1`, submittedAt: "2026-10-22T13:00:00Z",
        }];
      },
    });
    const gh = makeGh(work, 41);
    const recCfg: ReconcilerConfig = {
      base: "master",
      authorActorByAgent: { finn: "finn-gotako[bot]", jade: "jade-gotako[bot]" },
      authorMeshIdByAgent: { finn: "finn@anima", jade: "jade@anima" },
      authorMeshIds: ["finn@anima", "jade@anima"],
      reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }],
      retryBackoffMs: 60_000,
      reviseStallMs: 1_000,
    };

    // Park as stalled.
    await new Reconciler({
      store, github: gh,
      mesh: { enqueue: async () => ({ id: "unused" }), confirm: async () => {} } as any,
      config: recCfg, now: () => clock,
    }).tick();
    expect(store.getWork(work.workId)!.state).toBe("blocked");
    expect(store.getWork(work.workId)!.blockedReason).toBe(REVISE_STALLED_REASON);

    // Enqueue stalled retry via requestRevisionRetry.
    const retryRes = await requestRevisionRetry(
      {
        store, read, github: gh, issue: async () => ({ title: "i", body: BODY }),
        config: {
          author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn@anima",
          extraAuthors: [{ agent: "jade", actor: "jade-gotako[bot]", meshId: "jade@anima" }],
          base: "master", reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }],
        },
      },
      { workId: work.workId, head: baseHead, failedJobId: JOB_PRIOR, reviewers: [] },
    );
    expect(retryRes.inserted).toBe(true);

    const makeHandler = (prNumber: number, wId: string, onRun?: () => void) => createWorkHandler({
      store,
      executor: {
        ready: () => ({ ok: true as const }),
        runSession: async () => {
          onRun?.();
          return { stopCause: "done", iterations: 1, execMs: 100, cessation: "proven" };
        },
      },
      github: {
        issue: async () => ({ title: "i", body: BODY }),
        // The claim-time approval gate reads the snapshot before any session is reserved (rfcclub/anima#780).
        issueState: async () => approvedSnapshot("i", BODY),
        pullRequest: async () => ({ headSha: prHead, state: "open", merged: false, title: "PR", body: "", author: "jade-gotako[bot]" }),
        diff: async () => "",
        reviews: async () => [],
      },
      heartbeatMs: 10_000,
      collectEvidence: async () => {
        store.recordPullRequest(wId, { number: prNumber, head: prHead, url: `https://github.com/rfcclub/anima/pull/${prNumber}` });
        return { ok: true, url: `https://github.com/rfcclub/anima/pull/${prNumber}` };
      },
      config: loadWorkConfig({ author: "finn" }),
      authors: ["finn", "jade"],
      log: () => {},
    });

    const retryClaim = {
      worker: "jade",
      claim: { id: "c-retry", jobId: JOB_RETRY, worker: "jade", state: "active", leaseExpiresAt: 9e12, evidenceRef: null } as any,
      job: {
        id: JOB_RETRY, type: "revise", workRef: `${work.workId}.${issueDigest12(BODY)}`,
        target: { repo: work.repo, kind: "pr", number: 41, headSha: baseHead },
      } as any,
      jobs: { heartbeat: async () => ({}), release: async () => ({}) } as any,
    };

    let raceOutcome: unknown;
    await new Reconciler({
      store, github: gh,
      mesh: {
        enqueue: async () => ({ id: "unused" }), confirm: async () => {},
        retrySession: () => ({
          enqueuer: "enq@anima",
          getJob: async () => ({
            id: JOB_PRIOR, enqueuer: "enq@anima", type: "revise", slots: 1, state: "expired",
            target: { repo: work.repo, kind: "pr", number: 41, headSha: baseHead },
            eligible: ["jade@anima"], excluded: [], workRef: `${work.workId}.${issueDigest12(BODY)}`,
            expiresAt: clock - 1_000, createdAt: clock - 5_000, claims: [],
          }) as any,
          enqueue: async () => {
            // Claim arrives BEFORE admitStalledRevisionRetry commits revising + revise-dispatched.
            raceOutcome = await makeHandler(41, work.workId).run(retryClaim);
            return { id: JOB_RETRY };
          },
        }),
      } as any,
      config: recCfg, now: () => clock,
    }).tick();

    expect(raceOutcome).toEqual({ kind: "release" });
    expect(store.listEvents(work.workId).some((e) => e.kind === "revise-late-report")).toBe(false);
    expect(store.getWork(work.workId)!.state).toBe("revising");

    // Once admitted, re-claiming the same job succeeds.
    const afterAdmit = await makeHandler(41, work.workId, () => { prHead = nextHead; }).run(retryClaim);
    expect(afterAdmit).toEqual({ kind: "report", report: { outcome: "done", evidenceRef: "https://github.com/rfcclub/anima/pull/41" } });
    expect(store.getWork(work.workId)!.state).toBe("in-review");

    // 2. Interleaved rearm race: claim arrives after port.enqueue() returns, before revise-dispatched is recorded.
    prHead = baseHead;
    const wRearm = store.createWork({
      repo: "rfcclub/anima", issue: 42, approvedDigest: issueDigest12(BODY),
      config: loadWorkConfig({ author: "jade" }), workId: "wbb11223344",
    }).work;
    const rearmRead = readFor(wRearm.branch);
    mkdirSync(join(wRearm.root, "tree"), { recursive: true });
    const sRearm = store.reserveSession(wRearm.workId, { jobId: "start-42", claimId: "c-42" });
    if (!sRearm.ok) throw new Error("rearm reserve failed");
    store.setStartJob(wRearm.workId, "start-42");
    store.closeSession(sRearm.session.sessionId, { stopCause: "max_reached", iterations: 1, execMs: 100 });
    store.recordStop({
      sessionId: sRearm.session.sessionId, workId: wRearm.workId, adapter: "loop",
      stopCause: "max_reached", cessation: "proven", cessationCheck: null, head: baseHead,
      status: "", evidence: "unavailable", trusted: true, interrupted: false,
    });
    store.recordPullRequest(wRearm.workId, { number: 42, head: baseHead, url: "https://github.com/rfcclub/anima/pull/42" });
    store.enqueueOutbox({
      key: `revise:${wRearm.workId}@${baseHead}`,
      workId: wRearm.workId, purpose: "revise",
      payload: { repo: wRearm.repo, number: 42, head: baseHead },
    });
    store.completeOutbox(`revise:${wRearm.workId}@${baseHead}`);
    store.appendEvent(wRearm.workId, "revise-dispatched", { jobId: JOB_PRIOR, head: baseHead, number: 42 });
    store.setState(wRearm.workId, "blocked", "sessions exhausted (1 of 1 used)");

    const rearmClaim = {
      worker: "jade",
      claim: { id: "c-rearm", jobId: JOB_REARM, worker: "jade", state: "active", leaseExpiresAt: 9e12, evidenceRef: null } as any,
      job: {
        id: JOB_REARM, type: "revise", workRef: `${wRearm.workId}.${issueDigest12(BODY)}`,
        target: { repo: wRearm.repo, kind: "pr", number: 42, headSha: baseHead },
      } as any,
      jobs: { heartbeat: async () => ({}), release: async () => ({}) } as any,
    };

    let rearmRaceOut: unknown;
    await new Reconciler({
      store, github: makeGh(wRearm, 42), read: rearmRead,
      mesh: {
        enqueue: async () => ({ id: "unused" }), confirm: async () => {},
        retrySession: () => ({
          enqueuer: "enq@anima",
          getJob: async () => ({
            id: JOB_PRIOR, enqueuer: "enq@anima", type: "revise", slots: 1, state: "expired",
            target: { repo: wRearm.repo, kind: "pr", number: 42, headSha: baseHead },
            eligible: ["jade@anima"], excluded: [], workRef: `${wRearm.workId}.${issueDigest12(BODY)}`,
            expiresAt: clock - 1_000, createdAt: clock - 5_000, claims: [],
          }) as any,
          enqueue: async () => {
            // Claim arrives BEFORE store.appendEvent("revise-dispatched", ...) runs.
            rearmRaceOut = await makeHandler(42, wRearm.workId).run(rearmClaim);
            return { id: JOB_REARM };
          },
        }),
      } as any,
      config: recCfg, now: () => clock,
    }).tick();

    expect(rearmRaceOut).toEqual({ kind: "release" });
    expect(store.listEvents(wRearm.workId).some((e) => e.kind === "revise-dispatched" && (e.detail as any)?.jobId === JOB_REARM)).toBe(true);
    const afterRearm = await makeHandler(42, wRearm.workId, () => { prHead = nextHead; }).run(rearmClaim);
    expect(afterRearm).toEqual({ kind: "report", report: { outcome: "done", evidenceRef: "https://github.com/rfcclub/anima/pull/42" } });
    expect(store.getWork(wRearm.workId)!.state).toBe("in-review");

    // 3. Unrecorded arbitrary revise job with no revise-dispatched and no pending outbox must be refused (fail closed).
    prHead = baseHead;
    const wUnrecorded = store.createWork({
      repo: "rfcclub/anima", issue: 43, approvedDigest: issueDigest12(BODY),
      config: loadWorkConfig({ author: "jade" }), workId: "wcc11223344",
    }).work;
    mkdirSync(join(wUnrecorded.root, "tree"), { recursive: true });
    store.recordPullRequest(wUnrecorded.workId, { number: 43, head: baseHead, url: "https://github.com/rfcclub/anima/pull/43" });
    store.setState(wUnrecorded.workId, "revising");

    let forgedRuns = 0;
    const forgedOut = await makeHandler(43, wUnrecorded.workId, () => { forgedRuns += 1; }).run({
      worker: "jade",
      claim: { id: "c-forged", jobId: JOB_FORGED, worker: "jade", state: "active", leaseExpiresAt: 9e12, evidenceRef: null } as any,
      job: {
        id: JOB_FORGED, type: "revise", workRef: `${wUnrecorded.workId}.${issueDigest12(BODY)}`,
        target: { repo: wUnrecorded.repo, kind: "pr", number: 43, headSha: baseHead },
      } as any,
      jobs: { heartbeat: async () => ({}), release: async () => ({}) } as any,
    });
    expect(forgedOut).toEqual({ kind: "report", report: { outcome: "failed" } });
    expect(forgedRuns).toBe(0);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}, TEST_TIMEOUT_MS);

test("refuses out-of-scope parked head on recordLateReviseReport and admitStalledRevisionRetry", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "revise-stall-head-")));
  const clock = 1_700_000_000_000;
  const store = WorkStore.open(join(root, "work.db"), { rootBase: root, now: () => clock });
  try {
    const work = seedRevisingWork(store, { workId: "whead01" });
    const otherHead = "9".repeat(40);
    expect(store.parkStalledRevision({
      workId: work.workId, author: work.author, generation: work.generation,
      head: HEAD, jobId: JOB_STALLED, elapsedMs: 5_000, eventSeq: store.latestEventSequence(work.workId),
    })).toBe(true);
    const stalled = store.listEvents(work.workId).filter((e) => e.kind === "revise-stalled").at(-1)!;

    // Out-of-scope head on recordLateReviseReport must return false and not write an event.
    expect(store.recordLateReviseReport({
      workId: work.workId, generation: work.generation, jobId: JOB_STALLED,
      head: otherHead, jobState: "reported",
    })).toBe(false);
    expect(store.listEvents(work.workId).filter((e) => e.kind === "revise-late-report")).toHaveLength(0);

    // Matching parked head succeeds idempotently.
    expect(store.recordLateReviseReport({
      workId: work.workId, generation: work.generation, jobId: JOB_STALLED,
      head: HEAD, jobState: "reported",
    })).toBe(true);
    expect(store.listEvents(work.workId).filter((e) => e.kind === "revise-late-report")).toHaveLength(1);

    // If the recorded revise-stalled event carries a different head than work.prHead, both operations fail closed.
    const drifted = seedRevisingWork(store, { workId: "whead02", issue: 9 });
    store.setState(drifted.workId, "blocked", "revise job stalled");
    store.appendEvent(drifted.workId, "revise-stalled", { jobId: JOB_STALLED, head: otherHead, elapsedMs: 5_000 });
    const driftedStalled = store.listEvents(drifted.workId).filter((e) => e.kind === "revise-stalled").at(-1)!;
    const driftedWork = store.getWork(drifted.workId)!;

    expect(store.recordLateReviseReport({
      workId: drifted.workId, generation: driftedWork.generation, jobId: JOB_STALLED,
      head: HEAD, jobState: "reported",
    })).toBe(false);
    expect(store.admitStalledRevisionRetry({
      workId: drifted.workId, generation: driftedWork.generation, number: driftedWork.prNumber!,
      head: HEAD, stalledSeq: driftedStalled.seq, jobId: JOB_EXPIRED_2, outboxKey: "revise:retry:drifted",
    })).toBe(false);
    expect(store.getWork(drifted.workId)!.state).toBe("blocked");

    // Matching parked head admits the stalled retry and transitions to revising.
    const parkedWork = store.getWork(work.workId)!;
    expect(store.admitStalledRevisionRetry({
      workId: parkedWork.workId, generation: parkedWork.generation, number: parkedWork.prNumber!,
      head: HEAD, stalledSeq: stalled.seq, jobId: JOB_EXPIRED_2, outboxKey: "revise:retry:ok",
    })).toBe(true);
    expect(store.getWork(work.workId)!.state).toBe("revising");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}, TEST_TIMEOUT_MS);
