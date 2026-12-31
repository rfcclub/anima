/**
 * A work that has ended keeps no review or revise operation pending.
 *
 * Observed live 2026-12-20/21: 37 pending `review-backfill` rows stayed in `work_outbox` for 7 accepted works whose
 * pull requests had merged, retried every tick with "no reviewer is free to review this head yet". The old state
 * machine queued them when a reviewer claim died while the pull request was still open; accepting the work moved its
 * state to `accepted` but did not retire the pending rows, and `runOutbox` never checked whether the work was over.
 * The legacy review-slot backfill also stayed enabled while the review-order lane was already answering reviews.
 */

import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { WorkStore } from "../../src/work/store";
import { loadWorkConfig } from "../../src/work/config";
import { Reconciler, type MeshEnqueuer, type ReconcilerConfig } from "../../src/work/reconciler";
import type { CheckInfo, PullRequestInfo, ReviewInfo, WorkGitHub } from "../../src/work/evidence";
import { buildWorkRuntime } from "../../src/work/runtime";
import type { MeshJobsWorkConfig } from "../../src/mesh-jobs/config";
import { DEFAULT_PROVIDED_CAPS } from "../../src/work/lane";

const HEAD = "a".repeat(40);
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
  store.recordPullRequest(workId, { number: 12, head: HEAD, url });
  store.setState(workId, "in-review");
});
afterEach(() => store.close());

function pr(over: Partial<PullRequestInfo> = {}): PullRequestInfo {
  return {
    repo: "rfcclub/anima", number: 12, url, state: "open", merged: false,
    headSha: HEAD, headRef: `work/7-${workId}`, baseRef: "master", body: "Closes #7", authorLogin: "finn-gotako[bot]",
    mergeable: true, ...over,
  };
}

function review(over: Partial<ReviewInfo> = {}): ReviewInfo {
  return {
    id: 1, state: "APPROVED", commitId: HEAD, authorLogin: "cleo-gotako[bot]", authorType: "Bot",
    url: `${url}#pullrequestreview-1`, submittedAt: "2026-10-22T13:00:00Z", ...over,
  };
}

class FakeGitHub implements WorkGitHub {
  current: PullRequestInfo = pr();
  reviewList: ReviewInfo[] = [];
  async findPullRequest() { return this.current; }
  async pullRequest() { return this.current; }
  async reviews() { return this.reviewList; }
  async checks(): Promise<CheckInfo[]> { return []; }
  async unresolvedThreads() { return 0; }
}

class FakeMesh implements MeshEnqueuer {
  byKey = new Map<string, { id: string; input: Record<string, any> }>();
  /** Mesh's answer to `/jobs/:id`, keyed by job ID. */
  jobsById = new Map<string, { state: "queued" | "reported" | "completed" | "expired"; claims: Array<{ worker: string; state: string }> }>();
  confirmed: string[] = [];
  enqueueCalls = 0;
  async enqueue(input: Record<string, any>) {
    this.enqueueCalls += 1;
    let job = this.byKey.get(input.idempotencyKey);
    if (!job) { job = { id: `job-${this.byKey.size + 1}`, input }; this.byKey.set(input.idempotencyKey, job); }
    if (!this.jobsById.has(job.id)) this.jobsById.set(job.id, { state: "queued", claims: [] });
    return { id: job.id };
  }
  async confirm(jobId: string) { this.confirmed.push(jobId); }
  async getJob(jobId: string) {
    const job = this.jobsById.get(jobId);
    if (!job) throw new Error(`job ${jobId} not found`);
    const entry = [...this.byKey.values()].find((candidate) => candidate.id === jobId);
    const headSha = entry?.input.target.headSha ?? HEAD;
    return {
      id: jobId, enqueuer: "anima", type: "review" as const,
      target: { repo: "rfcclub/anima", kind: "pr" as const, number: 12, headSha },
      slots: entry?.input.slots ?? 1, expiresAt: 0, state: job.state, createdAt: 0,
      eligible: (entry?.input.eligible ?? []) as string[], excluded: [] as string[],
      claims: job.claims.map((claim, index) => ({
        id: `c${index}`, jobId, worker: claim.worker, state: claim.state as never, leaseExpiresAt: 0, evidenceRef: null,
      })),
    };
  }
  reviewJobs() { return [...this.byKey.values()].filter((job) => job.input.type === "review"); }
}

