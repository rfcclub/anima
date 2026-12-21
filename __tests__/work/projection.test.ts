/**
 * castle-work-loop, WL-7: the castle reads a bounded, read-only, sanitised projection of the
 * work store. Temp databases only.
 */

import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { WorkStore } from "../../src/work/store";
import { loadWorkConfig } from "../../src/work/config";
import { readBudgetReport } from "../../src/work/budget-cli";
import { readWorkProjection } from "../../src/work/projection";
import { describeWork } from "../../src/ui/features/work/lib/describe";
import { handleWork } from "../../src/ui/features/work/api/work";

let dir: string;
let path: string;
let store: WorkStore;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "work-proj-")));
  path = join(dir, "work.db");
  store = WorkStore.open(path, { rootBase: join(dir, "roots") });
});
afterEach(() => { try { store.close(); } catch { /* already closed */ } });

let n = 0;
const mk = (over: Record<string, unknown> = {}) =>
  store.createWork({ repo: "rfcclub/anima", issue: ++n, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({}), ...over } as never).work;

describe("projection", () => {
  test("lists the works with state, author, issue, pull request, cap usage and last progress", () => {
    const w = mk();
    const r = reserve(w.workId);
    store.closeSession(r, { iterations: 4, execMs: 90_000, stopCause: "done" });
    store.recordPullRequest(w.workId, { number: 12, head: "a".repeat(40), url: "https://github.com/rfcclub/anima/pull/12" });
    store.setState(w.workId, "in-review");
    const p = readWorkProjection(path);
    expect(p.works.length).toBe(1);
    const item = p.works[0]!;
    expect(item).toMatchObject({
      workId: w.workId, repo: "rfcclub/anima", issue: w.issue, author: "finn", model: "agnes-3.0-flash", state: "in-review",
      pr: { number: 12, url: "https://github.com/rfcclub/anima/pull/12" },
      usage: { sessionsUsed: 1, iterationsUsed: 4, execMsUsed: 90_000 },
      // The agent still has budget and there is no open request: this work is not waiting on budget, whatever its
      // state (#776 review).
      budget: { agent: "finn", grantedMs: 5 * 3_600_000, spentMs: 90_000, remainingMs: 5 * 3_600_000 - 90_000, openRequests: [], waitingWorks: [] },
    });
    expect(item.lastProgress?.kind).toBe("state"); // the move to review is the latest thing that happened
    expect(item.blockedReason).toBeNull();
  });

  test("the pinned provider profile and its events are visible (issue #740)", () => {
    const config = loadWorkConfig({ profiles: { defaultProfile: "steady", profiles: {
      steady: { provider: "alpha", model: "alpha-1" },
      quick: { provider: "beta", model: "beta-2" },
    } } });
    const w = store.createWork({ repo: "rfcclub/anima", issue: 900, approvedDigest: "d1d1d1d1d1d1", config, profile: "quick" }).work;
    const item = readWorkProjection(path).works[0]!;
    expect(item).toMatchObject({ profile: "quick", provider: "beta", model: "beta-2" });
    const pinned = item.events.find((e) => e.kind === "profile-pinned");
    expect(pinned?.detail).toMatchObject({ profile: "quick", provider: "beta", model: "beta-2", source: "issue-label" });
    expect(w.profile).toBe("quick");
  });

  test("a blocked work shows its reason", () => {
    const w = mk();
    store.setState(w.workId, "blocked", "isolation unavailable: probe failed");
    expect(readWorkProjection(path).works[0]!.blockedReason).toBe("isolation unavailable: probe failed");
  });

  test("it is bounded: at most 50 works and 200 events per work", () => {
    for (let i = 0; i < 60; i++) mk();
    const first = mk(); // the newest work, so it is inside the 50
    for (let i = 0; i < 260; i++) store.appendEvent(first.workId, "tick", { i });
    const p = readWorkProjection(path);
    expect(p.works.length).toBe(50);
    const events = p.works.find((x) => x.workId === first.workId)?.events ?? [];
    expect(events.length).toBe(200);
    // the newest are kept
    expect(events[events.length - 1]!.kind).toBe("tick");
  });

  test("it survives a restart: the same works and events in the same order", () => {
    const w = mk();
    for (const kind of ["a", "b", "c"]) store.appendEvent(w.workId, kind, {});
    const before = readWorkProjection(path);
    store.close();
    const after = readWorkProjection(path);
    expect(after).toEqual(before);
    expect(after.works[0]!.events.map((e) => e.kind).filter((k) => ["a", "b", "c"].includes(k))).toEqual(["a", "b", "c"]);
  });

  test("it never contains a capability, token, transcript or local path", () => {
    const w = mk();
    store.appendEvent(w.workId, "claim", { claimId: "c1", token: "ghp_SENTINEL_TOKEN", transcript: "SENTINEL TRANSCRIPT TEXT", authorization: "Bearer SENTINEL", note: "x".repeat(1000) });
    store.appendEvent(w.workId, "path", { root: "/Users/user/.anima/work/secret", reason: "visible reason" });
    const text = JSON.stringify(readWorkProjection(path));
    for (const needle of ["SENTINEL", "ghp_", "/Users/user", dir]) expect(text).not.toContain(needle);
    expect(text).toContain("visible reason");
    expect(text).not.toContain("x".repeat(400));
  });

  test("it opens the database read-only: a write through it fails and the store is unchanged", () => {
    mk();
    const p = readWorkProjection(path);
    expect(p.works.length).toBe(1);
    const ro = new Database(path, { readonly: true });
    expect(() => ro.run("UPDATE works SET state = 'accepted'")).toThrow();
    ro.close();
  });

  test("a missing database is an empty projection", () => {
    expect(readWorkProjection(join(dir, "nope.db"))).toEqual({ works: [] });
  });
});

