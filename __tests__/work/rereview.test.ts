/**
 * rfcclub/anima#730: a head change tells the reviewers who hold a standing review on an earlier head, once per
 * reviewer per head, and a lane review job nobody claimed is offered once and then told to the owner once.
 */

import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkStore } from "../../src/work/store";
import { loadWorkConfig } from "../../src/work/config";
import { Reconciler, type MeshEnqueuer, type ReconcilerConfig } from "../../src/work/reconciler";
import { notifyStandingReviewers } from "../../src/work/rereview";
import { MeshJobsOfflineError, type MeshJobDetails } from "../../src/mesh-jobs/client";
import type { PullRequestInfo, ReviewInfo, WorkGitHub } from "../../src/work/evidence";

const HEAD1 = "a".repeat(40);
const HEAD2 = "b".repeat(40);
const HEAD3 = "c".repeat(40);
const OWNER = "owner-anima-1@host-1";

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
  ownerMeshId: OWNER,
  rereviewFirstDeadlineMs: 15 * 60_000,
  rereviewSecondDeadlineMs: 45 * 60_000,
  retryBackoffMs: 60_000,
};

beforeEach(() => {
  store = WorkStore.open(":memory:", { rootBase: "/w", now: () => clock });
  clock = 1_000_000;
  workId = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({}) }).work.workId;
  store.setState(workId, "in-review");
});
afterEach(() => store.close());

function pr(over: Partial<PullRequestInfo> = {}): PullRequestInfo {
  return {
    repo: "rfcclub/anima", number: 12, url: "https://github.com/rfcclub/anima/pull/12", state: "open", merged: false,
    headSha: HEAD1, headRef: `work/7-${workId}`, baseRef: "master", body: "Closes #7", authorLogin: "finn-gotako[bot]",
    mergeable: true, ...over,
  };
}
function review(over: Partial<ReviewInfo> = {}): ReviewInfo {
  return {
    id: 1, state: "CHANGES_REQUESTED", commitId: HEAD1, authorLogin: "cleo-gotako[bot]", authorType: "Bot",
    url: "https://github.com/rfcclub/anima/pull/12#pullrequestreview-1", submittedAt: "2026-10-22T13:00:00Z", ...over,
  };
}

class FakeGitHub implements WorkGitHub {
  current: PullRequestInfo = pr();
  reviewList: ReviewInfo[] = [];
  /** How many times the review list was read, so a tick can prove it read it only once. */
  reviewCalls = 0;
  async findPullRequest() { return this.current; }
  async pullRequest() { return this.current; }
  async reviews() { this.reviewCalls++; return this.reviewList; }
}

class FakeMesh implements MeshEnqueuer {
  byKey = new Map<string, { id: string; input: Record<string, any> }>();
  claims: Array<{ jobId: string; worker: string; state: string }> = [];
  async enqueue(input: Record<string, any>) {
    let job = this.byKey.get(input.idempotencyKey);
    if (!job) { job = { id: `job-${this.byKey.size + 1}`, input }; this.byKey.set(input.idempotencyKey, job); }
    return { id: job.id };
  }
  async confirm() {}
  async getJob(jobId: string): Promise<MeshJobDetails> {
    const job = [...this.byKey.values()].find((entry) => entry.id === jobId);
    return {
      id: jobId, enqueuer: "finn@anima", type: "review", target: job?.input.target ?? { repo: "rfcclub/anima", kind: "pr", number: 12 },
      slots: 1, expiresAt: 0, state: "queued", createdAt: 0, eligible: null, excluded: [],
      claims: this.claims.filter((claim) => claim.jobId === jobId).map((claim) => ({
        id: `c-${claim.worker}`, jobId, worker: claim.worker, state: claim.state as never, leaseExpiresAt: 0, evidenceRef: null,
      })),
    };
  }
}

function make() {
  const github = new FakeGitHub();
  const mesh = new FakeMesh();
  const sent: Array<{ target: string; text: string }> = [];
  const notify = async (input: { target: string; text: string }) => { sent.push(input); };
  const build = () => new Reconciler({ store, github, mesh, notify, config, now: () => clock });
  return { github, mesh, sent, reconciler: build(), restart: build };
}

