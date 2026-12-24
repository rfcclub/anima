/**
 * rfcclub/anima#1261: a recorded pull request number that GitHub answers 404 for is a final answer.
 *
 * Observed: every blocked work with a recorded number was read on every tick; the number was a "Placeholder for pull
 * request #N" issue, so `GET /pulls/N` answered 404 for ever and the tick logged one error per work per minute. A
 * 404 is only a final answer when the repository itself is still readable: the same 404 comes from a token that lost
 * access to the repository, and a transient failure must keep its retry behaviour.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadWorkConfig } from "../../src/work/config";
import { Reconciler, type MeshEnqueuer, type ReconcilerConfig } from "../../src/work/reconciler";
import { WorkStore } from "../../src/work/store";
import type { CheckInfo, PullRequestInfo, ReviewInfo, WorkGitHub } from "../../src/work/evidence";

const HEAD1 = "a".repeat(40);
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

class FakeGitHub implements WorkGitHub {
  current: PullRequestInfo = pr();
  reviewList: ReviewInfo[] = [];
  checksList: CheckInfo[] = [];
  pullRequestCalls = 0;
  pullRequestError: Error | null = null;
  /** Whether the repository itself is readable, or the error the check fails with. */
  repositoryReadableResult: boolean | Error = true;
  repositoryReadableCalls = 0;
  /** A port that never answers the repository check: the tick must not wait for it for ever. */
  repositoryReadableHangs = false;
  /** An own property, so a test can delete it to model a port that cannot answer the repository check. */
  repositoryReadable = async (_repo: string): Promise<boolean> => {
    this.repositoryReadableCalls += 1;
    if (this.repositoryReadableHangs) return await new Promise<boolean>(() => {});
    if (this.repositoryReadableResult instanceof Error) throw this.repositoryReadableResult;
    return this.repositoryReadableResult;
  };
  async findPullRequest() { return this.current; }
  async pullRequest() {
    this.pullRequestCalls += 1;
    if (this.pullRequestError) throw this.pullRequestError;
    return this.current;
  }
  async reviews() { return this.reviewList; }
  async checks() { return this.checksList; }
  async unresolvedThreads() { return 0; }
}

class FakeMesh implements MeshEnqueuer {
  byKey = new Map<string, { id: string; input: Record<string, any> }>();
  async enqueue(input: Record<string, any>) {
    let job = this.byKey.get(input.idempotencyKey);
    if (!job) { job = { id: `job-${this.byKey.size + 1}`, input }; this.byKey.set(input.idempotencyKey, job); }
    return { id: job.id };
  }
  async confirm() {}
  /** A queued job with no claim: the escalation path watches it. */
  async getJob(jobId: string) {
    return {
      id: jobId, enqueuer: "finn@anima", type: "review" as const,
      target: { repo: "rfcclub/anima", kind: "pr" as const, number: 12, headSha: HEAD1 },
      slots: 1, expiresAt: 0, state: "queued" as const, createdAt: 0, eligible: null, excluded: [],
      claims: [],
    };
  }
  jobs(type: string) { return [...this.byKey.values()].filter((job) => job.input.type === type); }
}

function make(deps: { repositoryCheckTimeoutMs?: number } = {}) {
  const github = new FakeGitHub();
  const mesh = new FakeMesh();
  const logged: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = [];
  const build = () => new Reconciler({
    store, github, mesh, config, now: () => clock, ...deps,
    log: (level, message, fields) => logged.push({ level, message, ...(fields ? { fields } : {}) }),
  });
  return { github, mesh, logged, reconciler: build(), restart: build };
}

/** The record of the incident: a blocked work whose recorded number is not a pull request. */
function blockedWithRecordedNumber(state: "blocked" | "in-review" | "revising" = "blocked"): void {
  store.recordPullRequest(workId, { number: 12, head: HEAD1, url });
  store.setState(workId, state, state === "blocked" ? "no progress in 3 revise rounds" : undefined);
}

const notFound = () => new Error("gh api repos/rfcclub/anima/pulls/12 exited 1: gh: Not Found (HTTP 404)");

