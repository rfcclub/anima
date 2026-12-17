import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AgentMemoryStore, AgentMemoryEntry } from "../../src/memory/contract";
import type { TurnRecord } from "../../src/memory/session-store";
import { parseBeamEntries } from "../../src/dream/light-nap";
import { buildSessionEndHandler, lightNapFromTurns, sessionBeamsKey, sessionSummaryKey, writeSessionSummary } from "../../src/session/cross-session-memory";
import { SessionStore } from "../../src/memory/session-store";

function makeTurn(overrides: Partial<TurnRecord> = {}): TurnRecord {
  return {
    id: 1,
    sessionId: "s1",
    role: "assistant",
    content: "just chatting, nothing notable",
    ts: "2026-09-25T12:00:00.000Z",
    ...overrides,
  };
}

describe("cross-session-memory — lightNapFromTurns (Town/Castle beam bridge)", () => {
  let roomDir: string;

  beforeEach(() => {
    roomDir = mkdtempSync(join(tmpdir(), "anima-cross-session-memory-test-"));
  });

  afterEach(() => {
    rmSync(roomDir, { recursive: true, force: true });
  });

  test("RED->GREEN: writes a beam for a turn whose content matches a beam keyword", async () => {
    const turns = [makeTurn({ content: "I realized the pacing lever and the harness are one instrument." })];

    await lightNapFromTurns(roomDir, "bruno", "s1", turns);

    const filePath = join(roomDir, "staging", "beams", "2026-09-25.md");
    expect(existsSync(filePath)).toBe(true);
    const parsed = parseBeamEntries(readFileSync(filePath, "utf-8"));
    expect(parsed).toHaveLength(1);
    expect(parsed[0].agent).toBe("bruno");
    expect(parsed[0].session).toBe("s1");
  });

  test("GREEN: writes no beam file when no turn matches a beam keyword", async () => {
    const turns = [makeTurn({ content: "just chatting, nothing notable" })];

    await lightNapFromTurns(roomDir, "bruno", "s1", turns);

    const filePath = join(roomDir, "staging", "beams", "2026-09-25.md");
    expect(existsSync(filePath)).toBe(false);
  });
});

describe("cross-session-memory — module", () => {
  test("RED: formatBootstrapContent wraps content in ## Bootstrap Memory section", async () => {
    const { formatBootstrapContent } = await import("../../src/session/cross-session-memory");
    const result = formatBootstrapContent("We were designing X");
    expect(result).toContain("## Bootstrap Memory");
    expect(result).toContain("We were designing X");
  });

  test("RED: formatBootstrapContent returns empty string for empty content", async () => {
    const { formatBootstrapContent } = await import("../../src/session/cross-session-memory");
    expect(formatBootstrapContent("")).toBe("");
    expect(formatBootstrapContent("   ")).toBe("");
  });

  test("RED: writeSessionSummary skips when turns empty", async () => {
    const { writeSessionSummary } = await import("../../src/session/cross-session-memory");
    const store: AgentMemoryStore = {
      remember: async () => { throw new Error("should not be called"); },
      recall: async () => [],
      bootstrap: async () => [],
    };
    const provider = {} as any;
    // Should not throw despite store.remember throwing, because it should not be called
    await writeSessionSummary(store, provider, "session-1", []);
  });

  test("RED: buildSessionEndHandler returns a function", async () => {
    const { buildSessionEndHandler } = await import("../../src/session/cross-session-memory");
    const store: AgentMemoryStore = {
      remember: async (e) => ({ id: "1", ...e, createdAt: new Date().toISOString() }),
      recall: async () => [],
      bootstrap: async () => [],
    };
    const provider = {} as any;
    const handler = buildSessionEndHandler(store, provider);
    expect(typeof handler).toBe("function");
  });

  test("RED: SessionManager onEnd hook fires on closeSession and newSession", async () => {
    const { SessionStore } = await import("../../src/memory/session-store");
    const { SessionManager } = await import("../../src/session/manager");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { unlinkSync } = await import("node:fs");

    const dbPath = join(tmpdir(), `test-session-${Date.now()}.db`);
    const store = new SessionStore(dbPath);

    let onEndCalled = false;
    let onEndSessionId = "";
    let onEndAgent = "";

    const mgr = new SessionManager({
      store,
      onEnd: async (sessionId, agent) => {
        onEndCalled = true;
        onEndSessionId = sessionId;
        onEndAgent = agent;
      },
    });

    const session = mgr.newSession("test-agent", "ui");
    const sessionId = session.id;

    mgr.closeSession("test-agent", "ui");

    // Give the fire-and-forget onEnd a tick to complete
    await new Promise((r) => setTimeout(r, 10));

    expect(onEndCalled).toBe(true);
    expect(onEndSessionId).toBe(sessionId);
    expect(onEndAgent).toBe("test-agent");

    try { unlinkSync(dbPath); } catch {}
  });
});

