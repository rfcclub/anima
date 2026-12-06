/**
 * A revise job that never reports must not hold the dispatcher (rfcclub/anima#781).
 *
 * A work enters `revising` when the reconciler queues a revise job for a standing change request. If that Mesh job
 * is never claimed, or its worker dies, no report arrives. Past a bounded time the work is parked (blocked with the
 * reason "revise job stalled") and an event names the job, the head and the elapsed time, so the issue dispatcher
 * starts the next approved issue instead of deferring every poll for the author.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWorkConfig } from "../../src/work/config";
import { Reconciler, type ReconcilerConfig } from "../../src/work/reconciler";
import { WorkStore, type SessionRecord, type WorkEvent } from "../../src/work/store";
import { stalledRevise } from "../../src/work/revise-stall";
import { assertCurrentGeneration, StaleGenerationError } from "../../src/work/supervisor";
import type { CheckInfo, PullRequestInfo, ReviewInfo, WorkGitHub } from "../../src/work/evidence";
import { dispatchApprovedIssues, issueDigest, type PipelineConfig } from "../../src/mesh-jobs/pipeline";
import type { MeshJobsWorkConfig } from "../../src/mesh-jobs/config";

const HEAD = "a".repeat(40);
const JOB = "52a16701-2060-4ab5-9afd-920e45131d44";
const BODY = "approved intent";
const HOUR = 3_600_000;

let store: WorkStore;
let clock: number;
let workId: string;
let root: string;

const config: ReconcilerConfig = {
  base: "master",
  authorActorByAgent: { finn: "finn-gotako[bot]" },
  authorMeshIds: ["finn@anima"],
  reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }],
  retryBackoffMs: 60_000,
};

class FakeGitHub implements WorkGitHub {
  current: PullRequestInfo;
  reviewList: ReviewInfo[] = [];
  constructor() {
    this.current = {
      repo: "rfcclub/anima", number: 12, url: "https://github.com/rfcclub/anima/pull/12", state: "open", merged: false,
      headSha: HEAD, headRef: `work/7-${workId}`, baseRef: "master", body: "Closes #7", authorLogin: "finn-gotako[bot]",
    };
  }
  async findPullRequest() { return this.current; }
  async pullRequest() { return this.current; }
  async reviews() { return this.reviewList; }
  async checks(): Promise<CheckInfo[]> { return []; }
  async unresolvedThreads() { return 0; }
}

class FakeMesh {
  byKey = new Map<string, { id: string; input: Record<string, unknown> }>();
  async enqueue(input: Record<string, unknown>) {
    let job = this.byKey.get(input.idempotencyKey as string);
    if (!job) { job = { id: `job-${this.byKey.size + 1}`, input }; this.byKey.set(input.idempotencyKey as string, job); }
    return { id: job.id };
  }
  async confirm() {}
  async getJob(id: string) {
    const entry = [...this.byKey.values()].find((job) => job.id === id);
    return { id, state: "queued", claims: [], ...(entry?.input ?? {}) } as never;
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "revise-stall-"));
  store = WorkStore.open(":memory:", { rootBase: root, now: () => clock });
  clock = 1_000_000_000;
  const work = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: issueDigest(BODY), config: loadWorkConfig({}) }).work;
  workId = work.workId;
  store.setState(workId, "running");
  store.recordPullRequest(workId, { number: 12, head: HEAD, url: "https://github.com/rfcclub/anima/pull/12" });
  store.setState(workId, "revising");
  void clock;
});
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

/** A dispatched revise job, and — when given — a report for it, at the offsets from now they were recorded. */
function dispatch(agoMs: number, reportAgoMs?: number, kind = "job-reported"): void {
  store.appendEvent(workId, "revise-dispatched", { jobId: JOB, head: HEAD, number: 12 });
  if (reportAgoMs !== undefined) store.appendEvent(workId, kind, { jobId: JOB, head: HEAD, number: 12 });
  // Event times come from the store clock, which a test moves to place the dispatch in the past.
  (store as unknown as { db: { run: (sql: string, params: unknown[]) => void } }).db.run(
    "UPDATE work_events SET at = ? WHERE work_id = ?", [new Date(clock - agoMs).toISOString(), workId],
  );
  if (reportAgoMs !== undefined) {
    (store as unknown as { db: { run: (sql: string, params: unknown[]) => void } }).db.run(
      "UPDATE work_events SET at = ? WHERE work_id = ? AND kind = ?", [new Date(clock - reportAgoMs).toISOString(), workId, kind],
    );
  }
}