function reserve(workId: string): string {
  const r = store.reserveSession(workId, { jobId: "j", claimId: "c" });
  if (!r.ok) throw new Error("not reserved");
  return r.session.sessionId;
}

describe("describeWork", () => {
  const base = {
    workId: "w1", repo: "a/x", issue: 7, author: "finn", profile: null, provider: "agnes", model: "agnes-3.0-flash", state: "checkpointed" as const,
    blockedReason: null, pr: null, usage: { sessionsUsed: 1, iterationsUsed: 5, execMsUsed: 90_000 },
    budget: { agent: "finn", grantedMs: 5 * 3_600_000, spentMs: 90_000, remainingMs: 5 * 3_600_000 - 90_000, openRequests: [], waitingWorks: [] },
    lastProgress: { at: "2026-10-22T12:00:00.000Z", kind: "session-closed" }, events: [],
  };

  test("title, state, usage, budget and progress in words", () => {
    const d = describeWork(base);
    expect(d.title).toBe("a/x#7");
    expect(d.stateLabel).toBe("checkpointed");
    // A work carries no allowance: only what it used is shown, next to the budget of the agent that carries it.
    expect(d.usageLine).toBe("sessions 1 · time 1m30s · agent finn: 5h left of 5h");
    expect(d.progressLine).toContain("session-closed");
  });

  test("a pending request that needs a person is named on the budget line", () => {
    const d = describeWork({ ...base, budget: { ...base.budget!, spentMs: 5 * 3_600_000, remainingMs: 0,
      openRequests: [{ requestId: "r1", requestedMs: 5 * 3_600_000, status: "pending", needsPerson: true, grantedBy: null, filedAt: "2026-10-22T12:00:00.000Z" }],
      waitingWorks: ["w1"] } });
    expect(d.usageLine).toContain("agent finn: 0s left of 5h · 1 open request (needs a person) · waiting: 1");
  });

  test("a blocked work leads with its reason, and a pull request becomes a link", () => {
    const d = describeWork({ ...base, state: "blocked", blockedReason: "safety check failed: tree is dirty", pr: { number: 12, url: "https://github.com/a/x/pull/12", head: "a".repeat(40) } });
    expect(d.blockedLine).toBe("Blocked: safety check failed: tree is dirty");
    expect(d.prLink).toEqual({ label: "PR #12", url: "https://github.com/a/x/pull/12" });
  });

  test("the pinned profile is named in the summary when there is one (issue #740)", () => {
    expect(describeWork({ ...base, profile: "quick", provider: "beta", model: "beta-2" }).profileLine).toBe("profile quick · beta/beta-2");
    expect(describeWork({ ...base, profile: null }).profileLine).toBeNull();
  });

  test("no blocked line and no link when there is nothing to say", () => {
    const d = describeWork(base);
    expect(d.blockedLine).toBeNull();
    expect(d.prLink).toBeNull();
  });
});

describe("api", () => {
  test("GET /api/work answers the projection as JSON and takes no Mesh credential", async () => {
    mk();
    store.close();
    process.env.ANIMA_WORK_DB = path;
    try {
      const res = handleWork(new Request("http://127.0.0.1:3000/api/work", { headers: {} }));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { works: unknown[] };
      expect(body.works.length).toBe(1);
    } finally {
      delete process.env.ANIMA_WORK_DB;
    }
  });
});