// ── Atomic summary idempotency at the write boundary (#631) ───────────────────
//
// A rotation lease alone cannot make the summary exactly-once: a rotator paused past the stale
// window loses its claim, and its already-running end handler still reaches the write. The claim
// below lives in the shared session database and is taken *at the write*, so two handlers — even
// in different processes — cannot both persist the same turn set.

describe("cross-session-memory — exactly-once summary writes", () => {
  function makeSessionStorePair() {
    const dbPath = join(tmpdir(), `test-summary-claim-${Date.now()}-${Math.random()}.db`);
    const first = new SessionStore(dbPath);
    const second = new SessionStore(dbPath);
    return { dbPath, first, second };
  }

  function memoryStoreWithoutTagLookup(written: Array<{ tags?: string[] }>) {
    // No findByTag: this store cannot dedupe by itself, so the write boundary must.
    return {
      remember: async (entry: { tags?: string[] }) => {
        written.push(entry);
        return { id: String(written.length), createdAt: new Date().toISOString(), ...entry } as any;
      },
      recall: async () => [],
      bootstrap: async () => [],
    } as any;
  }

  test("two concurrent summaries of the same turns write one entry", async () => {
    const { dbPath, first, second } = makeSessionStorePair();
    const session = first.createSession("finn", "talk");
    first.appendTurn(session.id, "user", "old context");
    const turns = first.getTurns(session.id);

    const written: Array<{ tags?: string[] }> = [];
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    const provider = {
      name: "fake",
      query: async () => {
        // Neither handler may reach the write before the other has had its chance to start.
        await gate;
        return { message: { role: "assistant" as const, content: "summary" } };
      },
    } as any;

    const race = Promise.all([
      writeSessionSummary(memoryStoreWithoutTagLookup(written), provider, session.id, turns, undefined, first),
      writeSessionSummary(memoryStoreWithoutTagLookup(written), provider, session.id, turns, undefined, second),
    ]);
    // Let both handlers get as far as they can, then release the provider calls together.
    await new Promise((r) => setTimeout(r, 50));
    openGate();
    await race;

    expect(written).toHaveLength(1);
    first.close();
    second.close();
    rmSync(dbPath, { force: true });
  });

  test("a failed write gives the claim back so a retry still persists the summary", async () => {
    const { dbPath, first, second } = makeSessionStorePair();
    const session = first.createSession("finn", "talk");
    first.appendTurn(session.id, "user", "old context");
    const turns = first.getTurns(session.id);

    const written: Array<{ tags?: string[] }> = [];
    let failNext = true;
    const memoryStore = {
      remember: async (entry: { tags?: string[] }) => {
        if (failNext) {
          failNext = false;
          throw new Error("memory backend down");
        }
        written.push(entry);
        return { id: "1", createdAt: new Date().toISOString(), ...entry } as any;
      },
      recall: async () => [],
      bootstrap: async () => [],
    } as any;
    const provider = {
      name: "fake",
      query: async () => ({ message: { role: "assistant" as const, content: "summary" } }),
    } as any;

    await expect(writeSessionSummary(memoryStore, provider, session.id, turns, undefined, first)).rejects.toThrow();

    // The turn set was not lost with the failed write: the next attempt writes it.
    await writeSessionSummary(memoryStore, provider, session.id, turns, undefined, second);
    expect(written).toHaveLength(1);
    first.close();
    second.close();
    rmSync(dbPath, { force: true });
  });

  test("a refused summary write leaves the claim uncompleted so a retry still writes it", async () => {
    const { dbPath, first, second } = makeSessionStorePair();
    const session = first.createSession("finn", "talk");
    first.appendTurn(session.id, "user", "old context");
    const turns = first.getTurns(session.id);
    const key = sessionSummaryKey(session.id, turns[turns.length - 1]!.id);

    // A store that refuses the content: `rememberOnce` reports the refusal instead of a write. The
    // claim must not be marked done, or no later rotation would ever retry this turn set and the
    // conversation's continuity would be lost for good (#631 review).
    let refusals = 0;
    const refusingStore = {
      rememberOnce: async (tag: string, entry: { tags?: string[] }) => {
        refusals += 1;
        return {
          entry: { id: "skipped-garbage", createdAt: new Date().toISOString(), ...entry } as any,
          wrote: false,
          refused: true,
        };
      },
      remember: async () => { throw new Error("must not be called"); },
      recall: async () => [],
      bootstrap: async () => [],
    } as any;
    const provider = {
      name: "fake",
      query: async () => ({ message: { role: "assistant" as const, content: "summary" } }),
    } as any;

    const outcome = await writeSessionSummary(refusingStore, provider, session.id, turns, undefined, first);
    expect(outcome).toBe("unresolved");
    expect(refusals).toBe(1);
    // The claim is free again, so the next rotator retries instead of skipping the turn set.
    expect(second.claimSummaryWrite(key, session.id, turns[turns.length - 1]!.id, "retry", new Date(0).toISOString())).toBe("claimed");
    first.close();
    second.close();
    rmSync(dbPath, { force: true });
  });
});

