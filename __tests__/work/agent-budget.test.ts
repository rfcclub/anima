/**
 * work-lane-agent-budget (rfcclub/anima#776): budget is granted to an agent, not to a work.
 * A work carries no session-count or total-time allowance; one session stays bounded in time.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWorkConfig, DEFAULT_BUDGET } from "../../src/work/config";
import { WorkStore } from "../../src/work/store";
import { Reconciler } from "../../src/work/reconciler";

const HEAD = "a".repeat(40);
const SESSION_WALL = 600_000;

let store: WorkStore;

beforeEach(() => {
  store = WorkStore.open(":memory:", { rootBase: mkdtempSync(join(tmpdir(), "agent-budget-")) });
});
afterEach(() => store.close());

let issueNo = 100;
/** A fresh work; each gets its own issue number so two works of one agent are both created. */
function newWork(workId: string, author = "finn"): string {
  store.createWork({
    repo: "rfcclub/anima", issue: issueNo++, approvedDigest: "d".repeat(12), workId,
    config: loadWorkConfig({ author, caps: { sessionWallMs: SESSION_WALL } }),
  });
  return workId;
}

/** Reserve and close one session that used `execMs`. */
function spend(workId: string, execMs: number, n: number): void {
  const reserved = store.reserveSession(workId, { jobId: `job-${n}`, claimId: `claim-${n}` });
  if (!reserved.ok) throw new Error(`reserve ${n} refused: ${reserved.reason}`);
  store.closeSession(reserved.session.sessionId, { iterations: 1, execMs, stopCause: "done" });
}

describe("a work carries no per-work allowance", () => {
  test("the config has a default agent grant and one bounded session, and no per-work caps", () => {
    const c = loadWorkConfig({});
    expect(c.caps).toEqual({ maxStalledRounds: 3, maxIterationsPerSession: 5, sessionWallMs: 10 * 60_000 });
    expect(c.budget).toEqual(DEFAULT_BUDGET);
    expect(c.budget.defaultGrantMs).toBe(5 * 60 * 60_000);
  });

  test("a work runs more sessions than the old default while its agent still has budget", () => {
    const workId = newWork("wbudget00001");
    for (let n = 1; n <= 6; n++) spend(workId, 1_000, n);
    const next = store.reserveSession(workId, { jobId: "job-next", claimId: "claim-next" });
    expect(next.ok).toBe(true);
    expect(store.getWork(workId)!.state).not.toBe("blocked");
  });

  test("a work that ran past the old running wall is still reserved", () => {
    const workId = newWork("wbudget00002");
    spend(workId, 40 * 60_000, 1);
    const next = store.reserveSession(workId, { jobId: "job-2", claimId: "claim-2" });
    expect(next.ok).toBe(true);
    if (next.ok) expect(next.deadlineMs).toBe(SESSION_WALL);
  });
});

describe("a spent agent budget", () => {
  test("refuses a session without blocking the work and files one request", () => {
    const workId = newWork("wbudget00003");
    const grant = store.agentBudget("finn")!.grantedMs;
    spend(workId, grant, 1);
    const refused = store.reserveSession(workId, { jobId: "job-2", claimId: "claim-2" });
    expect(refused).toMatchObject({ ok: false, reason: "budget" });
    // The work waits in a non-terminal state.
    expect(store.getWork(workId)!.state).toBe("checkpointed");
    expect(store.getWork(workId)!.blockedReason).toBeNull();
    const requests = store.listBudgetRequests("finn");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ workId, agent: "finn", status: "pending" });
    // A second refusal does not file a second request.
    store.reserveSession(workId, { jobId: "job-3", claimId: "claim-3" });
    expect(store.listBudgetRequests("finn")).toHaveLength(1);
  });

  test("another agent with budget keeps running", () => {
    const first = newWork("wbudget00004", "finn");
    spend(first, store.agentBudget("finn")!.grantedMs, 1);
    expect(store.reserveSession(first, { jobId: "j", claimId: "c" })).toMatchObject({ ok: false, reason: "budget" });
    const other = newWork("wbudget00005", "pia");
    expect(store.reserveSession(other, { jobId: "j2", claimId: "c2" }).ok).toBe(true);
  });

  test("a grant lets the work continue from its handoff without another command", () => {
    const workId = newWork("wbudget00006");
    spend(workId, store.agentBudget("finn")!.grantedMs, 1);
    const request = store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: "commit abc", left: "tests", head: HEAD } });
    expect(request.status).toBe("pending");
    const granted = store.grantBudgetRequest(request.requestId, { grantedBy: "owner" });
    expect(granted).toMatchObject({ status: "granted", grantedBy: "owner" });
    const next = store.reserveSession(workId, { jobId: "job-2", claimId: "claim-2" });
    expect(next.ok).toBe(true);
  });
});

describe("the automatic grant rule", () => {
  test("progress since the previous grant is granted automatically up to the ceiling", () => {
    const workId = newWork("wbudget00007");
    spend(workId, store.agentBudget("finn")!.grantedMs, 1);
    const request = store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: "commit abc", left: "more", head: HEAD } })!;
    const decided = store.autoDecideBudgetRequest(request.requestId);
    expect(decided).toMatchObject({ status: "granted", grantedBy: "auto" });
  });

  test("no progress, or a request above the ceiling, waits for a person", () => {
    const workId = newWork("wbudget00008");
    spend(workId, store.agentBudget("finn")!.grantedMs, 1);
    const noProgress = store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: "nothing new", left: "more", head: null } })!;
    expect(store.autoDecideBudgetRequest(noProgress.requestId)).toMatchObject({ status: "pending", needsPerson: true });
    const above = store.requestBudget({ workId: newWork("wbudget00009"), agent: "finn", requestedMs: DEFAULT_BUDGET.ceilingMs + 1,
      evidence: { done: "commit", left: "more", head: HEAD } })!;
    expect(store.autoDecideBudgetRequest(above.requestId)).toMatchObject({ status: "pending", needsPerson: true });
  });
});

