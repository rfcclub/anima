/**
 * rfcclub/anima#736: a review job names the reviewers to ask, chosen by readiness, instead of letting every
 * configured reviewer race for the claim. Level 1 is a reviewer holding a standing change request (their slot
 * stays reserved while they are busy), level 2 is any other free reviewer (picked at random), level 3 is busy,
 * and the author is never eligible.
 */

import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { WorkStore } from "../../src/work/store";
import { loadWorkConfig } from "../../src/work/config";
import { Reconciler, type MeshEnqueuer, type ReconcilerConfig } from "../../src/work/reconciler";
import { chooseReviewers, type ConfiguredReviewer } from "../../src/work/review-assignees";
import type { CheckInfo, PullRequestInfo, ReviewInfo, WorkGitHub } from "../../src/work/evidence";

const HEAD0 = "0".repeat(40);
const head = (n: number) => n.toString(16).padStart(40, "0");

const reviewers: ConfiguredReviewer[] = Array.from({ length: 6 }, (_, i) => ({
  agent: `rev${i + 1}`,
  meshId: `rev${i + 1}@anima`,
  login: `rev${i + 1}-gotako[bot]`,
}));

const config: ReconcilerConfig = {
  base: "master",
  authorActorByAgent: { finn: "finn-gotako[bot]" },
  authorMeshIds: ["finn@anima"],
  reviewers,
  retryBackoffMs: 60_000,
};

