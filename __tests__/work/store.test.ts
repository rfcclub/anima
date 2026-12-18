/**
 * castle-work-loop: the durable work store.
 * Temp directories only; never ~/.anima/work.db.
 */

import { test, expect, describe, afterEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { WorkStore, resolveWorkDbPath } from "../../src/work/store";
import { loadWorkConfig } from "../../src/work/config";

const dirs: string[] = [];
const stores: WorkStore[] = [];
function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "work-store-"));
  dirs.push(dir);
  return join(dir, "work.db");
}
function open(path = ":memory:"): WorkStore {
  const s = WorkStore.open(path);
  stores.push(s);
  return s;
}
afterEach(() => {
  while (stores.length) stores.pop()!.close();
});

const config = () => loadWorkConfig({});
const base = { repo: "rfcclub/anima", issue: 7, approvedDigest: "d1d1d1d1d1d1", config: undefined as never };
const create = (s: WorkStore, over: Partial<typeof base> = {}) => s.createWork({ ...base, config: config(), ...over });

describe("identity (WL-1)", () => {
  test("the same repository, issue and digest returns the same active work", () => {
    const s = open();
    const a = create(s);
    const b = create(s);
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.work.workId).toBe(a.work.workId);
    expect(s.listWorks().length).toBe(1);
  });

  test("the same issue number in two repositories gives two works with their own roots", () => {
    const s = open();
    const a = create(s, { repo: "a/x" });
    const b = create(s, { repo: "b/x" });
    expect(a.work.workId).not.toBe(b.work.workId);
    expect(a.work.root).toContain("a/x/");
    expect(b.work.root).toContain("b/x/");
  });

  test("a work records its pinned author, provider, model and the one-session bounds (no per-work allowance)", () => {
    const s = open();
    const w = create(s).work;
    expect(w.author).toBe("finn");
    expect(w.provider).toBe("agnes");
    expect(w.model).toBe("agnes-3.0-flash");
    // A work carries no session-count or total-time allowance (#776); only the bounds of one session.
    expect(w.caps).toEqual({ maxStalledRounds: 3, maxIterationsPerSession: 5, sessionWallMs: 10 * 60_000 });
    expect(w.state).toBe("queued");
    expect(w.branch).toBe(`work/7-${w.workId}`);
  });

  test("an id given by the job reference is kept", () => {
    const s = open();
    const w = create(s, { workId: "wabcdef0123" } as never).work;
    expect(w.workId).toBe("wabcdef0123");
  });

  test("a different digest while the first work is active is refused and blocks that work", () => {
    const s = open();
    const first = create(s).work;
    const second = create(s, { approvedDigest: "e2e2e2e2e2e2" });
    expect(second.created).toBe(false);
    expect(second.refused).toBe("approval changed");
    expect(s.getWork(first.workId)!.state).toBe("blocked");
    expect(s.getWork(first.workId)!.blockedReason).toContain("approval");
    expect(s.listWorks().length).toBe(1);
  });

  test("countEventsSince counts events after the latest reset event (#643)", () => {
    const s = open();
    const w = create(s).work;
    s.appendEvent(w.workId, "retry");
    s.appendEvent(w.workId, "retry");
    expect(s.countEventsSince(w.workId, "retry", "ok")).toBe(2);
    s.appendEvent(w.workId, "ok");
    expect(s.countEventsSince(w.workId, "retry", "ok")).toBe(0);
    s.appendEvent(w.workId, "retry");
    expect(s.countEventsSince(w.workId, "retry", "ok")).toBe(1);
  });

  test("a blocked work for an older digest does not stop a new work for a new digest (#643)", () => {
    const s = open();
    const first = create(s).work;
    s.setState(first.workId, "blocked", "execution time limit reached");
    const second = create(s, { approvedDigest: "e2e2e2e2e2e2" });
    expect(second.created).toBe(true);
    expect(second.refused).toBeUndefined();
    expect(second.work.workId).not.toBe(first.workId);
    expect(second.work.approvedDigest).toBe("e2e2e2e2e2e2");
    expect(second.work.state).toBe("queued");
    expect(s.getWork(first.workId)!.state).toBe("blocked");
    expect(s.getWork(first.workId)!.blockedReason).toBe("execution time limit reached");
  });

  test("a blocked work is final for its own digest: the same digest returns it and creates nothing (#643)", () => {
    const s = open();
    const first = create(s).work;
    s.setState(first.workId, "blocked", "execution time limit reached");
    const again = create(s);
    expect(again.created).toBe(false);
    expect(again.work.workId).toBe(first.workId);
    expect(s.listWorks().length).toBe(1);
  });

  test("observeApproval blocks an active work whose issue digest changed and leaves a matching one alone", () => {
    const s = open();
    const w = create(s).work;
    s.observeApproval(w.workId, "d1d1d1d1d1d1");
    expect(s.getWork(w.workId)!.state).toBe("queued");
    s.observeApproval(w.workId, "ffffffffffff");
    expect(s.getWork(w.workId)!.state).toBe("blocked");
    expect(s.getWork(w.workId)!.blockedReason).toContain("approval");
  });

  test("after a work is accepted a new run of the same issue and digest gets a new work id", () => {
    const s = open();
    const a = create(s).work;
    s.setState(a.workId, "accepted");
    const b = create(s);
    expect(b.created).toBe(true);
    expect(b.work.workId).not.toBe(a.workId);
  });

  test("a blocked work still holds the slot, so no second writer starts", () => {
    const s = open();
    const a = create(s).work;
    s.setState(a.workId, "blocked", "isolation unavailable");
    const b = create(s);
    expect(b.created).toBe(false);
    expect(b.work.workId).toBe(a.workId);
  });
});