describe("who may grant, and how often", () => {
  test("the requesting agent never grants its own budget", () => {
    const workId = newWork("wbudget00013");
    spend(workId, store.agentBudget("finn")!.grantedMs, 1);
    const request = store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: "x", left: "y", head: HEAD } })!;
    expect(() => store.grantBudgetRequest(request.requestId, { grantedBy: "finn" })).toThrow(/cannot grant its own/i);
    expect(store.getBudgetRequest(request.requestId)!.status).toBe("pending");
  });

  test("an orchestrating agent grants at most the configured number; after that a person decides", () => {
    const workId = newWork("wbudget00014");
    // Each round spends what is left, so the agent is out of budget again and asks once more.
    const ask = (n: number) => {
      spend(workId, Math.max(1, store.agentBudget("finn").remainingMs), n);
      return store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
        evidence: { done: "x", left: "y", head: null } })!;
    };
    for (let n = 1; n <= store.budget.orchestratorGrantMax; n++) {
      expect(store.grantBudgetRequest(ask(n).requestId, { grantedBy: "orchestrator" }).status).toBe("granted");
    }
    const beyond = ask(9);
    // The orchestrating agent's allowance is spent: only a person may grant this one.
    expect(() => store.grantBudgetRequest(beyond.requestId, { grantedBy: "orchestrator" })).toThrow(/owner|person/i);
    expect(store.getBudgetRequest(beyond.requestId)!.status).toBe("pending");
    expect(store.grantBudgetRequest(beyond.requestId, { grantedBy: "owner", role: "owner" }).status).toBe("granted");
  });
});

describe("a work's estimate is not a limit", () => {
  test("an estimate above the agent's remaining budget does not refuse a session", () => {
    const workId = newWork("wbudget00010");
    expect(store.reserveSession(workId, { jobId: "j", claimId: "c", estimateMs: 10 * 60 * 60_000 }).ok).toBe(true);
  });
});

describe("legacy records stay readable", () => {
  test("a stored caps record with the removed per-work allowance parses and is ignored", () => {
    const legacy = { maxSessions: 3, maxContinuations: 2, maxStalledRounds: 3, maxIterationsPerSession: 5,
      sessionWallMs: 600_000, workWallMs: 1_800_000 };
    const db = join(mkdtempSync(join(tmpdir(), "agent-budget-legacy-")), "work.db");
    const first = WorkStore.open(db, { rootBase: join(tmpdir(), "agent-budget-legacy-roots") });
    first.createWork({ repo: "rfcclub/anima", issue: 9, approvedDigest: "e".repeat(12), workId: "wlegacy0001",
      config: loadWorkConfig({}) });
    first.close();
    const raw = new (require("bun:sqlite").Database)(db);
    raw.run("UPDATE works SET caps_json = ?", [JSON.stringify(legacy)]);
    raw.close();
    const reopened = WorkStore.open(db, { rootBase: join(tmpdir(), "agent-budget-legacy-roots") });
    try {
      expect(reopened.getWork("wlegacy0001")!.caps).toEqual({
        maxStalledRounds: 3, maxIterationsPerSession: 5, sessionWallMs: 600_000,
      });
    } finally {
      reopened.close();
    }
  });
});

describe("a request that needs a person is told once", () => {
  test("a request the automatic rule declined is listed for a person until it is marked told", () => {
    const workId = newWork("wbudget00011");
    spend(workId, store.agentBudget("finn")!.grantedMs, 1);
    const request = store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: "nothing new", left: "more", head: null } })!;
    expect(store.budgetRequestsNeedingPerson()).toEqual([]);
    store.autoDecideBudgetRequest(request.requestId);
    expect(store.budgetRequestsNeedingPerson().map((r) => r.requestId)).toEqual([request.requestId]);
    store.markBudgetRequestNotified(request.requestId);
    // The work keeps waiting; only the notice is done, and it is never sent twice.
    expect(store.budgetRequestsNeedingPerson()).toEqual([]);
    expect(store.getBudgetRequest(request.requestId)).toMatchObject({ status: "pending", needsPerson: true });
    expect(store.getWork(workId)!.state).not.toBe("blocked");
  });
});

describe("the reconciler tells a person once", () => {
  /** Only the store and the notify port matter here: the work has no pull request, so nothing else is read. */
  function reconciler(sent: Array<{ target: string; text: string; messageId?: string }>) {
    return new Reconciler({
      store,
      github: {} as never,
      mesh: {} as never,
      config: { base: "master", authorActorByAgent: {}, authorMeshIds: [], reviewers: [], retryBackoffMs: 60_000 },
      notify: async (input) => { sent.push(input); },
      ownerMeshId: "loop@anima",
      now: () => 1_000,
    });
  }

  test("a request the automatic rule declined is sent to the owner exactly once", async () => {
    const workId = newWork("wbudget00012");
    spend(workId, store.agentBudget("finn")!.grantedMs, 1);
    const request = store.requestBudget({ workId, agent: "finn", requestedMs: 3_600_000,
      evidence: { done: "commit abc", left: "the tests", head: null } })!;
    store.autoDecideBudgetRequest(request.requestId);
    const sent: Array<{ target: string; text: string; messageId?: string }> = [];
    const tick = reconciler(sent);
    await tick.tick();
    await tick.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ target: "loop@anima", messageId: `budget-request:${request.requestId}` });
    expect(sent[0]!.text).toContain("the tests");
    expect(store.getWork(workId)!.state).not.toBe("blocked");
  });
});
