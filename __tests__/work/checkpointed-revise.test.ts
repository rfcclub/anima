/**
 * A checkpointed work with an open pull request and an unchanged head has a path forward (rfcclub/anima#762): when a
 * configured reviewer still asks for changes on the recorded head and the revision job for it ended without a
 * session, the reconciler queues exactly one replacement revise job, and blocks the work when that one ends too.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWorkConfig } from "../../src/work/config";
import { Reconciler, type MeshEnqueuer, type ReconcilerConfig } from "../../src/work/reconciler";
import { WorkStore } from "../../src/work/store";
import type { CheckInfo, PullRequestInfo, ReviewInfo, WorkGitHub } from "../../src/work/evidence";
import type { TreeRead } from "../../src/work/stops";
import type { MeshJobDetails } from "../../src/mesh-jobs/client";

const HEAD = "a".repeat(40);
const PRIOR_JOB = "52a16701-2060-4ab5-9afd-920e45131d44";
const url = "https://github.com/rfcclub/anima/pull/12";

const config: ReconcilerConfig = {
  base: "master",
  authorActorByAgent: { finn: "finn-gotako[bot]" },
  authorMeshIds: ["finn@anima"],
  reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }],
  retryBackoffMs: 60_000,
};

let store: WorkStore;
let workId: string;
let clock: number;

/** Read-only Git of an empty, clean work tree whose HEAD is the checkpoint. */
function emptyTree(head: string, branch: string): TreeRead {
  return (_tree, args) => {
    if (args[0] === "rev-parse") return `${head}\n`;
    if (args[0] === "symbolic-ref") return `refs/heads/${branch}\n`;
    return "";
  };
}

function pullRequest(over: Partial<PullRequestInfo> = {}): PullRequestInfo {
  return {
    repo: "rfcclub/anima", number: 12, url, state: "open", merged: false,
    headSha: HEAD, headRef: `work/7-${workId}`, baseRef: "master", body: "Closes #7",
    authorLogin: "finn-gotako[bot]", mergeable: true, ...over,
  };
}

function changeRequest(over: Partial<ReviewInfo> = {}): ReviewInfo {
  return {
    id: 1, state: "CHANGES_REQUESTED", commitId: HEAD, authorLogin: "cleo-gotako[bot]", authorType: "Bot",
    url: `${url}#pullrequestreview-1`, submittedAt: "2026-12-03T13:00:00Z", ...over,
  };
}

class FakeGitHub implements WorkGitHub {
  current: PullRequestInfo = pullRequest();
  reviewList: ReviewInfo[] = [changeRequest()];
  checksList: CheckInfo[] = [];
  async findPullRequest() { return this.current; }
  async pullRequest() { return this.current; }
  async reviews() { return this.reviewList; }
  async checks() { return this.checksList; }
  async unresolvedThreads() { return 0; }
}

class FakeMesh implements MeshEnqueuer {
  jobs = new Map<string, MeshJobDetails>();
  enqueued: Array<{ id: string; input: Record<string, any> }> = [];
  failGetJob = false;
  /** Per-read fault injection: the read that returns true throws, as a momentarily unavailable Mesh does. */
  failGetJobWhen: ((jobId: string, read: number) => boolean) | null = null;
  jobReads = 0;
  async enqueue(input: Record<string, any>) {
    const existing = this.enqueued.find((job) => job.input.idempotencyKey === input.idempotencyKey);
    if (existing) return { id: existing.id };
    const id = `job-${this.enqueued.length + 1}`;
    this.enqueued.push({ id, input });
    this.jobs.set(id, {
      id, enqueuer: "finn@anima", type: input.type, state: "queued",
      target: input.target, slots: input.slots, eligible: input.eligible, excluded: [], claims: [],
      createdAt: clock, expiresAt: input.expiresAt,
    });
    return { id };
  }
  async confirm() {}
  async getJob(jobId: string): Promise<MeshJobDetails> {
    this.jobReads++;
    if (this.failGetJob || this.failGetJobWhen?.(jobId, this.jobReads)) throw new Error("mesh down");
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`job ${jobId} is unavailable`);
    return job;
  }
  jobsOfType(type: string) { return this.enqueued.filter((job) => job.input.type === type); }
}