describe("cross-session-memory — write claim fencing", () => {
  test("a handler that lost the write claim cannot persist a duplicate summary", async () => {
    const dbPath = join(tmpdir(), `test-summary-fence-${Date.now()}-${Math.random()}.db`);
    const first = new SessionStore(dbPath);
    const second = new SessionStore(dbPath);
    const session = first.createSession("finn", "talk");
    first.appendTurn(session.id, "user", "old context");
    const key = `session-summary-key:${session.id}:1`;

    // Two handlers, two processes. The first claims, then stalls past the stale window: by the time
    // the second one looks, the first claim is older than the stale threshold.
    expect(first.claimSummaryWrite(key, session.id, 1, "token-a", new Date(0).toISOString())).toBe("claimed");
    const windowElapsed = new Date(Date.now() + 60_000).toISOString();
    expect(second.claimSummaryWrite(key, session.id, 1, "token-b", windowElapsed)).toBe("claimed");
    // Only the new owner may write; the stalled handler's fence renew finds the claim gone.
    expect(first.renewSummaryWrite(key, "token-a")).toBe(false);
    expect(second.renewSummaryWrite(key, "token-b")).toBe(true);

    // Once the owner recorded the write, the key is durable: nobody summarizes that turn set again.
    expect(second.completeSummaryWrite(key, "token-b")).toBe(true);
    expect(first.claimSummaryWrite(key, session.id, 1, "token-c", new Date(0).toISOString())).toBe("done");
    first.close();
    second.close();
    rmSync(dbPath, { force: true });
  });

  test("a failed write gives the claim back and a retry can take it", async () => {
    const dbPath = join(tmpdir(), `test-summary-release-${Date.now()}-${Math.random()}.db`);
    const store = new SessionStore(dbPath);
    const session = store.createSession("finn", "talk");
    store.appendTurn(session.id, "user", "old context");
    const key = `session-summary-key:${session.id}:1`;

    expect(store.claimSummaryWrite(key, session.id, 1, "token-a", new Date(0).toISOString())).toBe("claimed");
    // While the claim is live and fresh, another handler must not duplicate the work.
    expect(store.claimSummaryWrite(key, session.id, 1, "token-b", new Date(0).toISOString())).toBe("busy");
    store.releaseSummaryWrite(key, "token-a");
    expect(store.claimSummaryWrite(key, session.id, 1, "token-c", new Date(0).toISOString())).toBe("claimed");
    store.close();
    rmSync(dbPath, { force: true });
  });
});

