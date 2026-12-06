/**
 * rfcclub/anima#776 — budget belongs to the agent, not to the work.
 *
 * These are RED-first: on the current code a work at its session count or past
 * its wall is blocked, there is no agent budget row, and a refusal blocks the
 * work. Each test states which of those it pins.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadWorkConfig } from "../../src/work/config";
import { WorkStore } from "../../src/work/store";

let store: WorkStore;

beforeEach(() => { store = WorkStore.open(":memory:"); });
afterEach(() => store.close());

function makeWork(agent = "finn", caps: Record<string, number> = {}, issue = 7) {
  const config = loadWorkConfig({ author: agent, caps });
  return store.createWork({ repo: "example/repo", issue, approvedDigest: "a".repeat(12), config }).work;
}

function reserve(workId: string, tag: string) {
  return store.reserveSession(workId, { jobId: `job-${tag}`, claimId: `claim-${tag}` });
}

describe("a work is no longer bounded by its own session count", () => {
  test("a work at its old maxSessions still reserves while its agent has budget", () => {
    const work = makeWork("finn", { maxSessions: 1, sessionWallMs: 1_000, workWallMs: 1_000 });
    const first = reserve(work.workId, "1");
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    store.closeSession(first.session.sessionId, { iterations: 1, execMs: 100, stopCause: "deadline" });

    // sessionsUsed is now 1 === maxSessions. Today this blocks the work.
    const second = reserve(work.workId, "2");
    expect(second.ok).toBe(true);
    expect(store.getWork(work.workId)!.state).not.toBe("blocked");
    expect(store.getWork(work.workId)!.blockedReason).toBe(null);
  });

  test("a work past its old workWallMs still reserves while its agent has budget", () => {
    const work = makeWork("finn", { sessionWallMs: 100, workWallMs: 100 });
    const first = reserve(work.workId, "1");
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    store.closeSession(first.session.sessionId, { iterations: 1, execMs: 500, stopCause: "deadline" });

    // execMsUsed (500) now exceeds workWallMs (100). Today this blocks the work.
    const second = reserve(work.workId, "2");
    expect(second.ok).toBe(true);
    expect(store.getWork(work.workId)!.state).not.toBe("blocked");
  });
});

describe("charging spends the agent's budget", () => {
  test("a closed session decrements the agent's remaining budget by its execMs", () => {
    const work = makeWork("finn");
    const before = store.agentBudget("finn").remainingMs;
    const reserved = reserve(work.workId, "1");
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;

    store.closeSession(reserved.session.sessionId, { iterations: 2, execMs: 1_500, stopCause: "deadline" });

    expect(store.agentBudget("finn").remainingMs).toBe(before - 1_500);
    expect(store.getWork(work.workId)!.state).not.toBe("blocked");
  });
});

describe("a spent budget refuses without blocking", () => {
  test("an agent with no remaining budget is refused with reason budget and the work stays open", () => {
    const work = makeWork("thrifty");
    store.setAgentBudget("thrifty", 0);

    const refused = reserve(work.workId, "1");
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.reason).toBe("budget");

    const after = store.getWork(work.workId)!;
    expect(after.state).not.toBe("blocked");
    expect(after.blockedReason).toBe(null);
  });

  test("one agent running out does not stop another agent's work", () => {
    const broke = makeWork("thrifty");
    store.setAgentBudget("thrifty", 0);
    const rich = makeWork("finn", {}, 8);

    expect(reserve(broke.workId, "b").ok).toBe(false);
    expect(reserve(rich.workId, "r").ok).toBe(true);
  });

  test("two reservers on one agent cannot both spend the last budget (rfcclub/anima#776)", () => {
    // Two works, one agent, budget for exactly one session.
    const first = makeWork("finn", { sessionWallMs: 1_000 }, 7);
    const second = makeWork("finn", { sessionWallMs: 1_000 }, 8);
    store.setAgentBudget("finn", 1_000);

    // Both see a reservable work; only one of them can be the one that spends the last of the budget.
    const a = reserve(first.workId, "a");
    const b = reserve(second.workId, "b");

    const spent = [a, b].filter((r) => r.ok).length;
    expect(spent).toBe(1);
    const [winner, loser] = a.ok ? [a, b] : [b, a];
    expect(winner.ok).toBe(true);
    if (winner.ok) expect(winner.deadlineMs).toBe(1_000);
    expect(loser).toEqual({ ok: false, reason: "budget" });

    // The loser's work is left open, waiting for a grant — never blocked.
    const loserWork = a.ok ? second : first;
    const after = store.getWork(loserWork.workId)!;
    expect(after.state).not.toBe("blocked");
    expect(after.blockedReason).toBe(null);
  });
});