/** The revise job the checkpointed work's last round dispatched, ending without a session. */
function seedPriorJob(mesh: FakeMesh, over: Partial<MeshJobDetails> = {}): MeshJobDetails {
  const job: MeshJobDetails = {
    id: PRIOR_JOB, enqueuer: "finn@anima", type: "revise", state: "expired",
    target: { repo: "rfcclub/anima", kind: "pr", number: 12, headSha: HEAD },
    slots: 1, eligible: ["finn@anima"], excluded: [], workRef: `${workId}.d1d1d1d1d1d1`,
    createdAt: clock - 60_000, expiresAt: clock - 1,
    claims: [{ id: "claim-1", jobId: PRIOR_JOB, worker: "finn@anima", state: "failed", leaseExpiresAt: clock - 1, evidenceRef: null }],
    ...over,
  };
  mesh.jobs.set(PRIOR_JOB, job);
  store.appendEvent(workId, "revise-dispatched", { jobId: PRIOR_JOB, head: HEAD, number: 12 });
  return job;
}

/**
 * The work as the lane leaves it after a revision round that pushed and then stopped at its deadline: a trusted,
 * proven, uninterrupted stop on the recorded head, and the work back in `checkpointed`.
 */
function checkpointedWork(): void {
  const work = store.getWork(workId)!;
  mkdirSync(work.root, { recursive: true, mode: 0o700 });
  // A queued work is reservable, as it is when a revision job is dispatched to a fresh work.
  const reserved = store.reserveSession(workId, { jobId: PRIOR_JOB, claimId: "claim-1" }, undefined, 0, "revise");
  if (!reserved.ok) throw new Error(`reserve refused: ${reserved.reason}`);
  store.setStartJob(workId, PRIOR_JOB);
  store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 1_000, stopCause: "deadline" });
  store.recordStop({
    sessionId: reserved.session.sessionId, workId, adapter: "loop", stopCause: "deadline", cessation: "proven",
    cessationCheck: null, head: HEAD, status: "", evidence: "unavailable", trusted: true, interrupted: false,
  });
  store.recordPullRequest(workId, { number: 12, head: HEAD, url });
  store.setState(workId, "checkpointed");
}

beforeEach(() => {
  const rootBase = mkdtempSync(join(tmpdir(), "checkpointed-revise-"));
  store = WorkStore.open(":memory:", { rootBase });
  clock = 1_000_000;
  workId = store.createWork({
    repo: "rfcclub/anima", issue: 7, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({}),
  }).work.workId;
});
afterEach(() => store.close());

function make(github = new FakeGitHub(), mesh = new FakeMesh()) {
  const branch = store.getWork(workId)!.branch;
  const reconciler = new Reconciler({
    store, github, mesh, config, now: () => clock, read: emptyTree(HEAD, branch),
    log: () => {},
  });
  return { github, mesh, reconciler };
}

