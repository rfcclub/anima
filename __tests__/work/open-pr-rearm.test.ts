/**
 * A work that is blocked with a recorded pull request is not finished (issue #712): the reconciler accepts it when
 * the pull request is merged, and re-arms one revise round when a review asked for changes on the current head and
 * the block was a session or time limit.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWorkConfig } from "../../src/work/config";
import { Reconciler, type MeshEnqueuer, type ReconcilerConfig } from "../../src/work/reconciler";
import { intentRevision, ownerGrantLabelMarker } from "../../src/mesh-jobs/intent-quorum";
import { WorkStore } from "../../src/work/store";
import type { CheckInfo, PullRequestInfo, ReviewInfo, WorkGitHub } from "../../src/work/evidence";
import type { TreeRead } from "../../src/work/stops";
import type { MeshJobDetails } from "../../src/mesh-jobs/client";

const HEAD1 = "a".repeat(40);
const HEAD2 = "b".repeat(40);
const HEAD3 = "c".repeat(40);
const url = "https://github.com/rfcclub/anima/pull/12";

let store: WorkStore;
let clock: number;
let workId: string;
let rootBase: string;

/**
 * Read-only Git of an empty, clean work tree whose HEAD is the checkpoint: the checkpoint check compares HEAD, the
 * index, the branch and the recorded pull request; with no tracked file there is nothing else to compare.
 */
function treeRead(head: string, branch: string): TreeRead {
  return (_tree, args) => {
    if (args[0] === "rev-parse") return `${head}\n`;
    if (args[0] === "symbolic-ref") return `refs/heads/${branch}\n`;
    return "";
  };
}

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
  rootBase = mkdtempSync(join(tmpdir(), "rearm-712-"));
  store = WorkStore.open(":memory:", { rootBase });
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
    url: `${url}#pullrequestreview-1`, submittedAt: "2026-11-30T13:00:00Z", ...over,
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
  details = new Map<string, MeshJobDetails>();
  enqueuer: string | undefined = "queue@anima";
  async enqueue(input: Record<string, any>) {
    let job = this.byKey.get(input.idempotencyKey);
    if (!job) { job = { id: `job-${this.byKey.size + 1}`, input }; this.byKey.set(input.idempotencyKey, job); }
    return { id: job.id };
  }
  async confirm() {}
  async getJob(id: string): Promise<MeshJobDetails> {
    const job = this.details.get(id);
    if (!job) throw new Error("job is unavailable");
    return job;
  }
  retrySession() {
    return { enqueuer: this.enqueuer, getJob: this.getJob.bind(this), enqueue: this.enqueue.bind(this) };
  }
  jobs(type: string) { return [...this.byKey.values()].filter((job) => job.input.type === type); }
}

function seedPrior(mesh: FakeMesh, changes: Partial<MeshJobDetails> = {}): MeshJobDetails {
  const oldKey = `revise:work:${workId}@${HEAD1}`;
  const prior: MeshJobDetails = {
    id: "terminal-job", enqueuer: "queue@anima", type: "revise", state: "expired",
    target: { repo: "rfcclub/anima", kind: "pr", number: 12, headSha: HEAD1 },
    slots: 1, eligible: ["finn@anima"], excluded: [], workRef: `${workId}.d1d1d1d1d1d1`,
    createdAt: clock - 1000, expiresAt: clock - 1,
    claims: [{ id: "old-claim", jobId: "terminal-job", worker: "finn@anima", state: "failed", leaseExpiresAt: clock - 1, evidenceRef: null }],
    ...changes,
  };
  mesh.byKey.set(oldKey, { id: prior.id, input: { type: "revise", idempotencyKey: oldKey } });
  mesh.details.set(prior.id, prior);
  store.enqueueOutbox({ key: `revise:${workId}@${HEAD1}`, workId, purpose: "revise", payload: { head: HEAD1 } });
  store.completeOutbox(`revise:${workId}@${HEAD1}`);
  store.appendEvent(workId, "revise-dispatched", { jobId: prior.id, head: HEAD1, number: 12 });
  return prior;
}

function make(read?: TreeRead, orderLaneRevises = false) {
  const github = new FakeGitHub();
  const mesh = new FakeMesh();
  const work = store.getWork(workId)!;
  return {
    github, mesh,
    reconciler: new Reconciler({
      store, github, mesh, config, now: () => clock, read: read ?? treeRead(HEAD1, work.branch), orderLaneRevises,
    }),
  };
}

/**
 * The record an older deployment left when a per-work allowance ran out: the session that pushed the pull request
 * ended normally, and the block was written when the next session was refused. No limit stop exists.
 */
function legacyAllowanceBlock(stop: "trusted" | "untrusted" = "trusted", head = HEAD1): void {
  const work = store.getWork(workId)!;
  mkdirSync(work.root, { recursive: true, mode: 0o700 });
  store.setState(workId, "checkpointed");
  const reserved = store.reserveSession(workId, { jobId: "job-legacy", claimId: "claim-legacy" });
  if (!reserved.ok) throw new Error(`reserve refused: ${reserved.reason}`);
  store.setStartJob(workId, "job-legacy");
  store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 1_000, stopCause: "done" });
  store.recordStop({
    sessionId: reserved.session.sessionId, workId, adapter: "loop", stopCause: "done", cessation: "proven",
    cessationCheck: null, head, status: "", evidence: "unavailable", trusted: stop === "trusted", interrupted: false,
  });
  store.recordPullRequest(workId, { number: 12, head, url });
  store.setState(workId, "blocked", "sessions exhausted (3 of 3 used)");
}

/**
 * A work whose last session stopped at a limit with a trusted, proven record, its pull request recorded on `head`,
 * and the block the store writes for that limit. The tree is clean and its HEAD is `head`.
 */