describe("sessions and the agent's budget (WL-9, #776)", () => {
  test("a work has no session allowance: it keeps reserving sessions while its agent has budget", () => {
    const s = open();
    const w = create(s).work;
    for (let i = 1; i <= 4; i++) {
      const r = s.reserveSession(w.workId, { jobId: "j1", claimId: `c${i}` });
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.session.no).toBe(i);
        s.closeSession(r.session.sessionId, { iterations: 1, execMs: 1000, stopCause: "max_reached" });
      }
    }
    expect(s.getWork(w.workId)!.state).not.toBe("blocked");
    expect(s.getWork(w.workId)!.sessionsUsed).toBe(4);
  });

  test("a reservation carries the iteration limit and one session's wall time", () => {
    const s = open();
    const w = create(s).work;
    const r1 = s.reserveSession(w.workId, { jobId: "j", claimId: "c1" });
    expect(r1.ok && r1.maxIterations).toBe(5);
    expect(r1.ok && r1.deadlineMs).toBe(10 * 60_000);
    if (r1.ok) s.closeSession(r1.session.sessionId, { iterations: 5, execMs: 25 * 60_000, stopCause: "max_reached" });
    const r2 = s.reserveSession(w.workId, { jobId: "j", claimId: "c2" });
    expect(r2.ok && r2.deadlineMs).toBe(10 * 60_000);
  });

  test("a spent agent budget leaves the work waiting and files one request, never blocking it", () => {
    const s = open();
    const w = create(s).work;
    // One session never spends past the time bound it holds (#776 review), so the whole grant takes many sessions.
    for (let n = 0; s.agentBudget("finn").remainingMs > 0; n++) {
      const r = s.reserveSession(w.workId, { jobId: "j", claimId: `c${n}` });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      s.closeSession(r.session.sessionId, { iterations: 1, execMs: r.session.heldMs, stopCause: "deadline" });
    }
    const r2 = s.reserveSession(w.workId, { jobId: "j", claimId: "c2" });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.reason).toBe("budget");
    const after = s.getWork(w.workId)!;
    expect(after.state).toBe("checkpointed");
    expect(after.blockedReason).toBeNull();
    expect(s.listBudgetRequests("finn")).toHaveLength(1);
  });

  test("closing a session adds its iterations and time to the work counters", () => {
    const s = open();
    const w = create(s).work;
    const r = s.reserveSession(w.workId, { jobId: "j", claimId: "c1" });
    if (r.ok) s.closeSession(r.session.sessionId, { iterations: 4, execMs: 90_000, stopCause: "done" });
    const after = s.getWork(w.workId)!;
    expect(after.iterationsUsed).toBe(4);
    expect(after.execMsUsed).toBe(90_000);
  });

  test("closing a session twice counts it once", () => {
    const s = open();
    const w = create(s).work;
    const r = s.reserveSession(w.workId, { jobId: "j", claimId: "c1" });
    if (r.ok) {
      s.closeSession(r.session.sessionId, { iterations: 4, execMs: 90_000, stopCause: "done" });
      s.closeSession(r.session.sessionId, { iterations: 4, execMs: 90_000, stopCause: "done" });
    }
    expect(s.getWork(w.workId)!.iterationsUsed).toBe(4);
    expect(s.getWork(w.workId)!.execMsUsed).toBe(90_000);
  });

  test("a session reserved for an unknown or terminal work is refused", () => {
    const s = open();
    expect(s.reserveSession("nope", { jobId: "j", claimId: "c" })).toEqual({ ok: false, reason: "no-work" });
    const w = create(s).work;
    s.setState(w.workId, "accepted");
    const r = s.reserveSession(w.workId, { jobId: "j", claimId: "c" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("state");
  });
});