function make(cfg: ReconcilerConfig = config) {
  const github = new FakeGitHub();
  const mesh = new FakeMesh();
  return {
    github, mesh,
    reconciler: new Reconciler({ store, github, mesh: mesh as never, config: cfg, now: () => clock }),
  };
}

describe("a revise job that never reports", () => {
  test("is parked after the limit with an event naming the job, the head and the elapsed time", async () => {
    dispatch(3 * HOUR);
    await make().reconciler.tick();
    const work = store.getWork(workId)!;
    expect(work.state).toBe("blocked");
    expect(work.blockedReason).toBe("revise job stalled");
    const stalled = store.listEvents(workId).filter((event) => event.kind === "revise-stalled");
    expect(stalled).toHaveLength(1);
    expect(stalled[0]!.detail).toEqual({ jobId: JOB, head: HEAD, number: 12, elapsedMs: 3 * HOUR });
  });

  test("stays revising within the limit", async () => {
    dispatch(HOUR);
    await make().reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("revising");
    expect(store.listEvents(workId).filter((event) => event.kind === "revise-stalled")).toEqual([]);
  });

  test("a job that reported is not stalled even long after its dispatch", async () => {
    dispatch(5 * HOUR, 4.5 * HOUR);
    await make().reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("revising");
  });

  test("a session reserved for the job restarts the clock", async () => {
    dispatch(5 * HOUR, 30 * 60_000, "session-reserved");
    await make().reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("revising");
  });

  test("the limit is configurable", async () => {
    dispatch(30 * 60_000);
    await make({ ...config, reviseStallMs: 15 * 60_000 }).reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(store.getWork(workId)!.blockedReason).toBe("revise job stalled");
  });

  test("a later report for the parked work is recorded without reviving it", async () => {
    dispatch(3 * HOUR);
    await make().reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("blocked");
    store.appendEvent(workId, "job-reported", { jobId: JOB, head: HEAD, number: 12 });
    await make().reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(store.listEvents(workId).filter((event) => event.kind === "revise-stalled")).toHaveLength(1);
    expect(store.listOutbox(workId).filter((entry) => entry.purpose === "revise")).toEqual([]);
  });

  test("parking is not queued twice: no new revise job is enqueued for the head", async () => {
    dispatch(3 * HOUR);
    const { mesh, reconciler } = make();
    await reconciler.tick();
    await reconciler.tick();
    expect([...mesh.byKey.values()].filter((job) => job.input.type === "revise")).toEqual([]);
    expect(store.getWork(workId)!.state).toBe("blocked");
  });
});

describe("the issue dispatcher after a stall", () => {
  const pipelineConfig: PipelineConfig = {
    repos: ["rfcclub/anima"], reviewRepos: ["rfcclub/anima"], intervalMs: 300_000,
    issueLabel: "orca:approved", intentLabel: "orca:intent", notBefore: 0,
    maxPerPoll: 3, maxIntentPerPoll: 2, maxReviewPerPoll: 3,
  };
  const work: MeshJobsWorkConfig = {
    author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn@anima", enqueuer: "finn", base: "master",
    reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }], externalReviewers: [],
    staleChangeRequestMs: 7_200_000, releaseBackoffMs: 30_000, reconcileIntervalMs: 60_000, perToolCallMs: 120_000,
    cloneUrl: "/tmp/{repo}",
  };
  const approved = [{
    number: 8, title: "next approved work", body: "next body", createdAt: "2026-11-01T00:00:00Z",
    labels: [{ name: "orca:intent" }, { name: "orca:approved" }],
  }];

  test("starts the next approved issue once the stall rule has parked the work", async () => {
    dispatch(3 * HOUR);
    const { reconciler, mesh } = make();
    const enqueued: unknown[] = [];
    const count = await dispatchApprovedIssues({
      config: pipelineConfig,
      work: { ...work, extraAuthors: undefined },
      store,
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-new", state: "queued", createdAt: clock } as never; } },
      gh: async () => JSON.stringify(approved),
      log: () => {},
      now: () => clock,
      beforeIssueDispatch: () => reconciler.tick(),
    });
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(enqueued).toHaveLength(1);
    expect(count).toBe(1);
    expect([...mesh.byKey.values()]).toEqual([]);
  });

  test("a stalled work that no tick has parked yet does not defer the next issue", async () => {
    dispatch(3 * HOUR);
    const enqueued: unknown[] = [];
    const count = await dispatchApprovedIssues({
      config: pipelineConfig, work, store,
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-new", state: "queued", createdAt: clock } as never; } },
      gh: async () => JSON.stringify(approved),
      log: () => {},
      now: () => clock,
    });
    expect(count).toBe(1);
    expect(enqueued).toHaveLength(1);
  });

  test("a work whose revise is genuinely in progress still defers", async () => {
    dispatch(5 * 60_000);
    const enqueued: unknown[] = [];
    const count = await dispatchApprovedIssues({
      config: pipelineConfig, work, store,
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-new", state: "queued", createdAt: clock } as never; } },
      gh: async () => JSON.stringify(approved),
      log: () => {},
      now: () => clock,
    });
    expect(count).toBe(0);
    expect(enqueued).toEqual([]);
  });
});

