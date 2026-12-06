/**
 * castle-work-loop, WL-4: pull request evidence, the outbox, one review cycle per head and
 * one revise cycle per head. A scripted GitHub and a Mesh that is idempotent by key, like the real gateway.
 */

import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkStore } from "../../src/work/store";
import { HIGH_PRIORITY } from "../../src/work/priority";
import { loadWorkConfig } from "../../src/work/config";
import { Reconciler, type MeshEnqueuer, type ReconcilerConfig } from "../../src/work/reconciler";
import type { CheckInfo, PullRequestInfo, ReviewInfo, WorkGitHub } from "../../src/work/evidence";
import type { MeshJobDetails } from "../../src/mesh-jobs/client";
import { fallbackHeadNotVisible, fallbackPushedHead, isActorMismatchBlock, isFallbackHeadBlock, NO_VERIFIED_PR_PREFIX, PUBLISH_FALLBACK_NO_PR_PREFIX, verifyPullRequest } from "../../src/work/evidence";

const HEAD1 = "a".repeat(40);
const HEAD2 = "b".repeat(40);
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
    repo: "rfcclub/anima", number: 12, url: "https://github.com/rfcclub/anima/pull/12", state: "open", merged: false,
    headSha: HEAD1, headRef: `work/7-${workId}`, baseRef: "master", body: "Closes #7", authorLogin: "finn-gotako[bot]",
    mergeable: true, ...over,
  };
}
function review(over: Partial<ReviewInfo> = {}): ReviewInfo {
  return { id: 1, state: "CHANGES_REQUESTED", commitId: HEAD1, authorLogin: "cleo-gotako[bot]", authorType: "Bot", url: "https://github.com/rfcclub/anima/pull/12#pullrequestreview-1", submittedAt: "2026-10-22T13:00:00Z", ...over };
}

class FakeGitHub implements WorkGitHub {
  prByBranch: PullRequestInfo | null = null;
  private currentValue: PullRequestInfo = pr();
  get current(): PullRequestInfo { return this.currentValue; }
  set current(value: PullRequestInfo) {
    this.currentValue = value;
    this.prByBranch = value;
  }
  reviewList: ReviewInfo[] = [];
  checksList: CheckInfo[] = [];
  threads = 0;
  mergeCalls: Array<{ repo: string; number: number; head: string }> = [];
  mergeAttempts = 0;
  mergeError: Error | null = null;
  async findPullRequest() { return this.prByBranch; }
  async pullRequest() { return this.current; }
  async reviews() { return this.reviewList; }
  async checks() { return this.checksList; }
  /** Runs inside `unresolvedThreads`, after the head pin was read: a reviewer may answer on the same SHA here. */
  onThreads: (() => void) | null = null;
  async unresolvedThreads() { this.onThreads?.(); return this.threads; }
  async merge(repo: string, number: number, head: string) {
    this.mergeAttempts += 1;
    if (this.mergeError) throw this.mergeError;
    this.mergeCalls.push({ repo, number, head });
  }
}

class FakeMesh implements MeshEnqueuer {
  byKey = new Map<string, { id: string; input: Record<string, any>; producer: string }>();
  responses = new Map<string, MeshJobDetails>();
  producer = "enqueuer";
  failNext: "before" | "after" | null = null;
  failNewAfter = false;
  readError: Error | null = null;
  onGetJob: (() => void) | null = null;
  jobOverrides = new Map<string, Partial<MeshJobDetails>>();
  readJobIds: string[] = [];
  confirmed: string[] = [];
  confirmFails = false;
  async enqueue(input: Record<string, any>) {
    if (this.failNext === "before") { this.failNext = null; throw new Error("gateway down"); }
    let job = this.byKey.get(input.idempotencyKey);
    if (!job) {
      job = { id: `job-${this.byKey.size + 1}`, input, producer: this.producer };
      this.byKey.set(input.idempotencyKey, job);
      // Model the gateway's persisted response separately from the caller's mutable request.
      this.responses.set(job.id, structuredClone({
        id: job.id, enqueuer: job.producer, type: input.type, target: input.target,
        slots: input.slots, eligible: input.eligible ?? null, excluded: input.excluded ?? [],
        state: input.type === "revise" ? "reported" : "queued",
        expiresAt: input.expiresAt, createdAt: clock, claims: [], workRef: input.workRef,
      }));
      if (this.failNewAfter) { this.failNewAfter = false; throw new Error("new job response lost"); }
    }
    if (this.failNext === "after") { this.failNext = null; throw new Error("response lost"); }
    return { id: job.id };
  }
  async getJob(id: string): Promise<MeshJobDetails> {
    this.readJobIds.push(id);
    this.onGetJob?.();
    if (this.readError) throw this.readError;
    const response = this.responses.get(id);
    if (!response) throw new Error("job not found");
    return structuredClone({
      ...response, state: this.jobStates.get(id) ?? response.state,
      ...this.jobOverrides.get(id),
    });
  }
  async confirm(jobId: string) { if (this.confirmFails) throw new Error("gateway down"); this.confirmed.push(jobId); }
  retrySession() {
    const enqueuer = this.producer;
    return { enqueuer, getJob: (id: string) => this.getJob(id), enqueue: (input: Record<string, unknown>) => this.enqueue(input) };
  }
  jobs(type: string) { return [...this.byKey.values()].filter((j) => j.input.type === type); }
  /** Revision jobs report by default; tests may explicitly keep one queued. */
  jobStates = new Map<string, "queued" | "reported" | "completed" | "expired">();
}

function make(cfg: ReconcilerConfig = config, sleeps: number[] = []) {
  const github = new FakeGitHub();
  const mesh = new FakeMesh();
  const make = () => new Reconciler({
    store, github, mesh, config: cfg, now: () => clock,
    // Bounded re-reads wait, but never for real time: every wait is recorded so a test can bound it.
    sleep: async (ms) => { sleeps.push(ms); },
  });
  return { github, mesh, reconciler: make(), restart: make };
}

test("the fake returns an independent gateway snapshot", async () => {
  const mesh = new FakeMesh();
  const input = {
    type: "review",
    target: { repo: "rfcclub/anima", kind: "pr", number: 12, headSha: HEAD1 },
    slots: 1, eligible: ["cleo@anima"], excluded: [], expiresAt: clock + 60_000,
    idempotencyKey: "snapshot",
  };
  const { id } = await mesh.enqueue(input);
  input.target.headSha = HEAD2;
  expect((await mesh.getJob(id)).target.headSha).toBe(HEAD1);
  mesh.jobOverrides.set(id, { target: undefined });
  expect((await mesh.getJob(id)).target).toBeUndefined();
});

describe("pull request evidence", () => {
  test.each([
    ["another repository", { repo: "rfcclub/other" }],
    ["the wrong base branch", { baseRef: "release" }],
    ["another head branch", { headRef: "other-branch" }],
    ["no link to the approved issue", { body: "no link here" }],
    ["a link to another issue", { body: "Closes #8" }],
    ["another author", { authorLogin: "someone-else" }],
    ["a pull request that is not open", { state: "closed" as const }],
  ])("a pull request with %s is not evidence", async (_name, over) => {
    const { github, reconciler, mesh } = make();
    github.prByBranch = pr(over);
    const r = await reconciler.collectEvidence(workId);
    expect(r.ok).toBe(false);
    expect(store.getWork(workId)!.prNumber).toBeNull();
    expect(store.listOutbox(workId)).toEqual([]);
    expect(mesh.byKey.size).toBe(0);
  });

  test("a guard that throws after the GitHub lookup records nothing and queues no review", async () => {
    const { github, reconciler, mesh } = make();
    github.prByBranch = pr();
    const guard = () => { throw new Error("stale writer"); };
    await expect(reconciler.collectEvidence(workId, { guard })).rejects.toThrow("stale writer");
    expect(store.getWork(workId)!.prNumber).toBeNull();
    expect(store.listOutbox(workId)).toEqual([]);
    expect(mesh.byKey.size).toBe(0);
  });

  test("a guard is checked after the lookup, not before it", async () => {
    const { github, reconciler } = make();
    github.prByBranch = pr();
    let lost = false;
    github.findPullRequest = async () => { lost = true; return github.prByBranch; };
    const guard = () => { if (lost) throw new Error("lost during lookup"); };
    await expect(reconciler.collectEvidence(workId, { guard })).rejects.toThrow("lost during lookup");
    expect(store.getWork(workId)!.prNumber).toBeNull();
  });

  test("concurrent observation of the same PR head does not block evidence", async () => {
    const { github, reconciler, mesh } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "checkpointed");
    github.current = pr({ headSha: HEAD2 });
    github.prByBranch = github.current;
    github.findPullRequest = async () => {
      github.findPullRequest = async () => github.prByBranch;
      await reconciler.tick();
      return github.prByBranch;
    };

    const evidence = await reconciler.collectEvidence(workId);
    expect(evidence.ok).toBe(true);
    expect(store.getWork(workId)!.state).toBe("in-review");
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD2]);
  });

  test("unrelated concurrent state change keeps evidence fenced", async () => {
    const { github, reconciler, mesh } = make();
    store.setState(workId, "checkpointed");
    github.prByBranch = pr();
    github.findPullRequest = async () => {
      store.setState(workId, "blocked");
      return github.prByBranch;
    };

    const evidence = await reconciler.collectEvidence(workId);
    expect(evidence.ok).toBe(false);
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(mesh.jobs("review")).toHaveLength(0);
  });

  test.each(["generation", "state", "number", "head"] as const)(
    "a concurrent %s change cannot be accepted as the same observed PR head",
    async (changed) => {
      const { github, reconciler, mesh } = make();
      store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
      store.setState(workId, "checkpointed");
      github.prByBranch = pr({ headSha: HEAD2 });
      github.findPullRequest = async () => {
        if (changed === "generation") {
          const reserved = store.reserveSession(workId, { jobId: "job", claimId: "claim" });
          if (!reserved.ok) throw new Error(`reserve failed: ${reserved.reason}`);
          store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 1, stopCause: "done" });
        }
        store.recordPullRequest(workId, {
          number: changed === "number" ? 13 : 12,
          head: changed === "head" ? HEAD1 : HEAD2,
          url: pr().url,
        });
        store.setState(workId, changed === "state" ? "blocked" : "in-review");
        return github.prByBranch;
      };

      expect((await reconciler.collectEvidence(workId)).ok).toBe(false);
      expect(mesh.jobs("review")).toHaveLength(0);
      expect(store.listOutbox(workId)).toHaveLength(0);
    },
  );

  test("no pull request from the work branch is not evidence", async () => {
    const { reconciler } = make();
    const r = await reconciler.collectEvidence(workId);
    expect(r).toEqual({ ok: false, reason: expect.stringContaining("no pull request") });
  });

  test("a matching pull request is recorded with its head and queues exactly one review operation", async () => {
    const { github, reconciler } = make();
    github.prByBranch = pr();
    const r = await reconciler.collectEvidence(workId);
    expect(r).toEqual({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" });
    const w = store.getWork(workId)!;
    expect([w.prNumber, w.prHead]).toEqual([12, HEAD1]);
    expect(store.listOutbox(workId).map((o) => [o.purpose, o.status])).toEqual([["review", "pending"]]);
    await reconciler.collectEvidence(workId); // again: nothing new
    expect(store.listOutbox(workId).length).toBe(1);
  });

  test("the review job goes to the independent reviewers only and excludes the author", async () => {
    const { github, reconciler, mesh } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    await reconciler.tick();
    const job = mesh.jobs("review")[0]!.input;
    expect(job.eligible.sort()).toEqual(["cleo@anima", "pia@anima"]);
    expect(job.excluded).toEqual(["finn@anima"]);
    expect(job.target).toEqual({ repo: "rfcclub/anima", kind: "pr", number: 12, headSha: HEAD1 });
  });
});

describe("orca:high-priority on a work's pull request", () => {
  const HIGH = "orca:high-priority";

  async function reviewJobFor(labels: string[]) {
    const ctx = make();
    ctx.github.prByBranch = pr({ labels });
    ctx.github.current = pr({ labels });
    await ctx.reconciler.collectEvidence(workId);
    await ctx.reconciler.tick();
    return ctx.mesh.jobs("review")[0]!.input;
  }

  test("a labelled pull request gets a high-priority review job", async () => {
    expect((await reviewJobFor([HIGH])).priority).toBe(HIGH_PRIORITY);
  });

  test("an unlabelled pull request keeps the default review priority", async () => {
    expect((await reviewJobFor([])).priority ?? 0).toBe(0);
  });

  test("a labelled pull request gets a high-priority revise job", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    github.current = pr({ labels: [HIGH] });
    github.reviewList = [review()];
    await reconciler.tick();
    expect(mesh.jobs("revise")[0]!.input.priority).toBe(HIGH_PRIORITY);
  });

  test("a label that cannot be read does not stop the job", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    let reads = 0;
    github.pullRequest = async () => {
      if (++reads === 2) throw new Error("label read unavailable");
      return github.current;
    };
    await reconciler.tick();
    expect(mesh.jobs("review").length).toBe(1);
    expect(mesh.jobs("review")[0]!.input.priority ?? 0).toBe(0);
  });
});

describe("crashes around the review enqueue", () => {
  test("a restart after the pull request was recorded and before anything was enqueued yields one review job", async () => {
    const { github, mesh, reconciler, restart } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    // the process dies here; a new one starts twice
    await restart().tick();
    await restart().tick();
    expect(mesh.jobs("review").length).toBe(1);
    expect(store.listOutbox(workId)[0]!.status).toBe("done");
  });

  test("a lost response after the gateway took the job does not make a second job", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    mesh.failNext = "after";
    await reconciler.tick();
    expect(store.listOutbox(workId)[0]!.status).toBe("pending");
    expect(store.listOutbox(workId)[0]!.payload).toMatchObject({
      dispatchBinding: { version: 1, producer: "enqueuer", key: expect.any(String) },
    });
    expect((store.listOutbox(workId)[0]!.payload as any).dispatchBinding.jobId).toBeUndefined();
    clock += 61_000; // past the retry time
    await reconciler.tick();
    expect(mesh.jobs("review").length).toBe(1);
    expect(store.listOutbox(workId)[0]!.status).toBe("done");
    expect((store.listOutbox(workId)[0]!.payload as any).dispatchBinding.jobId).toBe(mesh.jobs("review")[0]!.id);
  });

  test("a gateway that is down is retried later, not hammered", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    mesh.failNext = "before";
    await reconciler.tick();
    await reconciler.tick(); // inside the backoff: not tried again
    expect(mesh.byKey.size).toBe(0);
    clock += 61_000;
    await reconciler.tick();
    expect(mesh.jobs("review").length).toBe(1);
  });
});