function blockedWork(
  reason = "sessions exhausted (2 of 2 used)", head = HEAD1,
  stop: "trusted" | "untrusted" | "missing" = "trusted",
  knownStart = true,
): void {
  const work = store.getWork(workId)!;
  mkdirSync(work.root, { recursive: true, mode: 0o700 });
  store.setState(workId, "checkpointed");
  const reserved = store.reserveSession(workId, { jobId: "job-limit", claimId: "claim-limit" });
  if (!reserved.ok) throw new Error(`reserve refused: ${reserved.reason}`);
  if (knownStart) store.setStartJob(workId, "job-limit");
  store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 1_000, stopCause: "max_reached" });
  if (stop !== "missing") {
    store.recordStop({
      sessionId: reserved.session.sessionId, workId, adapter: "loop", stopCause: "max_reached", cessation: "proven",
      cessationCheck: null, head, status: "", evidence: "unavailable", trusted: stop === "trusted", interrupted: false,
    });
  }
  store.recordPullRequest(workId, { number: 12, head, url });
  store.setState(workId, "blocked", reason);
}

describe("a blocked work with a recorded pull request", () => {
  test.each(["in-review", "revising"] as const)("a moved head resets stalled rounds from %s", async (state) => {
    blockedWork();
    store.setState(workId, state);
    for (let i = 0; i < 3; i++) store.appendEvent(workId, "revise-round-stalled", { no: i, head: HEAD1 });
    const { github, reconciler } = make();
    github.current = pr({ headSha: HEAD2 });

    await reconciler.tick();
    expect(store.getWork(workId)).toMatchObject({ state: "in-review", prHead: HEAD2 });
    store.setState(workId, "revising");
    const next = store.reserveSession(workId, { jobId: "next-job", claimId: "next-claim" }, undefined, 0, "revise");
    expect(next.ok).toBe(true);
  });

  test.each([
    ["eligible identity", "finn@anima", "FINN@ANIMA"],
    ["claim identity", "FINN@ANIMA", "finn@anima"],
  ])("releases an unrunnable revision when %s differs only in case", async (_case, eligible, worker) => {
    blockedWork();
    const { github, mesh } = make();
    const key = `revise:${workId}@${HEAD1}`;
    store.enqueueOutbox({ key, workId, purpose: "revise", payload: { repo: pr().repo, number: 12, head: HEAD1 } });
    store.completeOutbox(key);
    store.appendEvent(workId, "revise-dispatched", { jobId: "terminal-job", head: HEAD1, number: 12 });
    store.setState(workId, "revising");
    mesh.details.set("terminal-job", {
      id: "terminal-job", enqueuer: "queue@anima", type: "revise", state: "expired",
      target: { repo: pr().repo, kind: "pr", number: 12, headSha: HEAD1 },
      slots: 1, eligible: [eligible], excluded: [], workRef: `${workId}.d1d1d1d1d1d1`,
      createdAt: clock - 1000, expiresAt: clock - 1,
      claims: [{ id: "old-claim", jobId: "terminal-job", worker, state: "failed", leaseExpiresAt: clock - 1, evidenceRef: null }],
    });
    const reconciler = new Reconciler({
      store, github, mesh, config: { ...config, authorMeshIdByAgent: { finn: "FINN@ANIMA" } }, now: () => clock,
    });

    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("in-review");
  });

  test("an active claim still prevents revision settlement with equivalent author casing", async () => {
    blockedWork();
    const { github, mesh } = make();
    const key = `revise:${workId}@${HEAD1}`;
    store.enqueueOutbox({ key, workId, purpose: "revise", payload: { repo: pr().repo, number: 12, head: HEAD1 } });
    store.completeOutbox(key);
    store.appendEvent(workId, "revise-dispatched", { jobId: "live-job", head: HEAD1, number: 12 });
    store.setState(workId, "revising");
    mesh.details.set("live-job", {
      id: "live-job", enqueuer: "queue@anima", type: "revise", state: "queued",
      target: { repo: pr().repo, kind: "pr", number: 12, headSha: HEAD1 },
      slots: 1, eligible: ["finn@anima"], excluded: [], workRef: `${workId}.d1d1d1d1d1d1`,
      createdAt: clock - 1000, expiresAt: clock + 60_000,
      claims: [{ id: "claim", jobId: "live-job", worker: "finn@anima", state: "active", leaseExpiresAt: clock + 1000, evidenceRef: null }],
    });
    const reconciler = new Reconciler({
      store, github, mesh, config: { ...config, authorMeshIdByAgent: { finn: "FINN@ANIMA" } }, now: () => clock,
    });

    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("revising");
  });

  test("keeps an approval-changed block when a moved head is observed", async () => {
    blockedWork("approval changed");
    const { github, mesh, reconciler } = make();
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    expect(store.getWork(workId)).toMatchObject({ state: "blocked", blockedReason: "approval changed", prHead: HEAD1 });
    expect(mesh.jobs("revise")).toEqual([]);
  });

  test("preserves a newer approval-changed block during moved-head lookup", async () => {
    blockedWork();
    const { github, mesh, reconciler } = make();
    let first = true;
    github.pullRequest = async () => {
      if (first) { first = false; store.setState(workId, "blocked", "approval changed"); }
      return pr({ headSha: HEAD2 });
    };
    await reconciler.tick();
    expect(store.getWork(workId)).toMatchObject({ state: "blocked", blockedReason: "approval changed", prHead: HEAD1 });
    expect(mesh.jobs("revise")).toEqual([]);
    expect(mesh.jobs("review")).toEqual([]);
  });

  test("does not apply a moved head after an intervening state cycle", async () => {
    blockedWork();
    const before = store.getWork(workId)!;
    const { github, mesh, reconciler } = make();
    github.pullRequest = async () => {
      store.setState(workId, "in-review");
      store.setState(workId, "blocked", before.blockedReason!);
      return pr({ headSha: HEAD2 });
    };
    await reconciler.tick();
    expect(store.getWork(workId)).toMatchObject({ state: before.state, blockedReason: before.blockedReason, prHead: HEAD1 });
    expect(mesh.jobs("review")).toEqual([]);
  });

  test("does not settle a merged pull request using an older limit block", async () => {
    blockedWork();
    const { github, mesh, reconciler } = make();
    github.current = pr({ merged: true, state: "closed" });
    github.reviews = async () => {
      store.setState(workId, "blocked", "approval changed");
      return [];
    };
    await reconciler.tick();
    expect(store.getWork(workId)).toMatchObject({ state: "blocked", blockedReason: "approval changed", prHead: HEAD1 });
    expect(store.listEvents(workId).some((event) => event.kind === "accepted")).toBe(false);
    expect(mesh.jobs("confirm")).toEqual([]);
    expect(store.listOutbox(workId).filter((entry) => entry.purpose === "confirm")).toEqual([]);
  });

  test("rolls back a moved head if its review cannot be queued", async () => {
    blockedWork();
    const before = store.getWork(workId)!;
    const { github, reconciler } = make();
    github.current = pr({ headSha: HEAD2 });
    const enqueue = store.enqueueOutbox.bind(store);
    store.enqueueOutbox = (entry) => {
      if (entry.purpose === "review") throw new Error("review outbox unavailable");
      return enqueue(entry);
    };
    await reconciler.tick();
    expect(store.getWork(workId)).toMatchObject({ state: before.state, blockedReason: before.blockedReason, prHead: HEAD1 });
    expect(store.listEvents(workId).filter((event) => event.kind === "pull-request")).toHaveLength(1);
    expect(store.listOutbox(workId).filter((entry) => entry.purpose === "review")).toEqual([]);
  });

  test("rolls back acceptance if its confirmation cannot be queued", async () => {
    blockedWork();
    const before = store.getWork(workId)!;
    const { github, reconciler } = make();
    github.current = pr({ merged: true, state: "closed" });
    const enqueue = store.enqueueOutbox.bind(store);
    store.enqueueOutbox = (entry) => {
      if (entry.purpose === "confirm") throw new Error("confirmation outbox unavailable");
      return enqueue(entry);
    };
    await reconciler.tick();
    expect(store.getWork(workId)).toMatchObject({ state: before.state, blockedReason: before.blockedReason, prHead: HEAD1 });
    expect(store.listEvents(workId).some((event) => event.kind === "accepted")).toBe(false);
    expect(store.listOutbox(workId).filter((entry) => entry.purpose === "confirm")).toEqual([]);
  });

  test("is accepted when the pull request was merged, even with no recorded approval", async () => {
    blockedWork();
    const { github, reconciler } = make();
    github.current = pr({ merged: true, state: "closed" });
    await reconciler.tick();
    const work = store.getWork(workId)!;
    expect([work.state, work.blockedReason]).toEqual(["accepted", null]);
    expect(store.listEvents(workId).some((event) => event.kind === "accepted")).toBe(true);
  });

  test("is re-armed for one revise round when a review asks for changes on the current head", async () => {
    blockedWork();
    const { github, mesh, reconciler } = make();
    github.reviewList = [review()];
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("revising");
    const revise = mesh.jobs("revise");
    expect(revise.length).toBe(1);
    expect(revise[0]!.input.target).toEqual({ repo: "rfcclub/anima", kind: "pr", number: 12, headSha: HEAD1 });
    await reconciler.tick();
    await reconciler.tick();
    expect(mesh.jobs("revise").length).toBe(1);
    expect(store.getWork(workId)!.state).toBe("revising");
  });

  test("stays flagged for reconciliation on every poll of a merge nobody approved", async () => {
    // settle writes the reconciliation block itself: reading it back as owner intent would accept on the next tick.
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url });
    store.setState(workId, "in-review");
    const { github, reconciler } = make();
    github.current = pr({ merged: true, state: "closed" });
    await reconciler.tick();
    const first = store.getWork(workId)!;
    expect(first.state).toBe("blocked");
    expect(first.blockedReason).toContain("needs reconciliation");
    await reconciler.tick();
    await reconciler.tick();
    const work = store.getWork(workId)!;
    expect(work.state).toBe("blocked");
    expect(work.blockedReason).toContain("needs reconciliation");
    expect(store.listEvents(workId).some((event) => event.kind === "accepted")).toBe(false);
    expect(store.listEvents(workId).filter((event) => event.kind === "not-accepted").length).toBe(1);
  });

  test("does not guess the job ID of an old delivered revision", async () => {
    blockedWork();
    store.enqueueOutbox({ key: `revise:${workId}@${HEAD1}`, workId, purpose: "revise", payload: {} });
    store.completeOutbox(`revise:${workId}@${HEAD1}`);
    const { github, mesh, reconciler } = make();
    github.reviewList = [review()];
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(mesh.jobs("revise").length).toBe(0);
  });

  test("does not guess the type or head of an unbound previous session job", async () => {
    blockedWork(undefined, HEAD1, "trusted", false);
    const { github, mesh, reconciler } = make();
    github.reviewList = [review()];
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(mesh.jobs("revise")).toHaveLength(0);
    expect(store.listOutbox(workId).some((entry) => entry.purpose === "revise")).toBe(false);
  });

  test("does not ignore a previous revise outbox row without a head binding", async () => {
    blockedWork();
    const oldKey = `revise-rearm:${workId}@${HEAD1}`;
    store.enqueueOutbox({ key: oldKey, workId, purpose: "revise", payload: {} });
    store.completeOutbox(oldKey);
    const { github, mesh, reconciler } = make();
    github.reviewList = [review()];
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(mesh.jobs("revise")).toHaveLength(0);
    expect(store.listOutbox(workId)).toHaveLength(1);
  });

  test("a retired revise row for the current head does not block a re-arm (#646)", async () => {
    // The head moved away and came back, so a revise queued for this same head was retired unsent: it has no Mesh
    // job to bind, and it must not hold the author's priority the way a sent-but-unproven row does.
    blockedWork();
    const { github, mesh, reconciler } = make();
    github.reviewList = [review()];
    seedPrior(mesh);
    const retiredKey = `revise-retired:${workId}@${HEAD1}`;
    store.enqueueOutbox({ key: retiredKey, workId, purpose: "revise", payload: { repo: "rfcclub/anima", number: 12, head: HEAD1 } });
    store.supersedeOutbox(retiredKey);

    await reconciler.tick();

    expect(store.getWork(workId)!.state).toBe("revising");
    expect(mesh.jobs("revise")).toHaveLength(2);
    expect(store.listOutbox(workId).find((entry) => entry.key.startsWith("revise-rearm:"))?.status)
      .toBe("done");
  });

  test("a terminal earlier revise is replaced, rather than replayed by the old Mesh key", async () => {
    blockedWork();
    const { github, mesh, reconciler } = make();
    github.reviewList = [review()];
    const oldKey = `revise:work:${workId}@${HEAD1}`;
    seedPrior(mesh);

    await reconciler.tick();

    const jobs = mesh.jobs("revise");
    expect(jobs).toHaveLength(2);
    expect(jobs[1]!.id).not.toBe("terminal-job");
    expect(jobs[1]!.input.idempotencyKey).not.toBe(oldKey);
    expect(jobs[1]!.input.idempotencyKey).toContain("terminal-job");
  });

  test.each(["active", "reported"] as const)("any %s prior claim prevents a retry", async (state) => {
    blockedWork();
    const { github, mesh, reconciler } = make();
    github.reviewList = [review()];
    seedPrior(mesh, { claims: [{ id: "other", jobId: "terminal-job", worker: "other@anima", state,
      leaseExpiresAt: clock + 5000, evidenceRef: null }] });
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(mesh.jobs("revise")).toHaveLength(1);
    expect(store.listOutbox(workId).filter((entry) => entry.key.startsWith("revise-rearm:"))).toHaveLength(0);
  });

  test.each(["unreadable", "producer missing", "producer changed"] as const)(
    "%s prior evidence prevents a retry", async (failure) => {
      blockedWork();
      const { github, mesh, reconciler } = make();
      github.reviewList = [review()];
      seedPrior(mesh);
      if (failure === "unreadable") mesh.details.clear();
      if (failure === "producer missing") mesh.enqueuer = undefined;
      if (failure === "producer changed") mesh.enqueuer = "other@anima";
      await reconciler.tick();
      expect(store.getWork(workId)!.state).toBe("blocked");
      expect(mesh.jobs("revise")).toHaveLength(1);
      expect(store.listOutbox(workId).filter((entry) => entry.key.startsWith("revise-rearm:"))).toHaveLength(0);
    },
  );

  test("reuses a prior queued and claimable revision without enqueueing another", async () => {
    blockedWork();
    const { github, mesh, reconciler } = make();
    github.reviewList = [review()];
    seedPrior(mesh, { state: "queued", expiresAt: clock + 10_000, claims: [] });
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("revising");
    expect(mesh.jobs("revise")).toHaveLength(1);
    expect(store.listOutbox(workId).filter((entry) => entry.key.startsWith("revise-rearm:"))).toHaveLength(0);
  });

  test("checks every prior job, including an older active claim outside the eligible list", async () => {
    blockedWork();
    const { github, mesh, reconciler } = make();
    github.reviewList = [review()];
    const first = seedPrior(mesh);
    mesh.details.set("another-old-job", { ...first, id: "another-old-job", claims: [
      { id: "other-claim", jobId: "another-old-job", worker: "outsider@anima", state: "active",
        leaseExpiresAt: clock + 5000, evidenceRef: null },
    ] });
    store.appendEvent(workId, "revise-dispatched", { jobId: "another-old-job", head: HEAD1, number: 12 });
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(mesh.jobs("revise")).toHaveLength(1);
    expect(store.listOutbox(workId).filter((entry) => entry.key.startsWith("revise-rearm:"))).toHaveLength(0);
  });

  test("reads old jobs before recording a retry and refuses a changed work", async () => {
    blockedWork();
    const { github, mesh, reconciler } = make();
    github.reviewList = [review()];
    seedPrior(mesh);
    const getJob = mesh.getJob.bind(mesh);
    mesh.getJob = async (id) => {
      expect(store.listOutbox(workId).some((entry) => entry.key.startsWith("revise-rearm:"))).toBe(false);
      const job = await getJob(id);
      store.setState(workId, "checkpointed");
      return job;
    };
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("checkpointed");
    expect(store.listOutbox(workId).some((entry) => entry.key.startsWith("revise-rearm:"))).toBe(false);
    expect(mesh.jobs("revise")).toHaveLength(1);
  });

  test("does not send a recorded retry if an old job gains an active claim", async () => {
    blockedWork();
    const { github, mesh, reconciler } = make();
    github.reviewList = [review()];
    seedPrior(mesh);
    const getJob = mesh.getJob.bind(mesh);
    let reads = 0;
    mesh.getJob = async (id) => {
      const job = await getJob(id);
      reads++;
      if (reads === 1) return job;
      return { ...job, claims: [{ id: "late", jobId: id, worker: "outsider@anima", state: "active",
        leaseExpiresAt: clock + 5000, evidenceRef: null }] };
    };
    await reconciler.tick();
    expect(reads).toBe(2);
    expect(mesh.jobs("revise")).toHaveLength(1);
    expect(store.listOutbox(workId).find((entry) => entry.key.startsWith("revise-rearm:"))?.status).toBe("pending");
  });

  test("a lost response reuses its producer and key across restart, and a changed producer defers", async () => {
    blockedWork();
    const { github, mesh, reconciler } = make();
    github.reviewList = [review()];
    seedPrior(mesh);
    const enqueue = mesh.enqueue.bind(mesh);
    let sends = 0;
    mesh.enqueue = async (input: Record<string, any>) => {
      const result = await enqueue(input);
      sends++;
      if (sends === 1) throw new Error("response lost after accepted enqueue");
      return result;
    };
    await reconciler.tick();
    expect(mesh.jobs("revise")).toHaveLength(2);
    expect(sends).toBe(1);

    const again = () => new Reconciler({ store, github, mesh, config, now: () => clock,
      read: treeRead(HEAD1, store.getWork(workId)!.branch) });
    mesh.enqueuer = "other@anima";
    clock += config.retryBackoffMs + 1;
    await again().tick();
    expect(sends).toBe(1);
    expect(mesh.jobs("revise")).toHaveLength(2);
    mesh.enqueuer = "queue@anima";
    clock += config.retryBackoffMs + 1;
    await again().tick();
    expect(sends).toBe(2);
    expect(mesh.jobs("revise")).toHaveLength(2);
    expect(store.listOutbox(workId).find((entry) => entry.key.startsWith("revise-rearm:"))?.status).toBe("done");
  });

  test("stays blocked when the limit session has no stop record at all", async () => {
    // An unproven stop is never enough to re-arm, exactly as for an operator recovery.
    blockedWork(undefined, HEAD1, "missing");
    const { github, mesh, reconciler } = make();
    github.reviewList = [review()];
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(mesh.jobs("revise")).toEqual([]);
  });

  test("stays blocked when the limit stop is not trusted", async () => {
    blockedWork(undefined, HEAD1, "untrusted");
    const { github, mesh, reconciler } = make();
    github.reviewList = [review()];
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(mesh.jobs("revise")).toEqual([]);
  });

  test("stays blocked and is listed when its tree no longer matches the stop checkpoint", async () => {
    blockedWork();
    const work = store.getWork(workId)!;
    // The tree moved after the stop record: nothing proves the checkpoint any more.
    const { github, mesh, reconciler } = make(treeRead(HEAD2, work.branch));
    github.reviewList = [review()];
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(mesh.jobs("revise")).toEqual([]);
    const refused = store.listEvents(workId).find((event) => event.kind === "re-arm-refused");
    expect(refused?.detail).toMatchObject({ reason: expect.stringContaining("head differs") });
  });

  test("reports a refused re-arm once per head and reason, not on every tick", async () => {
    blockedWork();
    const work = store.getWork(workId)!;
    const moved = treeRead(HEAD2, work.branch);
    const { github, reconciler } = make(moved);
    github.reviewList = [review()];
    await reconciler.tick();
    await reconciler.tick();
    await reconciler.tick();
    const refusals = () => store.listEvents(workId).filter((event) => event.kind === "re-arm-refused");
    expect(refusals()).toHaveLength(1);
    expect(store.getWork(workId)!.state).toBe("blocked");

    // A different reason is new information and is recorded.
    const other = make((_tree, args) => {
      if (args[0] === "rev-parse" && args.length === 2) return `${HEAD1}\n`;
      throw new Error("branch cannot be read");
    });
    other.github.reviewList = [review()];
    await other.reconciler.tick();
    await other.reconciler.tick();
    expect(refusals()).toHaveLength(2);
    expect(refusals()[1]!.detail).not.toEqual(refusals()[0]!.detail);
  });

  test("keeps non-allowance blocks when an open pull request has no change request", async () => {
    blockedWork("approval changed");
    const { mesh, reconciler } = make();
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(mesh.jobs("revise")).toEqual([]);
  });

  test("an open pull request with no change request lifts an old allowance block (#776)", async () => {
    // A work blocked only because a per-work allowance ran out is not finished: with its tree passing the recovery
    // checks it goes back to review, so the merge or a later review finishes it. No session runs and no revise job
    // is enqueued for it.
    blockedWork();
    const { mesh, reconciler } = make();
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("in-review");
    expect(mesh.jobs("revise")).toEqual([]);
    expect(store.listEvents(workId).some((event) => event.kind === "limit-block-lifted")).toBe(true);
  });

  test("a legacy allowance block with an open pull request and a failing tree stays blocked and listed (#776)", async () => {
    blockedWork();
    const work = store.getWork(workId)!;
    const { mesh, reconciler } = make(treeRead(HEAD2, work.branch));
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(mesh.jobs("revise")).toEqual([]);
    const refused = store.listEvents(workId).find((event) => event.kind === "re-arm-refused");
    expect(refused?.detail).toMatchObject({ reason: expect.stringContaining("head differs") });
    expect(store.getWork(workId)!.blockedReason).toBe("sessions exhausted (2 of 2 used)");
  });

  test("a failing tree is reported once per head and reason when the block is lifted, not every tick (#800)", async () => {
    // The lift path appends the same `re-arm-refused` event the re-arm path does, so it must dedupe the same way:
    // an unchanged refusal on an unchanged head is final until the tree or the head moves.
    blockedWork();
    const work = store.getWork(workId)!;
    const { reconciler } = make(treeRead(HEAD2, work.branch));
    await reconciler.tick();
    await reconciler.tick();
    await reconciler.tick();
    const refusals = store.listEvents(workId).filter((event) => event.kind === "re-arm-refused");
    expect(refusals).toHaveLength(1);
    expect(store.getWork(workId)!.state).toBe("blocked");

    // A tree that now fails for another reason is new information and is recorded.
    const { reconciler: other } = make((_tree, args) => {
      if (args[0] === "rev-parse" && args.length === 2) return `${HEAD1}\n`;
      throw new Error("branch cannot be read");
    });
    await other.tick();
    await other.tick();
    expect(store.listEvents(workId).filter((event) => event.kind === "re-arm-refused")).toHaveLength(2);
  });

  test("a refusal after a head change is recorded again (#800)", async () => {
    // The head is part of the triple: a new head nobody proved is new information even when the reason reads the same.
    blockedWork();
    const work = store.getWork(workId)!;
    const { reconciler } = make(treeRead(HEAD2, work.branch));
    await reconciler.tick();
    await reconciler.tick();
    // The author pushed HEAD3 and the tree is still HEAD2: the recorded pull request head moves, the tree does not.
    store.recordPullRequest(workId, { number: 12, head: HEAD3, url });
    store.setState(workId, "blocked", "sessions exhausted (2 of 2 used)");
    const { github, reconciler: after } = make(treeRead(HEAD2, work.branch));
    github.current = pr({ headSha: HEAD3 });
    await after.tick();
    await after.tick();
    const refusals = store.listEvents(workId).filter((event) => event.kind === "re-arm-refused");
    expect(refusals).toHaveLength(2);
    expect(refusals.map((event) => (event.detail as { head: string }).head)).toEqual([HEAD1, HEAD3]);
  });

  test("is not re-armed for a block that is not a session or time limit", async () => {
    blockedWork("approval changed");
    const { github, mesh, reconciler } = make();
    github.reviewList = [review()];
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(mesh.jobs("revise")).toEqual([]);
  });

  test("is not re-armed for a review on a head that is no longer current, and the new head is reviewed instead", async () => {
    // The stale change request belongs to a head nobody has any more: re-arming for it would run the author against
    // code that is gone. The head that is current needs its own review, and that is what the work moves to.
    blockedWork();
    const { github, mesh, reconciler } = make();
    github.current = pr({ headSha: HEAD2 });
    github.reviewList = [review({ commitId: HEAD1 })];
    await reconciler.tick();
    const work = store.getWork(workId)!;
    expect([work.state, work.prHead]).toEqual(["in-review", HEAD2]);
    expect(mesh.jobs("revise")).toEqual([]);
  });

  test("is back in review when the author pushed a new head onto the blocked pull request", async () => {
    // Nothing to re-arm for the old head any more: the new head needs its review, and its `pull-request` event
    // resets the rounds without progress that blocked the work (#712).
    blockedWork("no progress in 3 revise rounds");
    store.recordRoundProgress(store.listSessions(workId)[0]!.sessionId);
    const { github, mesh, reconciler } = make();
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    const work = store.getWork(workId)!;
    expect([work.state, work.prHead]).toEqual(["in-review", HEAD2]);
    const review = store.listOutbox(workId).filter((entry) => entry.purpose === "review");
    expect(review.map((entry) => entry.payload)).toEqual([
      expect.objectContaining({ repo: "rfcclub/anima", number: 12, head: HEAD2, assignment: expect.any(Array) }),
    ]);
    expect(mesh.jobs("revise")).toEqual([]);
  });

  test("is not accepted on a merge when its block was not a session or time limit", async () => {
    // "Merge stays with the owner and the existing approval rules": a merge that lacks an approval is flagged for
    // reconciliation. Only the lane limit this issue is about (sessions or time) is replaced by the owner's merge.
    blockedWork("approval changed");
    const { github, reconciler } = make();
    github.current = pr({ merged: true, state: "closed" });
    await reconciler.tick();
    const work = store.getWork(workId)!;
    expect(work.state).toBe("blocked");
    expect(work.blockedReason).toContain("needs reconciliation");
  });

  test("stays blocked when the pull request was closed without a merge, without writing the same block every tick", async () => {
    blockedWork();
    const { github, reconciler } = make();
    github.current = pr({ state: "closed" });
    await reconciler.tick();
    await reconciler.tick();
    const work = store.getWork(workId)!;
    expect(work.state).toBe("blocked");
    expect(work.blockedReason).toContain("closed without merge");
    expect(store.listEvents(workId).filter((event) => event.kind === "not-accepted").length).toBe(1);
  });
});