describe("a checkpointed work with an unchanged head and a standing change request", () => {
  test("queues exactly one replacement revise job for the failed one", async () => {
    checkpointedWork();
    const { mesh, reconciler } = make();
    seedPriorJob(mesh);

    await reconciler.tick();

    const dispatched = store.listEvents(workId).filter((event) => event.kind === "revise-dispatched");
    expect(dispatched).toHaveLength(2);
    const replacement = dispatched.at(-1)!.detail as { jobId: string; head: string; outboxKey: string; failedJobId: string };
    expect(replacement.head).toBe(HEAD);
    expect(replacement.failedJobId).toBe(PRIOR_JOB);
    expect(replacement.outboxKey).toStartWith("revise-replace:");
    expect(mesh.jobsOfType("revise")).toHaveLength(1);

    // A second tick queues nothing more for this head.
    await reconciler.tick();
    expect(store.listEvents(workId).filter((event) => event.kind === "revise-dispatched")).toHaveLength(2);
    expect(store.getWork(workId)!.state).toBe("checkpointed");
  });

  test.each([
    ["queued and unclaimed", { state: "queued" as const, claims: [] }],
    ["claimed and running", { state: "queued" as const, claims: [{ id: "c", jobId: PRIOR_JOB, worker: "finn@anima", state: "active" as const, leaseExpiresAt: clock + 60_000, evidenceRef: null }] }],
    ["reported", { state: "reported" as const, claims: [{ id: "c", jobId: PRIOR_JOB, worker: "finn@anima", state: "reported" as const, leaseExpiresAt: clock + 60_000, evidenceRef: "e" }] }],
    // A release hands the same job back to Mesh, which re-offers it: that is a path forward, not a dead job.
    ["released", { state: "queued" as const, claims: [{ id: "c", jobId: PRIOR_JOB, worker: "finn@anima", state: "released" as const, leaseExpiresAt: clock - 1, evidenceRef: null }] }],
  ])("queues nothing while the revise job is %s", async (_case, over) => {
    checkpointedWork();
    const { mesh, reconciler } = make();
    seedPriorJob(mesh, over as Partial<MeshJobDetails>);

    await reconciler.tick();

    expect(store.listEvents(workId).filter((event) => event.kind === "revise-dispatched")).toHaveLength(1);
    expect(store.getWork(workId)!.state).toBe("checkpointed");
  });

  test("blocks the work with a reason naming the head and the job when the replacement fails too", async () => {
    checkpointedWork();
    const { mesh, reconciler } = make();
    seedPriorJob(mesh);
    await reconciler.tick();

    const replacement = (store.listEvents(workId).filter((event) => event.kind === "revise-dispatched").at(-1)!
      .detail as { jobId: string }).jobId;
    const job = mesh.jobs.get(replacement)!;
    mesh.jobs.set(replacement, {
      ...job, state: "expired",
      claims: [{ id: "c2", jobId: replacement, worker: "finn@anima", state: "failed", leaseExpiresAt: clock - 1, evidenceRef: null }],
    });

    await reconciler.tick();

    const work = store.getWork(workId)!;
    expect(work.state).toBe("blocked");
    expect(work.blockedReason).toContain(HEAD);
    expect(work.blockedReason).toContain(replacement);
    expect(store.listEvents(workId).filter((event) => event.kind === "revise-dispatched")).toHaveLength(2);
  });

  test("an unreadable job state leaves the work unchanged", async () => {
    checkpointedWork();
    const { mesh, reconciler } = make();
    seedPriorJob(mesh);
    mesh.failGetJob = true;

    await reconciler.tick();

    expect(store.getWork(workId)!.state).toBe("checkpointed");
    expect(store.listEvents(workId).filter((event) => event.kind === "revise-dispatched")).toHaveLength(1);
    expect(mesh.jobsOfType("revise")).toHaveLength(0);
  });

  test("without a standing change request nothing is queued", async () => {
    checkpointedWork();
    const github = new FakeGitHub();
    github.reviewList = [changeRequest({ state: "APPROVED" })];
    const { mesh, reconciler } = make(github);
    seedPriorJob(mesh);

    await reconciler.tick();

    expect(store.listEvents(workId).filter((event) => event.kind === "revise-dispatched")).toHaveLength(1);
    expect(mesh.jobsOfType("revise")).toHaveLength(0);
  });

  test("nothing is queued while a session of the work is running", async () => {
    checkpointedWork();
    const { mesh, reconciler } = make();
    seedPriorJob(mesh);
    const reserved = store.reserveSession(workId, { jobId: "live-job", claimId: "live-claim" }, undefined, 0, "revise");
    expect(reserved.ok).toBe(true);

    await reconciler.tick();

    expect(mesh.jobsOfType("revise")).toHaveLength(0);
  });

  test("nothing is queued without a trusted stopped checkpoint to run from", async () => {
    checkpointedWork();
    const { mesh, reconciler } = make();
    seedPriorJob(mesh);
    // A tree that no longer equals the checkpoint leaves the work for a person instead of queueing a job.
    const branch = store.getWork(workId)!.branch;
    const moved = new Reconciler({
      store, github: new FakeGitHub(), mesh, config, now: () => clock,
      read: emptyTree("b".repeat(40), branch), log: () => {},
    });

    await moved.tick();

    expect(mesh.jobsOfType("revise")).toHaveLength(0);
    expect(store.getWork(workId)!.state).toBe("checkpointed");
  });

  test("blocks the work when its retained caps leave no revise round", async () => {
    checkpointedWork();
    const { mesh, reconciler } = make();
    seedPriorJob(mesh);
    const work = store.getWork(workId)!;
    for (let round = 0; round < work.caps.maxStalledRounds; round++) {
      store.appendEvent(workId, "revise-round-stalled", { no: round + 1, head: HEAD });
    }

    await reconciler.tick();

    const blocked = store.getWork(workId)!;
    expect(blocked.state).toBe("blocked");
    expect(blocked.blockedReason).toContain(HEAD);
    expect(blocked.blockedReason).toContain(PRIOR_JOB);
    expect(mesh.jobsOfType("revise")).toHaveLength(0);
  });

  // rfcclub/anima#762 review: a read the dispatch cannot trust must leave the row retryable. Completing it would
  // spend the one replacement this head gets and leave the work waiting for a job nobody queued.
  test("a transient Mesh read failure during the replacement dispatch is retried, not spent", async () => {
    checkpointedWork();
    const { mesh, reconciler } = make();
    seedPriorJob(mesh);
    // Read 1 is the reconcile's own check; read 2 is the dispatch, which therefore fails once.
    mesh.failGetJobWhen = (_jobId, read) => read === 2;

    await reconciler.tick();

    expect(mesh.jobsOfType("revise")).toHaveLength(0);
    expect(store.getWork(workId)!.state).toBe("checkpointed");
    const replacementRow = store.listOutbox(workId).find((entry) => entry.key.startsWith("revise-replace:"));
    expect(replacementRow?.status).toBe("pending");

    // The read recovers: the same row spends its one attempt on the replacement.
    mesh.failGetJobWhen = null;
    clock += config.retryBackoffMs;
    await reconciler.tick();

    expect(mesh.jobsOfType("revise")).toHaveLength(1);
    const dispatched = store.listEvents(workId).filter((event) => event.kind === "revise-dispatched");
    expect(dispatched).toHaveLength(2);
    expect((dispatched.at(-1)!.detail as { failedJobId: string }).failedJobId).toBe(PRIOR_JOB);
  });

  test("a replacement row that ended without dispatching a job is re-queued instead of stranding the work", async () => {
    checkpointedWork();
    const { mesh, reconciler } = make();
    seedPriorJob(mesh);
    // The row an earlier lane version completed on a silent early return: done, with no `revise-dispatched` for it.
    const key = `revise-replace:${workId}@${HEAD}:${PRIOR_JOB}`;
    store.enqueueOutbox({
      key, workId, purpose: "revise",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD, failedJobId: PRIOR_JOB, replacement: true },
    });
    store.completeOutbox(key);

    await reconciler.tick();

    // The one replacement this head gets is spent by a job, not by a row: the row runs again in the same tick.
    expect(mesh.jobsOfType("revise")).toHaveLength(1);
    const dispatched = store.listEvents(workId).filter((event) => event.kind === "revise-dispatched");
    expect(dispatched).toHaveLength(2);
    expect((dispatched.at(-1)!.detail as { outboxKey: string }).outboxKey).toBe(key);
    expect(store.getWork(workId)!.state).toBe("checkpointed");
  });

  test("a row that ends without a dispatch twice blocks the work instead of retrying for ever", async () => {
    checkpointedWork();
    const { mesh, reconciler } = make();
    seedPriorJob(mesh);
    const key = `revise-replace:${workId}@${HEAD}:${PRIOR_JOB}`;
    store.enqueueOutbox({
      key, workId, purpose: "revise",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD, failedJobId: PRIOR_JOB, replacement: true },
    });
    // One re-queue is already spent: the row completed without a dispatch once and the re-queued run ended the same
    // way. Nothing re-queues it a second time.
    store.completeOutbox(key);
    expect(store.reopenOutbox(key)).toBe(true);
    store.completeOutbox(key);

    await reconciler.tick();

    const work = store.getWork(workId)!;
    expect(work.state).toBe("blocked");
    expect(work.blockedReason).toContain(HEAD);
    expect(work.blockedReason).toContain(PRIOR_JOB);
    expect(mesh.jobsOfType("revise")).toHaveLength(0);
  });

  test("nothing is queued or blocked while an operator recovery waits for its retry", async () => {
    checkpointedWork();
    const { mesh, reconciler } = make();
    seedPriorJob(mesh);
    store.appendEvent(workId, "operator-recovery", { previousReason: "revision job dead", base: HEAD });

    await reconciler.tick();

    // `work retry-revise` is the operator's path from here; the reconciler neither replaces nor re-blocks the work.
    expect(mesh.jobsOfType("revise")).toHaveLength(0);
    expect(store.getWork(workId)!.state).toBe("checkpointed");
  });
});