describe("revise cycle", () => {
  async function inReview() {
    const ctx = make();
    ctx.github.prByBranch = pr();
    await ctx.reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await ctx.reconciler.tick();
    return ctx;
  }

  describe("with several authors", () => {
    const jadePr = (over: Partial<PullRequestInfo> = {}) => pr({ authorLogin: "jade-gotako[bot]", ...over });
    const pool: ReconcilerConfig = {
      ...config,
      authorMeshIds: ["finn@anima", "jade@anima"],
      authorMeshIdByAgent: { finn: "finn@anima", jade: "jade@anima" },
      authorActorByAgent: { finn: "finn-gotako[bot]", jade: "jade-gotako[bot]" },
    };

    function pinnedTo(author: string) {
      store.close();
      store = WorkStore.open(":memory:", { rootBase: "/w" });
      workId = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({ author }) }).work.workId;
      store.setState(workId, "running");
    }

    async function poolInReview() {
      pinnedTo("jade");
      const ctx = make(pool);
      ctx.github.prByBranch = jadePr();
      await ctx.reconciler.collectEvidence(workId);
      store.setState(workId, "in-review");
      await ctx.reconciler.tick();
      return ctx;
    }

    test("a work carried by an extra author is verified against that author's own GitHub actor", async () => {
      const { github } = await poolInReview();
      expect(store.getWork(workId)!.prNumber).toBe(12);
      expect(github.prByBranch!.authorLogin).toBe("jade-gotako[bot]");
    });

    test("a pull request opened by another author's actor is still not evidence", async () => {
      pinnedTo("jade");
      const { github, reconciler } = make(pool);
      github.prByBranch = pr({ authorLogin: "finn-gotako[bot]" });
      expect(await reconciler.collectEvidence(workId)).toEqual({
        ok: false, reason: "pull request author is finn-gotako[bot], expected jade-gotako[bot]",
      });
      expect(store.getWork(workId)!.prNumber).toBeNull();
    });

    test("the pinned author's own change request is not an independent review", async () => {
      const { github, mesh, reconciler } = await pooled();
      github.reviewList = [review({ authorLogin: "jade-gotako[bot]" })];
      await reconciler.tick();
      expect(mesh.jobs("revise").length).toBe(0);
      expect(store.getWork(workId)!.state).toBe("in-review");
    });

    test("the other author's change request is still a reviewer's review", async () => {
      const { github, mesh, reconciler } = await pooled();
      github.reviewList = [review({ authorLogin: "finn-gotako[bot]" })];
      await reconciler.tick();
      expect(mesh.jobs("revise").length).toBe(0); // finn is not a listed reviewer either
      github.reviewList = [review()]; // cleo, a listed reviewer
      await reconciler.tick();
      expect(mesh.jobs("revise").length).toBe(1);
    });

    /** A work pinned to jade, in review, with the given pull request open on GitHub. */
    async function pooled(open: () => PullRequestInfo = () => jadePr()) {
      pinnedTo("jade");
      const ctx = make(pool);
      // The branch carries the work ID, so the pull request is built only after the work exists.
      ctx.github.prByBranch = open();
      await ctx.reconciler.collectEvidence(workId);
      store.setState(workId, "in-review");
      await ctx.reconciler.tick();
      return ctx;
    }

    test("a work whose pinned author has no GitHub actor fails closed", async () => {
      pinnedTo("jade");
      const { github, reconciler } = make({ ...pool, authorActorByAgent: { finn: "finn-gotako[bot]" } });
      github.prByBranch = jadePr();
      const r = await reconciler.collectEvidence(workId);
      expect(r.ok).toBe(false);
      expect((r as { reason: string }).reason).toContain("no GitHub actor");
      expect(store.getWork(workId)!.prNumber).toBeNull();
    });

    test("a work blocked only by the author mismatch is verified on the next pass without an operator", async () => {
      pinnedTo("jade");
      const { github, mesh, reconciler } = make(pool);
      github.prByBranch = jadePr();
      store.setState(workId, "blocked", "no verified pull request: pull request author is jade-gotako[bot], expected finn-gotako[bot]");
      await reconciler.tick();
      const w = store.getWork(workId)!;
      expect([w.state, w.prNumber, w.prHead]).toEqual(["in-review", 12, HEAD1]);
      expect(mesh.jobs("review").length).toBe(1);
      expect(store.listEvents(workId).some((event) => event.kind === "actor-mismatch-recovered")).toBe(true);
    });

    test("a work blocked by the publish fallback with the author mismatch also recovers", async () => {
      pinnedTo("jade");
      const { github, mesh, reconciler } = make(pool);
      github.prByBranch = jadePr();
      const mismatch = verifyPullRequest(store.getWork(workId)!, jadePr()!, { base: "master", authorActor: "finn-gotako[bot]" });
      expect(mismatch.ok).toBe(false);
      store.setState(workId, "blocked", `${PUBLISH_FALLBACK_NO_PR_PREFIX}${(mismatch as { reason: string }).reason}`);
      await reconciler.tick();
      expect(store.getWork(workId)!.state).toBe("in-review");
      expect(mesh.jobs("review").length).toBe(1);
    });

    test("the recovery recognises exactly the reasons the consumer writes for an author mismatch", () => {
      const reason = "pull request author is jade-gotako[bot], expected finn-gotako[bot]";
      expect(isActorMismatchBlock(`${NO_VERIFIED_PR_PREFIX}${reason}`)).toBe(true);
      expect(isActorMismatchBlock(`${PUBLISH_FALLBACK_NO_PR_PREFIX}${reason}`)).toBe(true);
      expect(isActorMismatchBlock(`${NO_VERIFIED_PR_PREFIX}pull request base is dev, expected master`)).toBe(false);
      expect(isActorMismatchBlock(reason)).toBe(false);
      expect(isActorMismatchBlock(null)).toBe(false);
    });

    test("a blocked work whose pull request is by a third actor stays blocked", async () => {
      pinnedTo("jade");
      const { github, mesh, reconciler } = make(pool);
      github.prByBranch = jadePr({ authorLogin: "someone-else" });
      const reason = "no verified pull request: pull request author is jade-gotako[bot], expected finn-gotako[bot]";
      store.setState(workId, "blocked", reason);
      await reconciler.tick();
      expect(store.getWork(workId)!.state).toBe("blocked");
      expect(store.getWork(workId)!.blockedReason).toBe(reason);
      expect(mesh.jobs("review").length).toBe(0);
    });

    const MISMATCH = "no verified pull request: pull request author is jade-gotako[bot], expected finn-gotako[bot]";

    test("a newer block written while GitHub answers is left untouched by the recovery", async () => {
      pinnedTo("jade");
      const { github, mesh, reconciler } = make(pool);
      store.setState(workId, "blocked", MISMATCH);
      github.findPullRequest = async () => {
        store.setState(workId, "blocked", "approval changed"); // decided while the lookup was in flight
        return jadePr();
      };
      await reconciler.tick();
      const w = store.getWork(workId)!;
      expect([w.state, w.blockedReason, w.prNumber]).toEqual(["blocked", "approval changed", null]);
      expect(store.listOutbox(workId)).toEqual([]);
      expect(mesh.jobs("review").length).toBe(0);
      expect(store.listEvents(workId).some((event) => event.kind === "actor-mismatch-recovered")).toBe(false);
    });

    test("a work that ran another session while GitHub answers is left for the next pass, even if blocked the same way", async () => {
      pinnedTo("jade");
      const { github, mesh, reconciler } = make(pool);
      store.setState(workId, "blocked", MISMATCH);
      const generation = store.getWork(workId)!.generation;
      github.findPullRequest = async () => {
        // A newer session started and ended blocked with the same reason: same state and reason, a new generation.
        store.setState(workId, "queued");
        const reserved = store.reserveSession(workId, { jobId: "job-x", claimId: "claim-x" });
        if (!reserved.ok) throw new Error("reserve failed");
        store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 1, stopCause: "done" });
        store.setState(workId, "blocked", MISMATCH);
        return jadePr();
      };
      await reconciler.tick();
      const w = store.getWork(workId)!;
      expect(w.generation).toBe(generation + 1);
      expect([w.state, w.blockedReason, w.prNumber]).toEqual(["blocked", MISMATCH, null]);
      expect(store.listOutbox(workId)).toEqual([]);
      github.findPullRequest = async () => jadePr();
      await reconciler.tick(); // read afresh on the next pass, it recovers
      expect(store.getWork(workId)!.state).toBe("in-review");
      expect(mesh.jobs("review").length).toBe(1);
    });

    test("a pull request whose head differs from the work's recorded head does not recover it", async () => {
      pinnedTo("jade");
      const { github, mesh, reconciler } = make(pool);
      store.recordPullRequest(workId, { number: 12, head: HEAD2, url: "https://github.com/rfcclub/anima/pull/12" });
      store.setState(workId, "blocked", MISMATCH);
      github.prByBranch = jadePr(); // the branch moved on to HEAD1 after the work was blocked
      await reconciler.tick();
      const w = store.getWork(workId)!;
      expect([w.state, w.blockedReason, w.prHead]).toEqual(["blocked", MISMATCH, HEAD2]);
      expect(store.listOutbox(workId)).toEqual([]);
      expect(mesh.jobs("review").length).toBe(0);
    });

    test("a pull request on the work's recorded head recovers it", async () => {
      pinnedTo("jade");
      const { github, mesh, reconciler } = make(pool);
      store.recordPullRequest(workId, { number: 12, head: HEAD1.toUpperCase(), url: "https://github.com/rfcclub/anima/pull/12" });
      store.setState(workId, "blocked", MISMATCH);
      github.prByBranch = jadePr();
      await reconciler.tick();
      expect(store.getWork(workId)!.state).toBe("in-review");
      expect(mesh.jobs("review").length).toBe(1);
    });

    test("a merged pull request does not recover a blocked work", async () => {
      pinnedTo("jade");
      const { github, mesh, reconciler } = make(pool);
      github.prByBranch = jadePr({ state: "closed", merged: true });
      store.setState(workId, "blocked", MISMATCH);
      await reconciler.tick();
      const w = store.getWork(workId)!;
      expect([w.state, w.blockedReason, w.prNumber]).toEqual(["blocked", MISMATCH, null]);
      expect(store.listOutbox(workId)).toEqual([]);
      expect(mesh.jobs("review").length).toBe(0);
    });

    test("the recovery and its review operation are committed together: a failed enqueue leaves the work blocked", async () => {
      pinnedTo("jade");
      const { github, mesh, reconciler } = make(pool);
      github.prByBranch = jadePr();
      store.setState(workId, "blocked", MISMATCH);
      const enqueue = store.enqueueOutbox.bind(store);
      let failing = true;
      store.enqueueOutbox = (entry) => {
        if (failing) { failing = false; throw new Error("disk I/O error"); }
        return enqueue(entry);
      };
      await reconciler.tick();
      const blocked = store.getWork(workId)!;
      expect([blocked.state, blocked.blockedReason, blocked.prNumber]).toEqual(["blocked", MISMATCH, null]);
      expect(store.listOutbox(workId)).toEqual([]);
      await reconciler.tick(); // the next pass recovers it whole
      expect(store.getWork(workId)!.state).toBe("in-review");
      expect(mesh.jobs("review").length).toBe(1);
    });

    test("a recovered review is in the durable outbox and survives a restart before the gateway takes it", async () => {
      const dir = mkdtempSync(join(tmpdir(), "work-reconciler-"));
      const file = join(dir, "work.db");
      try {
        store.close();
        store = WorkStore.open(file, { rootBase: "/w" });
        workId = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({ author: "jade" }) }).work.workId;
        store.setState(workId, "blocked", MISMATCH);
        const first = make(pool);
        first.github.prByBranch = jadePr();
        first.mesh.failNext = "before"; // the gateway is down when the recovery runs
        await first.reconciler.tick();
        expect(first.mesh.byKey.size).toBe(0);
        expect(store.listOutbox(workId).map((o) => [o.key, o.purpose, o.status]))
          .toEqual([[`review:${workId}:12@${HEAD1}`, "review", "pending"]]);

        // the process restarts: a new store on the same file, a new reconciler
        store.close();
        store = WorkStore.open(file, { rootBase: "/w" });
        const second = make(pool);
        second.github.current = jadePr();
        clock += 61_000; // past the retry time
        await second.reconciler.tick();
        expect(second.mesh.jobs("review").map((job) => job.input.idempotencyKey)).toEqual([`review:work:${workId}:12@${HEAD1}`]);
        expect(store.listOutbox(workId).map((o) => o.status)).toEqual(["done"]);
        expect(store.getWork(workId)!.state).toBe("in-review");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test("a work blocked for another reason is not retried by the reconciler", async () => {
      pinnedTo("jade");
      const { github, reconciler } = make(pool);
      github.prByBranch = jadePr();
      store.setState(workId, "blocked", "approval changed");
      await reconciler.tick();
      expect(store.getWork(workId)!.state).toBe("blocked");
    });

    test("the review job excludes every author", async () => {
      const { mesh } = await poolInReview();
      expect(mesh.jobs("review")[0]!.input.excluded).toEqual(["finn@anima", "jade@anima"]);
    });

    test("a revise job is eligible only for the author the work is pinned to", async () => {
      const { github, mesh, reconciler } = await poolInReview();
      github.reviewList = [review()];
      await reconciler.tick();
      const revise = mesh.jobs("revise")[0]!.input;
      expect(revise.eligible).toEqual(["jade@anima"]);
      expect(revise.priority).toBeGreaterThan(-10);
    });
  });

  test("a changes-requested review on the current head yields one author-only revise job, however often it is seen", async () => {
    const { github, mesh, reconciler } = await inReview();
    github.reviewList = [review()];
    for (let i = 0; i < 3; i++) await reconciler.tick();
    const revise = mesh.jobs("revise");
    expect(revise.length).toBe(1);
    expect(revise[0]!.input.eligible).toEqual(["finn@anima"]);
    // a pull request that is waiting for its author outranks new work (start-work jobs use -10), so a begun change is finished first
    expect(revise[0]!.input.priority).toBeGreaterThan(-10);
    expect(revise[0]!.input.workRef).toBe(`${workId}.d1d1d1d1d1d1`);
    expect(revise[0]!.input.target).toEqual({ repo: "rfcclub/anima", kind: "pr", number: 12, headSha: HEAD1 });
    expect(store.getWork(workId)!.state).toBe("revising");
  });

  test("a review of a head that is no longer current changes nothing", async () => {
    const { github, mesh, reconciler } = await inReview();
    github.reviewList = [review({ commitId: "c".repeat(40) })];
    await reconciler.tick();
    expect(mesh.jobs("revise").length).toBe(0);
    expect(store.getWork(workId)!.state).toBe("in-review");
  });

  test("the author's own changes-requested review and a stranger's are not independent", async () => {
    const { github, mesh, reconciler } = await inReview();
    github.reviewList = [review({ id: 2, authorLogin: "finn-gotako[bot]" }), review({ id: 3, authorLogin: "random-user", authorType: "User" })];
    await reconciler.tick();
    expect(mesh.jobs("revise").length).toBe(0);
  });

  test("a later approval by the same reviewer on the same head clears an earlier changes-requested", async () => {
    const { github, mesh, reconciler } = await inReview();
    github.reviewList = [review({ id: 1 }), review({ id: 2, state: "APPROVED", submittedAt: "2026-10-22T14:00:00Z" })];
    await reconciler.tick();
    expect(mesh.jobs("revise").length).toBe(0);
  });

  test("after the author pushes a new head the work returns to review and the new head gets its own review job", async () => {
    const { github, mesh, reconciler } = await inReview();
    github.reviewList = [review()];
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("revising");
    github.current = pr({ headSha: HEAD2 });
    github.reviewList = [review()]; // the old review is now stale history
    await reconciler.tick();
    expect(store.getWork(workId)!.prHead).toBe(HEAD2);
    expect(store.getWork(workId)!.state).toBe("in-review");
    expect(mesh.jobs("review").map((j) => j.input.target.headSha).sort()).toEqual([HEAD1, HEAD2]);
    expect(mesh.jobs("revise").length).toBe(1);
  });

  test("a revise session that left the head unchanged is not evidence of a revision", async () => {
    const { github, reconciler } = await inReview();
    github.reviewList = [review()];
    await reconciler.tick();
    github.prByBranch = pr(); // same head as before
    const r = await reconciler.collectEvidence(workId, { revise: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("new commit");
  });

  test("the same unchanged head is fine for a start-work session, whatever the work's state says", async () => {
    const { github, reconciler } = await inReview();
    github.prByBranch = pr();
    expect((await reconciler.collectEvidence(workId)).ok).toBe(true);
  });
});