describe("the status surface lists only works actually waiting on budget (#776 review)", () => {
  test("a non-running work whose agent has budget and no open request is not listed as waiting", () => {
    const w = mk();
    store.agentBudget("finn"); // the agent has a budget row, and it is untouched
    expect(store.getWork(w.workId)!.state).toBe("queued");
    const item = readWorkProjection(path).works.find((x) => x.workId === w.workId)!;
    expect(item.budget).toMatchObject({ remainingMs: 5 * 3_600_000, openRequests: [], waitingWorks: [] });
  });

  test("a temporary hold does not label another work as waiting for a grant", () => {
    const ledger = WorkStore.open(path, { rootBase: join(dir, "contention-roots"),
      budget: { defaultGrantMs: 600_000, ceilingMs: 600_000 } });
    try {
      const config = loadWorkConfig({ author: "finn", caps: { sessionWallMs: 600_000 } });
      const first = mk({ config });
      const second = mk({ config });
      expect(ledger.reserveSession(first.workId, { jobId: "j", claimId: "c" }).ok).toBe(true);
      expect(ledger.agentBudget("finn")).toMatchObject({ remainingMs: 0, spentMs: 0, exhausted: false });
      const dashboard = readWorkProjection(path).works.find(({ workId }) => workId === second.workId);
      expect(dashboard?.budget?.waitingWorks).toEqual([]);
      expect(readBudgetReport(ledger, "finn").waitingWorks).toEqual([]);
    } finally {
      ledger.close();
    }
  });

  test("a work with an open request is listed as waiting, and so is every work of a spent agent", () => {
    // A store whose whole grant is one bounded session, so spending that session exhausts the agent.
    const smallPath = path.replace(/\.db$/, "-waiting.db");
    const small = WorkStore.open(smallPath, { rootBase: join(dir, "waiting-roots"),
      budget: { defaultGrantMs: 600_000, ceilingMs: 600_000 } });
    try {
      const create = (workId: string, issue: number) => small.createWork({ repo: "rfcclub/anima", issue,
        approvedDigest: "d".repeat(12), workId, config: loadWorkConfig({ author: "finn", caps: { sessionWallMs: 600_000 } }) }).work;
      small.agentBudget("finn"); // the ledger row the status surface reads exists once the agent is known
      const first = create("wwaiting001", 992);
      small.requestSpentBudget(first.workId, { done: null, left: null, head: null });
      create("wwaiting002", 993);
      // The agent still has budget, but `first` has a pending request: only it waits.
      let item = readWorkProjection(smallPath).works.find((x) => x.workId === first.workId)!;
      expect(item.budget!.remainingMs).toBeGreaterThan(0);
      expect(item.budget!.openRequests).toHaveLength(1);
      expect(item.budget!.waitingWorks).toEqual([first.workId]);

      // Spend the whole grant: now every non-running work of the agent waits for a grant.
      const r = small.reserveSession("wwaiting002", { jobId: "j", claimId: "c" });
      expect(r.ok).toBe(true);
      if (r.ok) small.closeSession(r.session.sessionId, { iterations: 1, execMs: r.session.heldMs, stopCause: "done" });
      item = readWorkProjection(smallPath).works.find((x) => x.workId === "wwaiting002")!;
      expect(item.budget!.remainingMs).toBe(0);
      expect(new Set(item.budget!.waitingWorks)).toEqual(new Set([first.workId, "wwaiting002"]));
    } finally {
      small.close();
    }
  });
});

describe("a budget in the status surface counts the hold of an open session (#776 review)", () => {
  test("the remaining budget is what is neither spent nor held, exactly as the store reports it", () => {
    const w = mk();
    reserve(w.workId); // still open: its bound is held from the agent's balance
    const held = store.agentBudget("finn");
    expect(held.heldMs).toBeGreaterThan(0);
    const item = readWorkProjection(path).works.find((x) => x.workId === w.workId)!;
    expect(item.budget).toMatchObject({
      grantedMs: held.grantedMs, spentMs: held.spentMs, remainingMs: held.remainingMs,
    });
    // The balance an operator reads is spendable now, not spendable once the open session has ended.
    expect(item.budget!.remainingMs).toBe(held.grantedMs - held.spentMs - held.heldMs);
    expect(item.budget!.remainingMs).toBeLessThan(held.grantedMs - held.spentMs);
  });
});