describe("durability across restart", () => {
  test("counters, state and events are unchanged after closing and reopening the file", () => {
    const path = tempDb();
    const a = open(path);
    const w = create(a).work;
    const r = a.reserveSession(w.workId, { jobId: "j", claimId: "c1" });
    if (r.ok) a.closeSession(r.session.sessionId, { iterations: 3, execMs: 60_000, stopCause: "max_reached" });
    a.setState(w.workId, "checkpointed");
    a.appendEvent(w.workId, "first", { n: 1 });
    a.appendEvent(w.workId, "second", { n: 2 });
    const before = a.getWork(w.workId)!;
    a.close();

    const b = open(path);
    const after = b.getWork(w.workId)!;
    expect(after.sessionsUsed).toBe(before.sessionsUsed);
    expect(after.iterationsUsed).toBe(before.iterationsUsed);
    expect(after.execMsUsed).toBe(before.execMsUsed);
    expect(after.state).toBe("checkpointed");
    const mine = (id: string, kinds: string[]) => b.listEvents(id).map((e) => e.kind).filter((k) => kinds.includes(k));
    expect(mine(w.workId, ["first", "second"])).toEqual(["first", "second"]);
    expect(b.listEvents(w.workId).map((e) => e.kind)[0]).toBe("created");
  });

  test("a session left open at restart is charged its full wall time and flagged unknown, never reset", () => {
    const path = tempDb();
    const a = open(path);
    const w = create(a).work;
    const r = a.reserveSession(w.workId, { jobId: "j", claimId: "c1" });
    expect(r.ok).toBe(true);
    a.close();

    const b = open(path);
    const recovered = b.recoverOpenSessions();
    expect(recovered.length).toBe(1);
    const after = b.getWork(w.workId)!;
    expect(after.sessionsUsed).toBe(1);
    expect(after.execMsUsed).toBe(10 * 60_000);
    expect(b.listSessions(w.workId)[0]!.endedUnknown).toBe(true);
    expect(b.recoverOpenSessions().length).toBe(0);
  });

  test("recovering after a reclaim charges the open session's time to the agent, not to the work", () => {
    const path = tempDb();
    const a = open(path);
    const w = create(a).work;
    for (let i = 0; i < 2; i++) {
      const r = a.reserveSession(w.workId, { jobId: "j", claimId: `c${i}` });
      if (r.ok) a.closeSession(r.session.sessionId, { iterations: 1, execMs: 1000, stopCause: "max_reached" });
    }
    const held = a.reserveSession(w.workId, { jobId: "j", claimId: "c-open" }); // left open when the process dies
    expect(held.ok).toBe(true);
    a.close();
    const b = open(path);
    b.recoverOpenSessions();
    // The open session's whole deadline is charged to the agent's budget and the work keeps its non-terminal state.
    expect(b.agentBudget("finn").spentMs).toBe(2_000 + 10 * 60_000);
    expect(b.getWork(w.workId)!.state).not.toBe("blocked");
    const r = b.reserveSession(w.workId, { jobId: "j", claimId: "c9" });
    expect(r.ok).toBe(true);
  });
});

describe("events", () => {
  test("a secret-looking field is redacted when the event is written", () => {
    const s = open();
    const w = create(s).work;
    s.appendEvent(w.workId, "claim", { claimId: "c1", token: "ghp_secret", nested: { authorization: "Bearer x", ok: 1 } });
    const e = s.listEvents(w.workId).find((x) => x.kind === "claim")!;
    expect(JSON.stringify(e.detail)).not.toContain("ghp_secret");
    expect(JSON.stringify(e.detail)).not.toContain("Bearer x");
    expect((e.detail as { claimId: string }).claimId).toBe("c1");
  });

  test("events keep insert order", () => {
    const s = open();
    const w = create(s).work;
    for (const k of ["a", "b", "c"]) s.appendEvent(w.workId, k, {});
    expect(s.listEvents(w.workId).map((e) => e.kind).filter((k) => ["a", "b", "c"].includes(k))).toEqual(["a", "b", "c"]);
  });
});