describe("current-head reconciliation", () => {
  test("actor-mismatch recovery preserves an earlier review's producer binding", async () => {
    const { github, mesh, reconciler } = make();
    const target = { repo: pr().repo, kind: "pr", number: 12, headSha: HEAD1 };
    const dispatchKey = `review:work:${workId}:12@${HEAD1}`;
    const prior = await mesh.enqueue({ type: "review", target, slots: 2, eligible: config.reviewers.map((r) => r.meshId),
      excluded: config.authorMeshIds, expiresAt: clock + 60_000, idempotencyKey: dispatchKey });
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    const key = `review:${workId}:12@${HEAD1}`;
    store.enqueueOutbox({ key, workId, purpose: "review", payload: {
      repo: pr().repo, number: 12, head: HEAD1, bindingVersion: 1,
      dispatchBinding: { version: 1, producer: "enqueuer", key: dispatchKey, jobId: prior.id },
    } });
    store.completeOutbox(key, "superseded");
    store.setState(workId, "blocked", `${NO_VERIFIED_PR_PREFIX}pull request author is finn-gotako[bot], expected someone-else`);
    github.prByBranch = pr();
    const otherProducer = new FakeMesh();
    (mesh as MeshEnqueuer).retrySession = () => ({
      enqueuer: "other@mesh", getJob: (id) => otherProducer.getJob(id), enqueue: (input) => otherProducer.enqueue(input),
    });
    await reconciler.tick();
    expect(otherProducer.jobs("review")).toHaveLength(0);
    expect(store.listOutbox(workId)[0]!.payload).toMatchObject({ dispatchBinding: { producer: "enqueuer", jobId: prior.id } });
    expect(store.listOutbox(workId)[0]!.status).toBe("pending");
  });

  test.each(["blocked", "accepted"] as const)(
    "a terminal local state %s prevents pending review and revise dispatch",
    async (state) => {
      const { mesh, reconciler } = make();
      store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
      for (const purpose of ["review", "revise"] as const) {
        store.enqueueOutbox({
          key: `${purpose}:${workId}:12@${HEAD1}:terminal`,
          workId, purpose, payload: { repo: pr().repo, number: 12, head: HEAD1 },
        });
      }
      store.setState(workId, state);
      await reconciler.tick();
      expect(mesh.jobs("review")).toHaveLength(0);
      expect(mesh.jobs("revise")).toHaveLength(0);
    },
  );

  test.each(["review", "revise"] as const)(
    "a head that moves during priority lookup cannot dispatch a stale %s",
    async (purpose) => {
      const { github, mesh, reconciler } = make();
      store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
      const oldKey = `${purpose}:${workId}:12@${HEAD1}:priority-race`;
      store.enqueueOutbox({
        key: oldKey,
        workId, purpose, payload: { repo: pr().repo, number: 12, head: HEAD1 },
      });
      let reads = 0;
      github.pullRequest = async () => {
        if (++reads === 2) github.current = pr({ headSha: HEAD2, labels: ["orca:high-priority"] });
        return github.current;
      };
      await reconciler.tick();
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(mesh.jobs(purpose)).toHaveLength(0);
      // A single changed head defers the entry until the observer can corroborate and record it.
      expect(store.listOutbox(workId).find((entry) => entry.key === oldKey)!.status).toBe("pending");
      store.setState(workId, "in-review");
      await reconciler.tick();
      expect(store.listOutbox(workId).find((entry) => entry.key === oldKey)!.status).toBe("superseded");
    },
  );

  test.each(["review", "revise"] as const)("an unreadable final head leaves %s dispatch pending", async (purpose) => {
    const { github, mesh, reconciler } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    store.enqueueOutbox({
      key: `${purpose}:${workId}:12@${HEAD1}:final-read`,
      workId, purpose, payload: { repo: pr().repo, number: 12, head: HEAD1 },
    });
    let reads = 0;
    github.pullRequest = async () => {
      if (++reads === 3) throw new Error("final head unavailable");
      return github.current;
    };
    await reconciler.tick();
    expect(mesh.jobs(purpose)).toHaveLength(0);
    expect(store.listOutbox(workId).at(-1)).toMatchObject({ status: "pending", lastError: "final head unavailable" });
  });

  test.each([
    ["review", { merged: undefined }], ["revise", { merged: undefined }],
    ["review", { state: undefined }], ["revise", { state: undefined }],
    ["review", { state: "open", merged: true }], ["revise", { state: "open", merged: true }],
  ] as const)("malformed final pull-request state leaves %s dispatch pending", async (purpose, bad) => {
    const { github, mesh, reconciler } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    store.enqueueOutbox({
      key: `${purpose}:${workId}:12@${HEAD1}:malformed-final`,
      workId, purpose, payload: { repo: pr().repo, number: 12, head: HEAD1 },
    });
    let reads = 0;
    github.pullRequest = async () => ++reads === 3
      ? { ...github.current, ...bad } as unknown as PullRequestInfo : github.current;
    await reconciler.tick();
    expect(mesh.jobs(purpose)).toHaveLength(0);
    expect(store.listOutbox(workId).at(-1)!.status).toBe("pending");
  });

  test("an open but merged pull-request snapshot cannot accept work", async () => {
    const { github, reconciler } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    store.setState(workId, "in-review");
    github.current = pr({ merged: true });
    github.reviewList = [review({ state: "APPROVED" })];
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("in-review");
  });

  test.each(["review", "revise"] as const)("a local work change during priority lookup prevents %s dispatch", async (purpose) => {
    const { github, mesh, reconciler } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    store.enqueueOutbox({
      key: `${purpose}:${workId}:12@${HEAD1}:local-race`,
      workId, purpose, payload: { repo: pr().repo, number: 12, head: HEAD1 },
    });
    let reads = 0;
    github.pullRequest = async () => {
      if (++reads === 2) store.setState(workId, "blocked", "changed during lookup");
      return github.current;
    };
    await reconciler.tick();
    expect(mesh.jobs(purpose)).toHaveLength(0);
    expect(store.listOutbox(workId).at(-1)!.status).toBe("pending");
  });

  test.each(["review", "revise"] as const)("work blocked during priority lookup resumes %s once", async (purpose) => {
    const { github, mesh, reconciler } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    store.enqueueOutbox({
      key: `${purpose}:${workId}:12@${HEAD1}:block-and-resume`,
      workId, purpose, payload: { repo: pr().repo, number: 12, head: HEAD1, bindingVersion: 1 },
    });
    let reads = 0;
    github.pullRequest = async () => {
      if (++reads === 2) store.setState(workId, "blocked", "paused during lookup");
      return github.current;
    };
    await reconciler.tick();
    expect(mesh.jobs(purpose)).toHaveLength(0);
    expect(store.listOutbox(workId).at(-1)!.status).toBe("pending");
    store.setState(workId, "running");
    await reconciler.tick();
    await reconciler.tick();
    expect(mesh.jobs(purpose)).toHaveLength(1);
  });

  test.each(["review", "revise"] as const)("%s dispatch waits for a pinned producer and resumes once", async (purpose) => {
    const { mesh, reconciler } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    const key = `${purpose}:${workId}:12@${HEAD1}:missing-producer`;
    store.enqueueOutbox({ key, workId, purpose, payload: { repo: pr().repo, number: 12, head: HEAD1, bindingVersion: 1 } });
    const session = mesh.retrySession.bind(mesh);
    (mesh as MeshEnqueuer).retrySession = undefined;

    await reconciler.tick();
    expect(mesh.jobs(purpose)).toHaveLength(0);
    expect(store.listOutbox(workId).find((entry) => entry.key === key)).toMatchObject({
      status: "pending", lastError: expect.stringMatching(/producer identity cannot be pinned/i),
    });

    (mesh as MeshEnqueuer).retrySession = session;
    clock += config.retryBackoffMs;
    await reconciler.tick();
    await reconciler.tick();
    expect(mesh.jobs(purpose)).toHaveLength(1);
    expect(store.listOutbox(workId).find((entry) => entry.key === key)?.status).toBe("done");
  });

  test("a checkpointed revision gets exactly one review for a moved head", async () => {
    const { github, mesh, reconciler } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    store.setState(workId, "checkpointed");
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    await reconciler.tick();
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD2]);
    expect(store.getWork(workId)).toMatchObject({ prHead: HEAD2, state: "in-review" });
  });

  test("a move retires both kinds of older pending operations", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "revising");
    store.enqueueOutbox({
      key: `revise:${workId}@${HEAD1}`, workId, purpose: "revise",
      payload: { repo: pr().repo, number: 12, head: HEAD1 },
    });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD2]);
    expect(mesh.jobs("revise")).toEqual([]);
    expect(store.listOutbox(workId).map((entry) => entry.status)).toEqual(["superseded", "superseded", "done"]);
    expect(store.listEvents(workId).filter((event) => event.kind === "head-jobs-retired")).toHaveLength(1);
  });

  test("a retired pending review can dispatch if its head returns", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    await reconciler.tick();
    await reconciler.tick();
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD2, HEAD1]);
  });

  test("a dispatched review is recovered when its head returns", async () => {
    const { github, mesh, reconciler, restart } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    const earlier = mesh.jobs("review")[0]!;
    mesh.jobOverrides.set(earlier.id, { state: "expired", expiresAt: clock - 1 });

    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    await reconciler.tick();
    await restart().tick();
    const jobs = mesh.jobs("review");
    expect(jobs.map((job) => job.input.target.headSha)).toEqual([HEAD1, HEAD2, HEAD1]);
    expect(new Set(jobs.map((job) => job.input.idempotencyKey)).size).toBe(3);
  });

  test("a returned expired review waits for an active claim, then replaces it once", async () => {
    const { github, mesh, reconciler, restart } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    const earlier = mesh.jobs("review")[0]!;
    const claim = {
      id: "active-claim", jobId: earlier.id, worker: config.reviewers[0]!.meshId,
      state: "active" as const, leaseExpiresAt: clock + 120_000, evidenceRef: null,
    };
    mesh.jobOverrides.set(earlier.id, { state: "expired", expiresAt: clock - 1, claims: [claim] });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    await reconciler.tick();
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD1, HEAD2]);
    expect(store.listOutbox(workId).at(-1)!.status).toBe("pending");
    expect(store.listOutbox(workId).at(-1)!.lastError).toContain(config.reviewers[0]!.meshId);
    expect(store.listOutbox(workId).at(-1)!.lastError).toContain("active");

    mesh.jobOverrides.set(earlier.id, {
      state: "expired", expiresAt: clock - 1, claims: [{ ...claim, state: "lost" }],
    });
    clock += config.retryBackoffMs;
    await restart().tick();
    await restart().tick();
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD1, HEAD2, HEAD1]);
    expect(store.listOutbox(workId).at(-1)!.status).toBe("done");
  });

  test("a returned review with an inconsistent active claimant remains pending", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    const earlier = mesh.jobs("review")[0]!;
    mesh.jobOverrides.set(earlier.id, {
      claims: [
        ...config.reviewers.map((reviewer, index) => ({
          id: `failed-${index}`, jobId: earlier.id, worker: reviewer.meshId,
          state: "failed" as const, leaseExpiresAt: clock - 1, evidenceRef: null,
        })),
        { id: "unexpected-active", jobId: earlier.id, worker: "other@anima",
          state: "active" as const, leaseExpiresAt: clock + 120_000, evidenceRef: null },
      ],
    });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    await reconciler.tick();
    expect(mesh.jobs("review")).toHaveLength(2);
    const pending = store.listOutbox(workId).filter((entry) => entry.status === "pending");
    expect(pending).toHaveLength(1);
    expect(pending[0]!.lastError).toContain("active claim");
    expect(pending[0]!.lastError).toContain("other@anima");
    expect(pending[0]!.lastError).toContain("active");
  });

  test("a returned review whose prior claim ended gets one replacement", async () => {
    const { github, mesh, reconciler, restart } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    const earlier = mesh.jobs("review")[0]!;
    const claim = {
      id: "finished-claim", jobId: earlier.id, worker: config.reviewers[0]!.meshId,
      state: "active" as const, leaseExpiresAt: clock + 120_000, evidenceRef: null,
    };
    mesh.jobOverrides.set(earlier.id, { state: "expired", expiresAt: clock - 1, claims: [claim] });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    mesh.jobOverrides.set(earlier.id, {
      state: "expired", expiresAt: clock - 1, claims: [{ ...claim, state: "lost" }],
    });
    github.current = pr();
    await reconciler.tick();
    await restart().tick();
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD1, HEAD2, HEAD1]);
    expect(store.listOutbox(workId).at(-1)!.status).toBe("done");
  });

  test("a returned reported job has an active claim and does not start a replacement", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    const earlier = mesh.jobs("review")[0]!;
    mesh.jobOverrides.set(earlier.id, {
      state: "reported",
      claims: [{
        id: "active-claim", jobId: earlier.id, worker: config.reviewers[0]!.meshId,
        state: "active", leaseExpiresAt: clock + 120_000, evidenceRef: null,
      }],
    });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    await reconciler.tick();
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD1, HEAD2]);
    expect(store.listOutbox(workId).at(-1)!.status).toBe("pending");
  });

  test("a changed Mesh producer cannot duplicate a returned active review", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    const earlier = mesh.jobs("review")[0]!;
    mesh.jobOverrides.set(earlier.id, { claims: [{
      id: "active-claim", jobId: earlier.id, worker: config.reviewers[0]!.meshId,
      state: "active", leaseExpiresAt: clock + 120_000, evidenceRef: null,
    }] });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    const otherProducer = new FakeMesh();
    (mesh as MeshEnqueuer).retrySession = () => ({
      enqueuer: "other@mesh",
      enqueue: (input) => otherProducer.enqueue(input),
      getJob: (id) => otherProducer.getJob(id),
    });
    github.current = pr();
    await reconciler.tick();
    expect(otherProducer.jobs("review")).toHaveLength(0);
  });

  test("a changed Mesh producer cannot duplicate a returned active revision", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    github.reviewList = [review()];
    mesh.failNext = "after"; // The revision was enqueued but the response was lost.
    await reconciler.tick();
    const earlier = mesh.jobs("revise")[0]!;
    expect(earlier).toBeDefined();
    mesh.jobOverrides.set(earlier.id, { claims: [{
      id: "active-claim", jobId: earlier.id, worker: config.authorMeshIds[0]!,
      state: "active", leaseExpiresAt: clock + 120_000, evidenceRef: null,
    }] });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    await reconciler.tick();
    const otherProducer = new FakeMesh();
    mesh.producer = "other@mesh";
    mesh.enqueue = (input) => otherProducer.enqueue(input);
    await reconciler.tick();
    expect(otherProducer.jobs("revise")).toHaveLength(0);
    const pending = store.listOutbox(workId).find((entry) => entry.purpose === "revise" && entry.status === "pending");
    expect(pending?.lastError).toMatch(/producer/i);
  });

  test("a recorded revision is read by ID instead of submitted again", async () => {
    const { mesh, reconciler } = make();
    const target = { repo: pr().repo, kind: "pr", number: 12, headSha: HEAD1 };
    const workRef = `${workId}.${store.getWork(workId)!.approvedDigest.slice(0, 12)}`;
    const dispatchKey = `revise:work:${workId}@${HEAD1}`;
    const prior = await mesh.enqueue({ type: "revise", target, slots: 1, eligible: config.authorMeshIds,
      workRef, expiresAt: clock + 60_000, idempotencyKey: dispatchKey });
    mesh.jobOverrides.set(prior.id, { claims: [{ id: "active", jobId: prior.id, worker: config.authorMeshIds[0]!,
      state: "active", leaseExpiresAt: clock + 60_000, evidenceRef: null }] });
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    store.enqueueOutbox({ key: `revise:${workId}@${HEAD1}`, workId, purpose: "revise", payload: {
      repo: pr().repo, number: 12, head: HEAD1, bindingVersion: 1,
      dispatchBinding: { version: 1, producer: "enqueuer", key: dispatchKey, jobId: prior.id },
    } });
    await reconciler.tick();
    expect(mesh.readJobIds).toContain(prior.id);
    expect(mesh.jobs("revise")).toHaveLength(1);
    expect(store.listOutbox(workId)[0]!.status).toBe("done");
  });

  test("a lost revision response is recovered only within the recorded producer namespace", async () => {
    const { github, mesh, reconciler, restart } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    github.reviewList = [review()];
    mesh.failNext = "after";
    await reconciler.tick();
    const prior = mesh.jobs("revise")[0]!;
    const pending = store.listOutbox(workId).find((entry) => entry.purpose === "revise")!;
    expect(pending.status).toBe("pending");
    expect(pending.payload).toMatchObject({ dispatchBinding: {
      version: 1, producer: "enqueuer", key: prior.input.idempotencyKey,
    } });
    expect((pending.payload as any).dispatchBinding.jobId).toBeUndefined();
    clock += config.retryBackoffMs;
    await restart().tick();
    expect(mesh.jobs("revise")).toHaveLength(1);
    const completed = store.listOutbox(workId).find((entry) => entry.purpose === "revise")!;
    expect(completed.status).toBe("done");
    expect((completed.payload as any).dispatchBinding.jobId).toBe(prior.id);
    expect(store.listEvents(workId).filter((event) => event.kind === "revise-dispatched")).toHaveLength(1);
  });

  test("a replacement PR at the same head cannot claim the earlier PR's revision", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    github.reviewList = [review()];
    mesh.failNext = "after";
    await reconciler.tick();
    const earlier = mesh.jobs("revise")[0]!;
    expect(earlier.input.target.number).toBe(12);

    const replacement = pr({ number: 13, url: "https://github.com/rfcclub/anima/pull/13" });
    github.current = replacement;
    github.pullRequest = async (_repo?: string, number?: number) => number === 12
      ? pr({ state: "closed" }) : replacement;
    expect((await reconciler.collectEvidence(workId)).ok).toBe(true);
    store.setState(workId, "in-review");
    clock += config.retryBackoffMs;
    await reconciler.tick();
    await reconciler.tick();

    const row = store.listOutbox(workId).find((entry) => entry.purpose === "revise")!;
    const revisions = store.listEvents(workId).filter((event) => event.kind === "revise-dispatched");
    expect(revisions.some((event) => (event.detail as { number?: number }).number === 13)).toBe(false);
    expect(mesh.jobs("revise")).toHaveLength(1);
    expect(row.status).toBe("pending");
    expect(row.lastError).toMatch(/identity/i);
    expect((row.payload as any).dispatchBinding.jobId).toBe(earlier.id);
  });

  test("a revision lookup that temporarily fails recovers using the pinned job", async () => {
    const { github, mesh, reconciler, restart } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    github.reviewList = [review()];
    mesh.readError = new Error("job lookup temporarily unavailable");
    await reconciler.tick();

    const prior = mesh.jobs("revise")[0]!;
    const pending = store.listOutbox(workId).find((entry) => entry.purpose === "revise")!;
    expect(pending.status).toBe("pending");
    expect(pending.lastError).toMatch(/temporarily unavailable/);
    expect((pending.payload as any).dispatchBinding.jobId).toBe(prior.id);
    expect(store.listEvents(workId).filter((event) => event.kind === "revise-dispatched")).toHaveLength(0);

    mesh.readError = null;
    clock += config.retryBackoffMs;
    await restart().tick();
    expect(mesh.jobs("revise")).toHaveLength(1);
    expect(mesh.readJobIds.filter((id) => id === prior.id)).toHaveLength(2);
    expect(store.listOutbox(workId).find((entry) => entry.purpose === "revise")!.status).toBe("done");
    expect(store.listEvents(workId).filter((event) => event.kind === "revise-dispatched")).toHaveLength(1);
  });

  test("a returned revision with an inconsistent work reference remains pending", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    github.reviewList = [review()];
    mesh.onGetJob = () => {
      const revision = mesh.jobs("revise")[0];
      if (revision) mesh.jobOverrides.set(revision.id, { workRef: "wrong-work" });
    };
    await reconciler.tick();

    const pending = store.listOutbox(workId).find((entry) => entry.purpose === "revise")!;
    expect(mesh.jobs("revise")).toHaveLength(1);
    expect(pending.status).toBe("pending");
    expect(pending.lastError).toMatch(/inconsistent/i);
    expect(store.listEvents(workId).filter((event) => event.kind === "revise-dispatched")).toHaveLength(0);
  });

  test("a replacement outbox entry is not completed by an earlier revision lookup", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    github.reviewList = [review()];
    const key = `revise:${workId}@${HEAD1}`;
    mesh.onGetJob = () => {
      if (!mesh.jobs("revise").length) return;
      mesh.onGetJob = null;
      store.completeOutbox(key, "superseded");
      store.recordPullRequest(workId, { number: 13, head: HEAD1, url: "https://github.com/rfcclub/anima/pull/13" });
      store.enqueueOutbox({ key, workId, purpose: "revise", payload: {
        repo: pr().repo, number: 13, head: HEAD1, bindingVersion: 1,
      } });
    };
    await reconciler.tick();

    const replacement = store.listOutbox(workId).find((entry) => entry.key === key)!;
    expect((replacement.payload as { number: number }).number).toBe(13);
    expect(replacement.status).toBe("pending");
    expect(mesh.jobs("revise")).toHaveLength(1);
    expect(store.listEvents(workId).filter((event) => event.kind === "revise-dispatched")).toHaveLength(0);
  });

  test("a replacement review entry is not completed or recorded by an earlier job lookup", async () => {
    const { github, mesh, reconciler } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    store.setState(workId, "in-review");
    github.current = pr();
    const key = `review:${workId}:12@${HEAD1}`;
    const meshKey = `review:work:${workId}:12@${HEAD1}`;
    const assignment = [{ meshId: "cleo@anima", level: 2, reason: "free" }];
    const sent = await mesh.enqueue({
      type: "review", target: { repo: pr().repo, kind: "pr", number: 12, headSha: HEAD1 },
      slots: 1, eligible: ["cleo@anima"], excluded: [], expiresAt: clock + 60_000, idempotencyKey: meshKey,
    });
    store.enqueueOutbox({ key, workId, purpose: "review", payload: {
      repo: pr().repo, number: 12, head: HEAD1, bindingVersion: 1, assignment, skipped: [],
      dispatchBinding: { version: 1, producer: mesh.producer, key: meshKey, jobId: sent.id },
    } });
    let interrupted = false;
    mesh.onGetJob = () => {
      interrupted = true;
      mesh.onGetJob = null;
      store.completeOutbox(key, "superseded");
      store.recordPullRequest(workId, { number: 13, head: HEAD1, url: "https://github.com/rfcclub/anima/pull/13" });
      store.enqueueOutbox({ key, workId, purpose: "review", payload: {
        repo: pr().repo, number: 13, head: HEAD1, bindingVersion: 1,
      } });
    };
    await reconciler.tick();

    expect(interrupted).toBe(true);
    const replacement = store.listOutbox(workId).find((entry) => entry.key === key)!;
    expect((replacement.payload as { number: number }).number).toBe(13);
    expect(replacement.status).toBe("pending");
    expect(store.dueRereviewJobs().some((job) => job.jobId === sent.id)).toBe(false);
    expect(store.listEvents(workId).filter((event) => event.kind === "review-assignment")).toHaveLength(0);
  });

  test("a changed review payload during job lookup remains pending", async () => {
    const { github, mesh, reconciler } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    store.setState(workId, "in-review");
    github.current = pr();
    const key = `review:${workId}:12@${HEAD1}`;
    const meshKey = `review:work:${workId}:12@${HEAD1}`;
    const sent = await mesh.enqueue({
      type: "review", target: { repo: pr().repo, kind: "pr", number: 12, headSha: HEAD1 },
      slots: 1, eligible: ["cleo@anima"], excluded: [], expiresAt: clock + 60_000, idempotencyKey: meshKey,
    });
    const payload = {
      repo: pr().repo, number: 12, head: HEAD1, bindingVersion: 1,
      assignment: [{ meshId: "cleo@anima", level: 2, reason: "free" }], skipped: [],
      dispatchBinding: { version: 1, producer: mesh.producer, key: meshKey, jobId: sent.id },
    };
    store.enqueueOutbox({ key, workId, purpose: "review", payload });
    mesh.onGetJob = () => {
      mesh.onGetJob = null;
      expect(store.setOutboxPayload(key, payload, { ...payload, previousUnknown: true })).toBe(true);
    };
    await reconciler.tick();

    expect(store.listOutbox(workId).find((entry) => entry.key === key)!.status).toBe("pending");
    expect(store.dueRereviewJobs().some((job) => job.jobId === sent.id)).toBe(false);
  });

  test("a work state cycle during review job lookup cannot record a stale receipt", async () => {
    const { github, mesh, reconciler } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    store.setState(workId, "in-review");
    github.current = pr();
    const key = `review:${workId}:12@${HEAD1}`;
    const meshKey = `review:work:${workId}:12@${HEAD1}`;
    const sent = await mesh.enqueue({
      type: "review", target: { repo: pr().repo, kind: "pr", number: 12, headSha: HEAD1 },
      slots: 1, eligible: ["cleo@anima"], excluded: [], expiresAt: clock + 60_000, idempotencyKey: meshKey,
    });
    store.enqueueOutbox({ key, workId, purpose: "review", payload: {
      repo: pr().repo, number: 12, head: HEAD1, bindingVersion: 1,
      assignment: [{ meshId: "cleo@anima", level: 2, reason: "free" }], skipped: [],
      dispatchBinding: { version: 1, producer: mesh.producer, key: meshKey, jobId: sent.id },
    } });
    mesh.onGetJob = () => {
      mesh.onGetJob = null;
      store.setState(workId, "blocked", "operator review");
      store.setState(workId, "in-review");
    };
    await reconciler.tick();

    expect(store.listOutbox(workId).find((entry) => entry.key === key)!.status).toBe("pending");
    expect(store.dueRereviewJobs().some((job) => job.jobId === sent.id)).toBe(false);
    expect(store.listEvents(workId).filter((event) => event.kind === "review-assignment")).toHaveLength(0);
  });

  test("a superseded legacy revision remains unbound and pending on reactivation", async () => {
    const { mesh, reconciler } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    const key = `revise:${workId}@${HEAD1}`;
    store.enqueueOutbox({ key, workId, purpose: "revise", payload: { repo: pr().repo, number: 12, head: HEAD1 } });
    store.completeOutbox(key, "superseded");
    store.enqueueOutbox({ key, workId, purpose: "revise", payload: { repo: pr().repo, number: 12, head: HEAD1, bindingVersion: 1 } });
    await reconciler.tick();
    expect(mesh.jobs("revise")).toHaveLength(0);
    expect(store.listOutbox(workId)[0]).toMatchObject({ status: "pending", lastError: expect.stringMatching(/origin|binding/i) });
  });

  test("a returned legacy review without producer provenance stays pending with a diagnostic", async () => {
    const { github, mesh, reconciler } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    store.setState(workId, "in-review");
    const legacyKey = `review:${workId}:12@${HEAD1}`;
    store.enqueueOutbox({
      key: legacyKey, workId, purpose: "review",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD1 },
    });
    store.completeOutbox(legacyKey);
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    await reconciler.tick();
    expect(mesh.jobs("review").filter((job) => job.input.target.headSha === HEAD1)).toHaveLength(0);
    const pending = store.listOutbox(workId).find((entry) => entry.status === "pending");
    expect(pending?.lastError).toMatch(/origin|provenance|binding/i);
  });

  test("a producer change after a lost review response never submits the key to the new producer", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    mesh.failNext = "after";
    await reconciler.tick();
    const otherProducer = new FakeMesh();
    mesh.producer = "other@mesh";
    mesh.enqueue = (input) => otherProducer.enqueue(input);
    clock += config.retryBackoffMs;
    await reconciler.tick();
    expect(otherProducer.jobs("review")).toHaveLength(0);
    expect(store.listOutbox(workId)[0]!.lastError).toMatch(/producer/i);
  });

  test("a returned head reuses a review that can still run", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    const earlier = mesh.jobs("review")[0]!;
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    await reconciler.tick();
    await reconciler.tick();
    expect(mesh.readJobIds).toContain(earlier.id);
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD1, HEAD2]);
    expect(store.listOutbox(workId).every((entry) => entry.status === "done")).toBe(true);
  });

  test("a returned head replacement preserves high priority", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    mesh.jobOverrides.set(mesh.jobs("review")[0]!.id, { state: "expired", expiresAt: clock - 1 });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr({ labels: ["orca:high-priority"] });
    await reconciler.tick();
    const replacement = mesh.jobs("review").at(-1)!;
    expect(replacement.input.target.headSha).toBe(HEAD1);
    expect(replacement.input.priority).toBe(HIGH_PRIORITY);
  });

  test("a returned head does not treat its mapped author's review as an independent verdict", async () => {
    store.close();
    store = WorkStore.open(":memory:", { rootBase: "/w" });
    workId = store.createWork({
      repo: "rfcclub/anima", issue: 7, approvedDigest: "d1d1d1d1d1d1",
      config: loadWorkConfig({ author: "jade" }),
    }).work.workId;
    store.setState(workId, "running");
    const pool: ReconcilerConfig = {
      ...config, authorMeshIds: ["finn@anima", "jade@anima"],
      authorMeshIdByAgent: { finn: "finn@anima", jade: "jade@anima" },
      authorActorByAgent: { finn: "finn-gotako[bot]", jade: "jade-gotako[bot]" },
    };
    const { github, mesh, reconciler } = make(pool);
    github.prByBranch = pr({ authorLogin: "jade-gotako[bot]" });
    github.current = pr({ authorLogin: "jade-gotako[bot]" });
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    const earlier = mesh.jobs("review")[0]!;
    mesh.jobOverrides.set(earlier.id, { state: "reported" });
    github.current = pr({ headSha: HEAD2, authorLogin: "jade-gotako[bot]" });
    await reconciler.tick();
    github.current = pr({ authorLogin: "jade-gotako[bot]" });
    github.reviewList = [review({ state: "APPROVED", authorLogin: "jade-gotako[bot]" })];
    await reconciler.tick();
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD1, HEAD2, HEAD1]);
  });

  test.each(["active", "reported", "completed"] as const)(
    "a returned head reuses a review with %s work",
    async (state) => {
      const { github, mesh, reconciler } = make();
      github.prByBranch = pr();
      await reconciler.collectEvidence(workId);
      store.setState(workId, "in-review");
      await reconciler.tick();
      const earlier = mesh.jobs("review")[0]!;
      mesh.jobOverrides.set(earlier.id, state === "active" ? {
        claims: config.reviewers.map((reviewer, index) => ({
          id: `claim-${index}`, jobId: earlier.id, worker: reviewer.meshId,
          state: index === 0 ? "active" : "failed", leaseExpiresAt: clock + 100,
          evidenceRef: null,
        })),
      } : { state });
      if (state !== "active") github.reviewList = [review({ state: "APPROVED" })];
      github.current = pr({ headSha: HEAD2 });
      await reconciler.tick();
      github.current = pr();
      await reconciler.tick();
      expect(mesh.readJobIds).toContain(earlier.id);
      expect(mesh.jobs("review")).toHaveLength(2);
    },
  );

  test("a completed review with no standing verdict is replaced on return", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    const earlier = mesh.jobs("review")[0]!;
    mesh.jobOverrides.set(earlier.id, { state: "completed" });
    github.reviewList = [review({ state: "DISMISSED" })];
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    await reconciler.tick();
    expect(mesh.readJobIds).toContain(earlier.id);
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD1, HEAD2, HEAD1]);
  });

  test("repeated return to a head replaces each completed review without reusing a key", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    mesh.jobOverrides.set(mesh.jobs("review")[0]!.id, { state: "completed" });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    mesh.jobOverrides.set(mesh.jobs("review")[1]!.id, { state: "completed" });
    github.current = pr();
    await reconciler.tick();
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD1, HEAD2, HEAD1]);
    mesh.jobOverrides.set(mesh.jobs("review")[2]!.id, { state: "completed" });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    await reconciler.tick();
    expect(store.listOutbox(workId).filter((entry) => entry.status === "pending")).toEqual([]);
    const jobs = mesh.jobs("review");
    expect(jobs.map((job) => job.input.target.headSha)).toEqual([HEAD1, HEAD2, HEAD1, HEAD2, HEAD1]);
    expect(new Set(jobs.map((job) => job.input.idempotencyKey)).size).toBe(5);
  });

  test("a completed review is not replaced when its GitHub verdict cannot be read", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    mesh.jobOverrides.set(mesh.jobs("review")[0]!.id, { state: "reported" });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    const readReviews = github.reviews.bind(github);
    github.reviews = async () => { throw new Error("review lookup unavailable"); };
    await reconciler.tick();
    expect(mesh.jobs("review")).toHaveLength(2);
    const pending = store.listOutbox(workId).filter((entry) => entry.status === "pending");
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ attempts: 1, retryAt: clock + config.retryBackoffMs, lastError: "review lookup unavailable" });
    github.reviews = readReviews;
    clock += config.retryBackoffMs - 1;
    await reconciler.tick();
    expect(mesh.jobs("review")).toHaveLength(2);
    expect(store.listOutbox(workId).find((entry) => entry.key === pending[0]!.key)?.status).toBe("pending");
    clock += 1;
    await reconciler.tick();
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD1, HEAD2, HEAD1]);
    expect(store.listOutbox(workId).find((entry) => entry.key === pending[0]!.key)?.status).toBe("done");
  });

  test("a returned head replaces a queued job after all eligible reviewers failed", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    const earlier = mesh.jobs("review")[0]!;
    mesh.jobOverrides.set(earlier.id, {
      claims: config.reviewers.map((reviewer, index) => ({
        id: `claim-${index}`, jobId: earlier.id, worker: reviewer.meshId,
        state: "failed", leaseExpiresAt: clock - 1, evidenceRef: null,
      })),
    });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    await reconciler.tick();
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD1, HEAD2, HEAD1]);
  });

  test("reviews reported during a non-atomic job lookup do not trigger a duplicate", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    const earlier = mesh.jobs("review")[0]!;
    // Mesh can read state=queued immediately before its separate claims read sees both reports.
    mesh.jobOverrides.set(earlier.id, {
      claims: config.reviewers.map((reviewer, index) => ({
        id: `claim-${index}`, jobId: earlier.id, worker: reviewer.meshId,
        state: "reported", leaseExpiresAt: clock, evidenceRef: `review-${index}`,
      })),
    });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.reviewList = [review({ state: "APPROVED" })];
    github.current = pr();
    await reconciler.tick();
    expect(mesh.readJobIds).toContain(earlier.id);
    expect(mesh.jobs("review")).toHaveLength(2);
  });

  test("reports observed during a non-atomic lookup with no standing verdict are replaced", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    const earlier = mesh.jobs("review")[0]!;
    mesh.jobOverrides.set(earlier.id, {
      claims: config.reviewers.map((reviewer, index) => ({
        id: `claim-${index}`, jobId: earlier.id, worker: reviewer.meshId,
        state: "reported", leaseExpiresAt: clock, evidenceRef: `review-${index}`,
      })),
    });
    github.reviewList = [review({ state: "DISMISSED" })];
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    await reconciler.tick();
    expect(mesh.readJobIds).toContain(earlier.id);
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD1, HEAD2, HEAD1]);
  });

  test("reported claims in a non-atomic lookup defer when the verdict cannot be read", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    const earlier = mesh.jobs("review")[0]!;
    mesh.jobOverrides.set(earlier.id, {
      claims: config.reviewers.map((reviewer, index) => ({
        id: `claim-${index}`, jobId: earlier.id, worker: reviewer.meshId,
        state: "reported", leaseExpiresAt: clock, evidenceRef: `review-${index}`,
      })),
    });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    github.reviews = async () => { throw new Error("review lookup unavailable"); };
    await reconciler.tick();
    expect(mesh.jobs("review")).toHaveLength(2);
    expect(store.listOutbox(workId).filter((entry) => entry.status === "pending")).toHaveLength(1);
  });

  test.each(["unavailable", "mismatched", "malformed", "missing target"] as const)("a %s previous job defers a returned review", async (problem) => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    const earlier = mesh.jobs("review")[0]!;
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    if (problem === "unavailable") mesh.readError = new Error("gateway lookup unavailable");
    else if (problem === "mismatched") mesh.jobOverrides.set(earlier.id, { target: { repo: "other/repo", kind: "pr", number: 12, headSha: HEAD1 } });
    else if (problem === "missing target") mesh.jobOverrides.set(earlier.id, { target: undefined });
    else mesh.jobOverrides.set(earlier.id, { eligible: null });
    github.current = pr();
    await reconciler.tick();
    expect(mesh.jobs("review")).toHaveLength(2);
    expect(store.listOutbox(workId).filter((entry) => entry.status === "pending")).toHaveLength(1);
  });

  test("a lost replacement response reuses the same job after restart", async () => {
    const { github, mesh, reconciler, restart } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    mesh.jobOverrides.set(mesh.jobs("review")[0]!.id, { state: "expired", expiresAt: clock - 1 });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    mesh.failNewAfter = true;
    await reconciler.tick();
    expect(mesh.jobs("review")).toHaveLength(3);
    expect(store.listOutbox(workId).filter((entry) => entry.status === "pending")).toHaveLength(1);
    clock += config.retryBackoffMs;
    await restart().tick();
    expect(mesh.jobs("review")).toHaveLength(3);
    expect(store.listOutbox(workId).every((entry) => entry.status === "done")).toBe(true);
  });

  test("an unusable persisted replacement advances and survives another lost response", async () => {
    const { github, mesh, reconciler, restart } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    mesh.jobOverrides.set(mesh.jobs("review")[0]!.id, { state: "expired", expiresAt: clock - 1 });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    mesh.failNewAfter = true;
    await reconciler.tick();
    const firstReplacement = mesh.jobs("review").at(-1)!;
    expect(mesh.jobs("review")).toHaveLength(3);
    mesh.jobOverrides.set(firstReplacement.id, { state: "expired", expiresAt: clock - 1 });

    clock += config.retryBackoffMs;
    mesh.failNewAfter = true;
    await restart().tick();
    expect(mesh.jobs("review")).toHaveLength(4);
    const secondReplacement = mesh.jobs("review").at(-1)!;
    expect(secondReplacement.input.idempotencyKey).not.toBe(firstReplacement.input.idempotencyKey);
    expect(store.listOutbox(workId).filter((entry) => entry.status === "pending")).toHaveLength(1);

    clock += config.retryBackoffMs;
    await restart().tick();
    expect(mesh.jobs("review")).toHaveLength(4);
    expect(store.listOutbox(workId).every((entry) => entry.status === "done")).toBe(true);
  });

  test("stale dispatch-key updates cannot overwrite a newer key", () => {
    const key = `review:${workId}:12@${HEAD1}:return:test`;
    store.enqueueOutbox({
      key, workId, purpose: "review",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD1, previousDispatchKey: "old" },
    });
    expect(store.setPendingReviewDispatchKey(key, "new", undefined)).toBe(true);
    expect(store.setPendingReviewDispatchKey(key, "stale", undefined)).toBe(false);
    expect((store.listOutbox(workId)[0]!.payload as { dispatchKey?: string }).dispatchKey).toBe("new");
  });

  test("overlapping returned-head reconciles enqueue one replacement", async () => {
    const { github, mesh, reconciler, restart } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    const original = mesh.jobs("review")[0]!;
    mesh.jobOverrides.set(original.id, { state: "expired", expiresAt: clock - 1 });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    mesh.readError = new Error("temporarily unavailable");
    await reconciler.tick();
    mesh.readError = null;
    clock += config.retryBackoffMs;

    const readJob = mesh.getJob.bind(mesh);
    let waiting = 0;
    let release!: () => void;
    const bothReading = new Promise<void>((resolve) => { release = resolve; });
    mesh.getJob = async (id) => {
      const job = await readJob(id);
      if (id === original.id) {
        waiting += 1;
        if (waiting === 2) release();
        await bothReading;
      }
      return job;
    };
    await Promise.all([reconciler.tick(), restart().tick()]);
    expect(waiting).toBe(2);
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD1, HEAD2, HEAD1]);
    expect(store.listOutbox(workId).every((entry) => entry.status === "done")).toBe(true);
  });

  test("a lost response followed by another head move resolves the attempted job on return", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    mesh.jobOverrides.set(mesh.jobs("review")[0]!.id, { state: "expired", expiresAt: clock - 1 });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    mesh.failNewAfter = true;
    await reconciler.tick();
    const replacement = mesh.jobs("review").at(-1)!;
    expect(mesh.jobs("review")).toHaveLength(3);
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    await reconciler.tick();
    expect(mesh.readJobIds).toContain(replacement.id);
    expect(mesh.jobs("review")).toHaveLength(3);
  });

  test("a head that moves during the prior-job lookup does not dispatch a stale replacement", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    mesh.jobOverrides.set(mesh.jobs("review")[0]!.id, { state: "expired", expiresAt: clock - 1 });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    const originalId = mesh.jobs("review")[0]!.id;
    mesh.readJobIds.length = 0;
    mesh.onGetJob = () => { github.current = pr({ headSha: HEAD2 }); };
    await reconciler.tick();
    expect(mesh.readJobIds[0]).toBe(originalId);
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD1, HEAD2]);
    const staleKey = store.listOutbox(workId).at(-1)!.key;
    expect(store.listOutbox(workId).find((entry) => entry.key === staleKey)!.status).toBe("pending");
    await reconciler.tick();
    expect(store.listOutbox(workId).find((entry) => entry.key === staleKey)!.status).toBe("superseded");
  });

  test("a stored head that changes during the prior-job lookup prevents replacement", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    mesh.jobOverrides.set(mesh.jobs("review")[0]!.id, { state: "expired", expiresAt: clock - 1 });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    const originalId = mesh.jobs("review")[0]!.id;
    mesh.readJobIds.length = 0;
    mesh.onGetJob = () => store.recordPullRequest(workId, { number: 12, head: HEAD2, url: pr().url });
    await reconciler.tick();
    expect(mesh.readJobIds[0]).toBe(originalId);
    expect(mesh.jobs("review")).toHaveLength(2);
    expect(store.listOutbox(workId).at(-1)!.status).toBe("superseded");
  });

  test("repeated returns inspect the latest dispatched review", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await reconciler.tick();
    const first = mesh.jobs("review")[0]!;
    mesh.jobOverrides.set(first.id, { state: "expired", expiresAt: clock - 1 });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    await reconciler.tick();
    const replacement = mesh.jobs("review").at(-1)!;
    expect(replacement.id).not.toBe(first.id);
    mesh.jobOverrides.set(replacement.id, { state: "expired", expiresAt: clock - 1 });
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    github.current = pr();
    await reconciler.tick();
    expect(mesh.readJobIds).toContain(replacement.id);
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD1, HEAD2, HEAD1, HEAD1]);
  });

  test("a failing head lookup defers dispatch and records the lookup error", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr();
    await reconciler.collectEvidence(workId);
    store.setState(workId, "revising");
    store.enqueueOutbox({
      key: `revise:${workId}@${HEAD1}`, workId, purpose: "revise",
      payload: { repo: pr().repo, number: 12, head: HEAD1, bindingVersion: 1 },
    });
    const pullRequest = github.pullRequest.bind(github);
    github.pullRequest = async () => { throw new Error("head lookup unavailable"); };
    await reconciler.tick();
    expect(mesh.byKey.size).toBe(0);
    expect(store.listOutbox(workId).map((entry) => entry.lastError)).toEqual([
      "head lookup unavailable", "head lookup unavailable",
    ]);
    github.pullRequest = pullRequest;
    clock += config.retryBackoffMs;
    await reconciler.tick();
    expect(mesh.jobs("review")).toHaveLength(1);
    expect(mesh.jobs("revise")).toHaveLength(1);
  });

  test("an already recorded head with a missing review entry is repaired", async () => {
    const { mesh, reconciler } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: pr().url });
    store.setState(workId, "in-review");
    await reconciler.tick();
    await reconciler.tick();
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([HEAD1]);
  });
});