describe("a head change notifies the reviewers who reviewed an earlier head", () => {
  test("one reviewer with a standing change request is told once, and only them", async () => {
    const { github, reconciler, sent } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    github.current = pr({ headSha: HEAD2 });
    github.reviewList = [review()];
    await reconciler.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.target).toBe("cleo@anima");
    expect(sent[0]!.text).toContain("rfcclub/anima#12");
    expect(sent[0]!.text).toContain(HEAD2);
    expect(sent[0]!.text).toContain("you asked for changes");
  });

  test("an approval on an earlier head is named as an approval", async () => {
    const { github, reconciler, sent } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    github.current = pr({ headSha: HEAD2 });
    github.reviewList = [review({ state: "APPROVED" })];
    await reconciler.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("you approved");
  });

  test("several reviewers: exactly those with a standing review are told", async () => {
    const { github, reconciler, sent } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    github.current = pr({ headSha: HEAD2 });
    github.reviewList = [review(), review({ id: 2, state: "APPROVED", authorLogin: "pia-gotako[bot]" })];
    await reconciler.tick();
    expect(sent.map((notice) => notice.target).sort()).toEqual(["cleo@anima", "pia@anima"]);
  });

  test("an outside account's standing review is never notified", async () => {
    const { github, reconciler, sent } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    github.current = pr({ headSha: HEAD2 });
    github.reviewList = [review({ authorLogin: "outside-reviewer" })];
    await reconciler.tick();
    expect(sent).toHaveLength(0);
  });

  test("a second observation of the same head notifies nobody", async () => {
    const { github, reconciler, sent } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    github.current = pr({ headSha: HEAD2 });
    github.reviewList = [review()];
    await reconciler.tick();
    expect(sent).toHaveLength(1);
    await reconciler.tick();
    await reconciler.tick();
    expect(sent).toHaveLength(1);
  });

  test("an unchanged head reads the reviews once per tick, not twice", async () => {
    // The notice path and the review/merge path both need the review list of the same observation; on a head that
    // has not moved they must share one read, so a quiet tick costs GitHub one review fetch (rfcclub/anima#730).
    const { github, reconciler, sent } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD2, url: pr().url });
    github.current = pr({ headSha: HEAD2 });
    github.reviewList = [review({ commitId: HEAD2, state: "APPROVED" })];
    await reconciler.tick();
    expect(github.reviewCalls).toBe(1);
    expect(sent).toHaveLength(0);
    await reconciler.tick();
    expect(github.reviewCalls).toBe(2);
  });

  test("a new head again notifies again", async () => {
    const { github, reconciler, sent } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    github.current = pr({ headSha: HEAD2 });
    github.reviewList = [review()];
    await reconciler.tick();
    expect(sent).toHaveLength(1);
    // the reviewer reviews the new head and the author pushes once more
    github.reviewList = [review(), review({ id: 2, state: "CHANGES_REQUESTED", commitId: HEAD2 })];
    github.current = pr({ headSha: HEAD3 });
    await reconciler.tick();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain(HEAD3);
  });

  test("the notice path itself refuses a closed, merged or draft pull request", async () => {
    // The guard lives where the notice is built, not only in one caller: no observation of a pull request that is
    // closed, merged or a draft may tell a standing reviewer anything (rfcclub/anima#730).
    const github = new FakeGitHub();
    github.reviewList = [review()];
    const sent: string[] = [];
    for (const state of [
      { state: "closed" as const, merged: false },
      { state: "closed" as const, merged: true },
      { state: "open" as const, merged: true },
      { state: "open" as const, merged: false, draft: true },
    ]) {
      sent.length = 0;
      await notifyStandingReviewers({
        store, github, reviewers: config.reviewers,
        notify: async (input) => { sent.push(input.target); },
        pr: { repo: "rfcclub/anima", number: 12, url: pr().url, head: HEAD2, authorActor: "finn-gotako[bot]", ...state },
      });
      expect(sent).toEqual([]);
    }
  });

  test("draft, closed and merged pull requests are never notified", async () => {
    const { github, reconciler, sent } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    github.reviewList = [review()];
    github.current = pr({ headSha: HEAD2, draft: true });
    await reconciler.tick();
    expect(sent).toHaveLength(0);
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    github.current = pr({ headSha: HEAD2, state: "closed" });
    await reconciler.tick();
    expect(sent).toHaveLength(0);
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    github.current = pr({ headSha: HEAD2, state: "closed", merged: true });
    await reconciler.tick();
    expect(sent).toHaveLength(0);
  });
});