describe("fallback head recovery (rfcclub/anima#726)", () => {
  const PUSHED = "c".repeat(40);
  const OLD = "a".repeat(40);
  const blocked = (s: WorkStore) => {
    const w = create(s).work;
    s.recordPullRequest(w.workId, { number: 12, head: OLD, url: "https://github.com/rfcclub/anima/pull/12" });
    s.setState(w.workId, "blocked", "publish fallback produced no verified pull request: publish fallback head not visible: pushed " + PUSHED + ", GitHub head " + OLD);
    return s.getWork(w.workId)!;
  };
  const input = (expected: ReturnType<typeof blocked>) => ({
    expected,
    pushed: PUSHED,
    pr: { number: 12, head: PUSHED, url: "https://github.com/rfcclub/anima/pull/12" },
    review: { key: "review:" + expected.workId + ":12@" + PUSHED, payload: { repo: "rfcclub/anima", number: 12, head: PUSHED } },
  });

  test("a blocked work recovers once its pull request head is the pushed commit", () => {
    const s = open();
    const expected = blocked(s);
    expect(s.recoverFallbackHead(input(expected))).toBe(true);
    const w = s.getWork(expected.workId)!;
    expect([w.state, w.prHead, w.blockedReason]).toEqual(["in-review", PUSHED, null]);
    expect(s.listEvents(expected.workId).some((e) => e.kind === "fallback-head-recovered")).toBe(true);
    expect(s.listOutbox(expected.workId).map((e) => e.key)).toEqual(["review:" + expected.workId + ":12@" + PUSHED]);
  });

  test("a work whose state or reason changed after the read is left alone", () => {
    const s = open();
    const expected = blocked(s);
    s.setState(expected.workId, "blocked", "something else entirely");
    expect(s.recoverFallbackHead(input(expected))).toBe(false);
    expect(s.getWork(expected.workId)!.state).toBe("blocked");
    expect(s.listOutbox(expected.workId)).toEqual([]);
  });

  test("a pull request head that is not the pushed commit is not recovered", () => {
    const s = open();
    const expected = blocked(s);
    const bad = input(expected);
    bad.pr = { ...bad.pr, head: "b".repeat(40) };
    expect(s.recoverFallbackHead(bad)).toBe(false);
    expect(s.getWork(expected.workId)!.state).toBe("blocked");
  });

  test("a work that is no longer blocked does not recover twice", () => {
    const s = open();
    const expected = blocked(s);
    expect(s.recoverFallbackHead(input(expected))).toBe(true);
    expect(s.recoverFallbackHead(input(expected))).toBe(false);
    expect(s.listOutbox(expected.workId).length).toBe(1);
  });
});

describe("outbox enqueue and retirement (rfcclub/anima#646)", () => {
  const review = (s: WorkStore, workId: string, head: string) => s.enqueueOutbox({
    key: `review:${workId}:12@${head}`, workId, purpose: "review",
    payload: { repo: "rfcclub/anima", number: 12, head },
  });

  test("a head that comes back revives exactly the operation retired for it", () => {
    const s = open();
    const w = create(s).work;
    const a = "a".repeat(40);
    expect(review(s, w.workId, a)).toBe(true);
    s.supersedeOutbox(`review:${w.workId}:12@${a}`);
    expect(review(s, w.workId, a)).toBe(true);
    expect(s.listOutbox(w.workId).map((e) => [e.key, e.status]))
      .toEqual([[`review:${w.workId}:12@${a}`, "pending"]]);
  });

  test("a done or pending operation stays idempotent", () => {
    const s = open();
    const w = create(s).work;
    const a = "a".repeat(40);
    review(s, w.workId, a);
    expect(review(s, w.workId, a)).toBe(false);
    s.completeOutbox(`review:${w.workId}:12@${a}`);
    expect(review(s, w.workId, a)).toBe(false);
    expect(s.listOutbox(w.workId).map((e) => e.status)).toEqual(["done"]);
  });
});

describe("database path", () => {
  test("ANIMA_WORK_DB wins", () => {
    expect(resolveWorkDbPath({ ANIMA_WORK_DB: "/x/y.db", NODE_ENV: "test" })).toBe("/x/y.db");
  });

  test("under NODE_ENV=test without an override the store is in memory, never the live file", () => {
    expect(resolveWorkDbPath({ NODE_ENV: "test", HOME: "/home/user" })).toBe(":memory:");
  });

  test("otherwise it is work.db under the ANIMA home", () => {
    expect(resolveWorkDbPath({ HOME: "/home/user" })).toBe("/home/user/.anima/work.db");
  });
});