describe("auto merge", () => {
  async function inReview() {
    const ctx = make();
    ctx.github.prByBranch = pr();
    await ctx.reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    await ctx.reconciler.tick(); // no reviews yet: nothing to merge
    return ctx;
  }
  function approved(github: FakeGitHub) {
    github.reviewList = [review({ state: "APPROVED" })];
    github.checksList = [{ name: "ci", state: "SUCCESS" }];
  }

  test("an approval on the current head with green checks and no open threads merges once", async () => {
    const { github, reconciler } = await inReview();
    approved(github);
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([{ repo: "rfcclub/anima", number: 12, head: HEAD1 }]);
    expect(store.listEvents(workId).some((event) => event.kind === "merge-requested")).toBe(true);
    await reconciler.tick();
    expect(github.mergeCalls.length).toBe(1);
  });

  test("pending or failing checks block the merge", async () => {
    for (const state of ["IN_PROGRESS", "FAILURE", "PENDING", "CANCELLED"]) {
      const { github, reconciler } = await inReview();
      approved(github);
      github.checksList = [{ name: "ci", state }];
      await reconciler.tick();
      expect(github.mergeCalls).toEqual([]);
    }
  });

  test("no checks is not green", async () => {
    const { github, reconciler } = await inReview();
    approved(github);
    github.checksList = [];
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([]);
  });

  test("a check that only skipped is not a green check", async () => {
    const { github, reconciler } = await inReview();
    approved(github);
    github.checksList = [{ name: "ci", state: "SKIPPED" }];
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([]);
  });

  test("unresolved review threads block the merge", async () => {
    const { github, reconciler } = await inReview();
    approved(github);
    github.threads = 1;
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([]);
  });

  test("a draft pull request is not merged", async () => {
    const { github, reconciler } = await inReview();
    approved(github);
    github.current = pr({ draft: true });
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([]);
  });

  test("a standing changes-requested review yields a revise job, not a merge", async () => {
    const { github, mesh, reconciler } = await inReview();
    approved(github);
    github.reviewList = [review({ state: "CHANGES_REQUESTED" }), review({ id: 2, state: "APPROVED", authorLogin: "pia-gotako[bot]" })];
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([]);
    expect(mesh.jobs("revise").length).toBe(1);
  });

  test("a standing change request from outside the configured reviewer set blocks the merge", async () => {
    const { github, reconciler } = await inReview();
    approved(github);
    github.reviewList = [review({ state: "APPROVED" }), review({ id: 2, state: "CHANGES_REQUESTED", authorLogin: "review-bot" })];
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([]);
  });

  describe("configured external reviewers", () => {
    async function withExternal(logins: string[] | undefined) {
      const github = new FakeGitHub();
      const mesh = new FakeMesh();
      const reconciler = new Reconciler({ store, github, mesh, config: { ...config, ...(logins ? { externalReviewers: logins } : {}) }, now: () => clock });
      github.prByBranch = pr();
      await reconciler.collectEvidence(workId);
      store.setState(workId, "in-review");
      await reconciler.tick();
      return { github, mesh, reconciler };
    }

    test("a standing change request from a listed external reviewer on the current head starts a revise", async () => {
      const { github, mesh, reconciler } = await withExternal(["review-bot[bot]"]);
      github.reviewList = [review({ id: 1, state: "APPROVED" }), review({ id: 2, state: "CHANGES_REQUESTED", authorLogin: "review-bot[bot]" })];
      await reconciler.tick();
      expect(mesh.jobs("revise").length).toBe(1);
      expect(store.getWork(workId)!.state).toBe("revising");
    });

    test("the same request from a login that is not listed starts nothing", async () => {
      const { github, mesh, reconciler } = await withExternal(["someone-else"]);
      github.reviewList = [review({ id: 2, state: "CHANGES_REQUESTED", authorLogin: "review-bot[bot]" })];
      await reconciler.tick();
      expect(mesh.jobs("revise").length).toBe(0);
      expect(store.getWork(workId)!.state).toBe("in-review");
    });

    test("without the setting nothing changes (default is empty)", async () => {
      const { github, mesh, reconciler } = await withExternal(undefined);
      github.reviewList = [review({ id: 2, state: "CHANGES_REQUESTED", authorLogin: "review-bot[bot]" })];
      await reconciler.tick();
      expect(mesh.jobs("revise").length).toBe(0);
    });

    test("a change request from a listed login on an older head starts nothing", async () => {
      const { github, mesh, reconciler } = await withExternal(["review-bot[bot]"]);
      github.reviewList = [review({ id: 2, state: "CHANGES_REQUESTED", authorLogin: "review-bot[bot]", commitId: "c".repeat(40) })];
      await reconciler.tick();
      expect(mesh.jobs("revise").length).toBe(0);
    });

    test("an approval by a listed external reviewer alone does not merge", async () => {
      const { github, reconciler } = await withExternal(["review-bot[bot]"]);
      github.reviewList = [review({ id: 2, state: "APPROVED", authorLogin: "review-bot[bot]" })];
      github.checksList = [{ name: "ci", state: "SUCCESS" }];
      await reconciler.tick();
      expect(github.mergeCalls).toEqual([]);
    });
  });

  test("a failed merge is retried only after the backoff", async () => {
    const { github, reconciler } = await inReview();
    approved(github);
    github.mergeError = new Error("branch protection refused");
    await reconciler.tick();
    await reconciler.tick();
    expect(github.mergeAttempts).toBe(1);
    clock += 5 * 60_000 + 1;
    github.mergeError = null;
    await reconciler.tick();
    expect(github.mergeAttempts).toBe(2);
    expect(github.mergeCalls.length).toBe(1);
  });
});