describe("a claimed revise whose writer stopped", () => {
  /** The work as a real claim leaves it: the revision's dispatch, then a reserved session that moved it to running. */
  function claimRevision(): { sessionId: string; generation: number } {
    store.appendEvent(workId, "revise-dispatched", { jobId: JOB, head: HEAD, number: 12 });
    const reserved = store.reserveSession(workId, { jobId: JOB, claimId: "claim-1" }, "loop", 0, "revise");
    if (!reserved.ok) throw new Error("fixture session was not reserved");
    expect(store.getWork(workId)!.state).toBe("running");
    return { sessionId: reserved.session.sessionId, generation: reserved.session.generation };
  }

  test("is parked once its reservation and its silence both outlived the limit", async () => {
    const claimed = claimRevision();
    clock += 3 * HOUR;
    await make().reconciler.tick();
    const work = store.getWork(workId)!;
    expect(work.state).toBe("blocked");
    expect(work.blockedReason).toBe("revise job stalled");
    const stalled = store.listEvents(workId).filter((event) => event.kind === "revise-stalled");
    expect(stalled).toHaveLength(1);
    expect(stalled[0]!.detail).toEqual({
      jobId: JOB, head: HEAD, number: 12, elapsedMs: 3 * HOUR, sessionId: claimed.sessionId,
    });
  });

  test("a live claim inside its own wall keeps its priority and is never parked", async () => {
    claimRevision();
    clock += 5 * 60_000;
    await make().reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("running");
    expect(store.listEvents(workId).filter((event) => event.kind === "revise-stalled")).toEqual([]);
  });

  test("parking fences the stale writer out of writing a state or a report afterwards", async () => {
    const claimed = claimRevision();
    clock += 3 * HOUR;
    await make().reconciler.tick();
    // The writer's own guard compares this generation before it writes anything: a parked work is not its to change.
    expect(store.getWork(workId)!.generation).not.toBe(claimed.generation);
    expect(() => assertCurrentGeneration(store, workId, claimed.generation)).toThrow(StaleGenerationError);
    // And nothing was re-queued for the head a second attempt would race.
    expect(store.listOutbox(workId).filter((entry) => entry.purpose === "revise")).toEqual([]);
  });

  test("the dispatcher stops deferring for the stale claim but keeps deferring for a live one", async () => {
    const pipelineConfig: PipelineConfig = {
      repos: ["rfcclub/anima"], reviewRepos: ["rfcclub/anima"], intervalMs: 300_000,
      issueLabel: "orca:approved", intentLabel: "orca:intent", notBefore: 0,
      maxPerPoll: 3, maxIntentPerPoll: 2, maxReviewPerPoll: 3,
    };
    const work: MeshJobsWorkConfig = {
      author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn@anima", enqueuer: "finn", base: "master",
      reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }], externalReviewers: [],
      staleChangeRequestMs: 7_200_000, releaseBackoffMs: 30_000, reconcileIntervalMs: 60_000, perToolCallMs: 120_000,
      cloneUrl: "/tmp/{repo}",
    };
    const approved = [{
      number: 8, title: "next approved work", body: "next body", createdAt: "2026-11-01T00:00:00Z",
      labels: [{ name: "orca:intent" }, { name: "orca:approved" }],
    }];
    const poll = () => dispatchApprovedIssues({
      config: pipelineConfig, work, store,
      mesh: { enqueue: async () => ({ id: "job-new", state: "queued", createdAt: clock } as never) },
      gh: async () => JSON.stringify(approved),
      log: () => {},
      now: () => clock,
    });
    claimRevision();
    clock += 5 * 60_000;
    expect(await poll()).toBe(0);
    clock += 3 * HOUR;
    expect(await poll()).toBe(1);
  });
});

