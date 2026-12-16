/**
 * rfcclub/anima#646: after an author pushes a revision, the review loop follows the new head by itself.
 *
 * Observed: reviewers asked for changes, the author pushed a new head, the queued review and revise jobs still
 * named the old head, the author refused the stale revise job, and nothing was ever queued for the head that was
 * actually there. The work was blocked with `revision job cannot run; recovery required`, a block a commit cannot
 * lift as the reconciler stood, so every later tick returned before the moved head was even recorded.
 *
 * These tests pin the loop the owner asked for: a moved head is recorded, exactly one review job is queued for it,
 * the queued operations that named an older head are closed, and the review of the new head starts a revise for it.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadWorkConfig } from "../../src/work/config";
import type { MeshJobDetails } from "../../src/mesh-jobs/client";
import { Reconciler, type MeshEnqueuer, type ReconcilerConfig } from "../../src/work/reconciler";
import { WorkStore } from "../../src/work/store";
import type { CheckInfo, PullRequestInfo, ReviewInfo, WorkGitHub } from "../../src/work/evidence";

const HEAD1 = "a".repeat(40);
const HEAD2 = "b".repeat(40);
const url = "https://github.com/rfcclub/anima/pull/12";

let store: WorkStore;
let clock: number;
let workId: string;

const config: ReconcilerConfig = {
  base: "master",
  authorActorByAgent: { finn: "finn-gotako[bot]" },
  authorMeshIds: ["finn@anima"],
  reviewers: [
    { agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" },
    { agent: "pia", meshId: "pia@anima", login: "pia-gotako[bot]" },
  ],
  retryBackoffMs: 60_000,
};

beforeEach(() => {
  store = WorkStore.open(":memory:", { rootBase: "/w" });
  clock = 1_000_000;
  workId = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({}) }).work.workId;
  store.setState(workId, "running");
});
afterEach(() => store.close());

function pr(over: Partial<PullRequestInfo> = {}): PullRequestInfo {
  return {
    repo: "rfcclub/anima", number: 12, url, state: "open", merged: false,
    headSha: HEAD1, headRef: `work/7-${workId}`, baseRef: "master", body: "Closes #7", authorLogin: "finn-gotako[bot]",
    mergeable: true, ...over,
  };
}
function review(over: Partial<ReviewInfo> = {}): ReviewInfo {
  return {
    id: 1, state: "CHANGES_REQUESTED", commitId: HEAD1, authorLogin: "cleo-gotako[bot]", authorType: "Bot",
    url: `${url}#pullrequestreview-1`, submittedAt: "2026-10-22T13:00:00Z", ...over,
  };
}

class FakeGitHub implements WorkGitHub {
  current: PullRequestInfo = pr();
  reviewList: ReviewInfo[] = [];
  checksList: CheckInfo[] = [];
  async findPullRequest() { return this.current; }
  async pullRequest() { return this.current; }
  async reviews() { return this.reviewList; }
  async checks() { return this.checksList; }
  async unresolvedThreads() { return 0; }
}

class FakeMesh implements MeshEnqueuer {
  byKey = new Map<string, { id: string; input: Record<string, any> }>();
  /** Job details Mesh would answer for a dispatched job, for the settlement proofs. */
  details = new Map<string, MeshJobDetails>();
  async enqueue(input: Record<string, any>) {
    let job = this.byKey.get(input.idempotencyKey);
    if (!job) { job = { id: `job-${this.byKey.size + 1}`, input }; this.byKey.set(input.idempotencyKey, job); }
    return { id: job.id };
  }
  async confirm() {}
  async getJob(jobId: string) {
    const job = this.details.get(jobId);
    if (!job) throw new Error(`job not found: ${jobId}`);
    return job;
  }
  jobs(type: string) { return [...this.byKey.values()].filter((job) => job.input.type === type); }
}

function make() {
  const github = new FakeGitHub();
  const mesh = new FakeMesh();
  const build = () => new Reconciler({ store, github, mesh, config, now: () => clock });
  return { github, mesh, reconciler: build(), restart: build };
}

/**
 * The record left after the incident: the work is blocked because the revise job queued for the old head could not
 * run, its pull request head is still the old one, and both queued operations still name that old head.
 */
function stuckAfterARevision(head = HEAD1): void {
  store.recordPullRequest(workId, { number: 12, head, url });
  store.enqueueOutbox({
    key: `review:${workId}:12@${head}`, workId, purpose: "review",
    payload: { repo: "rfcclub/anima", number: 12, head },
  });
  store.completeOutbox(`review:${workId}:12@${head}`);
  store.enqueueOutbox({
    key: `revise:${workId}@${head}`, workId, purpose: "revise",
    payload: { repo: "rfcclub/anima", number: 12, head },
  });
  store.completeOutbox(`revise:${workId}@${head}`);
  store.setState(workId, "blocked", "revision job cannot run; recovery required");
}