// ── The whole end handler is fenced, not only the memory write (#631) ─────────
//
// LightNap is a second side effect of the same handler: it appends beam entries from the turns.
// Two handlers on one turn set — a stale-claim takeover, or two processes ending the same session
// — must leave one summary and one beam set. And a handler that finds the write claimed must wait
// for the owner's outcome instead of dropping the summary when the owner dies before writing.

describe("cross-session-memory — end handler is exactly-once end to end", () => {
  function setup() {
    const dbPath = join(tmpdir(), `test-summary-handler-${Date.now()}-${Math.random()}.db`);
    const roomDir = mkdtempSync(join(tmpdir(), "anima-summary-handler-"));
    const first = new SessionStore(dbPath);
    const second = new SessionStore(dbPath);
    const session = first.createSession("finn", "talk");
    first.appendTurn(session.id, "user", "nothing notable here");
    first.appendTurn(session.id, "assistant", "I realized the pacing lever is the harness.");
    const written: Array<{ tags?: string[] }> = [];
    const memoryStore = {
      remember: async (entry: { tags?: string[] }) => {
        written.push(entry);
        return { id: String(written.length), createdAt: new Date().toISOString(), ...entry } as any;
      },
      recall: async () => [],
      bootstrap: async () => [],
    } as any;
    const beams = () => {
      const filePath = join(roomDir, "staging", "beams", `${first.getTurns(session.id)[0]!.ts.slice(0, 10)}.md`);
      return existsSync(filePath) ? parseBeamEntries(readFileSync(filePath, "utf-8")) : [];
    };
    const cleanup = () => {
      first.close();
      second.close();
      rmSync(dbPath, { force: true });
      rmSync(roomDir, { recursive: true, force: true });
    };
    return { first, second, session, written, memoryStore, beams, roomDir, cleanup };
  }

  test("two concurrent handlers of one turn set write one summary and one beam set", async () => {
    const { first, second, session, written, memoryStore, beams, roomDir, cleanup } = setup();
    const turns = first.getTurns(session.id);
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    const provider = {
      name: "fake",
      query: async () => {
        await gate;
        return { message: { role: "assistant" as const, content: "summary" } };
      },
    } as any;
    const { buildSessionEndHandler } = await import("../../src/session/cross-session-memory");
    const handlerA = buildSessionEndHandler(memoryStore, provider, first, undefined, roomDir);
    const handlerB = buildSessionEndHandler(memoryStore, provider, second, undefined, roomDir);

    const race = Promise.all([
      handlerA(session.id, "finn"),
      handlerB(session.id, "finn"),
    ]);
    await new Promise((r) => setTimeout(r, 50));
    openGate();
    await race;

    expect(written).toHaveLength(1);
    expect(beams()).toHaveLength(1);
    cleanup();
  });

  test("the same handler run twice leaves one beam set", async () => {
    const { first, session, written, memoryStore, beams, roomDir, cleanup } = setup();
    const provider = {
      name: "fake",
      query: async () => ({ message: { role: "assistant" as const, content: "summary" } }),
    } as any;
    const { buildSessionEndHandler } = await import("../../src/session/cross-session-memory");
    const handler = buildSessionEndHandler(memoryStore, provider, first, undefined, roomDir);
    await handler(session.id, "finn");
    await handler(session.id, "finn");
    expect(written).toHaveLength(1);
    expect(beams()).toHaveLength(1);
    cleanup();
  });

  test("a busy handler waits for the owner's outcome and persists after the owner dies", async () => {
    const { first, second, session, written, memoryStore, cleanup } = setup();
    const turns = first.getTurns(session.id);
    const key = (await import("../../src/session/cross-session-memory"))
      .sessionSummaryKey(session.id, turns[turns.length - 1]!.id);
    // A live handler claimed the write and then died before `remember`: the claim row stays
    // "claiming" until it goes stale. The waiting handler must not drop the summary.
    expect(first.claimSummaryWrite(key, session.id, turns[turns.length - 1]!.id, "dead-token", new Date(0).toISOString())).toBe("claimed");
    const provider = {
      name: "fake",
      query: async () => ({ message: { role: "assistant" as const, content: "summary" } }),
    } as any;

    const waiting = writeSessionSummary(memoryStore, provider, session.id, turns, undefined, second, {
      claimWaitMs: 2000,
    });
    await new Promise((r) => setTimeout(r, 50));
    // The dead owner's claim is given back (or goes stale); the waiter takes over and writes.
    second.releaseSummaryWrite(key, "dead-token");
    await waiting;
    expect(written).toHaveLength(1);
    cleanup();
  });

  test("a busy handler gives up after a bounded wait and leaves the claim to the owner", async () => {
    const { first, second, session, written, memoryStore, cleanup } = setup();
    const turns = first.getTurns(session.id);
    const key = (await import("../../src/session/cross-session-memory"))
      .sessionSummaryKey(session.id, turns[turns.length - 1]!.id);
    expect(first.claimSummaryWrite(key, session.id, turns[turns.length - 1]!.id, "live-token", new Date(0).toISOString())).toBe("claimed");
    let providerCalls = 0;
    const provider = {
      name: "fake",
      query: async () => {
        providerCalls++;
        return { message: { role: "assistant" as const, content: "summary" } };
      },
    } as any;

    // The wait ran out with the owner still alive: the outcome must say "unresolved", not
    // "already". A caller that reads it as success would end the session with no summary (#631
    // review).
    const outcome = await writeSessionSummary(memoryStore, provider, session.id, turns, undefined, second, { claimWaitMs: 50 });
    expect(outcome).toBe("unresolved");
    expect(written).toHaveLength(0);
    expect(providerCalls).toBe(0);

    // The end handler propagates that as "incomplete", so a rotation keeps the session open
    // instead of closing a conversation whose summary never landed.
    const handler = buildSessionEndHandler(memoryStore, provider, second, undefined, undefined, { claimWaitMs: 50 });
    await expect(handler(session.id, "finn")).resolves.toBe("incomplete");
    expect(written).toHaveLength(0);
    cleanup();
  });

  test("the write claim is renewed during a slow summarize so nobody pays for the summary twice", async () => {
    const { first, second, session, written, memoryStore, cleanup } = setup();
    const turns = first.getTurns(session.id);
    let providerCalls = 0;
    const provider = {
      name: "fake",
      query: async () => {
        providerCalls++;
        // Several times the stale window, so a live claim has to be renewed to survive. The window
        // is wide enough (renewal every 100 ms, 200 ms of slack) that a loaded CI machine delaying a
        // timer does not look like a dead owner: that made this test flaky at a 90 ms window.
        await new Promise((r) => setTimeout(r, 900));
        return { message: { role: "assistant" as const, content: "summary" } };
      },
    } as any;

    const owner = writeSessionSummary(memoryStore, provider, session.id, turns, undefined, first, {
      claimStaleMs: 300,
      claimWaitMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 450));
    const other = writeSessionSummary(memoryStore, provider, session.id, turns, undefined, second, {
      claimStaleMs: 300,
      claimWaitMs: 5000,
    });
    await Promise.all([owner, other]);

    expect(providerCalls).toBe(1);
    expect(written).toHaveLength(1);
    cleanup();
  });

  test("the write claim stays live across a slow remember so the summary lands once", async () => {
    const { first, second, session, written, memoryStore, cleanup } = setup();
    const turns = first.getTurns(session.id);
    let providerCalls = 0;
    const staleMs = 300;
    // The owner's write is held open by a gate, not a guessed delay: it is released only after the
    // heartbeat has provably kept the claim fresh past the stale window and the peer has polled.
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    let writeStarted!: () => void;
    const writeEntered = new Promise<void>((resolve) => { writeStarted = resolve; });
    let renewals = 0;
    const realRenew = first.renewSummaryWrite.bind(first);
    first.renewSummaryWrite = ((...args: Parameters<typeof realRenew>) => {
      const ok = realRenew(...args);
      if (ok) renewals++;
      return ok;
    }) as typeof first.renewSummaryWrite;
    const gated = {
      remember: async (entry: { tags?: string[] }) => {
        writeStarted();
        await writeGate;
        written.push(entry);
        return { id: String(written.length), createdAt: new Date().toISOString(), ...entry } as any;
      },
      recall: async () => [],
      bootstrap: async () => [],
    } as any;
    const provider = {
      name: "fake",
      query: async () => {
        providerCalls++;
        return { message: { role: "assistant" as const, content: "summary" } };
      },
    } as any;

    const claimedAt = Date.now();
    const owner = writeSessionSummary(gated, provider, session.id, turns, undefined, first, {
      claimStaleMs: staleMs,
      claimWaitMs: 10000,
    });
    await writeEntered;
    // Without a heartbeat the claim would be stale after staleMs; wait until that has passed and the
    // heartbeat has renewed, so a takeover could only happen if renewal did not work.
    while (Date.now() - claimedAt < staleMs * 1.5 || renewals < 2) {
      await new Promise((r) => setTimeout(r, 5));
    }
    let peerPolls = 0;
    let peerPolled!: () => void;
    const polled = new Promise<void>((resolve) => { peerPolled = resolve; });
    const other = writeSessionSummary(memoryStore, provider, session.id, turns, undefined, second, {
      claimStaleMs: staleMs,
      claimWaitMs: 10000,
      sleep: async (ms) => {
        peerPolls++;
        peerPolled();
        await new Promise((r) => setTimeout(r, ms));
      },
    });
    await polled;
    expect(peerPolls).toBeGreaterThan(0);
    releaseWrite();
    const [owners, others] = await Promise.all([owner, other]);

    expect(owners).toBe("wrote");
    expect(others).toBe("already");
    expect(providerCalls).toBe(1);
    expect(written).toHaveLength(1);
    cleanup();
  });
});

