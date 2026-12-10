import { test, expect, describe } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../src/memory/session-store";
import { SessionManager } from "../../src/session/manager";
import { resetIdleSessions, isResettableChannel, DEFAULT_RESET_IDLE_MS } from "../../src/session/reset-idle-sessions";

function makeStore() {
  return new SessionStore(join(tmpdir(), `test-reset-idle-${Date.now()}-${Math.random()}.db`));
}

/** One hour past now: every turn written by this test is already idle. */
const LATER = () => Date.now() + 60 * 60 * 1000;

describe("resetIdleSessions", () => {
  test("an open foreground marker blocks reset even when it is old, across database handles", async () => {
    const path = join(tmpdir(), `test-reset-foreground-${Date.now()}-${Math.random()}.db`);
    const resetStore = new SessionStore(path);
    const foregroundStore = new SessionStore(path);
    const session = resetStore.createSession("bruno", "ui");
    resetStore.appendTurn(session.id, "user", "old context");
    const foreground = foregroundStore.beginForegroundTurn("bruno", "ui");
    const other = foregroundStore.beginForegroundTurn("bruno", "ui");
    expect(foreground.session.id).toBe(session.id);
    let handoffRan = false;
    const warnings: string[] = [];
    const result = await resetIdleSessions({
      store: resetStore,
      agents: ["bruno"],
      now: () => Date.now() + 366 * 24 * 60 * 60 * 1000,
      handoff: async () => { handoffRan = true; },
      log: (level, msg) => { if (level === "warn") warnings.push(msg); },
    });
    expect(result.reset).toEqual([]);
    expect(result.skipped.map((entry) => entry.agent)).toEqual(["bruno"]);
    expect(handoffRan).toBe(false);
    expect(warnings).toContain("stale foreground turn marker keeps session open");
    expect(resetStore.getSession(session.id)?.ended).toBeNull();

    foregroundStore.finishForegroundTurn(foreground.token);
    const stillBlocked = await resetIdleSessions({ store: resetStore, agents: ["bruno"], now: LATER });
    expect(stillBlocked.reset).toEqual([]);
    foregroundStore.finishForegroundTurn(other.token);
    const next = await resetIdleSessions({ store: resetStore, agents: ["bruno"], now: LATER });
    expect(next.reset.map((entry) => entry.agent)).toEqual(["bruno"]);
    resetStore.close();
    foregroundStore.close();
  });

  test("a foreground turn that starts and finishes during handoff invalidates the reset snapshot", async () => {
    const store = makeStore();
    const session = store.createSession("bruno", "talk");
    store.appendTurn(session.id, "user", "old context");
    let summarized = false;
    const result = await resetIdleSessions({
      store,
      agents: ["bruno"],
      now: LATER,
      handoff: async () => {
        const foreground = store.beginForegroundTurn("bruno", "talk");
        expect(foreground.session.id).toBe(session.id);
        store.finishForegroundTurn(foreground.token);
      },
      onEnd: async () => { summarized = true; },
    });
    expect(result.reset).toEqual([]);
    expect(result.skipped.map((entry) => entry.agent)).toEqual(["bruno"]);
    expect(summarized).toBe(false);
    expect(store.getSession(session.id)?.ended).toBeNull();
    store.close();
  });

  test("a foreground turn admitted after reset creates a new open session", async () => {
    const store = makeStore();
    const previous = store.createSession("bruno", "ui");
    store.appendTurn(previous.id, "user", "old context");
    await resetIdleSessions({ store, agents: ["bruno"], now: LATER });
    const foreground = store.beginForegroundTurn("bruno", "ui");
    expect(foreground.session.id).not.toBe(previous.id);
    expect(foreground.session.ended).toBeNull();
    store.finishForegroundTurn(foreground.token);
    store.close();
  });

  test("does not end or summarize a session that receives a turn during handoff", async () => {
    const store = makeStore();
    const session = store.createSession("bruno", "ui");
    store.appendTurn(session.id, "user", "earlier conversation");
    let summarized = false;
    const result = await resetIdleSessions({
      store,
      agents: ["bruno"],
      now: LATER,
      handoff: async () => { store.appendTurn(session.id, "user", "new activity"); return true; },
      onEnd: async () => { summarized = true; },
    });
    expect(result.reset).toEqual([]);
    expect(result.skipped.map((entry) => entry.agent)).toEqual(["bruno"]);
    expect(summarized).toBe(false);
    expect(store.getSession(session.id)?.ended).toBeNull();
    store.close();
  });

  test("does not end a session that receives a turn during its asynchronous end handler", async () => {
    const store = makeStore();
    const session = store.createSession("bruno", "ui");
    store.appendTurn(session.id, "user", "earlier conversation");
    const result = await resetIdleSessions({
      store,
      agents: ["bruno"],
      now: LATER,
      onEnd: async () => { store.appendTurn(session.id, "user", "new activity"); },
    });
    expect(result.reset).toEqual([]);
    expect(result.skipped.map((entry) => entry.agent)).toEqual(["bruno"]);
    expect(store.getSession(session.id)?.ended).toBeNull();
    store.close();
  });

  test("an orphaned stale rotation claim does not keep an idle session open forever", async () => {
    const store = makeStore();
    const session = store.createSession("bruno", "talk");
    store.appendTurn(session.id, "user", "old context");
    const activity = store.sessionActivity(session.id);
    // A rotator claimed this session and died mid-summary: the claim is recorded but nobody renews it.
    expect(store.claimSessionRotation(session.id, activity.lastTurnId, activity.foregroundVersion, "dead-rotator", new Date(0).toISOString())).toBe(true);
    // Past the stale window, the claim belongs to a rotator that is no longer alive.
    await new Promise((r) => setTimeout(r, 30));

    let summarized = false;
    const result = await resetIdleSessions({
      store,
      agents: ["bruno"],
      now: LATER,
      claimStaleMs: 10,
      onEnd: async () => { summarized = true; },
    });

    expect(summarized).toBe(true);
    expect(result.reset.map((entry) => entry.sessionId)).toEqual([session.id]);
    expect(store.getSession(session.id)?.ended).toBeTruthy();
    expect(store.sessionRotationClaim(session.id)).toBeNull();
    store.close();
  });

  test("a live rotation claim still defers to the rotator", async () => {
    const store = makeStore();
    const session = store.createSession("bruno", "talk");
    store.appendTurn(session.id, "user", "old context");
    const activity = store.sessionActivity(session.id);
    expect(store.claimSessionRotation(session.id, activity.lastTurnId, activity.foregroundVersion, "live-rotator", new Date().toISOString())).toBe(true);

    let summarized = false;
    const result = await resetIdleSessions({
      store,
      agents: ["bruno"],
      now: LATER,
      onEnd: async () => { summarized = true; },
    });

    expect(summarized).toBe(false);
    expect(result.reset).toEqual([]);
    expect(store.sessionRotationClaim(session.id)).toBe("live-rotator");
    store.close();
  });

  test("one handoff covers every idle conversation of the same agent", async () => {
    const store = makeStore();
    const talk = store.createSession("bruno", "talk");
    const ui = store.createSession("bruno", "ui");
    store.appendTurn(talk.id, "user", "talk context");
    store.appendTurn(ui.id, "user", "ui context");
    const calls: string[][] = [];

    const result = await resetIdleSessions({
      store,
      agents: ["bruno"],
      now: LATER,
      handoff: async (_agent, session, batch?: { sessions: Array<{ id: string }> }) => {
        calls.push(batch?.sessions.map((item) => item.id) ?? [session.id]);
        return true;
      },
    });

    expect(calls.length).toBe(1);
    expect(calls[0]?.sort()).toEqual([talk.id, ui.id].sort());
    expect(result.reset.map((entry) => entry.agent)).toEqual(["bruno", "bruno"]);
    expect(store.getSession(talk.id)?.ended).toBeTruthy();
    expect(store.getSession(ui.id)?.ended).toBeTruthy();
  });

  test("ends an idle conversational session, runs the handoff turn first, then onEnd once", async () => {
    const store = makeStore();
    const session = store.createSession("bruno", "ui");
    store.appendTurn(session.id, "user", "hello");

    const calls: string[] = [];
    const result = await resetIdleSessions({
      store,
      agents: ["bruno"],
      now: LATER,
      handoff: async (agent, s) => { calls.push(`handoff:${agent}:${s.id}`); },
      onEnd: async (id) => { calls.push(`end:${id}`); },
    });

    expect(calls).toEqual([`handoff:bruno:${session.id}`, `end:${session.id}`]);
    expect(result.reset.map((entry) => entry.agent)).toEqual(["bruno"]);
    expect(store.getSession(session.id)?.ended).toBeTruthy();
  });

  test("a failed handoff turn does not stop the reset and is reported", async () => {
    const store = makeStore();
    const session = store.createSession("bruno", "ui");
    store.appendTurn(session.id, "user", "hello");
    const warnings: string[] = [];

    const result = await resetIdleSessions({
      store,
      agents: ["bruno"],
      now: LATER,
      handoff: async () => { throw new Error("provider down"); },
      onEnd: async () => {},
      log: (level, msg) => warnings.push(`${level}:${msg}`),
    });

    expect(result.handoffMissing).toEqual(["bruno"]);
    expect(result.reset.map((entry) => entry.agent)).toEqual(["bruno"]);
    expect(store.getSession(session.id)?.ended).toBeTruthy();
    expect(warnings.some((w) => w.startsWith("warn:"))).toBe(true);
  });

  test("a session with a turn newer than the idle threshold is untouched", async () => {
    const store = makeStore();
    const session = store.createSession("bruno", "ui");
    store.appendTurn(session.id, "user", "still talking");

    let handoffRan = false;
    const result = await resetIdleSessions({
      store,
      agents: ["bruno"],
      handoff: async () => { handoffRan = true; },
      onEnd: async () => {},
    });

    expect(result.skipped.map((entry) => entry.agent)).toEqual(["bruno"]);
    expect(result.reset).toEqual([]);
    expect(handoffRan).toBe(false);
    expect(store.getSession(session.id)?.ended).toBeFalsy();
  });

  test("the per-agent opt-out is respected", async () => {
    const store = makeStore();
    const session = store.createSession("bruno", "ui");
    store.appendTurn(session.id, "user", "hello");

    const result = await resetIdleSessions({
      store,
      agents: ["bruno"],
      now: LATER,
      shouldReset: () => false,
      onEnd: async () => {},
    });

    expect(result.reset).toEqual([]);
    expect(store.getSession(session.id)?.ended).toBeFalsy();
  });

  test("an onEnd failure keeps that session open but does not block the remaining ones", async () => {
    const store = makeStore();
    const bruno = store.createSession("bruno", "ui");
    const eli = store.createSession("eli", "talk");
    store.appendTurn(bruno.id, "user", "hello");
    store.appendTurn(eli.id, "user", "hi");

    const ended: string[] = [];
    const result = await resetIdleSessions({
      store,
      agents: ["bruno", "eli"],
      now: LATER,
      onEnd: async (id, agent) => {
        if (agent === "bruno") throw new Error("model down");
        ended.push(agent);
      },
    });

    expect(ended).toEqual(["eli"]);
    // The failed handler's summary never landed, so its session stays open for a later retry;
    // ending it here would drop the conversation's continuity memory for good (#631 review).
    expect(result.reset.map((entry) => entry.agent)).toEqual(["eli"]);
    expect(result.failed.map((entry) => entry.agent)).toEqual(["bruno"]);
    expect(store.getSession(bruno.id)?.ended).toBeFalsy();
    expect(store.getSession(eli.id)?.ended).toBeTruthy();
  });

  test("an onEnd that reports incomplete keeps the session open for a later retry", async () => {
    const store = makeStore();
    const session = store.createSession("bruno", "talk");
    store.appendTurn(session.id, "user", "hello");

    const result = await resetIdleSessions({
      store,
      agents: ["bruno"],
      now: LATER,
      onEnd: async () => "incomplete",
    });

    // A live peer still owns the summary; the reset must not end the session under it.
    expect(result.reset).toEqual([]);
    expect(result.skipped.map((entry) => entry.agent)).toEqual(["bruno"]);
    expect(store.getSession(session.id)?.ended).toBeFalsy();
  });

  test("an orphaned rotation claim is released when its end handler reports incomplete", async () => {
    const store = makeStore();
    const session = store.createSession("bruno", "talk");
    store.appendTurn(session.id, "user", "hello");
    // Seed an orphaned rotation claim (stamp far in the past) so the reset takes it over.
    const activity = store.sessionActivity(session.id);
    store.claimSessionRotation(session.id, activity.lastTurnId, activity.foregroundVersion, "dead-rotator", new Date(Date.now() + 1).toISOString());
    store.renewSessionRotation(session.id, "dead-rotator", new Date(Date.now() - 60 * 60 * 1000).toISOString());

    const result = await resetIdleSessions({
      store,
      agents: ["bruno"],
      now: LATER,
      onEnd: async () => "incomplete",
    });

    expect(result.reset).toEqual([]);
    expect(store.getSession(session.id)?.ended).toBeFalsy();
    // The claim the reset took over is given back, not left pointing at a finished handler.
    expect(store.sessionRotationState(session.id)).toBeNull();
  });

  test("only conversational channels are reset", async () => {
    const store = makeStore();
    const review = store.createSession("bruno", "review");
    store.appendTurn(review.id, "user", "review work");

    const result = await resetIdleSessions({ store, agents: ["bruno"], now: LATER, onEnd: async () => {} });

    expect(result.reset).toEqual([]);
    expect(store.getSession(review.id)?.ended).toBeFalsy();
  });

  test("the next openSession creates a fresh session", async () => {
    const store = makeStore();
    const manager = new SessionManager({ store });
    const first = manager.openSession("bruno", "ui");
    store.appendTurn(first.id, "user", "hello");

    await resetIdleSessions({ store, agents: ["bruno"], now: LATER, onEnd: async () => {} });

    const next = manager.openSession("bruno", "ui");
    expect(next.id).not.toBe(first.id);
    expect(next.ended).toBeNull();
  });

  test("channel and threshold defaults", () => {
    expect(isResettableChannel("talk")).toBe(true);
    expect(isResettableChannel("ui")).toBe(true);
    expect(isResettableChannel("ambient:plaza")).toBe(false);
    expect(isResettableChannel("mesh")).toBe(false);
    expect(isResettableChannel("review")).toBe(false);
    expect(DEFAULT_RESET_IDLE_MS).toBe(30 * 60 * 1000);
  });
});