describe("a blocked work while the order lane answers reviews (#983)", () => {
  test("is not re-armed for a standing change request, and is back in review once an order pushes a new head", async () => {
    blockedWork();
    const { github, mesh, reconciler } = make(undefined, true);
    github.reviewList = [review()];

    await reconciler.tick();
    await reconciler.tick();
    expect(mesh.jobs("revise")).toEqual([]);
    expect(store.listOutbox(workId).filter((entry) => entry.key.startsWith("revise-rearm:"))).toEqual([]);
    expect(store.getWork(workId)!.state).toBe("blocked");

    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    expect(store.getWork(workId)).toMatchObject({ state: "in-review", prHead: HEAD2 });
  });

  test("has its allowance block lifted when no change request stands, as without the order lane", async () => {
    legacyAllowanceBlock();
    const { reconciler } = make(undefined, true);

    await reconciler.tick();

    expect(store.getWork(workId)!.state).toBe("in-review");
  });
});

describe("author scheduling after reconciliation", () => {
  function issueInput(beforeIssueDispatch: () => Promise<void>, enqueued: unknown[], logs: string[]) {
    return {
      config: { repos: ["rfcclub/anima"], reviewRepos: ["rfcclub/anima"], intervalMs: 300_000, issueLabel: "orca:approved", intentLabel: "orca:intent", notBefore: 0, maxPerPoll: 3, maxIntentPerPoll: 2, maxReviewPerPoll: 3 },
      work: { author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn@anima", enqueuer: "finn", base: "master", reviewers: config.reviewers, releaseBackoffMs: 30_000, reconcileIntervalMs: 60_000, perToolCallMs: 120_000, cloneUrl: "/tmp/{repo}" },
      store,
      mesh: { enqueue: async (input: unknown) => { enqueued.push(input); return { id: "job-new", state: "queued", createdAt: Date.now() } as never; } },
      gh: async (args: string[]) => {
        const listed = [{ number: 8, title: "new approved work", body: "approved body", createdAt: "2026-11-01T00:00:00Z", labels: [{name:"orca:intent"},{name:"orca:approved"}] }];
        // The dispatcher re-reads one issue's labels right before the first enqueue (fail closed when unreadable).
        if (args[0] === "api" && /^repos\/.+\/issues\/\d+$/.test(args[1] ?? "")) return JSON.stringify(["orca:intent", "orca:approved"]);
        // The approval label names no text, so it authorises work only with evidence bound to the revision: the owner's
        // hand label as the installed workflow records it (#780).
        if (args[0] === "api" && /\/issues\/\d+\/comments/.test(args[1] ?? "")) {
          return JSON.stringify({
            id: 900, user: { login: "github-actions[bot]" }, html_url: "u",
            body: `The owner applied the approval label to this revision by hand.\n\n${ownerGrantLabelMarker(intentRevision("new approved work", "approved body"))}`,
          });
        }
        return JSON.stringify(listed);
      },
      log: (_level: string, message: string) => { logs.push(message); }, now: () => 1_000_000,
      beforeIssueDispatch,
    };
  }

  test("an untrusted stop cannot re-arm or starve new approved work", async () => {
    blockedWork(undefined, HEAD1, "untrusted");
    const { github, reconciler } = make();
    github.reviewList = [review()];
    const enqueued: unknown[] = [];
    const logs: string[] = [];
    const { dispatchApprovedIssues } = await import("../../src/mesh-jobs/pipeline");
    const count = await dispatchApprovedIssues(issueInput(() => reconciler.tick(), enqueued, logs) as never);
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(logs).not.toContain("issue dispatch deferred: the author has a pull request waiting for changes");
    expect(count).toBe(1);
    expect(enqueued).toHaveLength(1);
  });

  test("reconciliation re-arms an actionable trusted revision before any new start", async () => {
    blockedWork();
    const { github, reconciler } = make();
    github.reviewList = [review()];
    const enqueued: unknown[] = [];
    const { dispatchApprovedIssues } = await import("../../src/mesh-jobs/pipeline");
    const count = await dispatchApprovedIssues(issueInput(() => reconciler.tick(), enqueued, []) as never);
    expect(store.getWork(workId)!.state).toBe("revising");
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
  });

  test("a trusted stop with a mismatched work tree cannot starve another issue", async () => {
    blockedWork();
    const { github, reconciler } = make(treeRead(HEAD2, store.getWork(workId)!.branch));
    github.reviewList = [review()];
    const enqueued: unknown[] = [];
    const { dispatchApprovedIssues } = await import("../../src/mesh-jobs/pipeline");
    const count = await dispatchApprovedIssues(issueInput(() => reconciler.tick(), enqueued, []) as never);
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(count).toBe(1);
    expect(enqueued).toHaveLength(1);
  });

  test("a failed reconciliation prevents dispatch in that poll", async () => {
    const enqueued: unknown[] = [];
    const { dispatchApprovedIssues } = await import("../../src/mesh-jobs/pipeline");
    await expect(dispatchApprovedIssues(issueInput(async () => { throw new Error("reconcile unavailable"); }, enqueued, []) as never)).rejects.toThrow("reconcile unavailable");
    expect(enqueued).toHaveLength(0);
  });

  test("overlapping timer and dispatch callers share reconciliation", async () => {
    const { singleFlightReconcile } = await import("../../src/mesh-jobs/start");
    let release!: () => void;
    let calls = 0;
    const run = singleFlightReconcile(async () => { calls++; await new Promise<void>((resolve) => { release = resolve; }); });
    const a = run();
    const b = run();
    await Promise.resolve();
    expect(calls).toBe(1);
    release();
    await Promise.all([a, b]);
    const c = run();
    await Promise.resolve();
    expect(calls).toBe(2);
    release();
    await c;
  });

  test("a failed reconciliation releases the single-flight guard for the next poll", async () => {
    const { singleFlightReconcile } = await import("../../src/mesh-jobs/start");
    let calls = 0;
    const run = singleFlightReconcile(async () => { calls++; throw new Error("unavailable"); });
    await expect(run()).rejects.toThrow("unavailable");
    await expect(run()).rejects.toThrow("unavailable");
    expect(calls).toBe(2);
  });
});

describe("a legacy allowance block on a work with an open pull request (#776 review)", () => {
  /**
   * The production path: the lane's own poll runs reconciliation first (`beforeIssueDispatch`) and only then decides
   * what to dispatch. A work blocked for a per-work allowance with an open pull request must come out of that poll
   * watched again once its tree passes the recovery checks, without an operator command and without a session.
   */
  const issueBody = "approved body";
  // The work this block is about must carry the digest of the issue the poll lists, or the poll would be deciding
  // about a different approval. The work is therefore rebuilt here for the body the fake `gh` returns.
  beforeEach(async () => {
    const { issueDigest } = await import("../../src/mesh-jobs/pipeline");
    store.close();
    store = WorkStore.open(":memory:", { rootBase });
    workId = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: issueDigest(issueBody),
      config: loadWorkConfig({}) }).work.workId;
    store.setState(workId, "running");
  });
  async function poll(before: () => Promise<void>, enqueued: unknown[]) {
    const { dispatchApprovedIssues } = await import("../../src/mesh-jobs/pipeline");
    return dispatchApprovedIssues({
      config: { repos: ["rfcclub/anima"], reviewRepos: ["rfcclub/anima"], intervalMs: 300_000,
        issueLabel: "orca:approved", intentLabel: "orca:intent", notBefore: 0,
        maxPerPoll: 3, maxIntentPerPoll: 2, maxReviewPerPoll: 3 },
      work: { author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn@anima", enqueuer: "finn",
        base: "master", reviewers: config.reviewers, releaseBackoffMs: 30_000, reconcileIntervalMs: 60_000,
        perToolCallMs: 120_000, cloneUrl: "/tmp/{repo}" } as unknown as MeshJobsWorkConfig,
      store,
      mesh: { enqueue: async (input: unknown) => { enqueued.push(input); return { id: "job-new", state: "queued", createdAt: clock } as never; } },
      gh: async () => JSON.stringify([{ number: 7, title: "t", body: issueBody, createdAt: "2026-11-01T00:00:00Z",
        labels: [{ name: "orca:approved" }] }]),
      log: () => {}, now: () => clock,
      beforeIssueDispatch: before,
    } as never);
  }

  test("the lane's poll lifts the block so the open pull request is watched again", async () => {
    blockedWork();
    const { mesh, reconciler } = make();
    const enqueued: unknown[] = [];
    expect(await poll(() => reconciler.tick(), enqueued)).toBe(0);
    expect(store.getWork(workId)!.state).toBe("in-review");
    expect(mesh.jobs("revise")).toEqual([]);
    expect(store.listEvents(workId).some((event) => event.kind === "limit-block-lifted")).toBe(true);
    // Nothing is started for the issue either: the work is still the one carrying it.
    expect(enqueued).toEqual([]);
  });

  test("a block written when the old per-work allowance ran out is lifted from the lane's own poll", async () => {
    // What an older deployment left behind: the allowance was charged when a session was *reserved*, so the block
    // names a count, not a limit stop, and the last session ended normally with its pull request already pushed.
    legacyAllowanceBlock();
    const { reconciler } = make();
    const enqueued: unknown[] = [];
    expect(await poll(() => reconciler.tick(), enqueued)).toBe(0);
    expect(store.getWork(workId)!.state).toBe("in-review");
    expect(store.listEvents(workId).some((event) => event.kind === "limit-block-lifted")).toBe(true);
    expect(enqueued).toEqual([]);
  });

  test("an untrusted stop never lifts an old allowance block", async () => {
    legacyAllowanceBlock("untrusted");
    const { reconciler } = make();
    const enqueued: unknown[] = [];
    expect(await poll(() => reconciler.tick(), enqueued)).toBe(0);
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(store.listEvents(workId).some((event) => event.kind === "limit-block-lifted")).toBe(false);
  });

  test("a tree that fails the recovery checks leaves it blocked and listed, and starts nothing", async () => {
    blockedWork();
    const work = store.getWork(workId)!;
    const { reconciler } = make(treeRead(HEAD2, work.branch));
    const enqueued: unknown[] = [];
    expect(await poll(() => reconciler.tick(), enqueued)).toBe(0);
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(store.getWork(workId)!.blockedReason).toBe("sessions exhausted (2 of 2 used)");
    expect(store.listEvents(workId).some((event) => event.kind === "re-arm-refused")).toBe(true);
    expect(enqueued).toEqual([]);
  });
});

