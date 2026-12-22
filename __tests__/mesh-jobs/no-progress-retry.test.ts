/**
 * A "no progress" block takes one bounded automatic next step (rfcclub/anima#801): the lane re-queues the work for
 * another configured author, records the retry as an event, and never retries the same block again. With no other
 * author, with no agent budget left, or with a pull request recorded, nothing is retried and the block stays for a
 * person. `needsRetry` is the whole decision, so the test does not need a live gateway.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dispatchApprovedIssues, intentRevision, issueDigest, needsRetry, transferIsSafe } from "../../src/mesh-jobs/pipeline";
import { ownerGrantLabelMarker } from "../../src/mesh-jobs/intent-quorum";
import type { MeshJobsWorkConfig } from "../../src/mesh-jobs/config";
import { loadWorkConfig } from "../../src/work/config";
import { WorkStore, type StopRecord } from "../../src/work/store";

// The reviewers are part of the approval decision the dispatch takes against the issue's own comments (#780), so a
// work config carries them even here: a real config refuses a lane without reviewers.
const reviewers = [{ agent: "cleo", meshId: "cleo@mesh", login: "cleo-gotako[bot]" }];
const workConfig = {
  author: "worker", authorMeshId: "worker@mesh",
  extraAuthors: [{ agent: "vesta", meshId: "vesta@mesh" }], reviewers,
} as unknown as MeshJobsWorkConfig;
const solo = { author: "worker", authorMeshId: "worker@mesh", reviewers } as MeshJobsWorkConfig;

let root: string;
let store: WorkStore;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "no-progress-retry-"));
  store = WorkStore.open(":memory:", { rootBase: root });
});
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

let nextIssue = 7;
function blocked(reason = "no progress in 3 revise rounds") {
  const work = store.createWork({
    repo: "example/repo", issue: nextIssue++, approvedDigest: "d1d1d1d1d1d1",
    config: loadWorkConfig({ author: "worker" }),
  }).work;
  const reserved = store.reserveSession(work.workId, { jobId: "old", claimId: "claim-old" });
  if (!reserved.ok) throw new Error(reserved.reason);
  store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 10, stopCause: "done" });
  store.setState(work.workId, "blocked", reason);
  return store.getWork(work.workId)!;
}

describe("the no-progress retry decision", () => {
  // A work carries no session allowance any more (#776): the balance that can refuse the next session is the new
  // author's agent budget, which is the same one the dispatcher's reservation spends.
  const budgeted = (remainingMs: number) =>
    ({ agentBudget: () => ({ agent: "vesta", grantedMs: 10_000, spentMs: 0, heldMs: 0, remainingMs, exhausted: false }) }) as never;

  test("a no-progress block with another author and a budget to run picks that author", () => {
    expect(needsRetry(blocked(), workConfig, 0, budgeted(120_000))).toBe("vesta");
  });

  test("a second block of the same kind is not retried again", () => {
    expect(needsRetry(blocked(), workConfig, 1, budgeted(120_000))).toBeNull();
  });

  test("without another configured author nothing is retried", () => {
    expect(needsRetry(blocked(), solo, 0, budgeted(120_000))).toBeNull();
  });

  test("the retry never moves to the author that already has the work", () => {
    const once = { author: "vesta", authorMeshId: "vesta@mesh", extraAuthors: [{ agent: "vesta", meshId: "vesta@mesh" }] } as MeshJobsWorkConfig;
    expect(needsRetry({ ...blocked(), author: "vesta" }, once, 0, budgeted(120_000))).toBeNull();
  });

  test("a transfer whose new author has no budget left is not taken", () => {
    const spent = { agentBudget: () => ({ agent: "vesta", grantedMs: 10, spentMs: 10, heldMs: 0, remainingMs: 0, exhausted: true }) } as never;
    expect(needsRetry(blocked(), workConfig, 0, spent)).toBeNull();
  });

  test("a store that cannot report the agent's budget proves no balance, so nothing is retried", () => {
    // The gate must fail closed: a narrow store (no `agentBudget`) cannot prove the new author can pay for a
    // session, and the dispatcher's own reservation would refuse it (#801 review).
    expect(needsRetry(blocked(), workConfig, 0, {})).toBeNull();
  });

  test("only a no-progress block is retried automatically", () => {
    expect(needsRetry(blocked("operator stopped the work"), workConfig, 0, budgeted(120_000))).toBeNull();
    expect(needsRetry(blocked("approval changed"), workConfig, 0, budgeted(120_000))).toBeNull();
  });

  test("a work with a recorded pull request keeps its author", () => {
    const work = blocked();
    store.recordPullRequest(work.workId, { number: 12, head: "a".repeat(40), url: "https://example.test/pull/12" });
    store.setState(work.workId, "blocked", "no progress in 3 revise rounds");
    expect(needsRetry(store.getWork(work.workId)!, workConfig, 0, budgeted(120_000))).toBeNull();
  });

  test("the store records the transfer before it moves, then commits it once", () => {
    const work = blocked();
    const reason = work.blockedReason!;
    const requested = store.requestNoProgressRetry({ workId: work.workId, reason, author: "vesta", block: 1, digest: work.approvedDigest });
    // The request changes nothing about the work: a failed send leaves it blocked with the request on record.
    expect(requested).toMatchObject({ state: "blocked", author: "worker" });
    expect(store.listEvents(work.workId).filter((event) => event.kind === "no-progress-retry-requested")).toHaveLength(1);
    const moved = store.completeNoProgressRetry({ workId: work.workId, block: 1, author: "vesta", reason, digest: work.approvedDigest, jobId: "job-retry" });
    expect(moved).toMatchObject({ author: "vesta", state: "queued", blockedReason: null });
    // The accepted retry job is the work's start job: recovery observes the retry, not the approval's original job.
    expect(moved!.startJobId).toBe("job-retry");
    expect(store.listEvents(work.workId).filter((event) => event.kind === "no-progress-retry")).toHaveLength(1);
    // The work is no longer blocked, so the same transfer is not committed twice.
    expect(store.completeNoProgressRetry({ workId: work.workId, block: 1, author: "vesta", reason, digest: work.approvedDigest, jobId: "job-retry" })).toBeNull();
  });

  test("a transfer is refused when the block belongs to an older approval", () => {
    const work = blocked();
    const reason = work.blockedReason!;
    // The issue has since been edited and approved again: this block answers the previous approval text.
    expect(store.requestNoProgressRetry({ workId: work.workId, reason, author: "vesta", block: 1, digest: "a1a1a1a1a1a1" }))
      .toBeNull();
    expect(store.getWork(work.workId)).toMatchObject({ state: "blocked", author: "worker" });
    expect(store.listEvents(work.workId).filter((event) => event.kind === "no-progress-retry-requested")).toHaveLength(0);
    // Its own approval digest is accepted, and a commit for another approval is refused.
    expect(store.requestNoProgressRetry({ workId: work.workId, reason, author: "vesta", block: 1, digest: "d1d1d1d1d1d1" }))
      .not.toBeNull();
    expect(store.completeNoProgressRetry({ workId: work.workId, block: 1, author: "vesta", reason, digest: "a1a1a1a1a1a1", jobId: "job-retry" }))
      .toBeNull();
    expect(store.completeNoProgressRetry({ workId: work.workId, block: 1, author: "vesta", reason, digest: "d1d1d1d1d1d1", jobId: "job-retry" }))
      .toMatchObject({ author: "vesta", state: "queued" });
  });

  test("a transfer without an accepted job id is refused", () => {
    const work = blocked();
    const reason = work.blockedReason!;
    store.requestNoProgressRetry({ workId: work.workId, reason, author: "vesta", block: 1, digest: work.approvedDigest });
    expect(store.completeNoProgressRetry({ workId: work.workId, block: 1, author: "vesta", reason, digest: work.approvedDigest, jobId: " " })).toBeNull();
    expect(store.getWork(work.workId)).toMatchObject({ state: "blocked", author: "worker" });
  });

  test("a request for a block that was never recorded is not committed", () => {
    const work = blocked();
    expect(store.completeNoProgressRetry({ workId: work.workId, block: 9, author: "vesta", reason: work.blockedReason!, digest: work.approvedDigest, jobId: "job-retry" })).toBeNull();
    expect(store.getWork(work.workId)).toMatchObject({ state: "blocked", author: "worker" });
  });
});

describe("the transfer is refused unless it is safe", () => {
  // A tree read that reports exactly the checkpoint the stop recorded: head and status match.
  const atCheckpoint = (head: string, status = "") =>
    (_tree: string, args: string[]): string => (args[0] === "rev-parse" ? `${head}\n` : status);

  function trustedStop(workId: string, sessionId: string, head: string): StopRecord {
    return store.recordStop({
      sessionId, workId, adapter: "local", stopCause: "done", cessation: "proven", cessationCheck: null,
      head, status: "", evidence: "unavailable", trusted: true, interrupted: false,
    });
  }

  function blockedWithStop(head = "c".repeat(40)): { workId: string; sessionId: string; head: string } {
    const work = store.createWork({ repo: "example/repo", issue: nextIssue++, approvedDigest: "d1d1d1d1d1d1",
      config: loadWorkConfig({ author: "worker" }) }).work;
    const reserved = store.reserveSession(work.workId, { jobId: "old", claimId: "claim-old" });
    if (!reserved.ok) throw new Error(reserved.reason);
    store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 10, stopCause: "done" });
    trustedStop(work.workId, reserved.session.sessionId, head);
    store.setState(work.workId, "blocked", "no progress in 3 revise rounds");
    return { workId: work.workId, sessionId: reserved.session.sessionId, head };
  }

  test("a verified checkpoint with a stopped old execution may be transferred", () => {
    const { workId, head } = blockedWithStop();
    const record = store.getWork(workId)!;
    expect(transferIsSafe({ store, readTree: atCheckpoint(head) }, record)).toBe(true);
  });

  test("an unverified checkpoint leaves the work blocked and its files alone", () => {
    const { workId, head } = blockedWithStop();
    const record = store.getWork(workId)!;
    // The tree does not match the stop: the unfinished edits are not in the checkpoint.
    expect(transferIsSafe({ store, readTree: atCheckpoint("d".repeat(40)) }, record)).toBe(false);
    // No tree read at all: nothing can be verified, so nothing may move.
    expect(transferIsSafe({ store }, record)).toBe(false);
    expect(store.getWork(workId)).toMatchObject({ state: "blocked", author: "worker" });
    expect(store.listEvents(workId).filter((event) => event.kind === "no-progress-retry")).toHaveLength(0);
    expect(head).not.toBe("d".repeat(40));
  });

  test("an old execution that has not stopped leaves the work blocked", () => {
    const { workId, head } = blockedWithStop();
    // A session is open again: a writer may still be running behind the block.
    store.setState(workId, "checkpointed");
    const live = store.reserveSession(workId, { jobId: "live", claimId: "claim-live" });
    if (!live.ok) throw new Error(live.reason);
    store.setState(workId, "blocked", "no progress in 3 revise rounds");
    expect(transferIsSafe({ store, readTree: atCheckpoint(head) }, store.getWork(workId)!)).toBe(false);
  });

  test("an untrusted stop leaves the work blocked", () => {
    const { workId, head, sessionId } = blockedWithStop();
    // A rival record cannot replace the first; a work whose only stop is untrusted is the real case.
    const other = store.createWork({ repo: "example/repo", issue: nextIssue++, approvedDigest: "d2d2d2d2d2d2",
      config: loadWorkConfig({ author: "worker" }) }).work;
    const reserved = store.reserveSession(other.workId, { jobId: "j2", claimId: "c2" });
    if (!reserved.ok) throw new Error(reserved.reason);
    store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 10, stopCause: "done" });
    store.recordStop({ sessionId: reserved.session.sessionId, workId: other.workId, adapter: "local", stopCause: "done",
      cessation: "unproven", cessationCheck: "lease", head: "untrusted", status: "untrusted", evidence: "unavailable",
      trusted: false, interrupted: false });
    store.setState(other.workId, "blocked", "no progress in 3 revise rounds");
    expect(transferIsSafe({ store, readTree: atCheckpoint(head) }, store.getWork(other.workId)!)).toBe(false);
    expect(sessionId).toBeTruthy();
  });
});

describe("the retry dispatch is durable and independently keyed", () => {
  const CONFIG = {
    repos: ["example/repo"], reviewRepos: [], intervalMs: 300_000,
    issueLabel: "orca:approved", intentLabel: "orca:intent", notBefore: 0,
    maxPerPoll: 3, maxIntentPerPoll: 1, maxReviewPerPoll: 1,
  };
  const atCheckpoint = (head: string) => (_tree: string, args: string[]): string => (args[0] === "rev-parse" ? `${head}\n` : "");
  const body = "approved body";

  function stalled(head = "c".repeat(40)): { workId: string; head: string; number: number } {
    const number = nextIssue++;
    const work = store.createWork({ repo: "example/repo", issue: number, approvedDigest: issueDigest(body),
      config: loadWorkConfig({ author: "worker" }) }).work;
    const reserved = store.reserveSession(work.workId, { jobId: "old", claimId: "claim-old" });
    if (!reserved.ok) throw new Error(reserved.reason);
    store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 10, stopCause: "done" });
    store.recordStop({ sessionId: reserved.session.sessionId, workId: work.workId, adapter: "local", stopCause: "done",
      cessation: "proven", cessationCheck: null, head, status: "", evidence: "unavailable", trusted: true, interrupted: false });
    store.setState(work.workId, "blocked", "no progress in 3 revise rounds");
    return { workId: work.workId, head, number };
  }

  /**
   * The approval label names no text, so it starts work only with evidence bound to the revision (rfcclub/anima#780):
   * here the owner's own hand label, as the installed workflow records it.
   */
  const ownerGrant = (title: string, issueBody: string) => JSON.stringify({
    id: 900, user: { login: "github-actions[bot]" }, html_url: "u",
    body: `By hand.\n\n${ownerGrantLabelMarker(intentRevision(title, issueBody))}`,
  });

  // The label re-read before the first enqueue is a plain `api` call; the issue snapshot is the GraphQL one.
  const ghFor = (numbers: number[]) => async (args: string[]) =>
    (args[0] === "issue" ? JSON.stringify(numbers.map((n) => ({ number: n, title: `issue ${n}`, body, createdAt: "2026-11-01T00:00:00Z", labels: [{ name: "orca:approved" }] })))
      : args[0] === "api" && /\/issues\/\d+\/comments/.test(args[1] ?? "")
        ? ownerGrant(`issue ${Number(/\/issues\/(\d+)\//.exec(args[1] ?? "")?.[1])}`, body)
      : args[0] === "api" && args[1] !== "graphql" ? JSON.stringify(["orca:approved"])
      : JSON.stringify({ data: { repository: { issue: { state: "OPEN", body, labels: { nodes: [{ name: "orca:approved" }], pageInfo: { hasNextPage: false } },
        closedByPullRequestsReferences: { nodes: [], pageInfo: { hasNextPage: false } } } } } }));

  test("an enqueue failure leaves the work blocked with the request on record, and the restart resumes one distinct job", async () => {
    const { workId, head, number } = stalled();
    const enqueued: Array<Record<string, unknown>> = [];
    let fail = true;
    const mesh = {
      async enqueue(input: Record<string, unknown>) {
        if (fail) throw new Error("gateway down");
        enqueued.push(input);
        return { id: "job-retry", state: "queued", createdAt: 1_000 } as never;
      },
    };
    const deps = { config: CONFIG, work: workConfig, store, mesh, gh: ghFor([number]), log: () => {},
      now: () => 1_000, readTree: atCheckpoint(head) };
    await dispatchApprovedIssues(deps as never);
    // The send failed: nothing moved, and the request is on record so the next poll resumes it.
    expect(store.getWork(workId)).toMatchObject({ state: "blocked", author: "worker" });
    expect(store.listEvents(workId).filter((event) => event.kind === "no-progress-retry-requested")).toHaveLength(1);

    fail = false;
    await dispatchApprovedIssues(deps as never);
    expect(store.getWork(workId)).toMatchObject({ state: "queued", author: "vesta" });
    expect(enqueued).toHaveLength(1);
    // The accepted retry job is the work's start job, so start-job recovery observes it and not the original job.
    expect(store.getWork(workId)!.startJobId).toBe("job-retry");
    // Its own durable identity: never the approval's original start-work key.
    expect(enqueued[0]!.idempotencyKey).toBe(`work:example/repo#${number}:${issueDigest(body)}:t1`);
    // A third poll does not transfer it again.
    await dispatchApprovedIssues(deps as never);
    expect(enqueued).toHaveLength(1);
    expect(store.listEvents(workId).filter((event) => event.kind === "no-progress-retry")).toHaveLength(1);
  });

  test("a deduplicated reply for the approval's original job is refused, so the work stays blocked", async () => {
    const { workId, head, number } = stalled();
    const original = { id: "job-original", state: "queued", createdAt: 1_000 } as never;
    store.setStartJob(workId, "job-original");
    const mesh = { async enqueue() { return original; } };
    await dispatchApprovedIssues({ config: CONFIG, work: workConfig, store, mesh,
      gh: ghFor([number]), log: () => {}, now: () => 1_000, readTree: atCheckpoint(head) } as never);
    expect(store.getWork(workId)).toMatchObject({ state: "blocked", author: "worker" });
    expect(store.listEvents(workId).filter((event) => event.kind === "no-progress-retry")).toHaveLength(0);
  });

  test("a claim taken since the poll stops the retry, like the dispatcher's own re-read of the issue", async () => {
    // The poll's labels are a snapshot. A `claimed:<agent>` label taken since, or a pull request that already closed
    // the issue, is refused by the re-read the dispatcher makes before any replacement enqueue; the retry branch is
    // such an enqueue, so it must not enqueue a session the read would have to report as the owner's
    // (rfcclub/anima#801 review).
    const { workId, head, number } = stalled();
    const enqueued: Array<Record<string, unknown>> = [];
    const mesh = { async enqueue(input: Record<string, unknown>) { enqueued.push(input);
      return { id: "job-retry", state: "queued", createdAt: 1_000 } as never; } };
    // The snapshot still shows the plain approval; the re-read carries the foreign claim.
    const claimedGh = async (args: string[]) =>
      (args[0] === "issue" ? JSON.stringify([{ number, title: `issue ${number}`, body, createdAt: "2026-11-01T00:00:00Z",
        labels: [{ name: "orca:approved" }] }])
        : args[0] === "api" && args[1] !== "graphql" ? JSON.stringify(["orca:approved"])
        : JSON.stringify({ data: { repository: { issue: { state: "OPEN", body,
          labels: { nodes: [{ name: "orca:approved" }, { name: "claimed:cleo" }], pageInfo: { hasNextPage: false } },
          closedByPullRequestsReferences: { nodes: [], pageInfo: { hasNextPage: false } } } } } }));
    await dispatchApprovedIssues({ config: CONFIG, work: workConfig, store, mesh, gh: claimedGh, log: () => {},
      now: () => 1_000, readTree: atCheckpoint(head) } as never);
    expect(enqueued).toHaveLength(0);
    expect(store.getWork(workId)).toMatchObject({ state: "blocked", author: "worker" });
    expect(store.listEvents(workId).filter((event) => event.kind.startsWith("no-progress-retry"))).toHaveLength(0);

    // The same holds for a merged pull request that already closed the issue: the issue no longer needs work.
    const closedGh = async (args: string[]) =>
      (args[0] === "issue" ? JSON.stringify([{ number, title: `issue ${number}`, body, createdAt: "2026-11-01T00:00:00Z",
        labels: [{ name: "orca:approved" }] }])
        : args[0] === "api" && args[1] !== "graphql" ? JSON.stringify(["orca:approved"])
        : JSON.stringify({ data: { repository: { issue: { state: "OPEN", body,
          labels: { nodes: [{ name: "orca:approved" }], pageInfo: { hasNextPage: false } },
          closedByPullRequestsReferences: { nodes: [{ merged: true }], pageInfo: { hasNextPage: false } } } } } }));
    await dispatchApprovedIssues({ config: CONFIG, work: workConfig, store, mesh, gh: closedGh, log: () => {},
      now: () => 1_000, readTree: atCheckpoint(head) } as never);
    expect(enqueued).toHaveLength(0);
    expect(store.getWork(workId)).toMatchObject({ state: "blocked", author: "worker" });
  });

  test("a block from an older approval is not retried; the fresh approval is dispatched instead", async () => {
    // The work is blocked for the previous body: the issue has since been edited and approved again.
    const { workId } = stalled();
    const edited = "a body the owner approved after the block";
    const gh = async (args: string[]) => (args[0] === "issue"
      ? JSON.stringify([{ number: store.getWork(workId)!.issue, title: "edited", body: edited, createdAt: "2026-11-01T00:00:00Z",
        labels: [{ name: "orca:approved" }] }])
      // The fresh approval is evidence bound to the edited revision: the label alone starts nothing (#780).
      : args[0] === "api" && /\/issues\/\d+\/comments/.test(args[1] ?? "") ? ownerGrant("edited", edited)
      : args[0] === "api" && args[1] !== "graphql" ? JSON.stringify(["orca:approved"])
      : JSON.stringify({ data: { repository: { issue: { state: "OPEN", body: edited, labels: { nodes: [{ name: "orca:approved" }], pageInfo: { hasNextPage: false } },
        closedByPullRequestsReferences: { nodes: [], pageInfo: { hasNextPage: false } } } } } }));
    const enqueued: Array<Record<string, unknown>> = [];
    const mesh = { async enqueue(input: Record<string, unknown>) { enqueued.push(input);
      return { id: `job-${enqueued.length}`, state: "queued", createdAt: 1_000 } as never; } };
    await dispatchApprovedIssues({ config: CONFIG, work: workConfig, store, mesh, gh, log: () => {},
      now: () => 1_000, readTree: atCheckpoint("c".repeat(40)) } as never);
    // The old block stays for a person: no transfer of the older approval's work.
    expect(store.getWork(workId)).toMatchObject({ state: "blocked", author: "worker" });
    expect(store.listEvents(workId).filter((event) => event.kind === "no-progress-retry" ||
      event.kind === "no-progress-retry-requested")).toHaveLength(0);
    // The fresh approval starts on its own, under its own digest.
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.workRef).not.toContain(workId);
    expect((enqueued[0]!.workRef as string).endsWith(issueDigest(edited))).toBe(true);
  });

  test("a gateway that keeps answering with the approval's own job is not retried forever", async () => {
    const { workId, head, number } = stalled();
    // The work's original start job is on record; every enqueue comes back as that same job.
    store.setStartJob(workId, "job-original");
    let calls = 0;
    const mesh = { async enqueue() { calls += 1; return { id: "job-original", state: "queued", createdAt: 1_000 } as never; } };
    const deps = { config: CONFIG, work: workConfig, store, mesh, gh: ghFor([number]), log: () => {},
      now: () => 1_000, readTree: atCheckpoint(head) };
    // Repeated polls must not enqueue the same refused transfer again and again: the attempts are bounded.
    for (let poll = 0; poll < 6; poll += 1) await dispatchApprovedIssues(deps as never);
    expect(calls).toBeLessThanOrEqual(CONFIG.maxStartRedispatch ?? 2);
    expect(store.getWork(workId)).toMatchObject({ state: "blocked", author: "worker" });
    expect(store.listEvents(workId).filter((event) => event.kind === "no-progress-retry")).toHaveLength(0);
  });

  test("a refused transfer never holds back independent approved work", async () => {
    const { workId, number } = stalled();
    const independent = nextIssue++;
    const enqueued: Array<Record<string, unknown>> = [];
    const mesh = { async enqueue(input: Record<string, unknown>) { enqueued.push(input); return { id: `job-${enqueued.length}`, state: "queued", createdAt: 1_000 } as never; } };
    // The blocked work has no verified tree, so it is refused; the new issue is still dispatched.
    await dispatchApprovedIssues({ config: CONFIG, work: workConfig, store, mesh,
      gh: ghFor([number, independent]), log: () => {}, now: () => 1_000 } as never);
    expect(store.getWork(workId)).toMatchObject({ state: "blocked", author: "worker" });
    expect(enqueued.map((job) => (job.target as { number: number }).number)).toEqual([independent]);
  });
});