function make(over: Partial<ConstructorParameters<typeof Reconciler>[0]> = {}) {
  const github = new FakeGitHub();
  const mesh = new FakeMesh();
  const logs: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = [];
  const reconciler = new Reconciler({
    store, github, mesh, config, now: () => clock,
    log: (level, message, fields) => logs.push({ level, message, fields }),
    ...over,
  });
  return { github, mesh, reconciler, logs };
}

describe("a work that has ended retires its pending review and revise operations", () => {
  test("accepting a work supersedes its pending review and revise rows and still runs the confirmation", async () => {
    store.enqueueOutbox({
      key: `review-backfill:${workId}:12@${HEAD}:cleo@anima`, workId, purpose: "review",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD },
    });
    store.enqueueOutbox({
      key: `revise:${workId}@${HEAD}`, workId, purpose: "revise",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD },
    });
    store.appendEvent(workId, "job-reported", { jobId: "job-start", type: "start-work" });
    const { github, mesh, reconciler } = make();
    github.current = pr({ state: "closed", merged: true });
    github.reviewList = [review()];

    await reconciler.tick();

    expect(store.getWork(workId)!.state).toBe("accepted");
    const outbox = store.listOutbox(workId);
    expect(outbox.find((entry) => entry.key.startsWith("review-backfill:"))!.status).toBe("superseded");
    expect(outbox.find((entry) => entry.key.startsWith("revise:"))!.status).toBe("superseded");
    // Acceptance's own confirmation is not a review operation and must still run.
    expect(outbox.find((entry) => entry.purpose === "confirm")!.status).toBe("done");
    expect(mesh.confirmed).toEqual(["job-start"]);
    const retired = store.listEvents(workId).filter((event) => event.kind === "terminal-jobs-retired");
    expect(retired).toHaveLength(1);
    expect(retired[0]!.detail).toMatchObject({
      state: "accepted",
      keys: [expect.stringContaining("review-backfill:"), expect.stringContaining("revise:")],
    });
    // The retired rows stay in the table with their keys: nothing is deleted.
    expect(outbox).toHaveLength(3);
  });

  test("a pull request closed without merge supersedes its pending review and revise rows once", async () => {
    store.enqueueOutbox({
      key: `review-backfill:${workId}:12@${HEAD}:cleo@anima`, workId, purpose: "review",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD },
    });
    store.enqueueOutbox({
      key: `revise:${workId}@${HEAD}`, workId, purpose: "revise",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD },
    });
    const { github, mesh, reconciler } = make();
    github.current = pr({ state: "closed", merged: false });

    await reconciler.tick();
    await reconciler.tick();

    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(store.getOutcomeTelemetry(workId)!.state).toBe("closed");
    const outbox = store.listOutbox(workId);
    expect(outbox.find((entry) => entry.key.startsWith("review-backfill:"))!.status).toBe("superseded");
    expect(outbox.find((entry) => entry.key.startsWith("revise:"))!.status).toBe("superseded");
    expect(mesh.enqueueCalls).toBe(0);
    const retired = store.listEvents(workId).filter((event) => event.kind === "terminal-jobs-retired");
    expect(retired).toHaveLength(1);
    expect(retired[0]!.detail).toMatchObject({ state: "closed" });
  });

  test("runOutbox retires a pending review left on an accepted work instead of retrying it", async () => {
    // The live shape: the work was accepted earlier and its pending backfill row was never retired.
    store.setState(workId, "accepted");
    store.enqueueOutbox({
      key: `review-backfill:${workId}:12@${HEAD}:pia@anima`, workId, purpose: "review",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD },
    });
    const { mesh, reconciler, logs } = make();

    await reconciler.tick();

    expect(mesh.enqueueCalls).toBe(0);
    expect(store.listOutbox(workId).find((entry) => entry.key.startsWith("review-backfill:"))!.status).toBe("superseded");
    expect(store.listEvents(workId).filter((event) => event.kind === "terminal-jobs-retired")).toHaveLength(1);
    expect(logs.filter((line) => line.message.includes("outbox operation failed"))).toEqual([]);
  });

  test("a done review row is not rewritten when its work is accepted", async () => {
    store.enqueueOutbox({
      key: `review:${workId}:12@${HEAD}`, workId, purpose: "review",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD },
    });
    store.completeOutbox(`review:${workId}:12@${HEAD}`);
    const { github, reconciler } = make();
    github.current = pr({ state: "closed", merged: true });
    github.reviewList = [review()];

    await reconciler.tick();

    expect(store.getWork(workId)!.state).toBe("accepted");
    expect(store.listOutbox(workId).find((entry) => entry.key === `review:${workId}:12@${HEAD}`)!.status).toBe("done");
    expect(store.listEvents(workId).filter((event) => event.kind === "terminal-jobs-retired")).toHaveLength(0);
  });
});