describe("a recorded pull request number GitHub answers 404 for", () => {
  test("is recorded once on the work and never read again", async () => {
    blockedWithRecordedNumber();
    const { github, logged, reconciler } = make();
    github.pullRequestError = notFound();

    await reconciler.tick();
    await reconciler.tick();
    await reconciler.tick();

    expect(github.pullRequestCalls).toBe(1);
    expect(github.repositoryReadableCalls).toBe(1);
    const recorded = store.listEvents(workId).filter((event) => event.kind === "pull-request-missing");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.detail).toMatchObject({ number: 12 });
    // One record on the work, not one error log line per tick.
    expect(logged.filter((entry) => entry.message === "work observation failed")).toEqual([]);
    expect(logged.filter((entry) => entry.message === "recorded pull request as missing; no longer observed")).toHaveLength(1);
  });

  test("a restarted process reads the record from the work and stays quiet", async () => {
    blockedWithRecordedNumber();
    const { github, reconciler, restart } = make();
    github.pullRequestError = notFound();
    await reconciler.tick();
    expect(github.pullRequestCalls).toBe(1);

    await restart().tick();
    await restart().tick();

    expect(github.pullRequestCalls).toBe(1);
    expect(store.listEvents(workId).filter((event) => event.kind === "pull-request-missing")).toHaveLength(1);
  });

  test.each(["in-review", "revising"] as const)("a %s work is retired the same way", async (state) => {
    blockedWithRecordedNumber(state);
    const { github, reconciler } = make();
    github.pullRequestError = notFound();

    await reconciler.tick();
    await reconciler.tick();

    expect(github.pullRequestCalls).toBe(1);
    expect(store.listEvents(workId).filter((event) => event.kind === "pull-request-missing")).toHaveLength(1);
  });

  test("recording the pull request again re-opens observation", async () => {
    blockedWithRecordedNumber();
    const { github, reconciler } = make();
    github.pullRequestError = notFound();
    await reconciler.tick();

    store.recordPullRequest(workId, { number: 12, head: HEAD1, url });
    github.pullRequestError = null;
    await reconciler.tick();

    expect(github.pullRequestCalls).toBe(2);
    expect(store.listEvents(workId).filter((event) => event.kind === "pull-request-missing")).toHaveLength(1);
  });

  test("pending review and revise rows for that number are retired with the record", async () => {
    blockedWithRecordedNumber("in-review");
    const reviewKey = `review:${workId}:12@${HEAD1}`;
    store.enqueueOutbox({ key: reviewKey, workId, purpose: "review", payload: { repo: "rfcclub/anima", number: 12, head: HEAD1 } });
    const { github, logged, reconciler } = make();
    github.pullRequestError = notFound();

    await reconciler.tick();
    await reconciler.tick();

    // The row is not retried against GitHub on every tick: the number is not a pull request to review.
    expect(store.listOutbox(workId).find((entry) => entry.key === reviewKey)!.status).toBe("superseded");
    expect(logged.filter((entry) => entry.message === "outbox operation failed; will retry")).toEqual([]);
    expect(github.pullRequestCalls).toBe(1);
  });

  test("a pending row of any other purpose for that number is retired too", async () => {
    blockedWithRecordedNumber("in-review");
    const key = `owner-notice:${workId}:12`;
    store.enqueueOutbox({ key, workId, purpose: "owner-notice", payload: { repo: "rfcclub/anima", number: 12 } });
    const { github, reconciler } = make();
    github.pullRequestError = notFound();

    await reconciler.tick();
    await reconciler.tick();

    expect(store.listOutbox(workId).find((entry) => entry.key === key)!.status).toBe("superseded");
  });
});