describe("a fallback push is verified against the commit it pushed (rfcclub/anima#726)", () => {
  const PUSHED = "c".repeat(40);
  const ASKED = "d".repeat(40);

  test("defers review while branch and pull request reads disagree on the pushed head", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr({ headSha: PUSHED });
    expect((await reconciler.collectEvidence(workId, { expectHead: PUSHED })).ok).toBe(true);
    store.setState(workId, "in-review");

    // Simulate independent API reads; this does not assert that GitHub actually serves this sequence.
    github.current = pr({ headSha: HEAD1 });
    github.findPullRequest = async () => pr({ headSha: PUSHED });
    await reconciler.tick();
    expect(store.getWork(workId)!.prHead).toBe(PUSHED);
    expect(mesh.jobs("review")).toHaveLength(0);

    github.current = pr({ headSha: PUSHED });
    await reconciler.tick();
    expect(store.getWork(workId)!.prHead).toBe(PUSHED);
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([PUSHED]);
  });

  test("keeps the outbox pending if the head read changes during review dispatch", async () => {
    const { github, mesh, reconciler } = make();
    github.prByBranch = pr({ headSha: PUSHED });
    github.current = github.prByBranch;
    expect((await reconciler.collectEvidence(workId, { expectHead: PUSHED })).ok).toBe(true);
    store.setState(workId, "in-review");
    let reads = 0;
    github.pullRequest = async () => ++reads < 4 ? pr({ headSha: PUSHED }) : pr({ headSha: HEAD1 });

    await reconciler.tick();
    expect(mesh.jobs("review")).toHaveLength(0);
    expect(store.listOutbox(workId).find((entry) => entry.purpose === "review")?.status).toBe("pending");

    github.pullRequest = async () => pr({ headSha: PUSHED });
    await reconciler.tick();
    expect(mesh.jobs("review").map((job) => job.input.target.headSha)).toEqual([PUSHED]);
  });

  /** A work in review on HEAD1 with a revise asked for: a revise session committed ASKED and did not push it. */
  async function revising(sleeps: number[] = []) {
    const ctx = make(config, sleeps);
    ctx.github.prByBranch = pr();
    await ctx.reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    ctx.github.reviewList = [review()];
    await ctx.reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("revising");
    store.setState(workId, "running");
    return ctx;
  }

  test("a head GitHub has not updated yet is read again until it carries the pushed commit", async () => {
    const sleeps: number[] = [];
    const { github, mesh, reconciler } = await revising(sleeps);
    const heads = [pr(), pr(), pr({ headSha: PUSHED })];
    let reads = 0;
    github.findPullRequest = async () => heads[Math.min(reads++, heads.length - 1)]!;

    const r = await reconciler.collectEvidence(workId, { revise: true, expectHead: PUSHED });
    expect(r.ok).toBe(true);
    const w = store.getWork(workId)!;
    expect(w.prHead).toBe(PUSHED);
    // The review is queued in the durable outbox for the pushed head; a tick hands it to Mesh.
    expect(store.listOutbox(workId).map((entry) => entry.key)).toContain(`review:${workId}:12@${PUSHED}`);
    github.current = pr({ headSha: PUSHED });
    await reconciler.tick();
    expect(mesh.jobs("review").map((j) => j.input.target.headSha)).toContain(PUSHED);
  });

  test("every read within the bound showing the old head blocks with a reason naming both commits", async () => {
    const sleeps: number[] = [];
    const { github, mesh, reconciler } = make(config, sleeps);
    github.prByBranch = pr({ headSha: ASKED });
    const r = await reconciler.collectEvidence(workId, { revise: true, expectHead: PUSHED });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toContain(PUSHED);
      expect(r.reason).toContain(ASKED);
    }
    expect(sleeps.length).toBe(4);
    expect(store.getWork(workId)!.prHead).toBeNull();
    expect(mesh.jobs("review").length).toBe(0);
  });

  test("a start-work fallback whose pull request the first lookup misses is found within the bound", async () => {
    const { github, mesh, reconciler } = make();
    let reads = 0;
    github.findPullRequest = async () => (reads++ === 0 ? null : pr({ headSha: PUSHED }));
    const r = await reconciler.collectEvidence(workId, { expectHead: PUSHED });
    expect(r.ok).toBe(true);
    expect(store.getWork(workId)!.prHead).toBe(PUSHED);
    expect(store.listOutbox(workId).map((entry) => entry.key)).toEqual([`review:${workId}:12@${PUSHED}`]);
    github.current = pr({ headSha: PUSHED });
    await reconciler.tick();
    expect(mesh.jobs("review").length).toBe(1);
  });

  test("a head that is neither the recorded head nor the pushed commit is not accepted", async () => {
    const { github, reconciler } = make();
    github.prByBranch = pr({ headSha: ASKED });
    const r = await reconciler.collectEvidence(workId, { expectHead: PUSHED });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain(ASKED);
  });

  test("a guard that throws during the re-reads records nothing and queues nothing", async () => {
    const { github, mesh, reconciler } = make();
    let reads = 0;
    github.findPullRequest = async () => { reads++; return reads === 1 ? pr() : pr({ headSha: PUSHED }); };
    let calls = 0;
    const guard = () => { if (++calls > 1) throw new Error("lease lost"); };
    await expect(reconciler.collectEvidence(workId, { expectHead: PUSHED, guard })).rejects.toThrow("lease lost");
    expect(store.getWork(workId)!.prHead).toBeNull();
    expect(mesh.jobs("review").length).toBe(0);
  });

  test("a work blocked for an invisible fallback head recovers on its own once the head is the pushed commit", async () => {
    const { github, mesh, reconciler } = make();
    store.recordPullRequest(workId, { number: 12, head: HEAD1, url: "https://github.com/rfcclub/anima/pull/12" });
    store.setState(workId, "blocked", `${PUBLISH_FALLBACK_NO_PR_PREFIX}${fallbackHeadNotVisible(PUSHED, HEAD1)}`);
    github.current = pr({ headSha: PUSHED });
    await reconciler.tick();
    const w = store.getWork(workId)!;
    expect([w.state, w.prHead]).toEqual(["in-review", PUSHED]);
    expect(mesh.jobs("review").length).toBe(1);
    expect(store.listEvents(workId).some((e) => e.kind === "fallback-head-recovered")).toBe(true);
  });

  test("the fallback head block is told apart from an author mismatch block", () => {
    const reason = `${PUBLISH_FALLBACK_NO_PR_PREFIX}${fallbackHeadNotVisible(PUSHED, HEAD1)}`;
    expect(isFallbackHeadBlock(reason)).toBe(true);
    expect(isFallbackHeadBlock(`${NO_VERIFIED_PR_PREFIX}${fallbackHeadNotVisible(PUSHED, HEAD1)}`)).toBe(true);
    expect(isFallbackHeadBlock("publish fallback head not visible: pushed c, GitHub head a")).toBe(false);
    expect(isFallbackHeadBlock(`${NO_VERIFIED_PR_PREFIX}no pull request from branch work/7-w1`)).toBe(false);
    expect(isFallbackHeadBlock(null)).toBe(false);
    // An author-mismatch block is never a fallback head block, and the other way round (rfcclub/anima#714, #726).
    expect(isFallbackHeadBlock(`${NO_VERIFIED_PR_PREFIX}pull request author is x, expected y`)).toBe(false);
    expect(isActorMismatchBlock(reason)).toBe(false);
  });

  test("a lookup that returns nothing mid-retry is read again, never dereferenced", async () => {
    const { github, reconciler } = make();
    let reads = 0;
    github.findPullRequest = async () => (reads++ === 1 ? null : pr({ headSha: PUSHED }));
    const r = await reconciler.collectEvidence(workId, { expectHead: PUSHED });
    expect(r.ok).toBe(true);
    expect(store.getWork(workId)!.prHead).toBe(PUSHED);
  });

  test("a start-work fallback whose pull request never appears blocks with its pushed commit and recovers on its own", async () => {
    const { github, mesh, reconciler } = make();
    github.findPullRequest = async () => null;
    const r = await reconciler.collectEvidence(workId, { expectHead: PUSHED });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const reason = `${PUBLISH_FALLBACK_NO_PR_PREFIX}${r.reason}`;
      // The block keeps the pushed commit, so a later tick can recognise it and recover the work.
      expect(isFallbackHeadBlock(reason)).toBe(true);
      expect(fallbackPushedHead(reason)).toBe(PUSHED);
      store.setState(workId, "blocked", reason);
    }
    expect(mesh.jobs("review").length).toBe(0);
    github.findPullRequest = async () => pr({ headSha: PUSHED });
    github.current = pr({ headSha: PUSHED });
    await reconciler.tick();
    const w = store.getWork(workId)!;
    expect([w.state, w.prHead]).toEqual(["in-review", PUSHED]);
    expect(mesh.jobs("review").length).toBe(1);
    expect(store.listEvents(workId).some((e) => e.kind === "fallback-head-recovered")).toBe(true);
  });

  test("a lookup that takes longer than the whole bound stops the re-reads", async () => {
    const sleeps: number[] = [];
    const { github, reconciler } = make(config, sleeps);
    github.findPullRequest = async () => { clock += 9_000; return pr({ headSha: ASKED }); };
    const r = await reconciler.collectEvidence(workId, { expectHead: PUSHED });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toContain(PUSHED);
      expect(r.reason).toContain(ASKED);
    }
    // The 60 s GitHub read timeout is inside the bound only if the deadline, not just the sleeps, stops the loop.
    expect(sleeps.length).toBe(0);
    expect(store.getWork(workId)!.prHead).toBeNull();
  });

  test("a slow read that returns the pushed head after the bound is not accepted as evidence", async () => {
    const { github, mesh, reconciler } = make();
    // The read itself outlives the whole bound: even though it would return the pushed commit, it cannot be evidence.
    github.findPullRequest = async () => { clock += 9_000; return pr({ headSha: PUSHED }); };
    const r = await reconciler.collectEvidence(workId, { expectHead: PUSHED });
    expect(r.ok).toBe(false);
    expect(store.getWork(workId)!.prHead).toBeNull();
    expect(store.listOutbox(workId)).toEqual([]);
    expect(mesh.jobs("review").length).toBe(0);
  });

  test("a hung lookup is abandoned at the bound instead of outliving it", async () => {
    const github = new FakeGitHub();
    const mesh = new FakeMesh();
    // A GitHub that never answers: without a deadline around the read itself this test would never finish.
    github.findPullRequest = () => new Promise<PullRequestInfo>(() => {});
    const reconciler = new Reconciler({
      store, github, mesh, config, now: () => clock, headDeadlineMs: 25,
      sleep: async () => {},
    });
    const started = Date.now();
    const r = await reconciler.collectEvidence(workId, { expectHead: PUSHED });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toContain(PUSHED);
      expect(isFallbackHeadBlock(`${PUBLISH_FALLBACK_NO_PR_PREFIX}${r.reason}`)).toBe(true);
    }
    // A read the bound abandoned is never evidence: nothing recorded, nothing queued.
    expect(store.getWork(workId)!.prHead).toBeNull();
    expect(store.listOutbox(workId)).toEqual([]);
    expect(mesh.jobs("review").length).toBe(0);
  });

  test("a lookup that fails once is retried inside the bound, and a later success is evidence", async () => {
    const { github, mesh, reconciler } = make();
    let reads = 0;
    github.findPullRequest = async () => {
      reads += 1;
      if (reads === 1) throw new Error("gh: HTTP 502");
      return pr({ headSha: PUSHED });
    };
    const r = await reconciler.collectEvidence(workId, { expectHead: PUSHED });
    expect(r.ok).toBe(true);
    expect(store.getWork(workId)!.prHead).toBe(PUSHED);
    github.current = pr({ headSha: PUSHED });
    await reconciler.tick();
    expect(mesh.jobs("review").length).toBe(1);
  });

  test("lookups that keep failing are not evidence of a push and the block names the pushed commit", async () => {
    const { github, mesh, reconciler } = make();
    github.findPullRequest = async () => { throw new Error("gh: timeout"); };
    const r = await reconciler.collectEvidence(workId, { expectHead: PUSHED });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toContain(PUSHED);
      expect(isFallbackHeadBlock(`${PUBLISH_FALLBACK_NO_PR_PREFIX}${r.reason}`)).toBe(true);
    }
    expect(store.getWork(workId)!.prHead).toBeNull();
    expect(store.listOutbox(workId)).toEqual([]);
    expect(mesh.jobs("review").length).toBe(0);
  });

  test("a guard that throws after a failed lookup still records nothing", async () => {
    const { github, mesh, reconciler } = make();
    github.findPullRequest = async () => { throw new Error("gh: timeout"); };
    let calls = 0;
    const guard = () => { if (++calls > 1) throw new Error("lease lost"); };
    await expect(reconciler.collectEvidence(workId, { expectHead: PUSHED, guard })).rejects.toThrow("lease lost");
    expect(store.getWork(workId)!.prHead).toBeNull();
    expect(store.listOutbox(workId)).toEqual([]);
    expect(mesh.jobs("review").length).toBe(0);
  });

  test("a failing lookup without a fallback push is an error, not a block", async () => {
    const { github, reconciler } = make();
    github.findPullRequest = async () => { throw new Error("gh: timeout"); };
    await expect(reconciler.collectEvidence(workId)).rejects.toThrow("gh: timeout");
  });

  test("a work blocked this way stays blocked while the head is not the pushed commit", async () => {
    const { github, mesh, reconciler } = make();
    const reason = `${PUBLISH_FALLBACK_NO_PR_PREFIX}${fallbackHeadNotVisible(PUSHED, HEAD1)}`;
    store.setState(workId, "blocked", reason);
    github.prByBranch = pr({ headSha: HEAD2 });
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("blocked");
    expect(store.getWork(workId)!.blockedReason).toBe(reason);
    expect(mesh.jobs("review").length).toBe(0);
  });
});