// ── The beam pass has its own completion state, independent of the summary (#631) ─────────────
//
// LightNap used to run only on the handler that *wrote* the summary. A crash between the summary
// write and the beams left the summary key `done`, so every later handler returned early and the
// beams were skipped forever. The effect is now tracked under its own key.

describe("cross-session-memory — the beam pass retries after a summary-only crash", () => {
  function setup() {
    const dbPath = join(tmpdir(), `test-summary-beams-${Date.now()}-${Math.random()}.db`);
    const roomDir = mkdtempSync(join(tmpdir(), "anima-summary-beams-"));
    const first = new SessionStore(dbPath);
    const second = new SessionStore(dbPath);
    const session = first.createSession("finn", "talk");
    first.appendTurn(session.id, "user", "nothing notable here");
    first.appendTurn(session.id, "assistant", "I realized the pacing lever is the harness.");
    const written: Array<{ tags?: string[] }> = [];
    const memoryStore = {
      remember: async (entry: { tags?: string[] }) => {
        written.push(entry);
        return { id: String(written.length), createdAt: new Date().toISOString(), ...entry } as any;
      },
      recall: async () => [],
      bootstrap: async () => [],
    } as any;
    const beams = () => {
      const filePath = join(roomDir, "staging", "beams", `${first.getTurns(session.id)[0]!.ts.slice(0, 10)}.md`);
      return existsSync(filePath) ? parseBeamEntries(readFileSync(filePath, "utf-8")) : [];
    };
    const cleanup = () => {
      first.close();
      second.close();
      rmSync(dbPath, { force: true });
      rmSync(roomDir, { recursive: true, force: true });
    };
    return { first, second, session, written, memoryStore, beams, roomDir, cleanup };
  }

  test("a handler after a summary-only crash still writes the beams", async () => {
    const { first, session, written, memoryStore, beams, roomDir, cleanup } = setup();
    const turns = first.getTurns(session.id);
    const key = sessionSummaryKey(session.id, turns[turns.length - 1]!.id);
    // A previous handler wrote the summary and then the process died before LightNap ran: its
    // summary key is durable, its beam effect is not.
    expect(first.claimSummaryWrite(key, session.id, turns[turns.length - 1]!.id, "dead", new Date(0).toISOString())).toBe("claimed");
    expect(first.completeSummaryWrite(key, "dead")).toBe(true);

    const provider = {
      name: "fake",
      query: async () => ({ message: { role: "assistant" as const, content: "summary" } }),
    } as any;
    const handler = buildSessionEndHandler(memoryStore, provider, first, undefined, roomDir);
    await handler(session.id, "finn");

    // The summary is not paid for again, but the beams the crashed handler never wrote are.
    expect(written).toHaveLength(0);
    expect(beams()).toHaveLength(1);
    cleanup();
  });

  test("two handlers on one turn set write the beams once", async () => {
    const { first, second, session, memoryStore, beams, roomDir, cleanup } = setup();
    const provider = {
      name: "fake",
      query: async () => ({ message: { role: "assistant" as const, content: "summary" } }),
    } as any;
    const handlerA = buildSessionEndHandler(memoryStore, provider, first, undefined, roomDir);
    const handlerB = buildSessionEndHandler(memoryStore, provider, second, undefined, roomDir);
    await Promise.all([handlerA(session.id, "finn"), handlerB(session.id, "finn")]);
    expect(beams()).toHaveLength(1);
    cleanup();
  });
});