// rfcclub/anima#1407: a checkpointed work with a recorded pull request follows the same fenced settle and head
// record paths as an in-review work when GitHub shows the pull request ended or moved.
describe("a checkpointed work whose pull request ended or moved", () => {
  const NEW_HEAD = "c".repeat(40);
  const approval = () => changeRequest({ state: "APPROVED", authorLogin: "cleo-gotako[bot]" });

  test("a merge with a qualifying approval accepts the work", async () => {
    checkpointedWork();
    const github = new FakeGitHub();
    github.current = pullRequest({ state: "closed", merged: true });
    github.reviewList = [approval()];
    const { reconciler } = make(github);

    await reconciler.tick();

    expect(store.getWork(workId)!.state).toBe("accepted");
  });

  test("a merge without a qualifying approval is flagged, not accepted", async () => {
    checkpointedWork();
    const github = new FakeGitHub();
    github.current = pullRequest({ state: "closed", merged: true });
    github.reviewList = [];
    const { reconciler } = make(github);

    await reconciler.tick();

    const work = store.getWork(workId)!;
    expect(work.state).toBe("blocked");
    expect(work.blockedReason).toContain("reconciliation");
  });

  test("a pull request closed without merge blocks the work and records a closed outcome", async () => {
    checkpointedWork();
    const github = new FakeGitHub();
    github.current = pullRequest({ state: "closed", merged: false });
    const { reconciler } = make(github);

    await reconciler.tick();
    await reconciler.tick();

    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(store.getOutcomeTelemetry(workId)?.state).toBe("closed");
  });

  test("a moved head is recorded and queues one review for it, even over repeated ticks", async () => {
    checkpointedWork();
    const github = new FakeGitHub();
    github.current = pullRequest({ headSha: NEW_HEAD });
    const { reconciler } = make(github);

    await reconciler.tick();
    await reconciler.tick();

    const work = store.getWork(workId)!;
    expect(work.state).toBe("in-review");
    expect(work.prHead).toBe(NEW_HEAD);
    const reviews = store.listOutbox(workId).filter((entry) => entry.purpose === "review");
    expect(reviews).toHaveLength(1);
    expect((reviews[0]!.payload as { head: string }).head).toBe(NEW_HEAD);
  });

  test("a work that changed during the GitHub read keeps its own state", async () => {
    checkpointedWork();
    const github = new FakeGitHub();
    github.current = pullRequest({ headSha: NEW_HEAD });
    const { reconciler } = make(github);
    github.pullRequest = async () => {
      store.appendEvent(workId, "operator-note", {});
      return github.current;
    };

    await reconciler.tick();

    const work = store.getWork(workId)!;
    expect(work.state).toBe("checkpointed");
    expect(work.prHead).toBe(HEAD);
    expect(store.listOutbox(workId).filter((entry) => entry.purpose === "review")).toHaveLength(0);
  });

  test("a work with a running session is left alone", async () => {
    checkpointedWork();
    const github = new FakeGitHub();
    github.current = pullRequest({ state: "closed", merged: true });
    const { reconciler } = make(github);
    expect(store.reserveSession(workId, { jobId: "live-job", claimId: "live-claim" }, undefined, 0, "revise").ok).toBe(true);

    await reconciler.tick();

    expect(store.getWork(workId)!.state).not.toBe("accepted");
  });
});