describe("the legacy review-slot backfill yields to the review-order lane", () => {
  function deadClaimSetup() {
    // A first review job was handed to cleo on this head, and that claim then died.
    const first = { id: "job-1", input: { type: "review", eligible: ["cleo@anima"], slots: 1, target: { headSha: HEAD } } };
    store.appendEvent(workId, "review-assignment", {
      head: HEAD, number: 12, jobId: first.id,
      chosen: [{ meshId: "cleo@anima", level: 2, reason: "free and not the author" }], skipped: [],
    });
    return first;
  }

  test("with the review-order lane active, a dead claim queues no backfill row", async () => {
    const first = deadClaimSetup();
    const { github, mesh, reconciler } = make({ reviewOrderLane: true });
    mesh.byKey.set("review:work", { id: first.id, input: first.input });
    mesh.jobsById.set(first.id, { state: "queued", claims: [{ worker: "cleo@anima", state: "failed" }] });
    github.current = pr();

    await reconciler.tick();

    expect(store.listOutbox(workId).filter((entry) => entry.key.startsWith("review-backfill:"))).toEqual([]);
    expect(store.listEvents(workId).filter((event) => event.kind === "review-backfill")).toEqual([]);
  });

  test("without the review-order lane, the same dead claim still queues its backfill as before", async () => {
    const first = deadClaimSetup();
    const { github, mesh, reconciler } = make();
    mesh.byKey.set("review:work", { id: first.id, input: first.input });
    mesh.jobsById.set(first.id, { state: "queued", claims: [{ worker: "cleo@anima", state: "failed" }] });
    github.current = pr();

    await reconciler.tick();

    const backfill = store.listOutbox(workId).filter((entry) => entry.key.startsWith("review-backfill:"));
    expect(backfill).toHaveLength(1);
    expect(store.listEvents(workId).filter((event) => event.kind === "review-backfill")).toHaveLength(1);
  });

  const runtimeConfig: MeshJobsWorkConfig = {
    author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn-anima-1@mac", enqueuer: "bruno", base: "master",
    reviewers: [{ agent: "cleo", meshId: "cleo-anima-1@mac", login: "cleo-gotako[bot]" }],
    releaseBackoffMs: 30_000, reconcileIntervalMs: 60_000, perToolCallMs: 120_000, cloneUrl: "https://github.com/{repo}.git",
    providedClaimers: [], providedCaps: DEFAULT_PROVIDED_CAPS,
    hostPublish: false, externalReviewers: [], staleChangeRequestMs: 7_200_000, reviseStallMs: 7_200_000,
  };

  test.each([
    { mode: "active" as const, backfills: 0 },
    { mode: undefined, backfills: 1 },
  ])("buildWorkRuntime wires reviewOrderMode=$mode to $backfills legacy backfill(s)", async ({ mode, backfills }) => {
    const s = WorkStore.open(":memory:", { rootBase: "/w" });
    const head = "a".repeat(40);
    const w = s.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({ author: "finn" }) }).work;
    s.recordPullRequest(w.workId, { number: 12, head, url });
    s.setState(w.workId, "in-review");
    s.appendEvent(w.workId, "review-assignment", {
      head, number: 12, jobId: "job-1",
      chosen: [{ meshId: "cleo-anima-1@mac", level: 2, reason: "free and not the author" }], skipped: [],
    });
    const openPr: PullRequestInfo = {
      repo: "rfcclub/anima", number: 12, url, state: "open", merged: false, headSha: head,
      headRef: w.branch, baseRef: "master", body: "Closes #7", authorLogin: "finn-gotako[bot]", mergeable: true,
    };
    const enqueuer: MeshEnqueuer = {
      enqueue: async () => ({ id: "job-new" }),
      confirm: async () => {},
      getJob: async (id) => ({
        id, enqueuer: "bruno", type: "review" as const,
        target: { repo: "rfcclub/anima", kind: "pr" as const, number: 12, headSha: head },
        slots: 1, expiresAt: 0, state: "queued" as const, createdAt: 0,
        eligible: ["cleo-anima-1@mac"], excluded: [], claims: [{ id: "c0", jobId: id, worker: "cleo-anima-1@mac", state: "failed" as never, leaseExpiresAt: 0, evidenceRef: null }],
      }),
    };
    try {
      const { reconciler } = buildWorkRuntime(
        { ...runtimeConfig, ...(mode === undefined ? {} : { reviewOrderMode: mode }) },
        {
          store: s, enqueuer,
          executor: { ready: () => ({ ok: true as const }), runSession: async () => { throw new Error("not used"); } },
          github: { pullRequest: async () => openPr, reviews: async () => [], diff: async () => "", issue: async () => ({ title: "t", body: "b" }) },
          workGithub: { findPullRequest: async () => openPr, pullRequest: async () => openPr, reviews: async () => [] },
          heartbeatMs: 1000, log: () => {},
        } as never,
      );
      await reconciler.tick();
      const rows = s.listOutbox(w.workId).filter((entry) => entry.key.startsWith("review-backfill:"));
      expect(rows).toHaveLength(backfills);
      if (backfills === 1) {
        // The old lane's backfill has nobody left to ask: this is the live retry error the fix stops producing.
        expect(rows[0]!.lastError).toBe("no reviewer is free to review this head yet");
      }
    } finally {
      s.close();
    }
  });
});