describe("review claims (rfcclub/anima#823)", () => {
  const HEAD = "a".repeat(40);
  /** Reserves a claim, admitting it unconditionally (the decision itself is tested in review-limits.test.ts). */
  const claim = (s: WorkStore, over: Partial<{ claimId: string; reviewerMeshId: string; repo: string; number: number; head: string }> = {}) =>
    s.reserveReviewClaim({
      claimId: "c1", reviewerMeshId: "cleo@anima", repo: "rfcclub/anima", number: 7, head: HEAD, ...over,
      admit: () => true,
    });
  /** The claim was written by this call: the only outcome that means a review may run under a fresh row. */
  const reserved = (s: WorkStore, over: Parameters<typeof claim>[1] = {}) => claim(s, over).kind === "reserved";

  test("a reviewer's open count is its distinct pull requests, whatever the head", () => {
    const s = open();
    expect(reserved(s)).toBe(true);
    expect(reserved(s, { claimId: "c2", head: "b".repeat(40) })).toBe(true);
    // The same pull request on a second claim is one open review, not two.
    claim(s, { claimId: "c3", head: "b".repeat(40) });
    expect(s.openReviewCountForReviewer("cleo@anima")).toBe(1);
    expect(s.openReviewCountForReviewer("CLEO@anima")).toBe(1);
    expect(s.openReviewCountForReviewer("jade@anima")).toBe(0);
  });

  test("a posted review keeps counting until the pull request closes", () => {
    const s = open();
    claim(s);
    s.completeReviewClaim("c1");
    expect(s.openReviewCountForReviewer("cleo@anima")).toBe(1);
    expect(s.reviewersOnHead({ repo: "rfcclub/anima", number: 7, head: HEAD })).toBe(1);
    s.finishReviewClaims({ repo: "rfcclub/anima", number: 7 });
    expect(s.openReviewCountForReviewer("cleo@anima")).toBe(0);
    expect(s.reviewersOnHead({ repo: "rfcclub/anima", number: 7, head: HEAD })).toBe(0);
  });

  test("a dropped claim frees the slot at once and the head counts one reviewer fewer", () => {
    const s = open();
    claim(s, { claimId: "c1", reviewerMeshId: "cleo@anima" });
    claim(s, { claimId: "c2", reviewerMeshId: "jade@anima" });
    expect(s.reviewersOnHead({ repo: "rfcclub/anima", number: 7, head: HEAD })).toBe(2);
    s.dropReviewClaim("c1");
    expect(s.reviewersOnHead({ repo: "rfcclub/anima", number: 7, head: HEAD })).toBe(1);
    expect(s.openReviewCountForReviewer("cleo@anima")).toBe(0);
  });

  test("the head count is per revision: a moved head carries no reviewers yet", () => {
    const s = open();
    claim(s);
    expect(s.reviewersOnHead({ repo: "rfcclub/anima", number: 7, head: "b".repeat(40) })).toBe(0);
  });

  test("the counts exclude the pull request and the reviewer being claimed", () => {
    const s = open();
    claim(s, { claimId: "c1", reviewerMeshId: "cleo@anima", number: 7 });
    claim(s, { claimId: "c2", reviewerMeshId: "jade@anima", number: 8 });
    // Re-reviewing #7 on a new head sees no other pull request of cleo's, and cleo is excluded from the head count
    // even though the row for #7 is its own.
    let seen: { otherOpenReviews: number; otherReviewersOnHead: number } | null = null;
    const admitted = s.reserveReviewClaim({
      claimId: "c3", reviewerMeshId: "cleo@anima", repo: "rfcclub/anima", number: 7, head: "b".repeat(40),
      admit: (counts) => { seen = counts; return true; },
    });
    expect(admitted.kind).toBe("reserved");
    // The pull request is held, so the open cap is exempt; the claimed head is not, so the head cap is not.
    expect(seen).toEqual({ otherOpenReviews: 0, otherReviewersOnHead: 0, holdsTarget: true, holdsHeadTarget: false });
    expect(s.reviewersOnHead({ repo: "rfcclub/anima", number: 7, head: "b".repeat(40) })).toBe(1);
  });

  /**
   * rfcclub/anima#1028: the reviewers-per-pr exemption must be head-scoped, like the cap it bypasses. A reviewer that
   * posted on an earlier head of a pull request is a *new* reviewer on its current head: admitting it there pushes the
   * head past the cap, so the store reports the head evidence the decision needs separately from the pull-request one.
   */
  test("a returning reviewer from an earlier head does not push the claimed head over its cap", () => {
    const s = open();
    const HEAD_B = "b".repeat(40);
    const maxReviewersPerPr = 2;
    // Reviewer 1 reviews head A and posts it: it now holds the pull request, but only on head A.
    expect(reserved(s, { claimId: "cleo-a", reviewerMeshId: "cleo@anima", head: HEAD })).toBe(true);
    s.completeReviewClaim("cleo-a");
    // Two other pool reviewers fill head B to the cap.
    expect(reserved(s, { claimId: "jade-b", reviewerMeshId: "jade@anima", head: HEAD_B })).toBe(true);
    expect(reserved(s, { claimId: "nash-b", reviewerMeshId: "nash@anima", head: HEAD_B })).toBe(true);
    expect(s.reviewersOnHead({ repo: "rfcclub/anima", number: 7, head: HEAD_B })).toBe(maxReviewersPerPr);
    // The returning reviewer is refused by the head cap, exactly as any third reviewer on that head is.
    const returning = (reviewerMeshId: string) => s.reserveReviewClaim({
      claimId: `return-${reviewerMeshId}`, reviewerMeshId, repo: "rfcclub/anima", number: 7, head: HEAD_B,
      admit: (counts) => counts.otherReviewersOnHead < maxReviewersPerPr || counts.holdsHeadTarget === true,
    });
    expect(returning("cleo@anima").kind).toBe("refused");
    expect(s.reviewersOnHead({ repo: "rfcclub/anima", number: 7, head: HEAD_B })).toBeLessThanOrEqual(maxReviewersPerPr);
    // A second look at the head it does hold adds no reviewer, so that is still admitted.
    expect(returning("jade@anima").kind).toBe("reserved");
    expect(s.reviewersOnHead({ repo: "rfcclub/anima", number: 7, head: HEAD_B })).toBe(maxReviewersPerPr);
  });

  test("a refused claim writes nothing, so the next attempt sees the same load", () => {
    const s = open();
    claim(s);
    const refused = s.reserveReviewClaim({
      claimId: "c2", reviewerMeshId: "jade@anima", repo: "rfcclub/anima", number: 8, head: HEAD,
      admit: () => false,
    });
    expect(refused.kind).toBe("refused");
    expect(s.openReviewCountForReviewer("jade@anima")).toBe(0);
    expect(s.reviewersOnHead({ repo: "rfcclub/anima", number: 8, head: HEAD })).toBe(0);
  });

  test("the same claim reserved twice is one row", () => {
    const s = open();
    expect(reserved(s)).toBe(true);
    expect(claim(s).kind).toBe("existing");
    expect(s.openReviewCountForReviewer("cleo@anima")).toBe(1);
  });

  test("an unposted claim past its lease stops counting; a posted one never does", () => {
    let clock = Date.parse("2026-11-01T00:00:00Z");
    const s = WorkStore.open(":memory:", { now: () => clock });
    stores.push(s);
    claim(s, { claimId: "stale", reviewerMeshId: "cleo@anima" });
    claim(s, { claimId: "posted", reviewerMeshId: "jade@anima", number: 8 });
    s.completeReviewClaim("posted");
    clock += 8 * 24 * 3_600_000;
    claim(s, { claimId: "new", reviewerMeshId: "nash@anima", number: 9 });
    // The claim a crash left behind is gone; the posted review still holds its open pull request.
    expect(s.openReviewCountForReviewer("cleo@anima")).toBe(0);
    expect(s.openReviewCountForReviewer("jade@anima")).toBe(1);
    expect(s.openReviewCountForReviewer("nash@anima")).toBe(1);
  });

  /**
   * rfcclub/anima#823 review: an unposted claim is expired on the lease the queue confirmed for it, not on the wall
   * clock. A worker that keeps heartbeating keeps its row; a lease that ran out frees the slot for the next claim.
   */
  test("an unposted claim lives on its renewed lease, not on its age", () => {
    let clock = Date.parse("2026-11-01T00:00:00Z");
    const s = WorkStore.open(":memory:", { now: () => clock });
    stores.push(s);
    // A row written with lease evidence, renewed as if its worker kept heartbeating through a long review.
    s.reserveReviewClaim({
      claimId: "live", reviewerMeshId: "cleo@anima", repo: "rfcclub/anima", number: 7, head: HEAD,
      leaseExpiresAt: clock + 300_000, admit: () => true,
    });
    for (let i = 0; i < 5; i += 1) {
      clock += 8 * 3_600_000; // well past any age bound, but the lease keeps being renewed
      s.renewReviewClaim({ claimId: "live", leaseExpiresAt: clock + 300_000 });
      claim(s, { claimId: `other-${i}`, reviewerMeshId: "jade@anima", number: 100 + i });
      expect(s.openReviewCountForReviewer("cleo@anima")).toBe(1);
    }
    // The heartbeats stop: once the last confirmed lease runs out, the row stops counting.
    clock += 400_000;
    claim(s, { claimId: "after-loss", reviewerMeshId: "nash@anima", number: 200 });
    expect(s.openReviewCountForReviewer("cleo@anima")).toBe(0);
  });

  test("a claim with no lease evidence still expires by age, so a crash cannot block its reviewer", () => {
    let clock = Date.parse("2026-11-01T00:00:00Z");
    const s = WorkStore.open(":memory:", { now: () => clock });
    stores.push(s);
    // No lease from the queue (a crash between the claim and its first heartbeat).
    claim(s, { claimId: "no-evidence", reviewerMeshId: "cleo@anima" });
    expect(s.openReviewCountForReviewer("cleo@anima")).toBe(1);
    clock += 25 * 3_600_000;
    claim(s, { claimId: "later", reviewerMeshId: "jade@anima", number: 8 });
    expect(s.openReviewCountForReviewer("cleo@anima")).toBe(0);
  });

  test("a posted review is never expired by its lease running out, only by its pull request closing", () => {
    let clock = Date.parse("2026-11-01T00:00:00Z");
    const s = WorkStore.open(":memory:", { now: () => clock });
    stores.push(s);
    s.reserveReviewClaim({
      claimId: "posted", reviewerMeshId: "cleo@anima", repo: "rfcclub/anima", number: 7, head: HEAD,
      leaseExpiresAt: clock + 300_000, admit: () => true,
    });
    s.completeReviewClaim("posted");
    clock += 30 * 24 * 3_600_000;
    claim(s, { claimId: "unrelated", reviewerMeshId: "jade@anima", number: 8 });
    // The lease ran out long ago, but the review was posted: the slot is held until the pull request closes.
    expect(s.openReviewCountForReviewer("cleo@anima")).toBe(1);
    s.finishReviewClaims({ repo: "rfcclub/anima", number: 7 });
    expect(s.openReviewCountForReviewer("cleo@anima")).toBe(0);
  });

  /**
   * rfcclub/anima#1029: the bounded per-claim state read of an assignee-mode poll has to advance, so the store keeps
   * the last number read per repository and hands it back to the next poll. A repository no poll has read yet has no
   * cursor, and repositories never read each other's.
   */
  test("the last number an assignee poll read is kept per repository", () => {
    const s = open();
    expect(s.reviewClaimReadCursor("rfcclub/anima")).toBeNull();
    s.recordReviewClaimRead({ repo: "rfcclub/anima", number: 309 });
    expect(s.reviewClaimReadCursor("rfcclub/anima")).toBe(309);
    // A later poll moves the same row forward instead of adding a second one.
    s.recordReviewClaimRead({ repo: "rfcclub/anima", number: 319 });
    expect(s.reviewClaimReadCursor("rfcclub/anima")).toBe(319);
    // The repository name is matched case-insensitively, as every other claim read is.
    expect(s.reviewClaimReadCursor("RFCClub/Anima")).toBe(319);
    // Another repository has its own cursor, unset until it is read.
    expect(s.reviewClaimReadCursor("rfcclub/orca")).toBeNull();
    s.recordReviewClaimRead({ repo: "rfcclub/orca", number: 5 });
    expect(s.reviewClaimReadCursor("rfcclub/anima")).toBe(319);
    expect(s.reviewClaimReadCursor("rfcclub/orca")).toBe(5);
  });

  /**
   * rfcclub/anima#1029 review: a claim whose state read failed must not be abandoned, so the store keeps the numbers
   * that failed on the latest poll of each repository and hands them back for the next poll to try first. The set is
   * replaced per poll, so a claim read successfully is forgotten, and repositories keep their own.
   */
  test("the numbers whose claim read failed are kept per repository and replaced per poll", () => {
    const s = open();
    expect(s.reviewClaimReadFailures("rfcclub/anima")).toEqual([]);
    s.recordReviewClaimReadFailures({ repo: "rfcclub/anima", numbers: [309, 300] });
    // Handed back in ascending order, so the retry order is stable.
    expect(s.reviewClaimReadFailures("rfcclub/anima")).toEqual([300, 309]);
    expect(s.reviewClaimReadFailures("RFCClub/Anima")).toEqual([300, 309]);
    // The whole set is rewritten: a claim that read cleanly this time is no longer remembered.
    s.recordReviewClaimReadFailures({ repo: "rfcclub/anima", numbers: [309] });
    expect(s.reviewClaimReadFailures("rfcclub/anima")).toEqual([309]);
    // An empty set clears the repository, as a poll that read everything it attempted does.
    s.recordReviewClaimReadFailures({ repo: "rfcclub/anima", numbers: [] });
    expect(s.reviewClaimReadFailures("rfcclub/anima")).toEqual([]);
    // Another repository keeps its own failures.
    s.recordReviewClaimReadFailures({ repo: "rfcclub/anima", numbers: [301] });
    s.recordReviewClaimReadFailures({ repo: "rfcclub/orca", numbers: [5] });
    expect(s.reviewClaimReadFailures("rfcclub/anima")).toEqual([301]);
    expect(s.reviewClaimReadFailures("rfcclub/orca")).toEqual([5]);
    // The same number recorded twice in one set is one row.
    s.recordReviewClaimReadFailures({ repo: "rfcclub/orca", numbers: [5, 5, 6] });
    expect(s.reviewClaimReadFailures("rfcclub/orca")).toEqual([5, 6]);
  });

  test("a claim ID held by another claim is a conflict, so no review runs under the wrong row", () => {
    const s = open();
    expect(reserved(s, { claimId: "c1", reviewerMeshId: "cleo@anima" })).toBe(true);
    const taken = claim(s, { claimId: "c1", reviewerMeshId: "jade@anima", number: 8 });
    expect(taken.kind).toBe("conflict");
    // Nothing was written for jade: the row still belongs to cleo on #7.
    expect(s.openReviewCountForReviewer("jade@anima")).toBe(0);
    expect(s.reviewersOnHead({ repo: "rfcclub/anima", number: 8, head: HEAD })).toBe(0);
  });

  test("two connections cannot both take the last slot: the count and the insert are one immediate transaction", () => {
    const path = tempDb();
    const a = open(path);
    const b = open(path);
    // A cap of one open review, decided from the counts the store hands back inside its own transaction.
    const capped = (s: WorkStore, claimId: string, number: number) => s.reserveReviewClaim({
      claimId, reviewerMeshId: "cleo@anima", repo: "rfcclub/anima", number, head: HEAD,
      admit: (counts) => counts.otherOpenReviews < 1,
    });
    expect(capped(a, "a1", 1).kind).toBe("reserved");
    // The second reservation is refused on A, and B sees the same committed load from its own connection.
    expect(capped(a, "a2", 2).kind).toBe("refused");
    expect(capped(b, "b1", 3).kind).toBe("refused");
    expect(b.openReviewCountForReviewer("cleo@anima")).toBe(1);
    // Once the held pull request closes, B can take the slot: the count is read from the same committed rows.
    a.finishReviewClaims({ repo: "rfcclub/anima", number: 1 });
    expect(capped(b, "b1", 3).kind).toBe("reserved");
  });

  /**
   * rfcclub/anima#823 review (cutover): a reviewer that already holds more pull requests than the cap — the case just
   * after the caps are switched on — can still be handed the new head of one it holds, and still cannot take a sixth.
   */
  test("a reviewer already above the cap keeps re-reviewing what it holds and takes nothing new", () => {
    const s = open();
    for (const number of [1, 2, 3, 4, 5]) {
      expect(reserved(s, { claimId: `held-${number}`, number })).toBe(true);
    }
    const capped = (claimId: string, number: number, head = HEAD) => s.reserveReviewClaim({
      claimId, reviewerMeshId: "cleo@anima", repo: "rfcclub/anima", number, head,
      admit: (counts) => counts.holdsTarget === true || counts.otherOpenReviews < 2,
    });
    // Five open pull requests are held and the cap is two: a sixth is refused...
    expect(capped("sixth", 6).kind).toBe("refused");
    // ...but the new head of one cleo already holds is admitted, and does not become a second review of it.
    expect(capped("head-b-3", 3, "b".repeat(40)).kind).toBe("reserved");
    expect(s.openReviewCountForReviewer("cleo@anima")).toBe(5);
  });

  /**
   * rfcclub/anima#823 review: another writer holding the store is a reason to offer the job again, never a failed
   * review. The reservation reports `busy` instead of throwing `SQLITE_BUSY` out of the immediate transaction.
   */
  test("a store another writer holds reports busy instead of throwing", () => {
    const path = tempDb();
    const s = open(path);
    // A second connection on the same file takes the write lock and keeps it, so this reservation cannot get it.
    const writer = new Database(path);
    try {
      writer.run("BEGIN IMMEDIATE");
      writer.run("CREATE TABLE IF NOT EXISTS lock_probe (n INTEGER)");
      const outcome = claim(s);
      expect(outcome.kind).toBe("busy");
      // Nothing was decided or written: the claim is not recorded and holds no slot.
      expect(s.openReviewCountForReviewer("cleo@anima")).toBe(0);
    } finally {
      writer.run("ROLLBACK");
      writer.close();
    }
    // The lock is gone: the same claim now reserves, so a busy store only deferred the work.
    expect(claim(s).kind).toBe("reserved");
  });
});
