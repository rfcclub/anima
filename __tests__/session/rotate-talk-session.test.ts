import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../src/memory/session-store";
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

  test("creates the first talk session when none exists", async () => {
    const store = makeStore();
    const result = await rotateTalkSession({ store, agent: "bruno" });
    expect(result.rotated).toBe(false);
    expect(result.session?.channel).toBe("talk");
    expect(store.getSession(result.session!.id)?.ended).toBeNull();
    store.close();
  });

  test("a failing end handler is logged and the session is still rotated", async () => {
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
    expect(result.rotated).toBe(true);
    expect(store.getSession(session.id)?.ended).toBeTruthy();
    expect(logged).toEqual([
      "talk session end handler failed; rotating anyway:summary provider down",
      expect.stringContaining("talk session rotated:"),
    ]);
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

  test("defaults bound the session to one day and a turn count", () => {
    expect(DEFAULT_TALK_ROTATE_AGE_MS).toBe(24 * 60 * 60 * 1000);
    expect(DEFAULT_TALK_ROTATE_TURNS).toBeGreaterThan(0);
  });
});