// rfcclub/anima#815: a review or revise operation queued while the pull request was still open must not be replayed
// once the pull request has become terminal. The still-open current head is the positive control: the same queued
// row is executed and completed when the pull request is still open.
describe("outbox replay after the pull request became terminal (rfcclub/anima#815)", () => {
  function queueReviewRow(key = `review:${workId}:12@${HEAD}`) {
    store.enqueueOutbox({
      key, workId, purpose: "review",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD },
    });
  }

  test("a review row queued before the pull request merged is retired, never replayed to Mesh", async () => {
    queueReviewRow();
    const { github, mesh, reconciler } = make();
    github.current = pr({ state: "closed", merged: true });
    github.reviewList = [review()];

    await reconciler.tick();

    expect(store.getWork(workId)!.state).toBe("accepted");
    expect(mesh.enqueueCalls).toBe(0);
    expect(store.listOutbox(workId).find((entry) => entry.key === `review:${workId}:12@${HEAD}`)!.status).toBe("superseded");
    expect(store.listEvents(workId).filter((event) => event.kind === "terminal-jobs-retired")).toHaveLength(1);
  });

  test("a review row queued before the pull request closed without merge is retired, never replayed to Mesh", async () => {
    queueReviewRow();
    const { github, mesh, reconciler } = make();
    github.current = pr({ state: "closed", merged: false });

    await reconciler.tick();

    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(store.getOutcomeTelemetry(workId)!.state).toBe("closed");
    expect(mesh.enqueueCalls).toBe(0);
    expect(store.listOutbox(workId).find((entry) => entry.key === `review:${workId}:12@${HEAD}`)!.status).toBe("superseded");
  });

  // Positive control: the same queued row is executed and completed while the pull request is still open on the
  // recorded head.
  test("a review row queued for a still-open current head is executed, not retired", async () => {
    queueReviewRow();
    const { github, mesh, reconciler } = make();
    github.current = pr();

    await reconciler.tick();

    expect(mesh.enqueueCalls).toBe(1);
    expect(mesh.reviewJobs()).toHaveLength(1);
    expect(store.listOutbox(workId).find((entry) => entry.key === `review:${workId}:12@${HEAD}`)!.status).toBe("done");
    expect(store.listEvents(workId).filter((event) => event.kind === "terminal-jobs-retired")).toHaveLength(0);
  });

  // Negative control for the still-open case: the row is only executed while the head it names is the current one;
  // when the pull request ends, the identical row is retired instead.
  test("negative control: the still-open head that executes the row is the only case that does", async () => {
    queueReviewRow();
    const { github, mesh, reconciler } = make();
    github.current = pr({ state: "closed", merged: true });
    github.reviewList = [review()];

    await reconciler.tick();

    expect(mesh.enqueueCalls).toBe(0);
    expect(store.listOutbox(workId).find((entry) => entry.key === `review:${workId}:12@${HEAD}`)!.status).toBe("superseded");
  });
});