describe("an unclaimed lane review job is offered once and then told to the owner once", () => {
  /** The reconciler's own path: the work already records this head, and its review is queued for it. */
  function queueReview(head: string, github: FakeGitHub): void {
    github.current = pr({ headSha: head });
    store.recordPullRequest(workId, { number: 12, head, url: pr().url });
    store.enqueueOutbox({ key: `review:${workId}:12@${head}`, workId, purpose: "review", payload: { repo: "rfcclub/anima", number: 12, head } });
  }

  test("past the first deadline one other reviewer is offered it, never the author", async () => {
    const { github, mesh, reconciler, sent } = make();
    queueReview(HEAD2, github);
    await reconciler.tick();
    expect(sent).toHaveLength(0);
    clock += config.rereviewFirstDeadlineMs!;
    await reconciler.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.target).not.toBe("finn@anima");
    expect(sent[0]!.target).toBe("cleo@anima");
    // offered once: a later tick before the second deadline sends nothing
    clock += 60_000;
    await reconciler.tick();
    expect(sent).toHaveLength(1);
    expect(mesh.byKey.size).toBe(1);
  });

  test("a reviewer already asked is skipped for the offer", async () => {
    const { github, reconciler, sent } = make();
    queueReview(HEAD2, github);
    const offer = { repo: "rfcclub/anima", number: 12, head: HEAD2, kind: "offer" as const, login: "cleo-gotako[bot]" };
    store.recordRereviewNotice(offer);
    store.markRereviewNoticeSent(offer);
    await reconciler.tick();
    clock += config.rereviewFirstDeadlineMs!;
    await reconciler.tick();
    expect(sent.map((notice) => notice.target)).toEqual(["pia@anima"]);
  });

  test("a claimed job is never offered and never told to the owner", async () => {
    const { github, mesh, reconciler, sent } = make();
    queueReview(HEAD2, github);
    await reconciler.tick();
    const jobId = [...mesh.byKey.values()][0]!.id;
    mesh.claims = [{ jobId, worker: "cleo@anima", state: "active" }];
    clock += config.rereviewFirstDeadlineMs! + config.rereviewSecondDeadlineMs!;
    await reconciler.tick();
    expect(sent).toHaveLength(0);
  });

  test("unclaimed past the second deadline tells the owner exactly once and stops", async () => {
    const { github, reconciler, sent } = make();
    queueReview(HEAD2, github);
    await reconciler.tick();
    clock += config.rereviewFirstDeadlineMs!;
    await reconciler.tick();
    expect(sent).toHaveLength(1);
    clock += config.rereviewSecondDeadlineMs!;
    await reconciler.tick();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.target).toBe(OWNER);
    expect(sent[1]!.text).toContain("rfcclub/anima#12");
    clock += config.rereviewSecondDeadlineMs!;
    await reconciler.tick();
    expect(sent).toHaveLength(2);
  });

  test("a restart never notifies twice", async () => {
    const { github, reconciler, restart, sent } = make();
    queueReview(HEAD2, github);
    await reconciler.tick();
    clock += config.rereviewFirstDeadlineMs!;
    await reconciler.tick();
    expect(sent).toHaveLength(1);
    const after = restart();
    clock += config.rereviewSecondDeadlineMs!;
    await after.tick();
    expect(sent).toHaveLength(2);
    const again = restart();
    await again.tick();
    expect(sent).toHaveLength(2);
  });
});

