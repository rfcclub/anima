/**
 * rfcclub/anima#776 Task 2 — a spent budget files one request with evidence.
 *
 * RED-first: on the current code there is no request table, no filing, and the
 * refusal path has nowhere to record what was done and what is left.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadWorkConfig } from "../../src/work/config";
import { WorkStore } from "../../src/work/store";

let store: WorkStore;

beforeEach(() => { store = WorkStore.open(":memory:"); });
afterEach(() => store.close());

function makeWork(agent: string, issue = 7) {
  const config = loadWorkConfig({ author: agent });
  return store.createWork({ repo: "example/repo", issue, approvedDigest: "a".repeat(12), config }).work;
}

const EVIDENCE = {
  done: "commit a1b2c3 on branch feat/x; PR #12 open at head d4e5f6",
  remaining: "wire the projection and rerun the dashboard suite",
  askedMs: 60 * 60_000,
};

describe("filing a budget request", () => {
  test("a refusal for budget records exactly one open request carrying its evidence", () => {
    const work = makeWork("thrifty");
    store.setAgentBudget("thrifty", 0);

    const refused = store.reserveSession(work.workId, { jobId: "job", claimId: "claim" });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.reason).toBe("budget");

    store.fileBudgetRequest({ agent: "thrifty", workId: work.workId, ...EVIDENCE });

    const open = store.openBudgetRequest("thrifty");
    expect(open).not.toBe(null);
    if (!open) return;
    expect(open.workId).toBe(work.workId);
    expect(open.done).toBe(EVIDENCE.done);
    expect(open.remaining).toBe(EVIDENCE.remaining);
    expect(open.askedMs).toBe(EVIDENCE.askedMs);
    expect(open.status).toBe("open");
  });

  test("a second filing while a request is open records nothing new", () => {
    const work = makeWork("thrifty");
    store.setAgentBudget("thrifty", 0);
    store.fileBudgetRequest({ agent: "thrifty", workId: work.workId, ...EVIDENCE });
    store.fileBudgetRequest({ agent: "thrifty", workId: work.workId, done: "changed", remaining: "changed", askedMs: 1 });

    const all = store.listBudgetRequests("thrifty");
    expect(all.length).toBe(1);
    expect(all[0]!.done).toBe(EVIDENCE.done);
  });

  test("the work stays non-terminal with no blocked reason while its request is open", () => {
    const work = makeWork("thrifty");
    store.setAgentBudget("thrifty", 0);
    const refused = store.reserveSession(work.workId, { jobId: "job", claimId: "claim" });
    expect(refused.ok).toBe(false);
    store.fileBudgetRequest({ agent: "thrifty", workId: work.workId, ...EVIDENCE });

    const after = store.getWork(work.workId)!;
    expect(after.state).not.toBe("blocked");
    expect(after.state).not.toBe("accepted");
    expect(after.blockedReason).toBe(null);
  });

  test("two agents file independently", () => {
    const one = makeWork("thrifty", 7);
    const two = makeWork("penny", 8);
    store.setAgentBudget("thrifty", 0);
    store.setAgentBudget("penny", 0);
    store.fileBudgetRequest({ agent: "thrifty", workId: one.workId, ...EVIDENCE });
    store.fileBudgetRequest({ agent: "penny", workId: two.workId, ...EVIDENCE });

    expect(store.listBudgetRequests("thrifty").length).toBe(1);
    expect(store.listBudgetRequests("penny").length).toBe(1);
    expect(store.openBudgetRequest("thrifty")!.workId).toBe(one.workId);
    expect(store.openBudgetRequest("penny")!.workId).toBe(two.workId);
  });
});