describe("a moved pull request head is reviewed without a person", () => {
  test("the missing review job for the new head is queued exactly once", async () => {
    stuckAfterARevision();
    const { github, mesh, reconciler } = make();
    github.current = pr({ headSha: HEAD2 });
    github.reviewList = [review()]; // the old review is now stale history

    await reconciler.tick();

    const work = store.getWork(workId)!;
    expect([work.state, work.prHead]).toEqual(["in-review", HEAD2]);
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD2]);
    // A second and third pass of the same observation never queue a second job for one head.
    await reconciler.tick();
    await reconciler.tick();
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD2]);
  });

  test("the queued operations for older heads are closed", async () => {
    stuckAfterARevision();
    // A review still waiting to be enqueued for the old head, as a lost response can leave it.
    store.enqueueOutbox({
      key: `review:${workId}:12@${HEAD1}:retry`, workId, purpose: "review",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD1 },
    });
    const { github, reconciler } = make();
    github.current = pr({ headSha: HEAD2 });
    github.reviewList = [review()];

    await reconciler.tick();

    const stale = store.listOutbox(workId).filter((entry) =>
      (entry.payload as { head?: string }).head === HEAD1 && entry.purpose !== "review");
    expect(stale.every((entry) => entry.status !== "pending")).toBe(true);
    const retired = store.listEvents(workId).filter((event) => event.kind === "head-jobs-retired");
    expect(retired.length).toBe(1);
    expect(store.listOutbox(workId).filter((entry) => entry.status === "pending" && entry.purpose === "review")
      .map((entry) => (entry.payload as { head?: string }).head)).not.toContain(HEAD1);
  });

  test("a review of the current head still queues exactly one revise job for that head", async () => {
    stuckAfterARevision();
    const { github, mesh, reconciler } = make();
    github.current = pr({ headSha: HEAD2 });
    github.reviewList = [review({ commitId: HEAD2 })];

    await reconciler.tick();
    await reconciler.tick();

    expect(mesh.jobs("revise").map((job) => job.input.target.headSha)).toEqual([HEAD2]);
  });

  test("a block a commit cannot answer keeps the work blocked and queues nothing", async () => {
    stuckAfterARevision();
    store.setState(workId, "blocked", "approval changed");
    const { github, mesh, reconciler } = make();
    github.current = pr({ headSha: HEAD2 });

    await reconciler.tick();

    expect(store.getWork(workId)).toMatchObject({ state: "blocked", blockedReason: "approval changed", prHead: HEAD1 });
    expect(mesh.jobs("review")).toEqual([]);
    expect(store.listEvents(workId).some((event) => event.kind === "head-jobs-retired")).toBe(false);
  });

  test("a head that returns after being superseded is reviewed again exactly once", async () => {
    // The review job for the first head was never sent: its row is still pending when the head moves on.
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url });
    store.enqueueOutbox({
      key: `review:${workId}:12@${HEAD1}`, workId, purpose: "review",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD1 },
    });
    store.setState(workId, "in-review");
    const { github, mesh, reconciler } = make();
    github.current = pr({ headSha: HEAD2 });
    github.reviewList = [review()];
    await reconciler.tick();
    expect(store.listOutbox(workId).find((entry) => entry.key === `review:${workId}:12@${HEAD1}`)?.status)
      .toBe("superseded");

    // The author amends back onto the first head: it is due again, and only one row and one job may name it.
    github.current = pr({ headSha: HEAD1 });
    github.reviewList = [];
    await reconciler.tick();
    await reconciler.tick();

    const restored = store.listOutbox(workId).filter((entry) =>
      entry.purpose === "review" && (entry.payload as { head?: string }).head === HEAD1);
    expect(restored.map((entry) => [entry.key, entry.status]))
      .toEqual([[`review:${workId}:12@${HEAD1}`, "done"]]);
    expect(mesh.jobs("review").filter((job) => job.input.target.headSha === HEAD1)).toHaveLength(1);
    expect(store.getWork(workId)).toMatchObject({ state: "in-review", prHead: HEAD1 });
  });

  test("a retired operation does not keep a later revision from settling", async () => {
    // An older head's revision was retired unsent when the head moved on; the current head's revision was dispatched
    // and is conclusively dead. The retired row has no job to prove and must not hold the author's priority forever.
    store.recordPullRequest(workId, { number: 12, head: HEAD2, url });
    store.enqueueOutbox({
      key: `revise:${workId}@${HEAD1}`, workId, purpose: "revise",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD1 },
    });
    store.supersedeOutbox(`revise:${workId}@${HEAD1}`);
    store.enqueueOutbox({
      key: `revise:${workId}@${HEAD2}`, workId, purpose: "revise",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD2 },
    });
    store.completeOutbox(`revise:${workId}@${HEAD2}`);
    store.appendEvent(workId, "revise-dispatched", { jobId: "job-dead", head: HEAD2, number: 12 });
    store.setState(workId, "revising");

    const { github, mesh, reconciler } = make();
    github.current = pr({ headSha: HEAD2 });
    github.reviewList = [review({ commitId: HEAD2 })];
    mesh.details.set("job-dead", {
      id: "job-dead", enqueuer: "queue@anima", type: "revise", state: "expired", slots: 1,
      target: { repo: "rfcclub/anima", kind: "pr", number: 12, headSha: HEAD2 },
      eligible: ["finn@anima"], excluded: [], workRef: `${workId}.d1d1d1d1d1d1`,
      createdAt: clock - 60_000, expiresAt: clock - 1,
      claims: [{ id: "c1", jobId: "job-dead", worker: "finn@anima", state: "failed", leaseExpiresAt: clock - 1, evidenceRef: null }],
    });

    await reconciler.tick();

    expect(store.getWork(workId)).toMatchObject({
      state: "blocked", blockedReason: "revision job cannot run; recovery required",
    });
  });

  test("a head that cannot be read enqueues nothing and records the reason", async () => {
    stuckAfterARevision();
    const { github, mesh, reconciler } = make();
    github.pullRequest = async () => { throw new Error("github is unreachable"); };
    const logged: Array<{ level: string; message: string }> = [];
    const watched = new Reconciler({
      store, github, mesh, config, now: () => clock,
      log: (level, message) => logged.push({ level, message }),
    });

    await watched.tick();

    expect(mesh.byKey.size).toBe(0);
    expect(store.getWork(workId)).toMatchObject({ state: "blocked", prHead: HEAD1 });
    expect(logged.some((entry) => entry.level === "error" && entry.message === "work observation failed")).toBe(true);
    void reconciler;
  });
});