describe("a lifted legacy allowance block keeps the work runnable (#776 review)", () => {
  /**
   * The block is lifted with no standing review, so the work is watched again rather than revised. A change request
   * that arrives afterwards must still reach its author: the revise job the reconciler enqueues has to reserve a
   * session on the work it belongs to, whatever state the lift left it in.
   */
  test("a revise job enqueued after a lift can still reserve its session", async () => {
    legacyAllowanceBlock();
    const { github, mesh, reconciler } = make();
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("in-review");

    // A review now asks for changes on the head the lift left the work on.
    clock += 60_000;
    github.reviewList = [review()];
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("revising");
    const revise = mesh.jobs("revise");
    expect(revise.length).toBe(1);
    // The queued job is the one that will run; its reservation must be admitted, or the work waits for ever.
    const reserved = store.reserveSession(workId,
      { jobId: "revise-job", claimId: "revise-claim" }, undefined, 0, "revise");
    expect(reserved.ok).toBe(true);
  });

  test("a revise job already queued for the head is still admitted after the lift", async () => {
    // The revise row for this head is already in the outbox when the block is lifted (a round left it done), so the
    // reconciler cannot insert another row and leaves the state as the lift left it. That queued job must run.
    legacyAllowanceBlock();
    store.enqueueOutbox({ key: `revise:${workId}@${HEAD1}`, workId, purpose: "revise",
      payload: { repo: pr().repo, number: 12, head: HEAD1 } });
    store.appendEvent(workId, "revise-dispatched", { jobId: "queued-job", head: HEAD1, number: 12 });
    const { github, reconciler } = make();
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("in-review");
    github.reviewList = [review()];
    await reconciler.tick();
    const reserved = store.reserveSession(workId,
      { jobId: "queued-job", claimId: "queued-claim" }, undefined, 0, "revise");
    expect(reserved.ok).toBe(true);
  });
});