describe("the dispatch finds the block of the current approval with one digest comparison", () => {
  const CONFIG = {
    repos: ["example/repo"], reviewRepos: [], intervalMs: 300_000,
    issueLabel: "orca:approved", intentLabel: "orca:intent", notBefore: 0,
    maxPerPoll: 3, maxIntentPerPoll: 1, maxReviewPerPoll: 1,
  };
  const body = "approved body";
  const head = "c".repeat(40);
  const atCheckpoint = (rev: string) => (_tree: string, args: string[]): string => (args[0] === "rev-parse" ? `${rev}\n` : "");

  test("a stored digest longer than the dispatch digest is still the current approval's block", async () => {
    // The store keeps whatever digest the approval recorded, 12 to 64 hex. The dispatcher's digest is the 12 hex
    // `issueDigest`; one shared comparison reads both, or the block is hidden behind "work already exists".
    const number = nextIssue++;
    const digest = issueDigest(body);
    const work = store.createWork({ repo: "example/repo", issue: number, approvedDigest: digest.repeat(4).slice(0, 40),
      config: loadWorkConfig({ author: "worker" }) }).work;
    const reserved = store.reserveSession(work.workId, { jobId: "old", claimId: "claim-old" });
    if (!reserved.ok) throw new Error(reserved.reason);
    store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 10, stopCause: "done" });
    store.recordStop({ sessionId: reserved.session.sessionId, workId: work.workId, adapter: "local", stopCause: "done",
      cessation: "proven", cessationCheck: null, head, status: "", evidence: "unavailable", trusted: true, interrupted: false });
    store.setState(work.workId, "blocked", "no progress in 3 revise rounds");

    const gh = async (args: string[]) => (args[0] === "issue"
      ? JSON.stringify([{ number, title: "issue", body, createdAt: "2026-11-01T00:00:00Z", labels: [{ name: "orca:approved" }] }])
      : JSON.stringify({ data: { repository: { issue: { state: "OPEN", body, labels: { nodes: [{ name: "orca:approved" }], pageInfo: { hasNextPage: false } },
        closedByPullRequestsReferences: { nodes: [], pageInfo: { hasNextPage: false } } } } } }));
    const enqueued: Array<Record<string, unknown>> = [];
    const mesh = { async enqueue(input: Record<string, unknown>) { enqueued.push(input);
      return { id: "job-retry", state: "queued", createdAt: 1_000 } as never; } };
    await dispatchApprovedIssues({ config: CONFIG, work: workConfig, store, mesh, gh, log: () => {},
      now: () => 1_000, readTree: atCheckpoint(head) } as never);

    // The block belongs to the approval being dispatched: it is retried with the other configured author, not
    // skipped as an already-existing work.
    expect(store.getWork(work.workId)).toMatchObject({ state: "queued", author: "vesta" });
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.workRef).toBe(`${work.workId}.${digest}`);
  });

  test("an older approval's block is never mistaken for the block of the current approval", async () => {
    // Two works for one issue: an older block from the previous approval text, and the current approval's block.
    // Only the work of the digest being dispatched may be retried (rfcclub/anima#801 review).
    const number = nextIssue++;
    const olderBody = "the body the owner approved first";
    const older = store.createWork({ repo: "example/repo", issue: number, approvedDigest: issueDigest(olderBody),
      config: loadWorkConfig({ author: "worker" }) }).work;
    store.setState(older.workId, "blocked", "no progress in 3 revise rounds");
    const digest = issueDigest(body);
    const current = store.createWork({ repo: "example/repo", issue: number, approvedDigest: digest,
      config: loadWorkConfig({ author: "worker" }) }).work;
    const reserved = store.reserveSession(current.workId, { jobId: "old", claimId: "claim-old" });
    if (!reserved.ok) throw new Error(reserved.reason);
    store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 10, stopCause: "done" });
    store.recordStop({ sessionId: reserved.session.sessionId, workId: current.workId, adapter: "local", stopCause: "done",
      cessation: "proven", cessationCheck: null, head, status: "", evidence: "unavailable", trusted: true, interrupted: false });
    store.setState(current.workId, "blocked", "no progress in 3 revise rounds");

    const gh = async (args: string[]) => (args[0] === "issue"
      ? JSON.stringify([{ number, title: "issue", body, createdAt: "2026-11-01T00:00:00Z", labels: [{ name: "orca:approved" }] }])
      : JSON.stringify({ data: { repository: { issue: { state: "OPEN", body, labels: { nodes: [{ name: "orca:approved" }], pageInfo: { hasNextPage: false } },
        closedByPullRequestsReferences: { nodes: [], pageInfo: { hasNextPage: false } } } } } }));
    const enqueued: Array<Record<string, unknown>> = [];
    const mesh = { async enqueue(input: Record<string, unknown>) { enqueued.push(input);
      return { id: "job-retry", state: "queued", createdAt: 1_000 } as never; } };
    await dispatchApprovedIssues({ config: CONFIG, work: workConfig, store, mesh, gh, log: () => {},
      now: () => 1_000, readTree: atCheckpoint(head) } as never);

    // The current approval's block is the one retried; the older approval's block stays for a person.
    expect(store.getWork(current.workId)).toMatchObject({ state: "queued", author: "vesta" });
    expect(enqueued.map((job) => job.workRef)).toEqual([`${current.workId}.${digest}`]);
    expect(store.getWork(older.workId)).toMatchObject({ state: "blocked", author: "worker" });
    expect(store.listEvents(older.workId).filter((event) => event.kind.startsWith("no-progress-retry"))).toHaveLength(0);
  });
});