// ── A failed or still-busy beam pass is reported, never recorded as done (#631 review) ─────────
//
// The handler returns "incomplete" (or throws) when its side effects are not durable. Reporting
// "complete" would let a rotation close the session and mark the beam effect done, so the beams
// would never land.

describe("cross-session-memory — a beam pass that did not land is not reported complete", () => {
  function setup() {
    const dbPath = join(tmpdir(), `test-beams-incomplete-${Date.now()}-${Math.random()}.db`);
    const roomDir = mkdtempSync(join(tmpdir(), "anima-beams-incomplete-"));
    const store = new SessionStore(dbPath);
    const session = store.createSession("finn", "talk");
    store.appendTurn(session.id, "assistant", "I learned the harness is the pacing lever.");
    const provider = {
      name: "fake",
      query: async () => ({ message: { role: "assistant" as const, content: "summary" } }),
    } as any;
    const memoryStore = {
      remember: async (entry: any) => ({ id: "1", createdAt: new Date().toISOString(), ...entry }),
      recall: async () => [],
      bootstrap: async () => [],
    } as any;
    const cleanup = () => {
      store.close();
      rmSync(dbPath, { force: true });
      rmSync(roomDir, { recursive: true, force: true });
    };
    return { store, session, provider, memoryStore, roomDir, cleanup };
  }

  test("a failed beam append gives the claim back so a later handler retries the beams", async () => {
    const { store, session, provider, memoryStore, roomDir, cleanup } = setup();
    const turns = store.getTurns(session.id);
    const beamKey = sessionBeamsKey(session.id, turns[turns.length - 1]!.id);
    // Make the beam write fail: `staging` exists as a regular file, so creating the beams dir cannot.
    writeFileSync(join(roomDir, "staging"), "not a directory");

    const handler = buildSessionEndHandler(memoryStore, provider, store, undefined, roomDir);
    await expect(handler(session.id, "finn")).rejects.toThrow();

    // The effect is not durable, so the claim must not be `done`: a retry still writes the beams.
    expect(store.claimSummaryWrite(beamKey, session.id, turns[turns.length - 1]!.id, "retry", new Date(0).toISOString())).toBe("claimed");
    cleanup();
  });

  test("a beam claim still owned by a live peer after the wait is reported incomplete", async () => {
    const { store, session, provider, memoryStore, roomDir, cleanup } = setup();
    const turns = store.getTurns(session.id);
    const lastTurnId = turns[turns.length - 1]!.id;
    // The summary already landed; only the beams are outstanding, and a live peer owns them.
    const summaryKey = sessionSummaryKey(session.id, lastTurnId);
    store.claimSummaryWrite(summaryKey, session.id, lastTurnId, "writer", new Date(0).toISOString());
    store.completeSummaryWrite(summaryKey, "writer");
    expect(store.claimSummaryWrite(sessionBeamsKey(session.id, lastTurnId), session.id, lastTurnId, "peer", new Date().toISOString())).toBe("claimed");

    const handler = buildSessionEndHandler(memoryStore, provider, store, undefined, roomDir, {
      claimWaitMs: 60,
      sleep: () => new Promise((r) => setTimeout(r, 10)),
    });
    const outcome = await handler(session.id, "finn");

    expect(outcome).toBe("incomplete");
    cleanup();
  });
});