describe("stale change requests (issue 731)", () => {
  const TWO_HOURS = 7_200_000;
  const kinds = (kind: string) => store.listEvents(workId).filter((e) => e.kind === kind);
  const delivered = (reviewer: string, head = HEAD1) =>
    kinds("contact-delivered").filter((e) => (e.detail as any).login === reviewer && (e.detail as any).head === head);
  const ownerTold = (reviewer: string, head = HEAD1) =>
    kinds("owner-notified").filter((e) => (e.detail as any).login === reviewer && (e.detail as any).head === head);

  function rig(
    over: Partial<ReconcilerConfig> = {},
    contacts: Array<{ meshId: string; content: string }> = [],
    opts: { sender?: (input: { meshId: string; content: string; messageId: string }) => Promise<void>; ownerMeshId?: string | null | (() => string | null) } = {},
  ) {
    const github = new FakeGitHub();
    const mesh = new FakeMesh();
    const send = opts.sender ?? (async (input: { meshId: string; content: string }) => { contacts.push({ meshId: input.meshId, content: input.content }); });
    const build = () => new Reconciler({
      store, github, mesh, config: { ...config, ...over }, now: () => clock,
      ...(opts.sender === undefined && opts.ownerMeshId === null ? {} : { contact: async (input) => send(input) }),
      ...(opts.ownerMeshId === null ? {} : { ownerMeshId: opts.ownerMeshId ?? "loop@anima" }),
    });
    return { github, mesh, reconciler: build(), restart: build, contacts };
  }

  /** In review with the head's review job already run and the reviewer contact confirmed delivered at `clock`. */
  async function inReview(
    over: Partial<ReconcilerConfig> = {},
    contacts: Array<{ meshId: string; content: string }> = [],
    opts: { sender?: (input: { meshId: string; content: string; messageId: string }) => Promise<void>; ownerMeshId?: string | null | (() => string | null) } = {},
  ) {
    const ctx = rig(over, contacts, opts);
    ctx.github.prByBranch = pr();
    await ctx.reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    // A standing change request is already there, so this tick asks the reviewer directly and confirms the delivery.
    ctx.github.reviewList = [standingCleo()];
    await ctx.reconciler.tick();
    return ctx;
  }
  function approved(github: FakeGitHub) {
    github.reviewList = [review({ id: 2, state: "APPROVED", authorLogin: "pia-gotako[bot]" })];
    github.checksList = [{ name: "ci", state: "SUCCESS" }];
  }
  const piaApproval = () => review({ id: 2, state: "APPROVED", authorLogin: "pia-gotako[bot]" });
  /** Posted long before any contact the harness records, so the reviewer stays silent on the head. */
  const standingCleo = () => review({ id: 1, state: "CHANGES_REQUESTED", authorLogin: "cleo-gotako[bot]", submittedAt: "1970-01-01T00:00:00Z" });

  test("past the deadline the merge still waits while the revise job for this head is outstanding", async () => {
    const { reconciler, github, mesh } = await inReview();
    const revise = mesh.jobs("revise");
    expect(revise.length).toBe(1);
    mesh.jobStates.set(revise[0]!.id, "queued");
    approved(github);
    github.reviewList = [standingCleo(), piaApproval()];
    clock += TWO_HOURS;
    await reconciler.tick();
    expect(github.mergeCalls.length).toBe(0);
    // Once the author's revise job is finished, the same head merges.
    mesh.jobStates.set(revise[0]!.id, "reported");
    clock += 60_000;
    await reconciler.tick();
    expect(github.mergeCalls.length).toBe(1);
  });

  test("a standing change request is put to its reviewer once per head, and only a confirmed delivery starts the clock", async () => {
    const { reconciler, contacts, github } = await inReview();
    expect(delivered("cleo-gotako[bot]").length).toBe(1);
    expect(contacts.map((c) => c.meshId)).toEqual(["cleo@anima"]);
    expect(contacts[0]!.content).toContain("12");
    expect(contacts[0]!.content.toLowerCase()).not.toContain("token");
    // A contact alone never waives: the approval gate still applies.
    approved(github);
    github.reviewList = [standingCleo(), piaApproval()];
    clock += TWO_HOURS;
    await reconciler.tick();
    expect(github.mergeCalls.length).toBe(1);
  });

  test("after the deadline an unanswered change request no longer blocks; the merge still needs an approval", async () => {
    const { github, reconciler } = await inReview();
    approved(github);
    github.reviewList = [standingCleo(), piaApproval()];
    clock += TWO_HOURS - 1;
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([]);

    clock += 1;
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([{ repo: "rfcclub/anima", number: 12, head: HEAD1 }]);
    expect(kinds("merge-requested").length).toBe(1);
    expect((kinds("merge-requested")[0]!.detail as any).ignoredChangeRequests).toEqual(["cleo-gotako[bot]"]);
  });

  test("before the deadline the same change request still starts a revise and blocks the merge", async () => {
    const { github, mesh, reconciler } = await inReview();
    approved(github);
    github.reviewList = [standingCleo(), piaApproval()];
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([]);
    expect(mesh.jobs("revise").length).toBe(1);
  });

  test("without a confirmed delivery the change request keeps blocking however old it is", async () => {
    // A contact that always fails: the entry is retried and nothing is ever recorded as delivered.
    const { github, mesh, reconciler } = await inReview({}, [], { sender: async () => { throw new Error("mesh down"); } });
    approved(github);
    github.reviewList = [standingCleo(), piaApproval()];
    clock += 10 * TWO_HOURS;
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([]);
    expect(delivered("cleo-gotako[bot]")).toEqual([]);
    expect(kinds("owner-notified")).toEqual([]);
    expect(mesh.jobs("revise").length).toBe(1);
    expect(store.listOutbox(workId).some((e) => e.purpose === "contact" && e.status === "pending")).toBe(true);
  });

  test("no contact sender at all: nothing is waived and the change request keeps blocking", async () => {
    const { github, mesh, reconciler } = await inReview({}, [], { sender: async () => { throw new Error("unused"); }, ownerMeshId: null });
    const noSender = new Reconciler({ store, github, mesh, config, now: () => clock, ownerMeshId: "loop@anima" });
    approved(github);
    github.reviewList = [standingCleo(), piaApproval()];
    clock += 10 * TWO_HOURS;
    await noSender.tick();
    expect(github.mergeCalls).toEqual([]);
    expect(kinds("contact-delivered")).toEqual([]);
    expect(kinds("owner-notified")).toEqual([]);
    expect(mesh.jobs("revise").length).toBe(1);
  });

  test("after the sender recovers, the contact is delivered and the deadline runs from that delivery", async () => {
    let down = true;
    const { github, reconciler, restart } = await inReview({}, [], {
      sender: async () => { if (down) throw new Error("mesh down"); },
    });
    approved(github);
    github.reviewList = [standingCleo(), piaApproval()];
    clock += 10 * TWO_HOURS;
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([]);
    down = false;
    clock += 61_000; // past the outbox retry backoff
    await restart().tick(); // retries the pending contact; the delivery is recorded at this clock
    expect(delivered("cleo-gotako[bot]").length).toBe(1);
    expect(github.mergeCalls).toEqual([]); // the clock has just started
    clock += TWO_HOURS;
    await restart().tick();
    expect(github.mergeCalls.length).toBe(1);
  });

  test("a newer review by the silent reviewer on the head decides by its own state", async () => {
    const { github, reconciler } = await inReview();
    approved(github);
    // a change request submitted after the contact blocks again
    github.reviewList = [
      review({ id: 1, state: "CHANGES_REQUESTED", authorLogin: "cleo-gotako[bot]", submittedAt: "1970-01-01T00:00:00Z" }),
      review({ id: 3, state: "CHANGES_REQUESTED", authorLogin: "cleo-gotako[bot]", submittedAt: new Date(clock + 1_000).toISOString() }),
      piaApproval(),
    ];
    clock += TWO_HOURS;
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([]);
  });

  test("an approval by the reviewer who was asked again is just an approval", async () => {
    const { github, reconciler } = await inReview();
    github.reviewList = [
      review({ id: 3, state: "APPROVED", authorLogin: "cleo-gotako[bot]", submittedAt: new Date(clock + 1_000).toISOString() }),
      piaApproval(),
    ];
    github.checksList = [{ name: "ci", state: "SUCCESS" }];
    clock += TWO_HOURS;
    await reconciler.tick();
    expect(github.mergeCalls.length).toBe(1);
  });

  test("a new head restarts the clock for every reviewer", async () => {
    const { github, mesh, reconciler } = await inReview();
    approved(github);
    github.reviewList = [standingCleo(), piaApproval()];
    clock += TWO_HOURS - 1;
    await reconciler.tick();
    // the author pushes a new head
    github.current = pr({ headSha: HEAD2 });
    await reconciler.tick();
    expect(store.getWork(workId)!.prHead).toBe(HEAD2);
    // a fresh change request on the new head is before its own deadline, and nobody has been contacted about it yet
    github.reviewList = [review({ id: 4, commitId: HEAD2, state: "CHANGES_REQUESTED", submittedAt: "1970-01-01T00:00:00Z" }), review({ id: 5, commitId: HEAD2, state: "APPROVED", authorLogin: "pia-gotako[bot]" })];
    clock += TWO_HOURS - 10;
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([]);
    expect(mesh.jobs("revise").some((j) => j.input.target.headSha === HEAD2)).toBe(true);
    // the new head has its own, later delivery: the old head's does not count for it, so the clock restarted
    expect(delivered("cleo-gotako[bot]", HEAD2).length).toBe(1);
    expect((delivered("cleo-gotako[bot]", HEAD2)[0]!.detail as any).at).toBe(clock);
    expect((delivered("cleo-gotako[bot]", HEAD1)[0]!.detail as any).at).toBeLessThan(clock);
    clock += TWO_HOURS - 1;
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([]);
    clock += 1;
    await reconciler.tick();
    expect(github.mergeCalls.length).toBe(1);
  });

  test("a restart repeats no mesh contact and no owner notice", async () => {
    const contacts: Array<{ meshId: string; content: string }> = [];
    const { github, restart } = await inReview({}, contacts);
    approved(github);
    github.reviewList = [standingCleo(), piaApproval()];
    clock += TWO_HOURS;
    await restart().tick();
    const ownerContacts = contacts.filter((c) => c.meshId === "loop@anima");
    expect(ownerContacts.length).toBe(1);
    expect(ownerContacts[0]!.content).toContain("cleo-gotako[bot]");
    expect(ownerContacts[0]!.content).toContain("12");
    expect(ownerContacts[0]!.content).not.toContain("token");
    expect(delivered("cleo-gotako[bot]").length).toBe(1);
    expect(ownerTold("cleo-gotako[bot]").length).toBe(1);
    await restart().tick();
    await restart().tick();
    expect(delivered("cleo-gotako[bot]").length).toBe(1);
    expect(ownerTold("cleo-gotako[bot]").length).toBe(1);
    expect(contacts.filter((c) => c.meshId === "cleo@anima").length).toBe(1);
  });

  /**
   * A crash between the mesh send returning (the receipt is durable) and the outbox entry being marked done: the entry
   * is left pending, so the next tick sees it again. The send and its receipt must never happen twice.
   */
  async function crashAfterReceipts(
    over: Partial<ReconcilerConfig>, bodies: Array<(key: string) => boolean>,
  ) {
    const contacts: Array<{ meshId: string; content: string }> = [];
    const ctx = rig(over, contacts);
    ctx.github.prByBranch = pr();
    await ctx.reconciler.collectEvidence(workId);
    store.setState(workId, "in-review");
    ctx.github.reviewList = [standingCleo()];
    const complete = store.completeOutbox.bind(store);
    store.completeOutbox = (key: string) => {
      if (bodies.some((matches) => matches(key))) throw new Error("crash after the receipt was written");
      complete(key);
    };
    try {
      await ctx.reconciler.tick();
    } finally {
      store.completeOutbox = complete;
    }
    return { ...ctx, contacts };
  }

  test("a contact whose completion was lost is not sent a second time after a restart", async () => {
    const { contacts, restart } = await crashAfterReceipts({}, [(key) => key.startsWith("contact:")]);
    expect(delivered("cleo-gotako[bot]").length).toBe(1);
    expect(contacts.filter((c) => c.meshId === "cleo@anima").length).toBe(1);
    expect(store.listOutbox(workId).some((e) => e.purpose === "contact" && e.status === "pending")).toBe(true);
    clock += 61_000; // past the outbox retry backoff
    await restart().tick();
    expect(contacts.filter((c) => c.meshId === "cleo@anima").length).toBe(1);
    expect(delivered("cleo-gotako[bot]").length).toBe(1);
    // the retried entry is finished, so no tick keeps executing it
    expect(store.listOutbox(workId).some((e) => e.purpose === "contact" && e.status === "pending")).toBe(false);
  });

  test("an owner notice whose completion was lost is not sent a second time after a restart", async () => {
    const { contacts, github, restart } = await crashAfterReceipts(
      { staleChangeRequestMs: 1 },
      [(key) => key.startsWith("owner-notice:")],
    );
    approved(github);
    github.reviewList = [standingCleo(), piaApproval()];
    clock += 2; // past the one-millisecond deadline, so the owner is told
    await restart().tick();
    expect(ownerTold("cleo-gotako[bot]").length).toBe(1);
    const ownerContacts = contacts.filter((c) => c.meshId === "loop@anima").length;
    expect(ownerContacts).toBe(1);
    clock += 61_000;
    await restart().tick();
    await restart().tick();
    expect(contacts.filter((c) => c.meshId === "loop@anima").length).toBe(ownerContacts);
    expect(ownerTold("cleo-gotako[bot]").length).toBe(1);
  });

  test("no owner inbox: the owner notice cannot be delivered, so nothing is waived", async () => {
    const { github, reconciler } = await inReview({}, [], { ownerMeshId: null });
    approved(github);
    github.reviewList = [standingCleo(), piaApproval()];
    clock += 10 * TWO_HOURS;
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([]);
    expect(kinds("owner-notified")).toEqual([]);
  });

  test("an owner inbox registered after startup is used once it exists (rfcclub/anima#734 review)", async () => {
    let inbox: string | null = null;
    const contacts: Array<{ meshId: string; content: string }> = [];
    const { github, reconciler } = await inReview({}, contacts, { ownerMeshId: () => inbox });
    approved(github);
    github.reviewList = [standingCleo(), piaApproval()];
    clock += 10 * TWO_HOURS;
    await reconciler.tick();
    // Not registered yet: nobody is told and nothing is waived.
    expect(kinds("owner-notified")).toEqual([]);
    expect(github.mergeCalls).toEqual([]);
    // The presence registers the loop's inbox; the same runtime now reaches the owner without a restart.
    inbox = "loop@anima";
    clock += 10 * TWO_HOURS;
    await reconciler.tick();
    expect(contacts.some((c) => c.meshId === "loop@anima")).toBe(true);
    expect(kinds("owner-notified").length).toBeGreaterThan(0);
  });

  test("the merge is refused when there is no independent approval, whatever the age of the change request", async () => {
    const { github, reconciler } = await inReview();
    github.checksList = [{ name: "ci", state: "SUCCESS" }];
    github.reviewList = [standingCleo()];
    clock += 10 * TWO_HOURS;
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([]);
  });

  test("several reviewers with one silent: the silent one stops blocking and the other approval merges", async () => {
    const { github, reconciler, contacts } = await inReview({ reviewers: [...config.reviewers, { agent: "rui", meshId: "rui@anima", login: "rui-gotako[bot]" }] });
    github.checksList = [{ name: "ci", state: "SUCCESS" }];
    github.reviewList = [standingCleo(), review({ id: 2, state: "COMMENTED", authorLogin: "pia-gotako[bot]" })];
    clock += TWO_HOURS;
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([]);
    github.reviewList = [standingCleo(), piaApproval()];
    await reconciler.tick();
    expect(github.mergeCalls.length).toBe(1);
    // only the silent reviewer who asked for changes was contacted; the others were not
    expect(contacts.filter((c) => c.meshId !== "loop@anima").map((c) => c.meshId)).toEqual(["cleo@anima"]);
  });

  test("the merge is pinned to the head, so the ruleset's required checks cannot be bypassed", async () => {
    const { github, reconciler } = await inReview();
    github.checksList = [{ name: "ci", state: "SUCCESS" }];
    github.reviewList = [standingCleo(), piaApproval()];
    clock += TWO_HOURS;
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([{ repo: "rfcclub/anima", number: 12, head: HEAD1 }]);
  });

  test("a change request renewed on the same head while the checks were read stops the merge", async () => {
    const { github, reconciler } = await inReview();
    approved(github);
    github.reviewList = [standingCleo(), piaApproval()];
    clock += TWO_HOURS;
    // The reviewer answers on the very same SHA after the head pin was read but before the merge call.
    github.onThreads = () => {
      github.reviewList = [
        review({ id: 1, state: "CHANGES_REQUESTED", authorLogin: "cleo-gotako[bot]", submittedAt: "1970-01-01T00:00:00Z" }),
        review({ id: 3, state: "CHANGES_REQUESTED", authorLogin: "cleo-gotako[bot]", submittedAt: new Date(clock + 1_000).toISOString() }),
        piaApproval(),
      ];
    };
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([]);
  });

  test("a reviewer who replaces the standing change request with an approval during the pass does not block", async () => {
    const { github, reconciler } = await inReview();
    approved(github);
    github.reviewList = [standingCleo(), piaApproval()];
    clock += TWO_HOURS;
    // The reviewer answers with an approval on the same head after the ignored change request was decided but before
    // the merge re-reads the reviews: the fresh read has no standing change request left, so nothing blocks.
    github.onThreads = () => {
      github.reviewList = [
        review({ id: 3, state: "APPROVED", authorLogin: "cleo-gotako[bot]", submittedAt: new Date(clock + 1_000).toISOString() }),
        piaApproval(),
      ];
    };
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([{ repo: "rfcclub/anima", number: 12, head: HEAD1 }]);
  });

  test("an approval withdrawn on the same head while the checks were read stops the merge", async () => {
    const { github, reconciler } = await inReview();
    approved(github);
    github.reviewList = [standingCleo(), piaApproval()];
    clock += TWO_HOURS;
    github.onThreads = () => { github.reviewList = [standingCleo()]; };
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([]);
  });

  test("GitHub returning the reviews out of order does not resurrect a superseded change request", async () => {
    const { github, reconciler } = await inReview();
    github.checksList = [{ name: "ci", state: "SUCCESS" }];
    // The reviewer's newer approval comes back first and the older change request last: the newest review decides.
    github.reviewList = [
      review({ id: 3, state: "APPROVED", authorLogin: "review-bot", submittedAt: new Date(clock + 1_000).toISOString() }),
      piaApproval(),
      review({ id: 1, state: "CHANGES_REQUESTED", authorLogin: "review-bot", submittedAt: "1970-01-01T00:00:00Z" }),
    ];
    clock += TWO_HOURS;
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([{ repo: "rfcclub/anima", number: 12, head: HEAD1 }]);
  });

  test("a change request left on an older head never blocks the current one, however old the reviews are read", async () => {
    const { github, reconciler } = await inReview();
    approved(github);
    github.reviewList = [review({ id: 1, state: "CHANGES_REQUESTED", authorLogin: "review-bot", commitId: HEAD2 }), piaApproval()];
    clock += 10 * TWO_HOURS;
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([{ repo: "rfcclub/anima", number: 12, head: HEAD1 }]);
  });

  test("a pending revise for an older head never blocks the merge on the current head", async () => {
    const { github, reconciler } = await inReview();
    // An operation the lane never got to dispatch, left over from the previous head: it must not hold this head back.
    store.enqueueOutbox({
      key: `revise:${workId}@${HEAD2}`, workId, purpose: "revise",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD2, reviews: [1] },
    });
    approved(github);
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([{ repo: "rfcclub/anima", number: 12, head: HEAD1 }]);
  });

  test("a reviewer already ignored on the head is not asked again on every tick", async () => {
    const { github, reconciler } = await inReview();
    const asked: string[] = [];
    const enqueue = store.enqueueOutbox.bind(store);
    store.enqueueOutbox = (entry) => {
      if (entry.purpose === "contact") asked.push(entry.key);
      return enqueue(entry);
    };
    // A draft keeps the pull request open after the waiver, so later passes re-read the same head.
    github.current = pr({ draft: true });
    github.reviewList = [standingCleo(), piaApproval()];
    clock += TWO_HOURS;
    await reconciler.tick();
    expect(asked.length).toBe(1);
    github.reviewList = [standingCleo(), piaApproval()];
    await reconciler.tick();
    await reconciler.tick();
    expect(asked.length).toBe(1);
  });

  test("a review of a head that only shares a prefix is history: it neither approves nor is waived here", async () => {
    // Same length and the same leading characters as HEAD1, but another commit: matching it to this head would let a
    // standing change request on an unrelated commit be ignored — and its approval counted — after the deadline.
    const near = `${"a".repeat(39)}b`;
    const { github, reconciler, contacts } = await inReview();
    // The setup asked cleo about HEAD1, where her change request stood; nothing here may add to that.
    const askedBefore = contacts.length;
    github.checksList = [{ name: "ci", state: "SUCCESS" }];
    github.reviewList = [
      review({ id: 1, state: "CHANGES_REQUESTED", authorLogin: "cleo-gotako[bot]", commitId: near, submittedAt: "1970-01-01T00:00:00Z" }),
      review({ id: 2, state: "APPROVED", authorLogin: "pia-gotako[bot]", commitId: near }),
    ];
    clock += 10 * TWO_HOURS;
    await reconciler.tick();
    // No independent approval of this head, the near-miss change request is not this head's business, and nobody is
    // contacted about a head no review of theirs is on.
    expect(github.mergeCalls).toEqual([]);
    expect(kinds("merge-requested")).toEqual([]);
    expect(kinds("owner-notified")).toEqual([]);
    expect(contacts.length).toBe(askedBefore);
  });

  test("the waiver is per exact head: an unanswered request on the previous head is not read as this one", async () => {
    const { github, reconciler } = await inReview();
    approved(github);
    // cleo's change request is on HEAD2, which is not this head: it is history, not a request to waive.
    github.reviewList = [
      review({ id: 1, state: "CHANGES_REQUESTED", authorLogin: "cleo-gotako[bot]", commitId: HEAD2, submittedAt: "1970-01-01T00:00:00Z" }),
      piaApproval(),
    ];
    clock += 10 * TWO_HOURS;
    await reconciler.tick();
    expect(github.mergeCalls).toEqual([{ repo: "rfcclub/anima", number: 12, head: HEAD1 }]);
    // the merge did not rely on an ignored change request: nothing of this head was waived
    expect((kinds("merge-requested")[0]!.detail as any).ignoredChangeRequests).toBeUndefined();
  });

  test("a merged pull request accepted with an ignored change request is not flagged for reconciliation", async () => {
    const { github, reconciler } = await inReview();
    github.reviewList = [standingCleo(), piaApproval()];
    clock += TWO_HOURS;
    await reconciler.tick();
    github.current = pr({ state: "closed", merged: true });
    await reconciler.tick();
    expect(store.getWork(workId)!.state).toBe("accepted");
  });
});