/** A reproducible source for the random pick: the selection must repeat under a fixed seed. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
}

describe("chooseReviewers", () => {
  const base = {
    reviewers,
    slots: 2,
    authorMeshIds: ["finn@anima"],
    authorActor: "finn-gotako[bot]",
    standingChangeLogins: [] as string[],
    busy: [] as string[],
    random: () => 0.5,
  };

  test("the author is never eligible, by mesh ID or by actor", () => {
    const choice = chooseReviewers({
      ...base,
      authorMeshIds: ["finn@anima", "rev1@anima"],
      reviewers: [...reviewers, { agent: "finn", meshId: "finn@anima", login: "finn-gotako[bot]" }],
      slots: 10,
    });
    const chosen = choice.chosen.map((c) => c.meshId);
    expect(chosen).not.toContain("finn@anima");
    expect(chosen).not.toContain("rev1@anima");
    const skipped = choice.skipped.filter((s) => s.meshId === "finn@anima" || s.meshId === "rev1@anima");
    expect(skipped.map((s) => s.level)).toEqual([0, 0]);
    expect(skipped.every((s) => s.reason.length > 0)).toBe(true);
  });

  test("a change-request holder who is free is picked first, ahead of free reviewers", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const choice = chooseReviewers({ ...base, standingChangeLogins: ["rev4-gotako[bot]"], random: seeded(seed) });
      expect(choice.chosen.map((c) => c.meshId)).toContain("rev4@anima");
      expect(choice.chosen[0]!.meshId).toBe("rev4@anima");
      expect(choice.chosen[0]!.level).toBe(1);
      expect(choice.chosen).toHaveLength(2);
    }
  });

  test("a busy change-request holder keeps the slot, and the other slot goes to a free reviewer", () => {
    const choice = chooseReviewers({
      ...base, standingChangeLogins: ["rev4-gotako[bot]"], busy: ["rev4@anima"], random: seeded(7),
    });
    expect(choice.chosen.map((c) => c.meshId)).toEqual(["rev4@anima", expect.any(String)]);
    expect(choice.chosen[0]).toMatchObject({ meshId: "rev4@anima", level: 1, reserved: true });
    expect(choice.chosen[1]!.level).toBe(2);
    expect(choice.chosen[1]!.meshId).not.toBe("rev4@anima");
  });

  test("two busy change-request holders never fill both slots while a free reviewer could start", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const choice = chooseReviewers({
        ...base,
        standingChangeLogins: ["rev4-gotako[bot]", "rev5-gotako[bot]"],
        busy: ["rev4@anima", "rev5@anima"],
        random: seeded(seed),
      });
      // one reserved slot waits for a holder; the other goes to a free reviewer so the review still moves
      expect(choice.chosen).toHaveLength(2);
      expect(choice.chosen.filter((c) => c.reserved === true)).toHaveLength(1);
      expect(choice.chosen.filter((c) => c.level === 2)).toHaveLength(1);
      expect(choice.chosen.some((c) => c.level === 3)).toBe(false);
    }
  });

  test("a busy change-request holder never displaces the only free reviewer's slot", () => {
    // One slot and a free reviewer that could start now: the free reviewer takes it, the reservation waits.
    for (let seed = 1; seed <= 20; seed++) {
      const choice = chooseReviewers({
        ...base,
        slots: 1,
        standingChangeLogins: ["rev4-gotako[bot]"],
        busy: ["rev4@anima"],
        random: seeded(seed),
      });
      expect(choice.chosen).toHaveLength(1);
      expect(choice.chosen[0]!.level).toBe(2);
      expect(choice.chosen.some((c) => c.reserved === true)).toBe(false);
    }
  });

  test("with no free reviewer at all, at most one slot is reserved", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const choice = chooseReviewers({
        ...base,
        slots: 3,
        standingChangeLogins: ["rev4-gotako[bot]", "rev5-gotako[bot]", "rev6-gotako[bot]"],
        busy: reviewers.map((r) => r.meshId),
        random: seeded(seed),
      });
      expect(choice.chosen.filter((c) => c.reserved === true)).toHaveLength(1);
      expect(choice.chosen).toHaveLength(1);
    }
  });

  test("busy reviewers are never chosen and are recorded as level 3", () => {
    const busy = ["rev2@anima", "rev3@anima", "rev5@anima"];
    for (let seed = 1; seed <= 20; seed++) {
      const choice = chooseReviewers({ ...base, slots: 10, busy, random: seeded(seed) });
      const chosen = choice.chosen.map((c) => c.meshId);
      expect(chosen).not.toContain("rev2@anima");
      expect(chosen).not.toContain("rev3@anima");
      expect(chosen).not.toContain("rev5@anima");
      expect(choice.skipped.filter((s) => busy.includes(s.meshId)).map((s) => s.level)).toEqual([3, 3, 3]);
    }
  });

  test("nobody qualifying means an empty choice, so no job is created", () => {
    const choice = chooseReviewers({ ...base, busy: reviewers.map((r) => r.meshId) });
    expect(choice.chosen).toEqual([]);
    expect(choice.skipped.every((s) => s.level === 3)).toBe(true);
  });

  test("the free reviewers are spread over repeated jobs, not a fixed few", () => {
    const seen = new Map<string, number>();
    const random = seeded(2024);
    for (let i = 0; i < 60; i++) {
      for (const pick of chooseReviewers({ ...base, random }).chosen) seen.set(pick.meshId, (seen.get(pick.meshId) ?? 0) + 1);
    }
    expect(seen.size).toBe(reviewers.length);
    expect(Math.min(...seen.values())).toBeGreaterThan(5);
  });

  test("the same seed gives the same selection", () => {
    const a = chooseReviewers({ ...base, random: seeded(99) });
    const b = chooseReviewers({ ...base, random: seeded(99) });
    expect(a.chosen.map((c) => c.meshId)).toEqual(b.chosen.map((c) => c.meshId));
  });

  test("an excluded free reviewer is not picked, and the record says why", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const choice = chooseReviewers({
        ...base,
        slots: 2,
        exclude: ["rev2@anima"],
        excludeReasons: { "rev2@anima": "their claim on the earlier job for this head failed" },
        random: seeded(seed),
      });
      expect(choice.chosen.map((c) => c.meshId)).not.toContain("rev2@anima");
      expect(choice.chosen).toHaveLength(2);
      const skipped = choice.skipped.find((s) => s.meshId === "rev2@anima")!;
      expect(skipped.level).toBe(3);
      expect(skipped.reason).toBe("their claim on the earlier job for this head failed");
    }
  });

  test("an exclusion never displaces a change-request holder's reserved slot", () => {
    const choice = chooseReviewers({
      ...base,
      standingChangeLogins: ["rev4-gotako[bot]"],
      busy: ["rev4@anima"],
      exclude: ["rev1@anima"],
      random: seeded(5),
    });
    expect(choice.chosen[0]).toMatchObject({ meshId: "rev4@anima", level: 1, reserved: true });
    expect(choice.chosen.map((c) => c.meshId)).not.toContain("rev1@anima");
    expect(choice.chosen[1]!.level).toBe(2);
  });
});

/**
 * rfcclub/anima#823: a pool reviewer holding the configured number of open reviews is refused, and a pull request
 * already worked by the configured number of pool reviewers offers no further slot to the pool. Reviewers outside
 * the pool are neither counted nor refused, and with no caps set nothing changes.
 */
