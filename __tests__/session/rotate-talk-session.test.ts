import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { SessionStore } from "../../src/memory/session-store";
import { buildSessionEndHandler } from "../../src/session/cross-session-memory";
import {
  DEFAULT_TALK_ROTATE_AGE_MS,
  DEFAULT_TALK_ROTATE_TURNS,
  rotateTalkSession,
} from "../../src/session/rotate-talk-session";

function makeStore() {
  return new SessionStore(join(tmpdir(), `test-rotate-talk-${Date.now()}-${Math.random()}.db`));
}

/** A clock far enough past any session start that age limits always fire. */
const AFTER_ONE_DAY = () => Date.now() + DEFAULT_TALK_ROTATE_AGE_MS + 60_000;

describe("rotateTalkSession", () => {
  test("keeps a young session with few turns", async () => {
    const store = makeStore();
    const session = store.createSession("finn", "talk");
    store.appendTurn(session.id, "user", "hello");
    let ended = 0;
    const result = await rotateTalkSession({
      store,
      agent: "finn",
      onEnd: async () => { ended++; },
    });
    expect(result.rotated).toBe(false);
    expect(result.session?.id).toBe(session.id);
    expect(store.getSession(session.id)?.ended).toBeNull();
    expect(ended).toBe(0);
    store.close();
  });

  test("rotates an old session, runs the end handler once and before the new session opens", async () => {
    const store = makeStore();
    const session = store.createSession("finn", "talk");
    store.appendTurn(session.id, "user", "old context");
    const calls: Array<{ sessionId: string; agent: string; newSessionIds: string[] }> = [];
    const result = await rotateTalkSession({
      store,
      agent: "finn",
      now: AFTER_ONE_DAY,
      onEnd: async (sessionId, agent) => {
        // The summary must see the old conversation and no replacement session yet.
        calls.push({
          sessionId,
          agent,
          newSessionIds: store.getOpenSessions("finn").filter((s) => s.id !== sessionId).map((s) => s.id),
        });
      },
    });
    expect(result.rotated).toBe(true);
    expect(result.reason).toBe("age");
    expect(result.previousSessionId).toBe(session.id);
    expect(result.session?.id).not.toBe(session.id);
    expect(store.getSession(session.id)?.ended).toBeTruthy();
    expect(store.getSession(result.session!.id)?.ended).toBeNull();
    expect(calls).toEqual([{ sessionId: session.id, agent: "finn", newSessionIds: [] }]);
    store.close();
  });

  test("rotates a session with too many turns and reports the reason", async () => {
    const store = makeStore();
    const session = store.createSession("cleo", "talk");
    for (let i = 0; i < 5; i++) store.appendTurn(session.id, i % 2 === 0 ? "user" : "assistant", `turn ${i}`);
    const logs: Array<{ msg: string; fields: Record<string, unknown> | undefined }> = [];
    let ended = 0;
    const result = await rotateTalkSession({
      store,
      agent: "cleo",
      maxTurns: 4,
      onEnd: async () => { ended++; },
      log: (_level, msg, fields) => { logs.push({ msg, fields }); },
    });
    expect(result.rotated).toBe(true);
    expect(result.reason).toBe("turns");
    expect(ended).toBe(1);
    expect(logs).toHaveLength(1);
    expect(logs[0]!.fields).toMatchObject({
      agent: "cleo",
      reason: "turns",
      previousSessionId: session.id,
      sessionId: result.session!.id,
    });
    store.close();
  });

  test("a second call reuses the fresh session instead of rotating again", async () => {
    const store = makeStore();
    store.createSession("pia", "talk");
    let ended = 0;
    let now = AFTER_ONE_DAY();
    const options = { store, agent: "pia", now: () => now, onEnd: async () => { ended++; } };
    const first = await rotateTalkSession(options);
    // The replacement session starts now; only its own age counts on the next call.
    now = Date.parse(store.getSession(first.session!.id)!.started) + 1000;
    const second = await rotateTalkSession(options);
    expect(first.rotated).toBe(true);
    expect(second.rotated).toBe(false);
    expect(second.session?.id).toBe(first.session!.id);
    expect(ended).toBe(1);
    store.close();
  });

  test("leaves a session with an open foreground turn alone", async () => {
    const store = makeStore();
    const session = store.createSession("finn", "talk");
    const foreground = store.beginForegroundTurn("finn", "talk");
    let ended = 0;
    const result = await rotateTalkSession({
      store,
      agent: "finn",
      now: AFTER_ONE_DAY,
      onEnd: async () => { ended++; },
    });
    store.finishForegroundTurn(foreground.token);
    expect(result.rotated).toBe(false);
    expect(result.session?.id).toBe(session.id);
    expect(ended).toBe(0);
    store.close();
  });

  test("a session exactly at the age limit is not rotated (strictly older only)", async () => {
    const store = makeStore();
    const session = store.createSession("finn", "talk");
    store.appendTurn(session.id, "user", "hello");
    let ended = 0;
    const result = await rotateTalkSession({
      store,
      agent: "finn",
      maxAgeMs: 60_000,
      now: () => Date.parse(session.started) + 60_000,
      onEnd: async () => { ended++; },
    });
    expect(result.rotated).toBe(false);
    expect(result.session?.id).toBe(session.id);
    expect(ended).toBe(0);
    store.close();
  });

  test("a session exactly at the turn limit is not rotated (strictly more turns only)", async () => {
    const store = makeStore();
    const session = store.createSession("finn", "talk");
    for (let i = 0; i < 4; i++) store.appendTurn(session.id, i % 2 === 0 ? "user" : "assistant", `turn ${i}`);
    let ended = 0;
    const result = await rotateTalkSession({
      store,
      agent: "finn",
      maxTurns: 4,
      onEnd: async () => { ended++; },
    });
    expect(result.rotated).toBe(false);
    expect(result.session?.id).toBe(session.id);
    expect(ended).toBe(0);
    store.close();
  });

  test("creates the first talk session when none exists", async () => {
    const store = makeStore();
    const result = await rotateTalkSession({ store, agent: "bruno" });
    expect(result.rotated).toBe(false);
    expect(result.session?.channel).toBe("talk");
    expect(store.getSession(result.session!.id)?.ended).toBeNull();
    store.close();
  });

  test("a failing end handler keeps the session open so no summary is lost", async () => {
    const store = makeStore();
    const session = store.createSession("finn", "talk");
    store.appendTurn(session.id, "user", "old context");
    const logged: string[] = [];
    const result = await rotateTalkSession({
      store,
      agent: "finn",
      now: AFTER_ONE_DAY,
      onEnd: async () => { throw new Error("summary provider down"); },
      log: (_level, msg, fields) => { logged.push(`${msg}:${String(fields?.error)}`); },
    });
    // Rotating without continuity memory would lose the conversation for good (#631 review): the
    // session stays open, unclaimed, and the next talk retries the summary.
    expect(result.rotated).toBe(false);
    expect(result.session?.id).toBe(session.id);
    expect(store.getSession(session.id)?.ended).toBeNull();
    expect(store.sessionRotationClaim(session.id)).toBeNull();
    expect(logged).toEqual([
      "talk session end handler failed; keeping the session open:summary provider down",
    ]);
    store.close();
  });

  test("an incomplete end handler keeps the session open for its owner", async () => {
    const store = makeStore();
    const session = store.createSession("finn", "talk");
    store.appendTurn(session.id, "user", "old context");
    const logged: string[] = [];
    const result = await rotateTalkSession({
      store,
      agent: "finn",
      now: AFTER_ONE_DAY,
      // A live peer still owns the summary: the rotation must not close the session under it.
      onEnd: async () => "incomplete" as const,
      log: (_level, msg, fields) => { logged.push(`${msg}:${String(fields?.sessionId)}`); },
    });
    expect(result.rotated).toBe(false);
    expect(result.session?.id).toBe(session.id);
    expect(store.getSession(session.id)?.ended).toBeNull();
    expect(store.sessionRotationClaim(session.id)).toBeNull();
    expect(logged).toEqual([`talk session summary still unfinished; reusing the session:${session.id}`]);
    store.close();
  });

  test("an incomplete end handler leaves an orphaned rotation open for a retry", async () => {
    const store = makeStore();
    const old = store.createSession("finn", "talk");
    store.appendTurn(old.id, "user", "old context");
    const activity = store.sessionActivity(old.id);
    expect(store.claimSessionRotation(old.id, activity.lastTurnId, activity.foregroundVersion, "dead-rotator", new Date(0).toISOString())).toBe(true);
    expect(store.renewSessionRotation(old.id, "dead-rotator", new Date(0).toISOString())).toBe(true);
    const successor = store.beginForegroundTurn("finn", "talk");
    store.finishForegroundTurn(successor.token);
    await new Promise((r) => setTimeout(r, 30));

    await rotateTalkSession({
      store,
      agent: "finn",
      claimStaleMs: 50,
      onEnd: async () => "incomplete" as const,
      log: () => {},
    });

    // The sweep gave the claim back instead of ending a session whose summary is still in flight.
    expect(store.getSession(old.id)?.ended).toBeNull();
    expect(store.sessionRotationClaim(old.id)).toBeNull();
    store.close();
  });

  test("a turn written while the end handler runs keeps the session open", async () => {
    const store = makeStore();
    const session = store.createSession("finn", "talk");
    store.appendTurn(session.id, "user", "old context");
    const result = await rotateTalkSession({
      store,
      agent: "finn",
      now: AFTER_ONE_DAY,
      onEnd: async () => { store.appendTurn(session.id, "user", "late question"); },
    });
    expect(result.rotated).toBe(false);
    expect(result.session?.id).toBe(session.id);
    expect(store.getSession(session.id)?.ended).toBeNull();
    store.close();
  });

  test("two concurrent callers summarize the session once and share the replacement", async () => {
    const dbPath = join(tmpdir(), `test-rotate-talk-race-${Date.now()}-${Math.random()}.db`);
    // Two handles on one database is two talk processes seeing the same over-limit session.
    const first = new SessionStore(dbPath);
    const second = new SessionStore(dbPath);
    const old = first.createSession("finn", "talk");
    first.appendTurn(old.id, "user", "old context");

    let summaries = 0;
    let releaseSummary: () => void = () => {};
    const summaryStarted = new Promise<void>((resolve) => {
      releaseSummary = resolve;
    });
    const onEnd = async () => {
      summaries++;
      releaseSummary();
      // Hold the summary open so the other caller reaches the claim while it is held.
      await new Promise((r) => setTimeout(r, 200));
    };
    const options = { now: AFTER_ONE_DAY, onEnd, log: () => {} };
    const a = rotateTalkSession({ ...options, store: first, agent: "finn" });
    await summaryStarted;
    const b = rotateTalkSession({ ...options, store: second, agent: "finn" });
    const [resultA, resultB] = await Promise.all([a, b]);

    expect(summaries).toBe(1);
    expect([resultA.rotated, resultB.rotated].filter(Boolean)).toHaveLength(1);
    const winner = resultA.rotated ? resultA : resultB;
    const loser = resultA.rotated ? resultB : resultA;
    expect(first.getSession(winner.session!.id)?.ended).toBeNull();
    expect(loser.session?.id).toBe(winner.session!.id);
    expect(first.getSession(old.id)?.ended).toBeTruthy();
    first.close();
    second.close();
    rmSync(dbPath, { force: true });
  });

  test("a late turn keeps the session open and the summary is not written twice", async () => {
    const store = makeStore();
    const session = store.createSession("finn", "talk");
    store.appendTurn(session.id, "user", "old context");
    let summaries = 0;
    const result = await rotateTalkSession({
      store,
      agent: "finn",
      now: AFTER_ONE_DAY,
      onEnd: async () => {
        summaries++;
        // The admitted turn lands while the summary is being written.
        store.appendTurn(session.id, "user", "late question");
      },
    });
    expect(result.rotated).toBe(false);
    expect(result.session?.id).toBe(session.id);
    expect(store.getSession(session.id)?.ended).toBeNull();
    // The claim was given back: the next call can rotate the same session again, summary once.
    expect(store.sessionRotationClaim(session.id)).toBeNull();
    expect(summaries).toBe(1);
    store.close();
  });

  test("two concurrent talk calls write one summary and share one replacement", async () => {
    const dbPath = join(tmpdir(), `test-rotate-talk-two-${Date.now()}-${Math.random()}.db`);
    const storeA = new SessionStore(dbPath);
    const storeB = new SessionStore(dbPath);
    const session = storeA.createSession("finn", "talk");
    storeA.appendTurn(session.id, "user", "old context");

    let summaries = 0;
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    const first = rotateTalkSession({
      store: storeA,
      agent: "finn",
      now: AFTER_ONE_DAY,
      onEnd: async () => { summaries++; await gate; },
      log: () => {},
    });
    // The first caller claims before it summarizes; the second must see that claim.
    while (storeB.sessionRotationClaim(session.id) === null) await new Promise((r) => setTimeout(r, 1));
    const second = rotateTalkSession({
      store: storeB,
      agent: "finn",
      now: AFTER_ONE_DAY,
      onEnd: async () => { summaries++; },
      log: () => {},
    });
    openGate();
    const [a, b] = await Promise.all([first, second]);

    expect(summaries).toBe(1);
    expect(a.rotated).toBe(true);
    expect(storeA.getSession(session.id)?.ended).toBeTruthy();
    expect(b.session?.id).toBe(a.session!.id);
    expect(storeA.getOpenSessions("finn").map((s) => s.id)).toEqual([a.session!.id]);
    storeA.close();
    storeB.close();
    rmSync(dbPath, { force: true });
  });

  test("a claimed session is never handed to a new foreground turn", async () => {
    const store = makeStore();
    const session = store.createSession("finn", "talk");
    store.appendTurn(session.id, "user", "old context");
    const activity = store.sessionActivity(session.id);
    expect(store.claimSessionRotation(session.id, activity.lastTurnId, activity.foregroundVersion, "test-token", new Date(0).toISOString())).toBe(true);

    // A rotation is summarizing the old session: the turn belongs to a fresh one.
    const admitted = store.beginForegroundTurn("finn", "talk");
    expect(admitted.session.id).not.toBe(session.id);
    expect(store.getSession(session.id)?.ended).toBeNull();
    store.finishForegroundTurn(admitted.token);
    store.close();
  });

  test("a late turn during the summary is kept for cross-session memory", async () => {
    const store = makeStore();
    const session = store.createSession("finn", "talk");
    store.appendTurn(session.id, "user", "old context");
    store.appendTurn(session.id, "assistant", "old reply");

    const written: Array<{ content?: string; tags?: string[] }> = [];
    const memoryStore = {
      remember: async (entry: { tags?: string[] }) => {
        written.push(entry);
        return { id: String(written.length), createdAt: new Date().toISOString(), ...entry } as any;
      },
      recall: async () => [],
      bootstrap: async () => [],
      findByTag: async (tag: string) =>
        written.find((entry) => entry.tags?.includes(tag))
          ? ({ id: "1", createdAt: new Date().toISOString(), content: "", scope: "observation", tags: [tag], confidence: 0.8, source: "test" } as any)
          : undefined,
    };
    const summarized: string[] = [];
    const provider = {
      name: "fake",
      query: async (req: { messages: Array<{ content: string }> }) => {
        const prompt = req.messages[0]!.content;
        summarized.push(prompt);
        return { message: { role: "assistant" as const, content: `summary of ${prompt.length} chars` } };
      },
    } as any;
    const onEnd = buildSessionEndHandler(memoryStore as any, provider, store, undefined);

    const first = await rotateTalkSession({
      store,
      agent: "finn",
      now: AFTER_ONE_DAY,
      onEnd: async (sessionId, agent) => {
        await onEnd(sessionId, agent);
        // A turn admitted while the summary is written must keep the session open.
        store.appendTurn(sessionId, "user", "late question");
      },
      log: () => {},
    });
    expect(first.rotated).toBe(false);
    expect(store.getSession(session.id)?.ended).toBeNull();
    expect(written).toHaveLength(1);
    expect(summarized).toHaveLength(1);

    // The next talk rotates it and must summarize the *extended* conversation: the late turn is
    // never dropped from cross-session memory, so a fresh summary is written for the new turn set.
    const second = await rotateTalkSession({ store, agent: "finn", now: AFTER_ONE_DAY, onEnd, log: () => {} });
    expect(second.rotated).toBe(true);
    expect(store.getSession(session.id)?.ended).toBeTruthy();
    expect(written).toHaveLength(2);
    expect(written[1]!.tags).not.toEqual(written[0]!.tags);
    expect(summarized).toHaveLength(2);
    expect(summarized[1]).toContain("late question");
    store.close();
  });

  test("a retried rotation of the same turns reuses the summary already paid for", async () => {
    const store = makeStore();
    const session = store.createSession("finn", "talk");
    store.appendTurn(session.id, "user", "old context");

    const written: Array<{ tags?: string[] }> = [];
    const memoryStore = {
      remember: async (entry: { tags?: string[] }) => {
        written.push(entry);
        return { id: String(written.length), createdAt: new Date().toISOString(), ...entry } as any;
      },
      recall: async () => [],
      bootstrap: async () => [],
      findByTag: async (tag: string) =>
        written.find((entry) => entry.tags?.includes(tag))
          ? ({ id: "1", createdAt: new Date().toISOString(), content: "", scope: "observation", tags: [tag], confidence: 0.8, source: "test" } as any)
          : undefined,
    };
    let providerCalls = 0;
    const provider = {
      name: "fake",
      query: async () => {
        providerCalls++;
        return { message: { role: "assistant" as const, content: "summary" } };
      },
    } as any;
    const onEnd = buildSessionEndHandler(memoryStore as any, provider, store, undefined);

    // A rotator that died between writing the summary and ending the session: the end did not
    // happen, so the turn set is unchanged and the next attempt must not pay for it again.
    await onEnd(session.id, "finn");
    expect(written).toHaveLength(1);
    const result = await rotateTalkSession({
      store,
      agent: "finn",
      now: AFTER_ONE_DAY,
      onEnd,
      log: () => {},
    });
    expect(result.rotated).toBe(true);
    expect(store.getSession(session.id)?.ended).toBeTruthy();
    expect(written).toHaveLength(1);
    expect(providerCalls).toBe(1);
    store.close();
  });

  test("a turn admitted before the claim is taken prevents any summary", async () => {
    const store = makeStore();
    const session = store.createSession("finn", "talk");
    store.appendTurn(session.id, "user", "old context");

    // A turn lands between this caller's snapshot and its claim. The claim is fenced on the snapshot,
    // so it fails and the handler must not run: no premature summary for a conversation still going.
    const racing = Object.create(store) as SessionStore;
    let appended = false;
    (racing as any).countTurns = (sessionId: string) => {
      if (!appended) {
        appended = true;
        store.appendTurn(sessionId, "user", "racing turn");
      }
      return store.countTurns(sessionId);
    };
    let summaries = 0;
    const result = await rotateTalkSession({
      store: racing,
      agent: "finn",
      now: AFTER_ONE_DAY,
      onEnd: async () => { summaries++; },
      log: () => {},
    });
    expect(appended).toBe(true);
    expect(summaries).toBe(0);
    expect(result.rotated).toBe(false);
    expect(result.session?.id).toBe(session.id);
    expect(store.getSession(session.id)?.ended).toBeNull();
    expect(store.sessionRotationClaim(session.id)).toBeNull();
    store.close();
  });

  test("a slow summary keeps its claim alive instead of being taken over", async () => {
    const dbPath = join(tmpdir(), `test-rotate-talk-renew-${Date.now()}-${Math.random()}.db`);
    const first = new SessionStore(dbPath);
    const second = new SessionStore(dbPath);
    const old = first.createSession("finn", "talk");
    first.appendTurn(old.id, "user", "old context");

    let summaries = 0;
    const summaryStarted = new Promise<void>((resolve) => {
      // Signalled from inside the first handler once it has the claim.
      (globalThis as any).__started = resolve;
    });
    const options = {
      agent: "finn",
      now: AFTER_ONE_DAY,
      claimStaleMs: 60,
      waitForPendingRotationMs: 3000,
      log: () => {},
    };
    const holder = rotateTalkSession({
      ...options,
      store: first,
      onEnd: async () => {
        summaries++;
        (globalThis as any).__started?.();
        // Longer than the stale window: without renewal the other caller takes the claim over.
        await new Promise((r) => setTimeout(r, 400));
      },
    });
    await summaryStarted;
    // Wait past the stale window, then let the second talk process try the same rotation.
    await new Promise((r) => setTimeout(r, 150));
    const other = await rotateTalkSession({
      ...options,
      store: second,
      onEnd: async () => { summaries++; },
    });
    const winner = await holder;

    // The live handler renewed its claim, so nobody took over and the session was summarized once.
    expect(summaries).toBe(1);
    expect(winner.rotated).toBe(true);
    expect(other.session?.id).toBe(winner.session!.id);
    expect(first.getOpenSessions("finn").map((s) => s.id)).toEqual([winner.session!.id]);
    first.close();
    second.close();
    rmSync(dbPath, { force: true });
  });

  test("a caller that stopped waiting does not strand a turn in a duplicate session", async () => {
    const dbPath = join(tmpdir(), `test-rotate-talk-adopt-${Date.now()}-${Math.random()}.db`);
    const holderStore = new SessionStore(dbPath);
    const waiterStore = new SessionStore(dbPath);
    const old = holderStore.createSession("finn", "talk");
    holderStore.appendTurn(old.id, "user", "old context");

    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    let claimed!: () => void;
    const claimHeld = new Promise<void>((resolve) => { claimed = resolve; });
    const holder = rotateTalkSession({
      store: holderStore,
      agent: "finn",
      now: AFTER_ONE_DAY,
      onEnd: async () => { claimed(); await gate; },
      log: () => {},
    });
    await claimHeld;

    // This talk gives up waiting and starts its turn; the claim makes beginForegroundTurn open a
    // fresh session, which the rotation must then adopt instead of creating a second successor.
    const timedOut = await rotateTalkSession({
      store: waiterStore,
      agent: "finn",
      now: AFTER_ONE_DAY,
      waitForPendingRotationMs: 30,
      log: () => {},
    });
    expect(timedOut.rotated).toBe(false);
    const turn = waiterStore.beginForegroundTurn("finn", "talk");
    expect(turn.session.id).not.toBe(old.id);
    waiterStore.appendTurn(turn.session.id, "user", "turn that must not be stranded");
    waiterStore.finishForegroundTurn(turn.token);

    openGate();
    const result = await holder;
    expect(result.rotated).toBe(true);
    expect(result.session?.id).toBe(turn.session.id);
    expect(holderStore.getOpenSessions("finn").map((s) => s.id)).toEqual([turn.session.id]);
    holderStore.close();
    waiterStore.close();
    rmSync(dbPath, { force: true });
  });

  test("sweeps an orphaned stale claim on a non-latest session and ends it once", async () => {
    const store = makeStore();
    const old = store.createSession("finn", "talk");
    store.appendTurn(old.id, "user", "old context");
    // A rotator claimed the old session, then died mid-summary. A talk that gave up waiting got a
    // fresh session, so the claimed one is no longer the latest and no rotation revisits it.
    const activity = store.sessionActivity(old.id);
    expect(store.claimSessionRotation(old.id, activity.lastTurnId, activity.foregroundVersion, "dead-rotator", new Date(0).toISOString())).toBe(true);
    // The rotator died: its liveness stamp stopped moving a long time ago.
    expect(store.renewSessionRotation(old.id, "dead-rotator", new Date(0).toISOString())).toBe(true);
    const successor = store.beginForegroundTurn("finn", "talk");
    expect(successor.session.id).not.toBe(old.id);
    store.finishForegroundTurn(successor.token);
    // Past the stale window, the claim belongs to a rotator that is no longer alive.
    await new Promise((r) => setTimeout(r, 30));

    const summaries: string[] = [];
    const result = await rotateTalkSession({
      store,
      agent: "finn",
      claimStaleMs: 50,
      onEnd: async (sessionId) => { summaries.push(sessionId); },
      log: () => {},
    });

    // The successor is young and small, so it is reused; the orphaned session is ended and
    // summarized rather than left open forever.
    expect(result.rotated).toBe(false);
    expect(result.session?.id).toBe(successor.session.id);
    expect(store.getSession(old.id)?.ended).toBeTruthy();
    expect(summaries).toEqual([old.id]);
    expect(store.sessionRotationClaim(old.id)).toBeNull();
    store.close();
  });

  test("leaves a live rotation claim on a non-latest session to its owner", async () => {
    const store = makeStore();
    const old = store.createSession("finn", "talk");
    store.appendTurn(old.id, "user", "old context");
    const activity = store.sessionActivity(old.id);
    expect(store.claimSessionRotation(old.id, activity.lastTurnId, activity.foregroundVersion, "live-rotator", new Date().toISOString())).toBe(true);
    const successor = store.beginForegroundTurn("finn", "talk");
    store.finishForegroundTurn(successor.token);

    let summaries = 0;
    await rotateTalkSession({
      store,
      agent: "finn",
      onEnd: async () => { summaries++; },
      log: () => {},
    });

    expect(summaries).toBe(0);
    expect(store.getSession(old.id)?.ended).toBeNull();
    expect(store.sessionRotationClaim(old.id)).toBe("live-rotator");
    store.close();
  });

  test("retries the summary of a session stranded unclaimed and non-latest by a failed rotation", async () => {
    const store = makeStore();
    const old = store.createSession("finn", "talk");
    store.appendTurn(old.id, "user", "old context");
    // A rotator claimed the old session, then a talk that stopped waiting opened a successor. The
    // handler then failed and gave the claim back: the old session is open, unclaimed and no longer
    // the latest, so nothing revisits it unless the sweep does (#631 review).
    const activity = store.sessionActivity(old.id);
    expect(store.claimSessionRotation(old.id, activity.lastTurnId, activity.foregroundVersion, "dead-rotator", new Date(0).toISOString())).toBe(true);
    const successor = store.beginForegroundTurn("finn", "talk");
    store.finishForegroundTurn(successor.token);
    await new Promise((r) => setTimeout(r, 30));

    const summaries: string[] = [];
    await rotateTalkSession({
      store,
      agent: "finn",
      claimStaleMs: 10,
      onEnd: async (sessionId) => {
        summaries.push(sessionId);
        throw new Error("summary provider down");
      },
      log: () => {},
    });
    expect(store.getSession(old.id)?.ended).toBeNull();
    expect(store.sessionRotationClaim(old.id)).toBeNull();

    // The next talk reuses the young successor, but must still retry the stranded session's end.
    const result = await rotateTalkSession({
      store,
      agent: "finn",
      claimStaleMs: 10,
      onEnd: async (sessionId) => { summaries.push(sessionId); },
      log: () => {},
    });
    expect(result.rotated).toBe(false);
    expect(result.session?.id).toBe(successor.session.id);
    expect(summaries).toEqual([old.id, old.id]);
    expect(store.getSession(old.id)?.ended).toBeTruthy();
    expect(store.sessionRotationClaim(old.id)).toBeNull();
    store.close();
  });

  test("defaults bound the session to one day and a turn count", () => {
    expect(DEFAULT_TALK_ROTATE_AGE_MS).toBe(24 * 60 * 60 * 1000);
    expect(DEFAULT_TALK_ROTATE_TURNS).toBeGreaterThan(0);
  });
});