// rfcclub/anima#815: a checkpointed work that resumes (a replacement revise row waiting for dispatch) revalidates
// the pull request state and head before dispatching review or revision work. A still-open current head is the
// positive control: the same resume dispatches the replacement revise job.
describe("checkpoint resume revalidates the pull request before dispatching (rfcclub/anima#815)", () => {
  test("a replacement revise row is not dispatched when the pull request merged since it was queued", async () => {
    checkpointedWork();
    const github = new FakeGitHub();
    const mesh = new FakeMesh();
    const { reconciler } = make(github, mesh);
    seedPriorJob(mesh);
    // Queue the replacement row as the lane does, then make the pull request terminal before it is dispatched.
    store.enqueueOutbox({
      key: `revise-replace:${workId}@${HEAD}:${PRIOR_JOB}`, workId, purpose: "revise",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD, failedJobId: PRIOR_JOB, replacement: true },
    });
    github.current = pullRequest({ state: "closed", merged: true });

    await reconciler.tick();

    expect(mesh.jobsOfType("revise")).toHaveLength(0);
    // A merged pull request without a qualifying approval is flagged for reconciliation (blocked), never dispatched.
    expect(store.getWork(workId)!.state).toBe("blocked");
  });

  test("a replacement revise row is not dispatched when the pull request closed without merge since it was queued", async () => {
    checkpointedWork();
    const github = new FakeGitHub();
    const mesh = new FakeMesh();
    const { reconciler } = make(github, mesh);
    seedPriorJob(mesh);
    store.enqueueOutbox({
      key: `revise-replace:${workId}@${HEAD}:${PRIOR_JOB}`, workId, purpose: "revise",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD, failedJobId: PRIOR_JOB, replacement: true },
    });
    github.current = pullRequest({ state: "closed", merged: false });

    await reconciler.tick();

    expect(mesh.jobsOfType("revise")).toHaveLength(0);
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(store.getOutcomeTelemetry(workId)!.state).toBe("closed");
  });

  // Positive control: with the pull request still open on the recorded head, the same resume dispatches the
  // replacement revise job exactly once.
  test("a replacement revise row for a still-open current head is dispatched", async () => {
    checkpointedWork();
    const github = new FakeGitHub();
    const mesh = new FakeMesh();
    const { reconciler } = make(github, mesh);
    seedPriorJob(mesh);
    store.enqueueOutbox({
      key: `revise-replace:${workId}@${HEAD}:${PRIOR_JOB}`, workId, purpose: "revise",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD, failedJobId: PRIOR_JOB, replacement: true },
    });

    await reconciler.tick();

    expect(mesh.jobsOfType("revise")).toHaveLength(1);
    expect(store.getWork(workId)!.state).toBe("checkpointed");
    expect(store.listEvents(workId).filter((event) => event.kind === "revise-dispatched")).toHaveLength(2);
  });

  // Negative control: a moved head is not the head the row names; the row is not dispatched for it.
  test("negative control: a moved head is not dispatched by the queued replacement row", async () => {
    checkpointedWork();
    const github = new FakeGitHub();
    const mesh = new FakeMesh();
    const { reconciler } = make(github, mesh);
    seedPriorJob(mesh);
    store.enqueueOutbox({
      key: `revise-replace:${workId}@${HEAD}:${PRIOR_JOB}`, workId, purpose: "revise",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD, failedJobId: PRIOR_JOB, replacement: true },
    });
    github.current = pullRequest({ headSha: "c".repeat(40) });

    await reconciler.tick();

    expect(mesh.jobsOfType("revise")).toHaveLength(0);
    expect(store.getWork(workId)!.prHead).toBe("c".repeat(40));
  });
});
