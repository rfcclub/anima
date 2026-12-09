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
import { parseInboxItem } from "../../src/mesh-a2a/inbox-envelope";

const OWNER = "owner-cli-test@mesh";
const ORCHESTRATOR = "orchestrator-cli-test@mesh";
const decisionPolicy = { budgetDecisionPolicy: (sender: string) =>
  sender === OWNER ? "owner" as const : sender === ORCHESTRATOR ? "orchestrator" as const : null };
const source = (sender: string, body: string) => parseInboxItem({
  conversationId: "fixture", sender: "mesh-service@local", content: `[mesh from ${sender}]\n${body}`,
});
function grant(target: WorkStore, requestId: string, sender = OWNER, grantMs?: number) {
  return target.decideBudgetFromMesh(source(sender, `/work-budget grant ${requestId}${grantMs === undefined ? "" : ` ${grantMs}`}`));
}
function refuse(target: WorkStore, requestId: string, reason?: string) {
  return target.decideBudgetFromMesh(source(OWNER, `/work-budget refuse ${requestId}${reason ? ` ${reason}` : ""}`));
}

const HEAD = "a".repeat(40);
/** The tree HEAD a session starts from, as the lane records it: the baseline progress is proven against. */
const BASE = "b".repeat(40);
const SESSION_WALL = 600_000;

let store: WorkStore;

beforeEach(() => {
  store = WorkStore.open(":memory:", { ...decisionPolicy, rootBase: mkdtempSync(join(tmpdir(), "agent-budget-")) });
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

/**
 * Reserves and closes sessions until `execMs` has been spent (at least one session).
 *
 * One session cannot spend past the bound it holds (#776 review), so spending a whole grant takes many bounded
 * sessions; this helper models that, exactly as the lane does.
 */
function spend(workId: string, execMs: number, n: number, startHead?: string, endHead?: string): void {
  let left = execMs;
  for (let round = 0; left > 0 || round === 0; round++) {
    const k = `${n}-${round}`;
    const reserved = store.reserveSession(workId, { jobId: `job-${k}`, claimId: `claim-${k}`,
      ...(startHead === undefined ? {} : { head: startHead }) });
    if (!reserved.ok) throw new Error(`reserve ${k} refused: ${reserved.reason}`);
    const used = Math.min(left, reserved.session.heldMs);
    store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: used, stopCause: "done" });
    // The host, not the agent, records the HEAD a session ended on; progress is only ever proven against that
    // trusted record (#776 review).
    if (endHead !== undefined) recordEnd(workId, reserved.session.sessionId, endHead);
    left -= used;
  }
}

/** The host's stop record for a session that ended on `head`: the only HEAD progress may be proven against. */
function recordEnd(workId: string, sessionId: string, head: string): void {
  store.recordStop({
    sessionId, workId, adapter: "loop", stopCause: "done", cessation: "proven", cessationCheck: null,
    head, status: "", evidence: "unavailable", trusted: true, interrupted: false,
  });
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

  test("a grant on another work while stopping prevents a stale exhaustion request", () => {
    const stopping = newWork("wbudgetstale1");
    const other = newWork("wbudgetstale2");
    spend(stopping, store.agentBudget("finn").grantedMs, 1);
    expect(store.agentBudget("finn").exhausted).toBe(true);
    const otherRequest = store.requestBudget({ workId: other, agent: "finn", requestedMs: SESSION_WALL,
      evidence: { done: null, left: null, head: null } });
    grant(store, otherRequest.requestId);

    expect(store.requestSpentBudgetIfExhausted(stopping)).toBeNull();
    expect(store.listBudgetRequests("finn").filter((request) => request.workId === stopping)).toEqual([]);
    expect(store.reserveSession(stopping, { jobId: "next", claimId: "next" }).ok).toBe(true);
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
    const granted = grant(store, request.requestId);
    expect(granted).toMatchObject({ status: "granted", grantedBy: OWNER });
    const next = store.reserveSession(workId, { jobId: "job-2", claimId: "claim-2" });
    expect(next.ok).toBe(true);
  });
});

describe("the automatic grant rule", () => {
  test("progress since the previous grant is granted automatically up to the ceiling", () => {
    const workId = newWork("wbudget00007");
    // The host records the session ending on HEAD, so that is the head progress may be proven against.
    spend(workId, store.agentBudget("finn")!.grantedMs, 1, BASE, HEAD);
    const request = store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: "commit abc", left: "more", head: HEAD } })!;
    const decided = store.autoDecideBudgetRequest(request.requestId);
    expect(decided).toMatchObject({ status: "granted", grantedBy: "auto" });
  });

  test("the automatic rule stops after autoGrantMax in a row and the next request needs a person", () => {
    const workId = newWork("wbudget00029");
    const ask = (n: number, head: string) => {
      // Every session records the HEAD it starts from and the HEAD the host saw it end on, so each request is
      // proven against a real baseline and a real, host-observed end.
      spend(workId, Math.max(1, store.agentBudget("finn").remainingMs), n, "0".repeat(40), head);
      return store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
        evidence: { done: `commit ${n}`, left: "more", head } })!;
    };
    // Each round stops on a new head, so every request shows progress and is granted without a person, up to the cap.
    for (let n = 1; n <= store.budget.autoGrantMax; n++) {
      const granted = store.autoDecideBudgetRequest(ask(n, (n % 16).toString(16).repeat(40)).requestId);
      expect(granted).toMatchObject({ status: "granted", grantedBy: "auto", needsPerson: false });
    }
    const beyond = store.autoDecideBudgetRequest(ask(store.budget.autoGrantMax + 1, "f".repeat(40)).requestId);
    expect(beyond).toMatchObject({ status: "pending", needsPerson: true });
    expect(store.budgetRequestsNeedingPerson().map((r) => r.requestId)).toEqual([beyond.requestId]);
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
    expect(() => grant(store, request.requestId, "finn")).toThrow(/not permitted/i);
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
      expect(grant(store, ask(n).requestId, ORCHESTRATOR).status).toBe("granted");
    }
    const beyond = ask(9);
    // The orchestrating agent's allowance is spent: only a person may grant this one.
    expect(() => grant(store, beyond.requestId, ORCHESTRATOR)).toThrow(/owner|person/i);
    expect(store.getBudgetRequest(beyond.requestId)!.status).toBe("pending");
    expect(grant(store, beyond.requestId).status).toBe("granted");
  });
});