describe("review load caps", () => {
  const base = {
    reviewers,
    slots: 2,
    authorMeshIds: ["finn@anima"],
    authorActor: "finn-gotako[bot]",
    standingChangeLogins: [] as string[],
    busy: [] as string[],
    random: () => 0.5,
  };

  test("a reviewer holding the cap of open reviews is refused, with a reason naming the limit", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const choice = chooseReviewers({
        ...base,
        loadCap: 2,
        reviewerLoad: { "rev1@anima": 2, "rev2@anima": 1 },
        slots: 10,
        random: seeded(seed),
      });
      const chosen = choice.chosen.map((c) => c.meshId);
      expect(chosen).not.toContain("rev1@anima");
      expect(chosen).toContain("rev2@anima");
      const refused = choice.skipped.find((s) => s.meshId === "rev1@anima")!;
      expect(refused.level).toBe(3);
      expect(refused.reason).toContain("2 open reviews held");
    }
  });

  test("without a load cap the same load is ignored", () => {
    const choice = chooseReviewers({ ...base, reviewerLoad: { "rev1@anima": 9 }, slots: 10 });
    expect(choice.chosen.map((c) => c.meshId)).toContain("rev1@anima");
  });

  test("a pull request already worked by the cap of pool reviewers offers nothing to the pool", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const choice = chooseReviewers({ ...base, perPullRequestCap: 2, poolReviewersOnHead: 2, random: seeded(seed) });
      expect(choice.chosen).toEqual([]);
      expect(choice.skipped.every((s) => s.level === 3)).toBe(true);
      expect(choice.skipped.every((s) => s.reason.includes("2 pool reviewers on this head"))).toBe(true);
    }
  });

  test("an out-of-pool reviewer is still chosen when the pull request cap is reached, and never counted", () => {
    const outside = { agent: "cloud", meshId: "cloud@anima", login: "cloud-review[bot]", pool: false as const };
    for (let seed = 1; seed <= 20; seed++) {
      const choice = chooseReviewers({
        ...base,
        reviewers: [...reviewers, outside],
        perPullRequestCap: 2,
        poolReviewersOnHead: 2,
        loadCap: 1,
        reviewerLoad: { "cloud@anima": 5 },
        slots: 10,
        random: seeded(seed),
      });
      expect(choice.chosen.map((c) => c.meshId)).toEqual(["cloud@anima"]);
    }
  });
});

class FakeGitHub implements WorkGitHub {
  current: PullRequestInfo = request();
  reviewList: ReviewInfo[] = [];
  async findPullRequest() { return this.current; }
  async pullRequest() { return this.current; }
  async reviews() { return this.reviewList; }
  async checks(): Promise<CheckInfo[]> { return [{ name: "ci", state: "SUCCESS" }]; }
  async unresolvedThreads() { return 0; }
}

class FakeMesh implements MeshEnqueuer {
  byKey = new Map<string, { id: string; input: Record<string, any> }>();
  /** What Mesh holds for each job ID, as its `/jobs/:id` read reports it (state and the claims made so far). */
  jobsById = new Map<string, { state: "queued" | "reported" | "completed" | "expired"; claims: Array<{ worker: string; state: string }> }>();
  /** Number of enqueues that fail before the queue accepts one, as a lost response does. */
  failNext = 0;
  attempts: Array<Record<string, any>> = [];
  async enqueue(input: Record<string, any>) {
    this.attempts.push(input);
    if (this.failNext > 0) { this.failNext -= 1; throw new Error("mesh jobs gateway returned 500"); }
    let job = this.byKey.get(input.idempotencyKey);
    if (!job) { job = { id: `job-${this.byKey.size + 1}`, input }; this.byKey.set(input.idempotencyKey, job); }
    if (!this.jobsById.has(job.id)) this.jobsById.set(job.id, { state: "queued", claims: [] });
    return { id: job.id };
  }
  async confirm() {}
  async getJob(jobId: string) {
    const job = this.jobsById.get(jobId);
    if (!job) throw new Error(`job ${jobId} not found`);
    const entry = [...this.byKey.values()].find((candidate) => candidate.id === jobId)!;
    return {
      id: jobId, enqueuer: "anima", type: "review" as const,
      target: { repo: "rfcclub/anima", kind: "pr" as const, number: 12, headSha: entry.input.target.headSha },
      slots: entry.input.slots, expiresAt: 0, state: job.state, createdAt: 0,
      eligible: entry.input.eligible as string[], excluded: [] as string[],
      claims: job.claims.map((claim, index) => ({
        id: `c${index}`, jobId, worker: claim.worker, state: claim.state as never, leaseExpiresAt: 0, evidenceRef: null,
      })),
    };
  }
  reviewJobs() { return [...this.byKey.values()].filter((j) => j.input.type === "review"); }
}

function request(over: Partial<PullRequestInfo> = {}): PullRequestInfo {
  return {
    repo: "rfcclub/anima", number: 12, url: "https://github.com/rfcclub/anima/pull/12", state: "open", merged: false,
    headSha: HEAD0, headRef: "work/7-wabc", baseRef: "master", body: "Closes #7", authorLogin: "finn-gotako[bot]",
    mergeable: true, ...over,
  };
}