describe("progress is correlated to the dispatched job", () => {
  const t0 = 1_000_000_000;
  const event = (seq: number, kind: string, detail: unknown, at = t0): WorkEvent =>
    ({ seq, workId, at: new Date(at).toISOString(), kind, detail });
  const session = (sessionId: string, jobId: string): SessionRecord => ({
    sessionId, workId, no: 1, jobId, claimId: "claim", generation: 1, deadlineMs: 600_000, graceMs: 0,
    startedAt: new Date(t0).toISOString(), endedAt: null, stopCause: null, iterations: 0, execMs: 0, endedUnknown: false,
  });
  const dispatched = event(1, "revise-dispatched", { jobId: JOB, head: HEAD, number: 12 });

  test("a counted round of the job's own session restarts the clock", () => {
    const events = [dispatched,
      event(2, "session-reserved", { no: 1, jobId: JOB, claimId: "claim", head: HEAD }),
      event(3, "revise-round-counted", { no: 1, sessionId: "s-own", head: HEAD }, t0 + HOUR)];
    const sessions = [session("s-own", JOB)];
    expect(stalledRevise(events, HEAD, t0 + 2 * HOUR, 2 * HOUR, sessions)).toBeNull();
    expect(stalledRevise(events, HEAD, t0 + 3 * HOUR, 2 * HOUR, sessions)).not.toBeNull();
  });

  test("a counted round of another job's session does not", () => {
    const events = [dispatched,
      event(2, "revise-round-counted", { no: 1, sessionId: "s-other", head: HEAD }, t0 + HOUR)];
    const sessions = [session("s-other", `${JOB}-other`)];
    expect(stalledRevise(events, HEAD, t0 + 3 * HOUR, 2 * HOUR, sessions)).not.toBeNull();
  });

  test("a reserved session of another job does not restart the clock either", () => {
    const events = [dispatched,
      event(2, "session-reserved", { no: 1, jobId: `${JOB}-other`, claimId: "claim", head: HEAD }, t0 + HOUR)];
    expect(stalledRevise(events, HEAD, t0 + 3 * HOUR, 2 * HOUR, [session("s-other", `${JOB}-other`)])).not.toBeNull();
  });

  test("without the session list an uncorrelated round is never credited", () => {
    const events = [dispatched,
      event(2, "revise-round-counted", { no: 1, sessionId: "s-own", head: HEAD }, t0 + HOUR)];
    expect(stalledRevise(events, HEAD, t0 + 3 * HOUR, 2 * HOUR)).not.toBeNull();
  });
});

describe("the stall write fences the event it observed", () => {
  test("a dispatch recorded after the candidate was read is never parked on the old snapshot", () => {
    dispatch(3 * HOUR);
    const work = store.getWork(workId)!;
    const stall = stalledRevise(store.listEvents(workId), work.prHead, clock, 2 * HOUR, store.listSessions(workId));
    if (!stall) throw new Error("fixture was not stalled");
    // The same head is handed to a second job without touching the work row: state, head and generation are unchanged.
    store.appendEvent(workId, "revise-dispatched", { jobId: `${JOB}-next`, head: HEAD, number: 12 });
    const parked = store.parkStalledRevision({
      workId, limitMs: 2 * HOUR, now: clock, reason: "revise job stalled",
      expected: { state: "revising", generation: work.generation, number: 12, head: HEAD, jobId: stall.jobId },
    });
    expect(parked).toBeNull();
    expect(store.getWork(workId)!.state).toBe("revising");
    expect(store.listEvents(workId).filter((event) => event.kind === "revise-stalled")).toEqual([]);
  });

  test("a progress event recorded after the candidate was read keeps the work unparked", () => {
    dispatch(3 * HOUR);
    const work = store.getWork(workId)!;
    const stall = stalledRevise(store.listEvents(workId), work.prHead, clock, 2 * HOUR, store.listSessions(workId));
    if (!stall) throw new Error("fixture was not stalled");
    // The very job the candidate names answers just before the write: only the event log says so.
    store.appendEvent(workId, "session-reserved", { jobId: stall.jobId, claimId: "claim-1", head: HEAD });
    const parked = store.parkStalledRevision({
      workId, limitMs: 2 * HOUR, now: clock, reason: "revise job stalled",
      expected: { state: "revising", generation: work.generation, number: 12, head: HEAD, jobId: stall.jobId },
    });
    expect(parked).toBeNull();
    expect(store.getWork(workId)!.state).toBe("revising");
  });
});
