/**
 * rfcclub/anima#776 Task 3 — grant rules.
 *
 * RED-first: no grant evaluation exists yet, so progress-based auto-grants,
 * the ceiling, the consecutive counter and the self-grant refusal are all absent.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadWorkConfig } from "../../src/work/config";
import { WorkStore } from "../../src/work/store";

let store: WorkStore;

beforeEach(() => { store = WorkStore.open(":memory:"); });
afterEach(() => store.close());

const HOUR = 60 * 60_000;

function makeWork(agent: string, issue = 7) {
  const config = loadWorkConfig({ author: agent });
  return store.createWork({ repo: "example/repo", issue, approvedDigest: "a".repeat(12), config }).work;
}

function spendAndRequest(agent: string, workId: string, askedMs = HOUR) {
  store.setAgentBudget(agent, 0);
  store.fileBudgetRequest({ agent, workId, done: "did work", remaining: "more work", askedMs });
  return store.openBudgetRequest(agent)!;
}

describe("automatic grants", () => {
  test("a request showing progress within the ceiling is granted automatically", () => {
    const work = makeWork("finn");
    const request = spendAndRequest("finn", work.workId);
    // Progress: a new pull-request event after the request was filed.
    store.appendEvent(work.workId, "pull-request", { number: 12, head: "b".repeat(40) });

    const outcome = store.evaluateBudgetRequest(request.id, { ceilingMs: HOUR, autoGrantsInARow: 3 });
    expect(outcome).toEqual({ kind: "granted", by: "system:auto", ms: HOUR });
    expect(store.agentBudget("finn").remainingMs).toBe(HOUR);
    expect(store.openBudgetRequest("finn")).toBe(null);
  });

  test("a request with no progress needs a person", () => {
    const work = makeWork("finn");
    const request = spendAndRequest("finn", work.workId);

    const outcome = store.evaluateBudgetRequest(request.id, { ceilingMs: HOUR, autoGrantsInARow: 3 });
    expect(outcome).toEqual({ kind: "needs-person", reason: "no-progress" });
    expect(store.openBudgetRequest("finn")).not.toBe(null);
    expect(store.agentBudget("finn").remainingMs).toBe(0);
  });

  test("a request above the ceiling needs a person even with progress", () => {
    const work = makeWork("finn");
    const request = spendAndRequest("finn", work.workId, 5 * HOUR);
    store.appendEvent(work.workId, "pull-request", { number: 12, head: "b".repeat(40) });

    const outcome = store.evaluateBudgetRequest(request.id, { ceilingMs: HOUR, autoGrantsInARow: 3 });
    expect(outcome).toEqual({ kind: "needs-person", reason: "above-ceiling" });
  });

  test("automatic grants stop after the configured number in a row", () => {
    const work = makeWork("finn");
    for (let i = 0; i < 3; i += 1) {
      const request = spendAndRequest("finn", work.workId);
      store.appendEvent(work.workId, "pull-request", { number: 12 + i, head: String(i).repeat(40) });
      expect(store.evaluateBudgetRequest(request.id, { ceilingMs: HOUR, autoGrantsInARow: 3 }).kind).toBe("granted");
    }
    const fourth = spendAndRequest("finn", work.workId);
    store.appendEvent(work.workId, "pull-request", { number: 99, head: "f".repeat(40) });
    expect(store.evaluateBudgetRequest(fourth.id, { ceilingMs: HOUR, autoGrantsInARow: 3 }))
      .toEqual({ kind: "needs-person", reason: "auto-grants-exhausted" });
  });
});

describe("no agent grants its own budget", () => {
  test("a grant by the requesting agent is refused", () => {
    expect(() => store.grantAgentBudget("finn", HOUR, "finn", "manual")).toThrow("cannot grant its own budget");
  });

  test("an agent cannot decide its own request", () => {
    const work = makeWork("finn");
    const request = spendAndRequest("finn", work.workId);
    expect(() => store.decideBudgetRequest(request.id, "granted", "finn")).toThrow("cannot decide its own");
  });
});

describe("a refused or unanswered request is not terminal", () => {
  test("a refused request leaves the work waiting and the request listed", () => {
    const work = makeWork("finn");
    const request = spendAndRequest("finn", work.workId);
    store.decideBudgetRequest(request.id, "refused", "luna");

    expect(store.getWork(work.workId)!.state).not.toBe("blocked");
    expect(store.getWork(work.workId)!.state).not.toBe("accepted");
    const listed = store.listBudgetRequests("finn");
    expect(listed.at(-1)!.status).toBe("refused");
    expect(listed.at(-1)!.decisionBy).toBe("luna");
  });
});