describe("a grant amount is validated at the store boundary (#776 review)", () => {
  /** A pending request for `agent`, filed on a fresh work, so a grant amount can be tried against it. */
  function ask(agent = "finn", workId = "wbudget00080"): string {
    newWork(workId, agent);
    return store.requestBudget({ workId, agent, requestedMs: 60 * 60_000,
      evidence: { done: "x", left: "y", head: null } }).requestId;
  }

  test("a negative, fractional or otherwise unsafe amount is refused and the ledger is untouched", () => {
    const requestId = ask();
    const before = store.agentBudget("finn");
    for (const grantMs of [-1, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2]) {
      expect(() => grant(store, requestId, OWNER, grantMs)).toThrow(/invalid command|invalid grant amount/);
    }
    // Nothing was mutated: the request is still pending and the agent holds exactly what it held before.
    expect(store.getBudgetRequest(requestId)!.status).toBe("pending");
    expect(store.agentBudget("finn")).toMatchObject({ grantedMs: before.grantedMs, spentMs: before.spentMs });
  });

  test("a grant that would push the ledger past a safe integer is refused", () => {
    // An agent already holding the largest safe amount cannot be granted one more without corrupting the accounting.
    const near = WorkStore.open(":memory:", { ...decisionPolicy, rootBase: mkdtempSync(join(tmpdir(), "agent-budget-overflow-")),
      budget: { defaultGrantMs: Number.MAX_SAFE_INTEGER, ceilingMs: Number.MAX_SAFE_INTEGER } });
    try {
      near.createWork({ repo: "rfcclub/anima", issue: 980, approvedDigest: "d".repeat(12), workId: "wbudget00081",
        config: loadWorkConfig({ author: "finn", caps: { sessionWallMs: SESSION_WALL } }) });
      const requestId = near.requestBudget({ workId: "wbudget00081", agent: "finn", requestedMs: 1_000,
        evidence: { done: null, left: null, head: null } }).requestId;
      expect(() => grant(near, requestId)).toThrow(RangeError);
      expect(near.getBudgetRequest(requestId)!.status).toBe("pending");
      expect(near.agentBudget("finn").grantedMs).toBe(Number.MAX_SAFE_INTEGER);
    } finally {
      near.close();
    }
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

describe("a decision made before the decision order existed (#776 review)", () => {
  /** Drops the decision-order column, so the record is the one a build before it wrote. */
  function forgetDecisionOrder(db: string): void {
    const raw = new (require("bun:sqlite").Database)(db);
    raw.run("ALTER TABLE budget_requests DROP COLUMN decided_seq");
    raw.close();
  }

  test("existing decisions are ordered by when they were made, not by the order their rows were stored", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-budget-seq-"));
    const db = join(dir, "work.db");
    const first = WorkStore.open(db, { rootBase: join(dir, "roots") });
    first.createWork({ repo: "rfcclub/anima", issue: 9, approvedDigest: "e".repeat(12), workId: "wlegacy0002",
      config: loadWorkConfig({}) });
    first.close();
    forgetDecisionOrder(db);
    // Stored later, decided earlier: the sequence must follow the decision, not the row order.
    const raw = new (require("bun:sqlite").Database)(db);
    raw.run(
      `INSERT INTO budget_requests (request_id, work_id, agent, requested_ms, evidence_json, status, needs_person, filed_at, decided_at)
       VALUES ('br-stored-later', 'wlegacy0002', 'finn', 1, '{}', 'refused', 0, '2026-01-02T00:00:00.000Z', '2026-01-05T00:00:00.000Z')`,
    );
    raw.run(
      `INSERT INTO budget_requests (request_id, work_id, agent, requested_ms, evidence_json, status, needs_person, filed_at, decided_at)
       VALUES ('br-stored-earlier', 'wlegacy0002', 'finn', 1, '{}', 'granted', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    );
    raw.close();
    const reopened = WorkStore.open(db, { rootBase: join(dir, "roots") });
    try {
      const seq = (requestId: string) => (reopened as unknown as { db: { query: (sql: string) => { get: (p: string) => { decided_seq: number | null } } } })
        .db.query("SELECT decided_seq FROM budget_requests WHERE request_id = ?").get(requestId).decided_seq;
      expect(seq("br-stored-earlier")).toBe(1);
      expect(seq("br-stored-later")).toBe(2);
    } finally {
      reopened.close();
    }
  });

  test("a grant stored before the column existed still bounds the progress a later request shows", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-budget-upgrade-"));
    const db = join(dir, "work.db");
    const budget = { defaultGrantMs: SESSION_WALL, ceilingMs: SESSION_WALL };
    const before = WorkStore.open(db, { ...decisionPolicy, rootBase: join(dir, "roots"), budget });
    before.createWork({ repo: "rfcclub/anima", issue: 990, approvedDigest: "d".repeat(12), workId: "wlegacy0003",
      config: loadWorkConfig({ author: "finn", caps: { sessionWallMs: SESSION_WALL } }) });
    // One bounded session runs from BASE and the host records it ending on HEAD: it spends the whole grant.
    const opened = before.reserveSession("wlegacy0003", { jobId: "j1", claimId: "c1", head: BASE });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    before.closeSession(opened.session.sessionId, { iterations: 1, execMs: opened.session.heldMs, stopCause: "done" });
    before.recordStop({ sessionId: opened.session.sessionId, workId: "wlegacy0003", adapter: "loop", stopCause: "done",
      cessation: "proven", cessationCheck: null, head: HEAD, status: "", evidence: "unavailable", trusted: true, interrupted: false });
    // A person then grants more budget: that decision is what the agent's later progress is measured against.
    const granted = before.requestBudget({ workId: "wlegacy0003", agent: "finn", requestedMs: SESSION_WALL,
      evidence: { done: null, left: null, head: null } })!;
    grant(before, granted.requestId);
    before.close();
    // The record an older build wrote: the grant is there, but the decision order is not.
    forgetDecisionOrder(db);
    const reopened = WorkStore.open(db, { rootBase: join(dir, "roots"), budget });
    try {
      // The session ended before that grant, so the HEAD it stopped on is not progress under it: a person decides.
      const ask = reopened.requestBudget({ workId: "wlegacy0003", agent: "finn", requestedMs: SESSION_WALL,
        evidence: { done: "commit abc", left: "more", head: HEAD } })!;
      expect(reopened.autoDecideBudgetRequest(ask.requestId)).toMatchObject({ status: "pending", needsPerson: true });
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

describe("the production lane files, decides and resumes (#776 review)", () => {
  test("two works of one agent cannot reserve the same balance before either closes", () => {
    // A grant of exactly one session's bound, so the second work can only run if the first session's hold were
    // ignored.
    const small = WorkStore.open(":memory:", { rootBase: mkdtempSync(join(tmpdir(), "agent-budget-hold-")),
      budget: { defaultGrantMs: SESSION_WALL, ceilingMs: SESSION_WALL } });
    try {
      const mk = (workId: string, issue: number) => small.createWork({ repo: "rfcclub/anima", issue,
        approvedDigest: "d".repeat(12), workId, config: loadWorkConfig({ author: "finn", caps: { sessionWallMs: SESSION_WALL } }) }).work.workId;
      const first = mk("wbudget00020", 900);
      const second = mk("wbudget00021", 901);
      const opened = small.reserveSession(first, { jobId: "j1", claimId: "c1" });
      expect(opened.ok).toBe(true);
      // The first session is still open: its hold is not available to the second work.
      expect(small.agentBudget("finn").heldMs).toBe(SESSION_WALL);
      expect(small.agentBudget("finn").remainingMs).toBe(0);
      expect(small.reserveSession(second, { jobId: "j2", claimId: "c2" })).toMatchObject({ ok: false, reason: "budget" });
      // Closing the first releases its hold, so the second work can run then.
      if (opened.ok) small.closeSession(opened.session.sessionId, { iterations: 1, execMs: 1_000, stopCause: "done" });
      expect(small.reserveSession(second, { jobId: "j3", claimId: "c3" })).toMatchObject({ ok: true });
    } finally {
      small.close();
    }
  });

  test("the hold covers the handoff grace and is released exactly once at close", () => {
    const workId = newWork("wbudget00022");
    const opened = store.reserveSession(workId, { jobId: "j", claimId: "c" }, undefined, 120_000);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.session.heldMs).toBe(opened.deadlineMs + 120_000);
    store.closeSession(opened.session.sessionId, { iterations: 1, execMs: 1_000, stopCause: "done" });
    expect(store.agentBudget("finn")).toMatchObject({ heldMs: 0, spentMs: 1_000 });
    // A second close of the same session never charges or releases twice.
    store.closeSession(opened.session.sessionId, { iterations: 1, execMs: 1_000, stopCause: "done" });
    expect(store.agentBudget("finn")).toMatchObject({ heldMs: 0, spentMs: 1_000 });
  });

  test("a crash releases the hold and charges the bound it held", () => {
    const workId = newWork("wbudget00023");
    const opened = store.reserveSession(workId, { jobId: "j", claimId: "c" });
    expect(opened.ok).toBe(true);
    store.recoverOpenSessions();
    expect(store.agentBudget("finn").heldMs).toBe(0);
  });

  test("crash recovery is idempotent: a retried pass neither charges nor releases twice", () => {
    const workId = newWork("wbudget00030");
    const grant = store.agentBudget("finn").grantedMs;
    const opened = store.reserveSession(workId, { jobId: "j", claimId: "c" });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const recovered = store.recoverOpenSessions();
    expect(recovered.map((s) => s.sessionId)).toEqual([opened.session.sessionId]);
    const once = store.agentBudget("finn");
    // A retried recovery finds no open session: the agent is not charged the bound a second time.
    expect(store.recoverOpenSessions()).toEqual([]);
    expect(store.agentBudget("finn")).toMatchObject({ grantedMs: once.grantedMs, spentMs: once.spentMs, heldMs: 0 });
    expect(store.getSession(opened.session.sessionId)!.execMs).toBe(opened.deadlineMs);
    expect(store.agentBudget("finn").remainingMs).toBe(grant - opened.deadlineMs);
  });

  test("a request filed through the real handler is granted by the reconciler and the work resumes", async () => {
    const workId = newWork("wbudget00024");
    spend(workId, store.agentBudget("finn").grantedMs, 1);
    // The production handler files the request when the store refuses the session.
    const refused = store.reserveSession(workId, { jobId: "j2", claimId: "c2" },
      undefined, 0, "start-work");
    expect(refused).toMatchObject({ ok: false, reason: "budget" });
    const [request] = store.pendingBudgetRequests();
    expect(request).toBeDefined();
    // The reconciler's pass decides it; no operator command is needed.
    const reconciler = new Reconciler({
      store, github: {} as never, mesh: {} as never,
      config: { base: "master", authorActorByAgent: {}, authorMeshIds: [], reviewers: [], retryBackoffMs: 60_000 },
      now: () => 1_000,
    });
    await reconciler.tick();
    expect(store.getBudgetRequest(request!.requestId)!.status).toBe("pending");
    // No head on the request's evidence means no proven progress: it waits for a person, and is listed.
    expect(store.getBudgetRequest(request!.requestId)!.needsPerson).toBe(true);
    expect(store.agentBudget("finn").remainingMs).toBe(0);
  });

  test("an automatic grant made by the reconciler lets the next reservation run without a command", async () => {
    const workId = newWork("wbudget00025");
    spend(workId, store.agentBudget("finn").grantedMs, 1, BASE, HEAD);
    store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: "commit abc", left: "tests", head: HEAD } });
    const reconciler = new Reconciler({
      store, github: {} as never, mesh: {} as never,
      config: { base: "master", authorActorByAgent: {}, authorMeshIds: [], reviewers: [], retryBackoffMs: 60_000 },
      now: () => 1_000,
    });
    await reconciler.tick();
    expect(store.pendingBudgetRequests()).toEqual([]);
    const next = store.reserveSession(workId, { jobId: "j2", claimId: "c2" });
    expect(next.ok).toBe(true);
  });

  test("the reconciler grants a request filed by a refused reservation and the waiting work runs again", async () => {
    const workId = newWork("wbudget00028");
    // The real lane path: a session spends the whole grant, and the next reservation is refused with the evidence an
    // agent can show (a head it stopped on), so the store itself files the request.
    spend(workId, store.agentBudget("finn").grantedMs, 1, BASE, HEAD);
    const refused = store.reserveSession(workId, { jobId: "j2", claimId: "c2",
      evidence: { done: "commit abc", left: "the tests", head: HEAD } });
    expect(refused).toMatchObject({ ok: false, reason: "budget" });
    const [filed] = store.pendingBudgetRequests();
    expect(filed).toMatchObject({ workId, agent: "finn", status: "pending" });
    expect(filed!.evidence.head).toBe(HEAD);
    // The work waits: non-terminal, nothing to run yet.
    expect(store.getWork(workId)!.state).not.toBe("blocked");
    expect(store.reserveSession(workId, { jobId: "j3", claimId: "c3" })).toMatchObject({ ok: false, reason: "budget" });

    // One tick of the production lane decides it: no operator command, no manual store call.
    const reconciler = new Reconciler({
      store, github: {} as never, mesh: {} as never,
      config: { base: "master", authorActorByAgent: {}, authorMeshIds: [], reviewers: [], retryBackoffMs: 60_000 },
      now: () => 1_000,
    });
    await reconciler.tick();
    expect(store.getBudgetRequest(filed!.requestId)).toMatchObject({ status: "granted", grantedBy: "auto", needsPerson: false });
    expect(store.pendingBudgetRequests()).toEqual([]);
    expect(store.agentBudget("finn").remainingMs).toBeGreaterThan(0);
    // And the work it was waiting on carries on from its handoff.
    expect(store.reserveSession(workId, { jobId: "j4", claimId: "c4" })).toMatchObject({ ok: true });
  });

  test("a refused request is recorded as refused, keeps the work waiting, and a later claim may ask again", () => {
    const workId = newWork("wbudget00026");
    spend(workId, store.agentBudget("finn").grantedMs, 1);
    expect(store.reserveSession(workId, { jobId: "j2", claimId: "c2" })).toMatchObject({ ok: false, reason: "budget" });
    const [request] = store.pendingBudgetRequests();
    refuse(store, request!.requestId, "no");
    // A refusal is a decision, not another open request: it is distinguishable from one still waiting.
    expect(store.getBudgetRequest(request!.requestId)).toMatchObject({ status: "refused", needsPerson: false });
    expect(store.pendingBudgetRequests()).toEqual([]);
    expect(store.getWork(workId)!.state).not.toBe("blocked");
    // A refusal is not a dead end: the next claim of the waiting work files a fresh request, which stays for a
    // person (a refusal is never overridden by the automatic rule).
    expect(store.reserveSession(workId, { jobId: "j3", claimId: "c3" })).toMatchObject({ ok: false, reason: "budget" });
    const [again] = store.pendingBudgetRequests();
    expect(again).toBeDefined();
    expect(again!.requestId).not.toBe(request!.requestId);
    expect(store.autoDecideBudgetRequest(again!.requestId)).toMatchObject({ status: "pending", needsPerson: true });
    expect(store.getWork(workId)!.state).not.toBe("blocked");
  });
});

describe("the operator's decision path (#776 review)", () => {
  test("list shows the agent's budget, open requests and waiting works; verified grant resumes work", async () => {
    const { parseBudgetArgs, readBudgetReport } = await import("../../src/work/budget-cli");
    const workId = newWork("wbudget00027");
    spend(workId, store.agentBudget("finn").grantedMs, 1);
    store.reserveSession(workId, { jobId: "j2", claimId: "c2" });
    const report = readBudgetReport(store, "finn");
    expect(report.budgets[0]!.remainingMs).toBe(0);
    expect(report.openRequests).toHaveLength(1);
    expect(report.waitingWorks.map((work) => work.workId)).toEqual([workId]);

    expect(parseBudgetArgs(["budget", "list", "--agent", "finn"])).toEqual({ action: "list", agent: "finn" });
    expect(grant(store, report.openRequests[0]!.requestId)).toMatchObject({ status: "granted", grantedBy: OWNER });
    expect(store.reserveSession(workId, { jobId: "j3", claimId: "c3" }).ok).toBe(true);
  });

  test("the local CLI refuses budget writes regardless of claimed identity", async () => {
    const { parseBudgetArgs } = await import("../../src/work/budget-cli");
    expect(() => parseBudgetArgs(["budget", "grant", "br1", "--owner", "--by", "owner"])).toThrow(/verified Mesh/);
    expect(() => parseBudgetArgs(["budget", "refuse", "br1"])).toThrow(/verified Mesh/);
  });
});

describe("an automatic grant needs proof of progress since the previous grant (#776 review)", () => {
  /** A work that already has a pull request, so its head at reservation is a recorded, known baseline. */
  function workWithPullRequest(workId: string, head: string): string {
    newWork(workId);
    store.recordPullRequest(workId, { number: 9, head, url: "https://example.test/pr/9" });
    return workId;
  }

  test("a first request reporting the head the work already stood on is left for a person", () => {
    const before = "b".repeat(40);
    const workId = workWithPullRequest("wbudget00040", before);
    spend(workId, store.agentBudget("finn")!.grantedMs, 1);
    // Nothing new: the head on the evidence is the one the work had before the agent ran at all.
    const request = store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: "nothing", left: "more", head: before } })!;
    expect(store.autoDecideBudgetRequest(request.requestId)).toMatchObject({ status: "pending", needsPerson: true });
    expect(store.agentBudget("finn").remainingMs).toBe(0);
  });

  test("a first request reporting a head that differs from the recorded one is progress", () => {
    const workId = workWithPullRequest("wbudget00041", BASE);
    spend(workId, store.agentBudget("finn")!.grantedMs, 1, BASE, "c".repeat(40));
    const request = store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: "commit abc", left: "more", head: "c".repeat(40) } })!;
    expect(store.autoDecideBudgetRequest(request.requestId)).toMatchObject({ status: "granted", grantedBy: "auto" });
  });

  test("a first request for a work that never ran under this grant is not proven progress", () => {
    const workId = newWork("wbudget00042");
    // No session was ever reserved, so a head on the evidence cannot have been produced by this agent's grant.
    const request = store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: "x", left: "y", head: HEAD } })!;
    expect(store.autoDecideBudgetRequest(request.requestId)).toMatchObject({ status: "pending", needsPerson: true });
  });
});

describe("a session never spends past the balance it holds (#776 review)", () => {
  test("a short balance shrinks the handoff grace, and the hold covers the whole hard stop", () => {
    const grace = 120_000;
    const remaining = 300_000;
    const small = WorkStore.open(":memory:", { rootBase: mkdtempSync(join(tmpdir(), "agent-budget-grace-")),
      budget: { defaultGrantMs: remaining, ceilingMs: remaining } });
    try {
      small.createWork({ repo: "rfcclub/anima", issue: 950, approvedDigest: "d".repeat(12), workId: "wbudget00043",
        config: loadWorkConfig({ author: "finn", caps: { sessionWallMs: SESSION_WALL } }) });
      const opened = small.reserveSession("wbudget00043", { jobId: "j", claimId: "c" }, undefined, grace);
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      // The whole bound the host can run — deadline plus grace — is held, and it fits in what the agent has.
      expect(opened.session.heldMs).toBe(opened.deadlineMs + opened.session.graceMs);
      expect(opened.session.heldMs).toBeLessThanOrEqual(remaining);
      expect(opened.session.graceMs).toBeLessThanOrEqual(grace);
      expect(small.agentBudget("finn").remainingMs).toBe(remaining - opened.session.heldMs);
      // And the charge is capped at what was held, so the ledger cannot go past the grant.
      small.closeSession(opened.session.sessionId, { iterations: 1, execMs: remaining * 10, stopCause: "done" });
      expect(small.agentBudget("finn").spentMs).toBe(opened.session.heldMs);
    } finally {
      small.close();
    }
  });
});

describe("a work never has two open budget requests (#776 review)", () => {
  test("a second request for a work whose request is still pending returns that request", () => {
    const workId = newWork("wbudget00044");
    const first = store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: "commit abc", left: "tests", head: HEAD } });
    // The lane files one request per waiting work; the public API must not open a second one behind it.
    const second = store.requestBudget({ workId, agent: "finn", requestedMs: 30 * 60_000,
      evidence: { done: "commit abc", left: "tests", head: HEAD } });
    expect(second.requestId).toBe(first.requestId);
    expect(store.listBudgetRequests("finn")).toHaveLength(1);
    expect(store.listBudgetRequests("finn")[0]).toMatchObject({ workId, status: "pending" });
  });

  test("an open request is found even when a later-decided row sorts after it", () => {
    // The refusal path must look for *any* open request, not only the newest row by `filed_at`. A decided row that
    // sorts after a still-open one must not hide it, or each refusal files another pending request (#776 review).
    const workId = newWork("wbudget00045");
    const open = store.requestSpentBudget(workId, { done: null, left: null, head: HEAD });
    (store as unknown as { db: { run: (sql: string, params: unknown[]) => void } }).db.run(
      `INSERT INTO budget_requests (request_id, work_id, agent, requested_ms, evidence_json, status, needs_person, filed_at)
       VALUES ('br-decided-later', ?, 'finn', 1, '{}', 'refused', 0, '2099-01-01T00:00:00.000Z')`, [workId],
    );
    expect(store.requestSpentBudget(workId).requestId).toBe(open.requestId);
    expect(store.listBudgetRequests("finn").filter((r) => r.status === "pending")).toHaveLength(1);
  });

  test("a balance held by an open session is contention, not exhaustion: no request is filed", () => {
    // A grant of exactly one session's bound: the first work's open session holds all of it, so the second work's
    // reservation finds a zero balance while nothing has been spent yet (#776 review).
    const small = WorkStore.open(":memory:", { rootBase: mkdtempSync(join(tmpdir(), "agent-budget-contend-")),
      budget: { defaultGrantMs: SESSION_WALL, ceilingMs: SESSION_WALL } });
    try {
      const mk = (workId: string, issue: number) => small.createWork({ repo: "rfcclub/anima", issue,
        approvedDigest: "d".repeat(12), workId, config: loadWorkConfig({ author: "finn", caps: { sessionWallMs: SESSION_WALL } }) }).work.workId;
      const first = mk("wbudget00047", 960);
      const second = mk("wbudget00048", 961);
      const opened = small.reserveSession(first, { jobId: "j1", claimId: "c1" });
      expect(opened.ok).toBe(true);
      // The balance is zero, but only because the open session holds it: the agent has not spent anything.
      expect(small.agentBudget("finn")).toMatchObject({ remainingMs: 0, spentMs: 0, exhausted: false });

      expect(small.reserveSession(second, { jobId: "j2", claimId: "c2",
        evidence: { done: null, left: null, head: HEAD } })).toMatchObject({ ok: false, reason: "budget" });
      // No request is filed for temporary contention: there is budget, it is just already reserved.
      expect(small.listBudgetRequests("finn")).toHaveLength(0);

      // The first session closes early and releases its hold, so the second work reserves without a grant.
      if (opened.ok) small.closeSession(opened.session.sessionId, { iterations: 1, execMs: 1_000, stopCause: "done" });
      expect(small.agentBudget("finn").remainingMs).toBeGreaterThan(0);
      expect(small.reserveSession(second, { jobId: "j3", claimId: "c3" })).toMatchObject({ ok: true });
      // Still no request: the work never needed more budget than its agent had been granted.
      expect(small.listBudgetRequests("finn")).toHaveLength(0);
    } finally {
      small.close();
    }
  });

  test("a spent grant files the request even while a hold is released", () => {
    // The opposite case, so the distinction is not simply "never file": spending the whole grant is exhaustion and
    // does file the request, exactly as before.
    const workId = newWork("wbudget00049");
    spend(workId, store.agentBudget("finn").grantedMs, 1);
    expect(store.agentBudget("finn")).toMatchObject({ remainingMs: 0, spentMs: store.agentBudget("finn").grantedMs, exhausted: true });
    expect(store.reserveSession(workId, { jobId: "j2", claimId: "c2" })).toMatchObject({ ok: false, reason: "budget" });
    expect(store.listBudgetRequests("finn")).toHaveLength(1);
  });

  test("the store itself refuses a second open request for one work", () => {
    // The invariant is the store's, not its callers': no path can open a second request behind a pending one, even
    // one that writes the row directly (#776 review).
    const workId = newWork("wbudget00046");
    store.requestSpentBudget(workId, { done: null, left: null, head: HEAD });
    const db = (store as unknown as { db: { run: (sql: string, params: unknown[]) => void } }).db;
    expect(() => db.run(
      `INSERT INTO budget_requests (request_id, work_id, agent, requested_ms, evidence_json, status, needs_person, filed_at)
       VALUES ('br-second-open', ?, 'finn', 1, '{}', 'pending', 0, '2099-01-01T00:00:00.000Z')`, [workId],
    )).toThrow();
    expect(store.listBudgetRequests("finn").filter((r) => r.status === "pending")).toHaveLength(1);
  });
});

describe("an estimate is shown to a person, never asked for as budget (#776 review)", () => {
  test("a refusal on an exhausted budget asks for the default grant, not the work's estimate", () => {
    const workId = newWork("wbudget00050");
    spend(workId, store.agentBudget("finn").grantedMs, 1, BASE, HEAD);
    // The estimate is far above the ceiling: if it were used as the amount asked for, the request could never be
    // granted automatically, and a person would be asked to decide a number the work invented.
    const estimate = store.budget.ceilingMs + 60 * 60_000;
    expect(store.reserveSession(workId, { jobId: "j2", claimId: "c2", estimateMs: estimate,
      evidence: { done: "commit abc", left: "more", head: HEAD } })).toMatchObject({ ok: false, reason: "budget" });
    const [request] = store.pendingBudgetRequests();
    expect(request).toBeDefined();
    expect(request!.requestedMs).toBe(store.budget.defaultGrantMs);
    // Nothing below the ceiling was asked for, so the automatic rule decides on progress alone.
    expect(store.autoDecideBudgetRequest(request!.requestId)).toMatchObject({ status: "granted", grantedBy: "auto" });
  });
});

describe("a refusal is distinguishable from an active request (#776 review)", () => {
  test("the refused row is never the work's open request, and a new claim files a new one", () => {
    const workId = newWork("wbudget00060");
    spend(workId, store.agentBudget("finn").grantedMs, 1);
    expect(store.reserveSession(workId, { jobId: "j2", claimId: "c2" })).toMatchObject({ ok: false, reason: "budget" });
    const [request] = store.pendingBudgetRequests();
    refuse(store, request!.requestId, "no");

    // The decision is on the row: nothing lists it as an open request any more, and it cannot be decided twice.
    expect(store.getBudgetRequest(request!.requestId)).toMatchObject({ status: "refused", needsPerson: false });
    expect(store.pendingBudgetRequests()).toEqual([]);
    expect(store.budgetRequestsNeedingPerson()).toEqual([]);
    expect(refuse(store, request!.requestId).status).toBe("refused");

    // The next claim does not mistake the refusal for a reservation still holding a decision: it files a new request.
    expect(store.reserveSession(workId, { jobId: "j3", claimId: "c3" })).toMatchObject({ ok: false, reason: "budget" });
    const [again] = store.pendingBudgetRequests();
    expect(again).toBeDefined();
    expect(again!.requestId).not.toBe(request!.requestId);
    expect(again!.status).toBe("pending");
    // Both rows stay readable: one decision and one open request.
    expect(store.listBudgetRequests("finn").map((r) => [r.requestId, r.status]).sort())
      .toEqual([[request!.requestId, "refused"], [again!.requestId, "pending"]].sort());
    expect(store.getWork(workId)!.state).not.toBe("blocked");
  });

  test("a refusal holds until the agent runs again, then its next request is decided on its own progress", () => {
    const workId = newWork("wbudget00061");
    const before = "a".repeat(40);
    store.recordPullRequest(workId, { number: 11, head: before, url: "https://example.test/pr/11" });
    spend(workId, store.agentBudget("finn").grantedMs, 1);
    expect(store.reserveSession(workId, { jobId: "j2", claimId: "c2" })).toMatchObject({ ok: false, reason: "budget" });
    const [refused] = store.pendingBudgetRequests();
    refuse(store, refused!.requestId, "not yet");

    // Nothing ran since the refusal, so the fresh request goes to a person: no automatic grant behind a refusal.
    expect(store.reserveSession(workId, { jobId: "j3", claimId: "c3" })).toMatchObject({ ok: false, reason: "budget" });
    const [behind] = store.pendingBudgetRequests();
    expect(store.autoDecideBudgetRequest(behind!.requestId)).toMatchObject({ status: "pending", needsPerson: true });

    // A person grants it; the agent runs a bounded session from `before` and stops on a new head.
    grant(store, behind!.requestId);
    // The post-refusal session ends on `after`, recorded by the host.
    spend(workId, store.agentBudget("finn").remainingMs, 2, before, "d".repeat(40));

    // The agent filed nothing behind the grant yet: a fresh request that shows the new head is progress since the
    // refusal, so it is decided on its own evidence and granted, never held back by the older decision.
    const after = "d".repeat(40);
    const next = store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: "commit def", left: "more", head: after } })!;
    expect(next.requestId).not.toBe(behind!.requestId);
    expect(next.needsPerson).toBe(false);
    expect(store.autoDecideBudgetRequest(next.requestId)).toMatchObject({ status: "granted", grantedBy: "auto" });
  });
});

describe("a request filed behind a refusal never rides on pre-refusal evidence (#776 review)", () => {
  test("a request filed with the head an old session stopped on stays with a person", () => {
    const workId = newWork("wbudget00066");
    const before = "a".repeat(40);
    store.recordPullRequest(workId, { number: 11, head: before, url: "https://example.test/pr/11" });
    // One bounded session runs from `before`, commits `after`, and spends the whole grant.
    spend(workId, store.agentBudget("finn").grantedMs, 1, before);
    const after = "c".repeat(40);
    // The next claim is refused and files a request; a person refuses it.
    expect(store.reserveSession(workId, { jobId: "j2", claimId: "c2",
      evidence: { done: "commit", left: "more", head: after } })).toMatchObject({ ok: false, reason: "budget" });
    const [refused] = store.pendingBudgetRequests();
    refuse(store, refused!.requestId, "not yet");

    // The agent files again before any post-refusal session ran, showing the same pre-refusal head. No post-refusal
    // session ended, so nothing proves the agent moved on: the request goes to a person and is never auto-granted.
    const again = store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: "commit", left: "more", head: after } });
    expect(again.needsPerson).toBe(true);
    expect(store.autoDecideBudgetRequest(again.requestId)).toMatchObject({ status: "pending", needsPerson: true });
    expect(store.agentBudget("finn").remainingMs).toBe(0);
  });

  test("a session reserved behind the refusal but not yet ended is not progress either", () => {
    const workId = newWork("wbudget00067");
    const before = "a".repeat(40);
    store.recordPullRequest(workId, { number: 12, head: before, url: "https://example.test/pr/12" });
    // One session runs from `before` and commits `after`, spending the whole grant.
    spend(workId, store.agentBudget("finn").grantedMs, 1, before);
    const after = "c".repeat(40);
    expect(store.reserveSession(workId, { jobId: "j2", claimId: "c2",
      evidence: { done: "commit", left: "more", head: after } })).toMatchObject({ ok: false, reason: "budget" });
    const [refused] = store.pendingBudgetRequests();
    refuse(store, refused!.requestId, "not yet");

    // Budget comes back to the agent through another of its works, so a session of this work can start again; it is
    // still open, so nothing has ended since the refusal to prove the agent ran under the new decision.
    const other = newWork("wbudget00068");
    const elsewhere = store.requestBudget({ workId: other, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: null, left: null, head: null } });
    grant(store, elsewhere.requestId);
    const opened = store.reserveSession(workId, { jobId: "j3", claimId: "c3", head: before });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    // The evidence is still the head the pre-refusal session stopped on: the open session proves nothing yet.
    const open = store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: "commit", left: "more", head: after } });
    expect(open.needsPerson).toBe(true);
    expect(store.autoDecideBudgetRequest(open.requestId)).toMatchObject({ status: "pending", needsPerson: true });
  });
});

describe("progress is the HEAD the host recorded, never a caller's hash (#776 review)", () => {
  test("a post-refusal session that ended where it started cannot be cleared by a fabricated head", () => {
    const workId = newWork("wbudget00070");
    const before = "a".repeat(40);
    store.recordPullRequest(workId, { number: 13, head: before, url: "https://example.test/pr/13" });
    // One session spends the whole grant and the host records it stopping on `after`; the request is refused.
    spend(workId, store.agentBudget("finn").grantedMs, 1, before, "c".repeat(40));
    expect(store.reserveSession(workId, { jobId: "j2", claimId: "c2",
      evidence: { done: "commit", left: "more", head: "c".repeat(40) } })).toMatchObject({ ok: false, reason: "budget" });
    const [refused] = store.pendingBudgetRequests();
    refuse(store, refused!.requestId, "not yet");

    // A person grants, and the agent does run again after the refusal, but commits nothing: the host records that
    // session ending on the very HEAD it started from.
    const other = newWork("wbudget00071");
    const elsewhere = store.requestBudget({ workId: other, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: null, left: null, head: null } });
    grant(store, elsewhere.requestId);
    const opened = store.reserveSession(workId, { jobId: "j3", claimId: "c3", head: before });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    store.closeSession(opened.session.sessionId, { iterations: 1, execMs: 1_000, stopCause: "done" });
    recordEnd(workId, opened.session.sessionId, before);

    // Naming an unrelated hash clears nothing: progress is the HEAD the host observed, never a caller's hash.
    const fabricated = store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: "commit xyz", left: "more", head: "e".repeat(40) } });
    expect(fabricated.needsPerson).toBe(true);
    expect(store.autoDecideBudgetRequest(fabricated.requestId)).toMatchObject({ status: "pending", needsPerson: true });
  });
});

describe("progress is proven against the HEAD the session started from (#776 review)", () => {
  /** A store whose whole grant is one session's bound, so one bounded session spends it. */
  function smallStore() {
    return WorkStore.open(":memory:", { rootBase: mkdtempSync(join(tmpdir(), "agent-budget-base-")),
      budget: { defaultGrantMs: SESSION_WALL, ceilingMs: SESSION_WALL } });
  }

  test("a work without a pull request does not count its own starting commit as progress", () => {
    const small = smallStore();
    try {
      const workId = small.createWork({ repo: "rfcclub/anima", issue: 970, approvedDigest: "d".repeat(12),
        workId: "wbudget00062", config: loadWorkConfig({ author: "finn", caps: { sessionWallMs: SESSION_WALL } }) }).work.workId;
      const start = "b".repeat(40);
      // The lane records the tree's HEAD when it reserves the session: that is the baseline, not the (absent) PR head.
      const first = small.reserveSession(workId, { jobId: "j1", claimId: "c1", head: start });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      small.closeSession(first.session.sessionId, { iterations: 1, execMs: first.session.heldMs, stopCause: "done" });
      expect(small.agentBudget("finn").remainingMs).toBe(0);

      // A session that committed nothing reports the unchanged HEAD: it proves nothing.
      const idle = small.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
        evidence: { done: "nothing", left: "more", head: start } })!;
      expect(small.autoDecideBudgetRequest(idle.requestId)).toMatchObject({ status: "pending", needsPerson: true });
    } finally {
      small.close();
    }
  });

  test("a session that ended where it started is not progress, whatever head the request names", () => {
    const workId = newWork("wbudget00069");
    const start = "b".repeat(40);
    // One bounded session runs from `start`, commits nothing, and the host records it ending on `start`.
    const opened = store.reserveSession(workId, { jobId: "j1", claimId: "c1", head: start });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    store.closeSession(opened.session.sessionId, { iterations: 1, execMs: 1_000, stopCause: "done" });
    recordEnd(workId, opened.session.sessionId, start);

    // An unrelated hash is a claim nobody verified: no ended session stopped on it, so it proves nothing.
    const fabricated = store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: "commit xyz", left: "more", head: "e".repeat(40) } })!;
    expect(store.autoDecideBudgetRequest(fabricated.requestId)).toMatchObject({ status: "pending", needsPerson: true });
  });

  test("a commit on top of the starting HEAD is progress", () => {
    const small = smallStore();
    try {
      const workId = small.createWork({ repo: "rfcclub/anima", issue: 971, approvedDigest: "d".repeat(12),
        workId: "wbudget00064", config: loadWorkConfig({ author: "finn", caps: { sessionWallMs: SESSION_WALL } }) }).work.workId;
      const first = small.reserveSession(workId, { jobId: "j1", claimId: "c1", head: "b".repeat(40) });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      small.closeSession(first.session.sessionId, { iterations: 1, execMs: first.session.heldMs, stopCause: "done" });
      // The host records the session ending on the commit it made: that is the head progress is proven against.
      small.recordStop({ sessionId: first.session.sessionId, workId, adapter: "loop", stopCause: "done",
        cessation: "proven", cessationCheck: null, head: "c".repeat(40), status: "", evidence: "unavailable",
        trusted: true, interrupted: false });

      const moved = small.requestBudget({ workId, agent: "finn", requestedMs: SESSION_WALL,
        evidence: { done: "commit abc", left: "more", head: "c".repeat(40) } })!;
      expect(small.autoDecideBudgetRequest(moved.requestId)).toMatchObject({ status: "granted", grantedBy: "auto" });
    } finally {
      small.close();
    }
  });

  test("an unknown baseline is unproven, not progress", () => {
    // Reserved without a recorded starting HEAD (no pull request, no tree read): nothing proves the reported head is
    // newer, so the first request goes to a person rather than being granted on an unknown baseline.
    const workId = newWork("wbudget00063");
    spend(workId, store.agentBudget("finn").grantedMs, 1);
    const request = store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: "commit abc", left: "more", head: HEAD } })!;
    expect(store.autoDecideBudgetRequest(request.requestId)).toMatchObject({ status: "pending", needsPerson: true });
  });
});

describe("progress is bound to the agent's most recent grant, on whichever work it was made (#776 review)", () => {
  /**
   * A session of `workId` that starts where it started and ends on the HEAD the host records.
   * The end is what a request may cite; whether it proves progress depends on when the agent was last granted.
   */
  function run(workId: string, n: number, startHead: string, endHead: string): void {
    const opened = store.reserveSession(workId, { jobId: `job-${workId}-${n}`, claimId: `claim-${workId}-${n}`, head: startHead });
    if (!opened.ok) throw new Error(`reserve refused: ${opened.reason}`);
    store.closeSession(opened.session.sessionId, { iterations: 1, execMs: opened.session.heldMs, stopCause: "done" });
    recordEnd(workId, opened.session.sessionId, endHead);
  }

  /** A person tops the agent's shared budget up through another of its works: a grant, not a decision on this one. */
  function grantElsewhere(workId: string, issue: number): void {
    store.createWork({ repo: "rfcclub/anima", issue, approvedDigest: "d".repeat(12), workId,
      config: loadWorkConfig({ author: "finn", caps: { sessionWallMs: SESSION_WALL } }) });
    const ask = store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: null, left: null, head: null } });
    grant(store, ask.requestId);
  }

  test("a session that ended before the agent's latest grant elsewhere proves nothing", () => {
    const workId = newWork("wbudget00090");
    const gone = "c".repeat(40);
    // One bounded session runs from BASE and stops on `gone`, spending the agent's whole grant.
    run(workId, 1, BASE, gone);
    // The agent is granted more budget through another of its works, which extends the one shared budget.
    grantElsewhere("wbudget00091", 991);
    // This work asks, citing the session that ended before that grant: host-observed, but not progress since the
    // agent was last granted, so no automatic grant.
    const request = store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: "commit abc", left: "more", head: gone } });
    expect(store.autoDecideBudgetRequest(request.requestId)).toMatchObject({ status: "pending", needsPerson: true });
  });

  test("a session that started after that grant and moved is progress", () => {
    const workId = newWork("wbudget00092");
    const gone = "c".repeat(40);
    run(workId, 1, BASE, gone);
    grantElsewhere("wbudget00093", 992);
    // A session of this work starts after the grant and stops on a new HEAD: that is progress under the new grant.
    run(workId, 2, gone, "d".repeat(40));
    const request = store.requestBudget({ workId, agent: "finn", requestedMs: 60 * 60_000,
      evidence: { done: "commit def", left: "more", head: "d".repeat(40) } });
    expect(store.autoDecideBudgetRequest(request.requestId)).toMatchObject({ status: "granted", grantedBy: "auto" });
  });
});