describe("escalation survives every reviewer already asked, a failed send and a stale claim", () => {
  function queueReview(head: string, github: FakeGitHub): void {
    github.current = pr({ headSha: head });
    store.recordPullRequest(workId, { number: 12, head, url: pr().url });
    store.enqueueOutbox({ key: `review:${workId}:12@${head}`, workId, purpose: "review", payload: { repo: "rfcclub/anima", number: 12, head } });
  }

  test("every configured reviewer asked: the owner is still told once past the second deadline", async () => {
    const { github, reconciler, sent } = make();
    queueReview(HEAD2, github);
    for (const login of ["cleo-gotako[bot]", "pia-gotako[bot]"]) {
      store.recordRereviewNotice({ repo: "rfcclub/anima", number: 12, head: HEAD2, kind: "review", login });
    }
    await reconciler.tick();
    clock += config.rereviewFirstDeadlineMs!;
    await reconciler.tick();
    expect(sent).toHaveLength(0); // nobody left to offer it to
    clock += config.rereviewSecondDeadlineMs!;
    await reconciler.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.target).toBe(OWNER);
    clock += config.rereviewSecondDeadlineMs!;
    await reconciler.tick();
    expect(sent).toHaveLength(1);
  });

  test("a notice whose first send failed is delivered once on a later tick", async () => {
    const github = new FakeGitHub();
    const mesh = new FakeMesh();
    const sent: Array<{ target: string; messageId?: string }> = [];
    let offline = true;
    const notify = async (input: { target: string; text: string; messageId?: string }) => {
      if (offline) { offline = false; throw new Error("mesh offline"); }
      sent.push({ target: input.target, messageId: input.messageId });
    };
    const reconciler = new Reconciler({ store, github, mesh, notify, config, now: () => clock });
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    github.current = pr({ headSha: HEAD2 });
    github.reviewList = [review()];
    await reconciler.tick();
    expect(sent).toHaveLength(0);
    await reconciler.tick();
    expect(sent.map((notice) => notice.target)).toEqual(["cleo@anima"]);
    expect(sent[0]!.messageId).toBe(`rereview:rfcclub/anima#12@${HEAD2}:review:cleo-gotako[bot]`);
    await reconciler.tick();
    expect(sent).toHaveLength(1);
  });

  test("a mesh jobs worker that is offline is logged as info and retried, other failures stay errors", async () => {
    const github = new FakeGitHub();
    const mesh = new FakeMesh();
    const lines: Array<{ level: string; message: string }> = [];
    const log = (level: "info" | "error", message: string) => lines.push({ level, message });
    let failure: Error = new MeshJobsOfflineError();
    const notify = async () => { if (failure) throw failure; };
    const reconciler = new Reconciler({ store, github, mesh, notify, config, now: () => clock, log });
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    github.current = pr({ headSha: HEAD2 });
    github.reviewList = [review()];
    queueReview(HEAD2, github);
    await reconciler.tick();
    clock += config.rereviewFirstDeadlineMs!;
    await reconciler.tick();
    const checks = () => lines.filter((line) => line.message === "unclaimed review check failed; will retry");
    expect(checks().length).toBeGreaterThan(0);
    expect(checks().every((line) => line.level === "info")).toBe(true);
    failure = new Error("boom");
    await reconciler.tick();
    expect(checks().some((line) => line.level === "error")).toBe(true);
  });

  test("an offer whose first send failed is retried to the same reviewer, not a different one", async () => {
    const github = new FakeGitHub();
    const mesh = new FakeMesh();
    const sent: Array<{ target: string; messageId?: string }> = [];
    let offline = true;
    const notify = async (input: { target: string; text: string; messageId?: string }) => {
      if (offline) { offline = false; throw new Error("mesh offline"); }
      sent.push({ target: input.target, messageId: input.messageId });
    };
    const reconciler = new Reconciler({ store, github, mesh, notify, config, now: () => clock });
    queueReview(HEAD2, github);
    await reconciler.tick();
    clock += config.rereviewFirstDeadlineMs!;
    await reconciler.tick();
    expect(sent).toHaveLength(0);
    // The offer was recorded but never delivered: it is retried to the same reviewer, with the same message ID.
    await reconciler.tick();
    expect(sent.map((notice) => notice.target)).toEqual(["cleo@anima"]);
    expect(sent[0]!.messageId).toBe(`rereview:rfcclub/anima#12@${HEAD2}:offer:cleo-gotako[bot]`);
    await reconciler.tick();
    expect(sent).toHaveLength(1);
  });

  test("an undeliverable offer never suppresses the owner escalation", async () => {
    const github = new FakeGitHub();
    const mesh = new FakeMesh();
    const sent: Array<{ target: string }> = [];
    const notify = async (input: { target: string }) => {
      // The alternate's mesh ID never resolves; the owner's does.
      if (input.target === OWNER) { sent.push({ target: input.target }); return; }
      throw new Error("unavailable");
    };
    const reconciler = new Reconciler({ store, github, mesh, notify, config, now: () => clock });
    queueReview(HEAD2, github);
    await reconciler.tick();
    clock += config.rereviewFirstDeadlineMs!;
    await reconciler.tick();
    expect(sent).toHaveLength(0);
    // Every tick in between retries the pending offer and fails; past the second deadline the owner still hears it.
    clock += config.rereviewSecondDeadlineMs!;
    await reconciler.tick();
    expect(sent.map((notice) => notice.target)).toEqual([OWNER]);
  });

  test("a reported claim on a closed pull request stops being polled", async () => {
    const { github, mesh, reconciler } = make();
    queueReview(HEAD2, github);
    await reconciler.tick();
    const jobId = [...mesh.byKey.values()][0]!.id;
    mesh.claims = [{ jobId, worker: "cleo@anima", state: "reported" }];
    clock += config.rereviewFirstDeadlineMs! + config.rereviewSecondDeadlineMs!;
    await reconciler.tick();
    // The pull request then closes: the job must end instead of staying due forever.
    github.current = pr({ headSha: HEAD2, state: "closed" });
    await reconciler.tick();
    expect(store.dueRereviewJobs().map((job) => job.jobId)).not.toContain(jobId);
  });

  test("a pull request closed before the first deadline is never offered and never told to the owner", async () => {
    const { github, reconciler, sent } = make();
    queueReview(HEAD2, github);
    github.current = pr({ headSha: HEAD2, state: "closed" });
    clock += config.rereviewFirstDeadlineMs!;
    await reconciler.tick();
    clock += config.rereviewSecondDeadlineMs!;
    await reconciler.tick();
    expect(sent).toHaveLength(0);
  });

  test("the author is never offered the job even when its mesh ID is not configured", async () => {
    const github = new FakeGitHub();
    const mesh = new FakeMesh();
    const sent: Array<{ target: string }> = [];
    const notify = async (input: { target: string; text: string }) => { sent.push(input); };
    const cfg: ReconcilerConfig = {
      ...config,
      authorMeshIds: [],
      reviewers: [{ agent: "finn", meshId: "finn@anima", login: "finn-gotako[bot]" }, ...config.reviewers],
    };
    const reconciler = new Reconciler({ store, github, mesh, notify, config: cfg, now: () => clock });
    queueReview(HEAD2, github);
    await reconciler.tick();
    clock += cfg.rereviewFirstDeadlineMs!;
    await reconciler.tick();
    expect(sent.map((notice) => notice.target)).toEqual(["cleo@anima"]);
  });

  test("a reported claim that later fails is escalated instead of swallowed", async () => {
    const { github, mesh, reconciler, sent } = make();
    queueReview(HEAD2, github);
    await reconciler.tick();
    const jobId = [...mesh.byKey.values()][0]!.id;
    mesh.claims = [{ jobId, worker: "cleo@anima", state: "reported" }];
    clock += config.rereviewFirstDeadlineMs!;
    await reconciler.tick();
    expect(sent).toHaveLength(0);
    mesh.claims = [{ jobId, worker: "cleo@anima", state: "failed" }];
    await reconciler.tick();
    expect(sent.map((notice) => notice.target)).toEqual(["cleo@anima"]);
    clock += config.rereviewSecondDeadlineMs!;
    await reconciler.tick();
    expect(sent.map((notice) => notice.target)).toEqual(["cleo@anima", OWNER]);
  });

  test("a push after a restart, when the recorded head is already current, still notifies", async () => {
    const { github, reconciler, restart, sent } = make();
    // The work already records HEAD2 when the process starts: no head transition is observable.
    store.recordPullRequest(workId, { number: 12, head: HEAD2, url: pr().url });
    github.current = pr({ headSha: HEAD2 });
    github.reviewList = [review()];
    const after = restart();
    await after.tick();
    expect(sent.map((notice) => notice.target)).toEqual(["cleo@anima"]);
    // Another push after the restart is notified again, on the new head.
    github.reviewList = [review(), review({ id: 2, commitId: HEAD2 })];
    github.current = pr({ headSha: HEAD3 });
    await after.tick();
    expect(sent.map((notice) => notice.target)).toEqual(["cleo@anima", "cleo@anima"]);
    expect(sent[1]!.text).toContain(HEAD3);
  });

  test("a revision session never notifies on a closed or merged pull request", async () => {
    // `verifyPullRequest` accepts a merged pull request (settling needs it), but the notice rule does not: a draft,
    // closed or merged pull request is never notified (rfcclub/anima#730).
    for (const state of [{ state: "closed", merged: true }, { state: "closed", merged: false }, { draft: true }] as const) {
      const { github, reconciler, sent } = make();
      store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
      github.current = pr({ headSha: HEAD2, ...state });
      github.reviewList = [review()];
      await reconciler.collectEvidence(workId, { revise: true });
      expect(sent).toHaveLength(0);
    }
  });

  test("a revision session's new head tells the reviewer who asked on the earlier head", async () => {
    const { github, reconciler, sent } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    github.current = pr({ headSha: HEAD2 });
    github.reviewList = [review()];
    const r = await reconciler.collectEvidence(workId, { revise: true });
    expect(r).toEqual({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" });
    expect(sent.map((notice) => notice.target)).toEqual(["cleo@anima"]);
    expect(sent[0]!.text).toContain(HEAD2);
  });
});

describe("a review job for a head that is no longer current is never escalated", () => {
  test("an unclaimed job for an older head is dropped instead of offered or told to the owner", async () => {
    const { github, reconciler, sent } = make();
    // A job handed to the mesh for HEAD1 that nobody claimed, and the pull request has moved on to HEAD2.
    store.recordRereviewJob({ jobId: "job-old", repo: "rfcclub/anima", number: 12, head: HEAD1, authorLogin: "finn-gotako[bot]" });
    store.recordPullRequest(workId, { number: 12, head: HEAD2, url: pr().url });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    clock += config.rereviewFirstDeadlineMs!;
    await reconciler.tick();
    clock += config.rereviewSecondDeadlineMs!;
    await reconciler.tick();
    // Nothing names the stale head: its offer and its owner notice would point at a head nobody reviews any more.
    expect(sent.filter((notice) => notice.text.includes(HEAD1))).toHaveLength(0);
    expect(store.dueRereviewJobs().map((job) => job.jobId)).not.toContain("job-old");
  });
});

describe("one notice per reviewer per head is durable across restarts", () => {
  let dir: string;
  let path: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rereview-")); path = join(dir, "work.db"); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("the store refuses the same notice key after a reopen", () => {
    const first = WorkStore.open(path, { rootBase: "/w" });
    const notice = { repo: "rfcclub/anima", number: 12, head: HEAD2, kind: "review" as const, login: "cleo-gotako[bot]" };
    expect(first.recordRereviewNotice(notice)).toBe(true);
    expect(first.recordRereviewNotice(notice)).toBe(false);
    // Recorded, not yet delivered: a restart retries it instead of dropping it.
    expect(first.rereviewNoticePending(notice)).toBe(true);
    expect(first.rereviewNoticeSent(notice)).toBe(false);
    first.close();
    const second = WorkStore.open(path, { rootBase: "/w" });
    expect(second.rereviewNoticePending(notice)).toBe(true);
    expect(second.recordRereviewNotice(notice)).toBe(false);
    second.markRereviewNoticeSent(notice);
    expect(second.rereviewNoticeSent(notice)).toBe(true);
    expect(second.rereviewNoticePending(notice)).toBe(false);
    second.close();
  });

  test("a delivered notice stays delivered across a reopen", () => {
    const first = WorkStore.open(path, { rootBase: "/w" });
    const notice = { repo: "rfcclub/anima", number: 12, head: HEAD2, kind: "review" as const, login: "cleo-gotako[bot]" };
    expect(first.recordRereviewNotice(notice)).toBe(true);
    first.markRereviewNoticeSent(notice);
    first.close();
    const second = WorkStore.open(path, { rootBase: "/w" });
    expect(second.rereviewNoticeSent(notice)).toBe(true);
    expect(second.rereviewNoticePending(notice)).toBe(false);
    second.close();
  });
});
