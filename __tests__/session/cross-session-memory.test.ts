import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AgentMemoryStore, AgentMemoryEntry } from "../../src/memory/contract";
import type { TurnRecord } from "../../src/memory/session-store";
import { parseBeamEntries } from "../../src/dream/light-nap";
import { lightNapFromTurns, writeSessionSummary } from "../../src/session/cross-session-memory";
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

    await writeSessionSummary(memoryStore, provider, session.id, turns, undefined, second, { claimWaitMs: 50 });
    expect(written).toHaveLength(0);
    expect(providerCalls).toBe(0);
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
        await new Promise((r) => setTimeout(r, 400));
        return { message: { role: "assistant" as const, content: "summary" } };
      },
    } as any;

    const owner = writeSessionSummary(memoryStore, provider, session.id, turns, undefined, first, {
      claimStaleMs: 90,
      claimWaitMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 200));
    const other = writeSessionSummary(memoryStore, provider, session.id, turns, undefined, second, {
      claimStaleMs: 90,
      claimWaitMs: 5000,
    });
    await Promise.all([owner, other]);

    expect(providerCalls).toBe(1);
    expect(written).toHaveLength(1);
    cleanup();
  });
});