describe("a 404 that is not proof the pull request is gone", () => {
  test("a token that lost access to the repository keeps the retry behaviour", async () => {
    blockedWithRecordedNumber();
    const { github, logged, reconciler } = make();
    github.pullRequestError = notFound();
    github.repositoryReadableResult = false;

    await reconciler.tick();
    await reconciler.tick();

    expect(github.pullRequestCalls).toBe(2);
    expect(store.listEvents(workId).some((event) => event.kind === "pull-request-missing")).toBe(false);
    expect(logged.filter((entry) => entry.level === "error" && entry.message === "work observation failed")).toHaveLength(2);
  });

  test("a port that cannot confirm the repository never retires the number", async () => {
    blockedWithRecordedNumber();
    const { github, reconciler } = make();
    github.pullRequestError = notFound();
    delete (github as Partial<WorkGitHub>).repositoryReadable;

    await reconciler.tick();
    await reconciler.tick();

    expect(github.pullRequestCalls).toBe(2);
    expect(store.listEvents(workId).some((event) => event.kind === "pull-request-missing")).toBe(false);
  });

  test("a failed repository check is retried, never read as an answer", async () => {
    blockedWithRecordedNumber();
    const { github, reconciler } = make();
    github.pullRequestError = notFound();
    github.repositoryReadableResult = new Error("gh api repos/rfcclub/anima exited 1: gh: Server Error (HTTP 502)");

    await reconciler.tick();
    await reconciler.tick();

    expect(github.pullRequestCalls).toBe(2);
    expect(store.listEvents(workId).some((event) => event.kind === "pull-request-missing")).toBe(false);
  });

  test("a repository check that hangs is abandoned at the bound instead of stalling the tick", async () => {
    blockedWithRecordedNumber();
    const { github, logged, reconciler } = make({ repositoryCheckTimeoutMs: 25 });
    github.pullRequestError = notFound();
    github.repositoryReadableHangs = true;

    // Without a bound around the check itself this tick would never finish.
    const started = Date.now();
    await reconciler.tick();
    expect(Date.now() - started).toBeLessThan(2_000);

    // A check that did not answer is not an answer: the number is not retired and the work keeps retrying.
    expect(store.listEvents(workId).some((event) => event.kind === "pull-request-missing")).toBe(false);
    expect(logged.filter((entry) => entry.level === "error" && entry.message === "work observation failed")).toHaveLength(1);
  });

  test("a hung repository check does not stall the works of another repository in the same tick", async () => {
    blockedWithRecordedNumber();
    const otherId = store.createWork({
      repo: "rfcclub/other", issue: 8, approvedDigest: "d2d2d2d2d2d2", config: loadWorkConfig({}),
    }).work.workId;
    store.recordPullRequest(otherId, { number: 21, head: HEAD1, url: "https://github.com/rfcclub/other/pull/21" });
    store.setState(otherId, "blocked", "no progress in 3 revise rounds");
    const { github, reconciler } = make({ repositoryCheckTimeoutMs: 25 });
    github.pullRequestError = notFound();
    github.repositoryReadableHangs = true;

    await reconciler.tick();

    // The other repository's work was still observed: the hung check bounded its own wait, not the tick.
    expect(github.pullRequestCalls).toBe(2);
    expect(store.listEvents(otherId).some((event) => event.kind === "pull-request-missing")).toBe(false);
  });

  test("one repository check answers every 404 of that repository in a tick", async () => {
    blockedWithRecordedNumber();
    const secondId = store.createWork({
      repo: "rfcclub/anima", issue: 9, approvedDigest: "d3d3d3d3d3d3", config: loadWorkConfig({}),
    }).work.workId;
    store.recordPullRequest(secondId, { number: 13, head: HEAD1, url: "https://github.com/rfcclub/anima/pull/13" });
    store.setState(secondId, "blocked", "no progress in 3 revise rounds");
    const { github, reconciler } = make();
    github.pullRequestError = notFound();

    await reconciler.tick();

    // Two works of one repository asked GitHub once for the repository, not once each.
    expect(github.pullRequestCalls).toBe(2);
    expect(github.repositoryReadableCalls).toBe(1);
    expect(store.listEvents(workId).some((event) => event.kind === "pull-request-missing")).toBe(true);
    expect(store.listEvents(secondId).some((event) => event.kind === "pull-request-missing")).toBe(true);
  });

  test("the next tick asks the repository again instead of keeping a stale answer", async () => {
    blockedWithRecordedNumber();
    const { github, reconciler } = make();
    github.pullRequestError = notFound();
    github.repositoryReadableResult = false;

    await reconciler.tick();
    await reconciler.tick();

    expect(github.repositoryReadableCalls).toBe(2);
    expect(store.listEvents(workId).some((event) => event.kind === "pull-request-missing")).toBe(false);
  });

  test.each([
    ["a 5xx server error", "gh api repos/rfcclub/anima/pulls/12 exited 1: gh: Server Error (HTTP 502)"],
    ["a rate limit", "gh api repos/rfcclub/anima/pulls/12 exited 1: API rate limit exceeded"],
    ["a network failure", "gh api repos/rfcclub/anima/pulls/12 exited 1: error connecting to ghes.example.test:443"],
    ["a vague not found", "gh api repos/rfcclub/anima/pulls/12 exited 1: gh: Not Found"],
  ])("%s is still retried on every tick", async (_name, message) => {
    blockedWithRecordedNumber();
    const { github, reconciler } = make();
    github.pullRequestError = new Error(message);

    await reconciler.tick();
    await reconciler.tick();

    expect(github.pullRequestCalls).toBe(2);
    expect(github.repositoryReadableCalls).toBe(0);
    expect(store.listEvents(workId).some((event) => event.kind === "pull-request-missing")).toBe(false);
  });
});

describe("a review job whose pull request number GitHub answers 404 for", () => {
  function dueReviewJob(): string {
    store.setState(workId, "accepted");
    store.recordRereviewJob({ jobId: "job-1", repo: "rfcclub/anima", number: 12, head: HEAD1 });
    return "job-1";
  }

  test("ends the job once the repository is still readable instead of failing on every tick", async () => {
    const jobId = dueReviewJob();
    const { github, reconciler } = make();
    github.pullRequestError = notFound();

    await reconciler.tick();
    await reconciler.tick();

    expect(github.pullRequestCalls).toBe(1);
    expect(github.repositoryReadableCalls).toBe(1);
    expect(store.dueRereviewJobs().map((job) => job.jobId)).not.toContain(jobId);
  });

  test("keeps the job due when the repository is not readable either", async () => {
    const jobId = dueReviewJob();
    const { github, reconciler } = make();
    github.pullRequestError = notFound();
    github.repositoryReadableResult = false;

    await reconciler.tick();
    await reconciler.tick();

    expect(github.pullRequestCalls).toBe(2);
    expect(store.dueRereviewJobs().map((job) => job.jobId)).toContain(jobId);
  });
});