function review(over: Partial<ReviewInfo> = {}): ReviewInfo {
  return {
    id: 1, state: "CHANGES_REQUESTED", commitId: HEAD0, authorLogin: "rev4-gotako[bot]", authorType: "Bot",
    url: "https://github.com/rfcclub/anima/pull/12#pullrequestreview-1", submittedAt: "2026-10-22T13:00:00Z", ...over,
  };
}

describe("the review job's eligible list", () => {
  let store: WorkStore;
  let workId: string;
  let clock: number;
  let busy: string[];

  beforeEach(() => {
    store = WorkStore.open(":memory:", { rootBase: "/w" });
    clock = 1_000_000;
    busy = [];
    workId = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({}) }).work.workId;
    store.recordPullRequest(workId, { number: 12, head: HEAD0, url: "https://github.com/rfcclub/anima/pull/12" });
    store.setState(workId, "in-review");
  });
  afterEach(() => store.close());

  function make(random = seeded(11)) {
    const github = new FakeGitHub();
    const mesh = new FakeMesh();
    const reconciler = new Reconciler({ store, github, mesh, config, now: () => clock, busyReviewers: () => busy, random });
    return { github, mesh, reconciler };
  }

  /** A new head arrives, so the reconciler creates that head's review job. */
  async function newHead(n: number, ctx = make()) {
    ctx.github.current = request({ headSha: head(n) });
    await ctx.reconciler.tick();
    return ctx;
  }

  test("SC-1: repeated heads spread the two slots over every free reviewer", async () => {
    const chosen = new Set<string>();
    const perHead = new Set<string>();
    // One source of randomness across heads, as the one long-lived reconciler has: the pick must still move.
    const random = seeded(11);
    for (let n = 1; n <= 20; n++) {
      const { mesh } = await newHead(n, make(random));
      const job = mesh.reviewJobs().at(-1)!.input;
      expect(job.slots).toBe(2);
      expect(job.eligible).toHaveLength(2);
      for (const id of job.eligible) chosen.add(id);
      perHead.add([...job.eligible].sort().join(","));
    }
    expect([...chosen].sort()).toEqual(reviewers.map((r) => r.meshId).sort());
    expect(perHead.size).toBeGreaterThan(2);
    expect(store.listOutbox(workId).every((entry) => entry.status === "done")).toBe(true);
  });

  test("SC-2: a free change-request holder is asked first, on this head and on a new one", async () => {
    const ctx = make();
    ctx.github.reviewList = [review({ commitId: HEAD0 })];
    await newHead(1, ctx);
    const job = ctx.mesh.reviewJobs().at(-1)!.input;
    expect(job.eligible[0]).toBe("rev4@anima");
    // the holder's change request was on an earlier head and is asked to look again on the new one
    expect(job.eligible).toHaveLength(2);
  });

  test("SC-2: a busy change-request holder keeps a reserved slot and the review still moves", async () => {
    busy = ["rev4@anima"];
    const ctx = make();
    ctx.github.reviewList = [review()];
    await newHead(1, ctx);
    const jobs = ctx.mesh.reviewJobs();
    expect(jobs).toHaveLength(1);
    const job = jobs[0]!.input;
    expect(job.eligible).toContain("rev4@anima");
    expect(job.eligible).toHaveLength(2);
    expect(job.slots).toBe(2);
    const event = store.listEvents(workId).filter((e) => e.kind === "review-assignment").at(-1)!;
    const chosen = (event.detail as { chosen: Array<{ meshId: string; level: number; reserved?: true }> }).chosen;
    expect(chosen.find((c) => c.meshId === "rev4@anima")).toMatchObject({ level: 1, reserved: true });
    expect(chosen.find((c) => c.meshId !== "rev4@anima")!.level).toBe(2);
  });

  test("SC-3: a busy reviewer is never in the eligible list, and the author never is", async () => {
    busy = ["rev2@anima", "rev3@anima", "rev5@anima", "rev6@anima", "rev1@anima"];
    for (let n = 1; n <= 6; n++) {
      const { mesh } = await newHead(n);
      const job = mesh.reviewJobs().at(-1)!.input;
      expect(job.eligible).toEqual(["rev4@anima"]);
      expect(job.excluded).toEqual(["finn@anima"]);
    }
  });

  test("SC-4: with nobody free no job is created, and the next slide creates exactly one", async () => {
    busy = reviewers.map((r) => r.meshId);
    const first = make();
    await newHead(1, first);
    expect(first.mesh.reviewJobs()).toHaveLength(0);
    const pending = store.listOutbox(workId);
    expect(pending.map((entry) => entry.status)).toEqual(["pending"]);
    expect(pending[0]!.retryAt).toBeGreaterThan(clock);
    expect(pending[0]!.attempts).toBe(1);

    busy = [];
    await first.reconciler.tick(); // still too early: no slide yet
    expect(store.listOutbox(workId)[0]!.status).toBe("pending");
    clock += 61_000;
    await first.reconciler.tick();
    expect(first.mesh.reviewJobs()).toHaveLength(1);
    expect(store.listOutbox(workId).map((entry) => entry.status)).toEqual(["done"]);
  });

  test("SC-6: the recorded assignment explains every reviewer's level and reason", async () => {
    busy = ["rev1@anima"];
    const ctx = make();
    ctx.github.reviewList = [review()];
    await newHead(1, ctx);
    const event = store.listEvents(workId).filter((e) => e.kind === "review-assignment").at(-1)!;
    const detail = event.detail as {
      head: string;
      chosen: Array<{ meshId: string; level: number; reason: string }>;
      skipped: Array<{ meshId: string; level: number; reason: string }>;
    };
    expect(detail.head).toBe(head(1));
    expect(detail.chosen).toHaveLength(2);
    expect(detail.skipped).toHaveLength(reviewers.length - 2);
    for (const assignment of [...detail.chosen, ...detail.skipped]) {
      expect(typeof assignment.reason).toBe("string");
      expect(assignment.reason.length).toBeGreaterThan(0);
      expect([0, 1, 2, 3]).toContain(assignment.level);
    }
    expect(detail.chosen.find((c) => c.meshId === "rev4@anima")!.level).toBe(1);
    expect(detail.skipped.find((s) => s.meshId === "rev1@anima")).toMatchObject({ level: 3 });
  });

  test("a failed enqueue keeps the chosen list, so the retry sends the same one and records it once", async () => {
    // The first attempt chooses rev4 first, rev1 second (seed 11); the retry must not pick a fresh pair even
    // though readiness has changed in between.
    const ctx = make(seeded(11));
    ctx.mesh.failNext = 1;
    await newHead(1, ctx);
    expect(ctx.mesh.attempts).toHaveLength(1);
    const firstAttempt = ctx.mesh.attempts[0]!;
    expect(store.listOutbox(workId)[0]!.status).toBe("pending");
    // The proposed assignment is on the pending entry before Mesh ever answered, and no audit event is written yet.
    const pending = store.listOutbox(workId)[0]!;
    expect((pending.payload as { assignment?: unknown[] }).assignment).toHaveLength(2);
    expect(store.listEvents(workId).filter((e) => e.kind === "review-assignment")).toHaveLength(0);

    // Readiness changes: everyone is busy now. The retry still sends the list the queue may already hold.
    busy = reviewers.map((r) => r.meshId);
    clock += 61_000;
    await ctx.reconciler.tick();
    expect(ctx.mesh.attempts).toHaveLength(2);
    expect(ctx.mesh.attempts[1]!.eligible).toEqual(firstAttempt.eligible);
    expect(ctx.mesh.reviewJobs()).toHaveLength(1);
    const events = store.listEvents(workId).filter((e) => e.kind === "review-assignment");
    expect(events).toHaveLength(1);
    expect((events[0]!.detail as { chosen: Array<{ meshId: string }> }).chosen.map((c) => c.meshId))
      .toEqual(firstAttempt.eligible);
    expect(store.listOutbox(workId).map((entry) => entry.status)).toEqual(["done"]);
  });

  test("a reserved change-request slot is never silently reassigned when the enqueue has to be retried", async () => {
    // rev4 holds a standing change request and is busy: its slot waits for them. The first enqueue fails.
    busy = ["rev4@anima"];
    const ctx = make(seeded(3));
    ctx.github.reviewList = [review()];
    ctx.mesh.failNext = 1;
    await newHead(1, ctx);
    const firstAttempt = ctx.mesh.attempts[0]!;
    expect(firstAttempt.eligible).toContain("rev4@anima");

    // Readiness flips: the holder is free again and the reviewer that took the other slot is busy. A fresh choice
    // would drop the holder's reservation; the retry must send the list the queue may already hold.
    busy = [firstAttempt.eligible.find((id: string) => id !== "rev4@anima")!];
    clock += 61_000;
    await ctx.reconciler.tick();
    expect(ctx.mesh.attempts).toHaveLength(2);
    expect(ctx.mesh.attempts[1]!.eligible).toEqual(firstAttempt.eligible);
    expect(ctx.mesh.reviewJobs()).toHaveLength(1);
    const events = store.listEvents(workId).filter((e) => e.kind === "review-assignment");
    expect(events).toHaveLength(1);
    const chosen = (events[0]!.detail as { chosen: Array<{ meshId: string; reserved?: true }> }).chosen;
    expect(chosen.find((c) => c.meshId === "rev4@anima")).toMatchObject({ reserved: true });
  });

  test("a moved head lifts a limit block and backfills only its own failed review", async () => {
    const ctx = make(seeded(11));
    await newHead(1, ctx);
    const old = ctx.mesh.reviewJobs()[0]!;
    ctx.mesh.jobsById.get(old.id)!.claims.push({ worker: old.input.eligible[0]!, state: "failed" });
    store.setState(workId, "blocked", "sessions exhausted (2 of 2 used)");

    await newHead(2, ctx);
    expect(store.getWork(workId)!.state).toBe("in-review");
    expect(ctx.mesh.reviewJobs()).toHaveLength(2);
    const current = ctx.mesh.reviewJobs()[1]!;
    expect(current.input.target.headSha).toBe(head(2));
    expect(ctx.mesh.reviewJobs().filter((job) => job.input.idempotencyKey.startsWith("review-backfill:"))).toHaveLength(0);

    ctx.mesh.jobsById.get(current.id)!.claims.push({ worker: current.input.eligible[0]!, state: "failed" });
    clock += 61_000;
    await ctx.reconciler.tick();
    const replacement = ctx.mesh.reviewJobs()[2]!;
    expect(ctx.mesh.reviewJobs()).toHaveLength(3);
    expect(replacement.input.target.headSha).toBe(head(2));
    expect(replacement.input.idempotencyKey).toStartWith("review-backfill:");
  });

  test("a chosen reviewer whose claim died is replaced from the free reviewers, and is never asked again", async () => {
    const ctx = make(seeded(11));
    await newHead(1, ctx);
    const first = ctx.mesh.reviewJobs()[0]!;
    const [firstChoice, other] = first.input.eligible as string[];
    const jobId = first.id;
    // Mesh records the first chosen reviewer's claim as failed; the other reviewer is still working it.
    ctx.mesh.jobsById.get(jobId)!.claims.push({ worker: firstChoice!, state: "failed" });
    clock += 61_000;
    await ctx.reconciler.tick();
    const jobs = ctx.mesh.reviewJobs();
    expect(jobs).toHaveLength(2);
    const replacement = jobs[1]!;
    expect(replacement.input.eligible).toHaveLength(1);
    expect(replacement.input.eligible).not.toContain(firstChoice);
    expect(replacement.input.eligible).not.toContain(other);
    expect(replacement.input.idempotencyKey).toStartWith("review-backfill:");
    // The audit says why the dead reviewer is left out, and one replacement is queued per gap.
    const backfill = store.listEvents(workId).filter((e) => e.kind === "review-backfill").at(-1)!;
    expect(backfill.detail).toMatchObject({ replaced: [firstChoice] });
    clock += 61_000;
    await ctx.reconciler.tick();
    expect(ctx.mesh.reviewJobs()).toHaveLength(2);
  });

  test("a job never asks for more slots than it has eligible reviewers (rfcclub/anima#737 review)", async () => {
    // Only one reviewer is free, so only one can be chosen: a second slot would wait on nobody.
    busy = reviewers.slice(1).map((r) => r.meshId);
    const { mesh } = await newHead(1);
    const job = mesh.reviewJobs().at(-1)!.input;
    expect(job.eligible).toHaveLength(1);
    expect(job.slots).toBe(1);
  });

  test("a pull request that settles on this slide gets no replacement review job (rfcclub/anima#737 review)", async () => {
    const ctx = make(seeded(11));
    await newHead(1, ctx);
    const first = ctx.mesh.reviewJobs()[0]!;
    ctx.mesh.jobsById.get(first.id)!.claims.push({ worker: (first.input.eligible as string[])[0]!, state: "failed" });
    // The same slide that sees the dead claim also sees the pull request closed: nothing is left to review.
    ctx.github.current = request({ headSha: head(1), state: "closed", merged: false });
    clock += 61_000;
    await ctx.reconciler.tick();
    expect(ctx.mesh.reviewJobs()).toHaveLength(1);
    expect(store.listEvents(workId).filter((e) => e.kind === "review-backfill")).toHaveLength(0);
  });

  test("a claim that dies late on an earlier job is replaced even after a later job exists (rfcclub/anima#737 review)", async () => {
    const ctx = make(seeded(11));
    await newHead(1, ctx);
    const first = ctx.mesh.reviewJobs()[0]!;
    const [firstChoice, other] = first.input.eligible as string[];
    // The first job's other reviewer dies now, so a replacement job for that one gap is created...
    ctx.mesh.jobsById.get(first.id)!.claims.push({ worker: other!, state: "failed" });
    clock += 61_000;
    await ctx.reconciler.tick();
    expect(ctx.mesh.reviewJobs()).toHaveLength(2);
    // ...and then the first job's remaining claim dies too, after the replacement already exists.
    ctx.mesh.jobsById.get(first.id)!.claims.push({ worker: firstChoice!, state: "failed" });
    clock += 61_000;
    await ctx.reconciler.tick();
    const jobs = ctx.mesh.reviewJobs();
    expect(jobs).toHaveLength(3);
    const third = jobs[2]!.input;
    expect(third.eligible).not.toContain(firstChoice);
    expect(third.eligible).not.toContain(other);
    const backfill = store.listEvents(workId).filter((e) => e.kind === "review-backfill").at(-1)!;
    expect(backfill.detail).toMatchObject({ replaced: [firstChoice] });
  });

  test("a dead claim on a reported job is still replaced, so its slot does not stay dead", async () => {
    const ctx = make(seeded(17));
    await newHead(1, ctx);
    const first = ctx.mesh.reviewJobs()[0]!;
    const [firstChoice, other] = first.input.eligible as string[];
    // Mesh reports the job (a claim was taken) but the chosen reviewer's claim then died.
    ctx.mesh.jobsById.get(first.id)!.state = "reported";
    ctx.mesh.jobsById.get(first.id)!.claims.push({ worker: firstChoice!, state: "failed" });
    clock += 61_000;
    await ctx.reconciler.tick();
    const jobs = ctx.mesh.reviewJobs();
    expect(jobs).toHaveLength(2);
    expect(jobs[1]!.input.idempotencyKey).toStartWith("review-backfill:");
    expect(jobs[1]!.input.eligible).not.toContain(firstChoice);
    expect(jobs[1]!.input.eligible).not.toContain(other);
  });

  test("a reserved change-request slot is never reassigned when its holder's claim is lost", async () => {
    busy = ["rev4@anima"];
    const ctx = make(seeded(11));
    ctx.github.reviewList = [review()];
    await newHead(1, ctx);
    const job = ctx.mesh.reviewJobs()[0]!;
    expect(job.input.eligible).toContain("rev4@anima");
    // The holder's reserved claim is lost: their slot stays on the queued job, so nothing is replaced.
    ctx.mesh.jobsById.get(job.id)!.claims.push({ worker: "rev4@anima", state: "lost" });
    clock += 61_000;
    await ctx.reconciler.tick();
    expect(ctx.mesh.reviewJobs()).toHaveLength(1);
    expect(store.listEvents(workId).filter((e) => e.kind === "review-backfill")).toHaveLength(0);
  });

  test("a claimant that disappeared leaves a free reviewer's slot replaceable too", async () => {
    const ctx = make(seeded(13));
    await newHead(1, ctx);
    const job = ctx.mesh.reviewJobs()[0]!;
    const chosen = job.input.eligible as string[];
    // Both chosen reviewers' claims died: one replacement job offers two other reviewers, never these two.
    ctx.mesh.jobsById.get(job.id)!.claims.push({ worker: chosen[0]!, state: "released" }, { worker: chosen[1]!, state: "lost" });
    clock += 61_000;
    await ctx.reconciler.tick();
    const replacement = ctx.mesh.reviewJobs()[1]!;
    expect(replacement.input.eligible).toHaveLength(2);
    expect(replacement.input.eligible).not.toContain(chosen[0]);
    expect(replacement.input.eligible).not.toContain(chosen[1]);
  });

  /**
   * rfcclub/anima#823: a reviewer holding the cap of open reviews is refused a new job, one log line names the
   * limit, and closing one of the held pull requests makes it eligible again on the next poll.
   */
  test("a reviewer at the open-review cap is refused, logged, and eligible again once a pull request closes", async () => {
    const held = "rev1@anima";
    // Two other open works, each with a review job handed to rev1.
    for (const n of [20, 21]) {
      const other = store.createWork({ repo: "rfcclub/anima", issue: n, approvedDigest: String(n).padStart(3, "0").repeat(4), config: loadWorkConfig({}) }).work.workId;
      store.recordPullRequest(other, { number: n, head: head(n), url: `https://github.com/rfcclub/anima/pull/${n}` });
      store.setState(other, "in-review");
      store.recordRereviewJob({ jobId: `held-${n}`, repo: "rfcclub/anima", number: n, head: head(n) });
      store.appendEvent(other, "review-assignment", {
        head: head(n), number: n, jobId: `held-${n}`,
        chosen: [{ meshId: held, level: 2, reason: "free and not the author" }], skipped: [],
      });
    }
    const lines: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const log = (_level: "info" | "error", message: string, fields?: Record<string, unknown>) => lines.push({ message, fields });
    const github = new FakeGitHub();
    const mesh = new FakeMesh();
    const capped: ReconcilerConfig = { ...config, reviewerLoadCap: 2 };
    const reconciler = new Reconciler({ store, github, mesh, config: capped, now: () => clock, log, random: seeded(11) });

    github.current = request({ headSha: head(1) });
    await reconciler.tick();
    const refused = lines.filter((line) => line.message === "review claim refused by a load limit");
    expect(refused).toHaveLength(1);
    expect(refused[0]!.fields).toMatchObject({ reviewer: held, limit: "limit: 2 open reviews held" });
    expect(mesh.reviewJobs().at(-1)!.input.eligible).not.toContain(held);

    // One held pull request closes: its work is accepted and its job finished, so rev1 holds one review only.
    const closed = store.listWorks().find((w) => w.issue === 20)!;
    store.setState(closed.workId, "accepted");
    store.finishRereviewJob("held-20");
    clock += 61_000;
    github.current = request({ headSha: head(2) });
    await reconciler.tick();
    expect(mesh.reviewJobs().at(-1)!.input.eligible).toContain(held);
  });

  /**
   * rfcclub/anima#823 review: the pull request being chosen for is not part of a reviewer's load, so rereviewing
   * its new head does not count as taking a third pull request.
   */
  test("a reviewer already on this pull request plus one other is still eligible for this pull request's new head", async () => {
    const held = "rev1@anima";
    const assign = (workId: string, number: number, headSha: string) => store.appendEvent(workId, "review-assignment", {
      head: headSha, number, jobId: `job-${number}`,
      chosen: [{ meshId: held, level: 2, reason: "free and not the author" }], skipped: [],
    });
    // This work is already reviewed by rev1 on an earlier head...
    assign(workId, 12, HEAD0);
    // ...and rev1 holds one other open pull request.
    const other = store.createWork({ repo: "rfcclub/anima", issue: 20, approvedDigest: "020020020020", config: loadWorkConfig({}) }).work.workId;
    store.recordPullRequest(other, { number: 20, head: head(20), url: "https://github.com/rfcclub/anima/pull/20" });
    store.setState(other, "in-review");
    assign(other, 20, head(20));

    const github = new FakeGitHub();
    const mesh = new FakeMesh();
    const capped: ReconcilerConfig = { ...config, reviewerLoadCap: 2 };
    const reconciler = new Reconciler({ store, github, mesh, config: capped, now: () => clock, random: seeded(11) });
    github.current = request({ headSha: head(3) });
    await reconciler.tick();
    const reason = () => {
      const detail = store.listEvents(workId).filter((e) => e.kind === "review-assignment").at(-1)!.detail as {
        chosen: Array<{ meshId: string }>; skipped: Array<{ meshId: string; reason: string }>;
      };
      if (detail.chosen.some((c) => c.meshId === held)) return "chosen";
      return detail.skipped.find((s) => s.meshId === held)?.reason ?? "missing";
    };
    // This pull request does not count against rev1, so the cap never refuses them for its new head.
    expect(reason().startsWith("limit:")).toBe(false);

    // A second other pull request takes rev1 to two distinct open pull requests: now refused.
    const third = store.createWork({ repo: "rfcclub/anima", issue: 21, approvedDigest: "021021021021", config: loadWorkConfig({}) }).work.workId;
    store.recordPullRequest(third, { number: 21, head: head(21), url: "https://github.com/rfcclub/anima/pull/21" });
    store.setState(third, "in-review");
    assign(third, 21, head(21));
    clock += 61_000;
    github.current = request({ headSha: head(4) });
    await reconciler.tick();
    expect(reason()).toBe("limit: 2 open reviews held");
  });

  test("one pool reviewer with both a review and a live job on the head counts once against the per-pull-request cap", async () => {
    // rev4 reviewed this head and is also assigned to the live job for it: still one distinct pool reviewer.
    store.recordRereviewJob({ jobId: "live-1", repo: "rfcclub/anima", number: 12, head: head(1) });
    store.appendEvent(workId, "review-assignment", {
      head: head(1), number: 12, jobId: "live-1",
      chosen: [{ meshId: "rev4@anima", level: 1, reason: "holds a standing change request on this head" }], skipped: [],
    });
    const github = new FakeGitHub();
    const mesh = new FakeMesh();
    github.reviewList = [review({ commitId: head(1), authorLogin: "rev4-gotako[bot]" })];
    const capped: ReconcilerConfig = { ...config, reviewersPerPullRequestCap: 2 };
    const reconciler = new Reconciler({ store, github, mesh, config: capped, now: () => clock, random: seeded(11) });

    github.current = request({ headSha: head(1) });
    await reconciler.tick();
    // Two distinct pool reviewers are allowed on the head: rev4 counts once, so the job is not refused whole.
    expect(mesh.reviewJobs().at(-1)!.input.eligible).toHaveLength(2);
    expect(mesh.reviewJobs().at(-1)!.input.eligible[0]).toBe("rev4@anima");
  });
});
