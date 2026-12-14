import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../src/memory/session-store";
import { SessionManager } from "../../src/session/manager";
import { closeOpenSessions } from "../../src/session/close-open-sessions";
import {
  beginShutdown,
  isShuttingDown,
  onShutdown,
  resetShutdown,
  stopIndependently,
} from "../../src/session/shutdown";

function makeStore() {
  return new SessionStore(join(tmpdir(), `test-shutdown-${Date.now()}-${Math.random()}.db`));
}

afterEach(() => {
  resetShutdown();
});

describe("SessionManager.drain is bounded", () => {
  test("a hung onEnd handler does not hang drain", async () => {
    const store = makeStore();
    new SessionManager({ store }).openSession("bruno", "ui");

    const manager = new SessionManager({
      store,
      onEnd: () => new Promise<void>(() => {}),
    });
    manager.closeSession("bruno", "ui");

    const started = performance.now();
    const drained = await manager.drain(50);
    expect(drained).toBe(false);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test("a completed handler reports a clean drain", async () => {
    const store = makeStore();
    new SessionManager({ store }).openSession("bruno", "ui");

    const manager = new SessionManager({ store, onEnd: async () => {} });
    manager.closeSession("bruno", "ui");
    expect(await manager.drain(1_000)).toBe(true);
  });
});

describe("closeOpenSessions drain is bounded", () => {
  test("a stalled handler settles as unsettled instead of hanging the caller", async () => {
    const store = makeStore();
    store.createSession("bruno", "ui");

    const started = performance.now();
    const result = await closeOpenSessions({
      store,
      agents: ["bruno"],
      channel: "ui",
      onEnd: () => new Promise<void>(() => {}),
      drainTimeoutMs: 50,
    });

    // Bounded: the caller (a shutdown path or the send-agents-home cron) is not
    // held by a hung handler, and the result reports unsettled persistence.
    expect(result.drained).toBe(false);
    expect(result.keptOpen).toEqual(["bruno"]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("shutdown quiesce", () => {
  test("hooks run once, in registration order, before admission closes", async () => {
    const calls: string[] = [];
    onShutdown(() => { calls.push("first"); });
    onShutdown(async () => { calls.push("second"); });

    expect(isShuttingDown()).toBe(false);
    await beginShutdown();
    await beginShutdown();

    expect(calls).toEqual(["first", "second"]);
    expect(isShuttingDown()).toBe(true);
  });

  test("a later hook still runs when an earlier one throws", async () => {
    const calls: string[] = [];
    onShutdown(() => { throw new Error("stop failed"); });
    onShutdown(() => { calls.push("mesh"); });

    await beginShutdown();
    expect(calls).toEqual(["mesh"]);
  });

  test("admission closes before hooks run, so a hook cannot start new work", async () => {
    let admitting: boolean | null = null;
    onShutdown(() => { admitting = !isShuttingDown(); });
    await beginShutdown();
    expect(admitting).toBe(false);
  });
});

describe("stopIndependently", () => {
  test("a stop that throws does not skip the stops after it", async () => {
    const calls: string[] = [];
    const failures: string[] = [];

    await stopIndependently(
      [
        { name: "inboxes", stop: () => { calls.push("inboxes"); throw new Error("stop failed"); } },
        { name: "presence", stop: async () => { calls.push("presence"); } },
      ],
      (name) => { failures.push(name); },
    );

    expect(calls).toEqual(["inboxes", "presence"]);
    expect(failures).toEqual(["inboxes"]);
  });

  test("a rejected async stop is reported, not propagated", async () => {
    const calls: string[] = [];
    const failures: string[] = [];

    await stopIndependently(
      [
        { name: "inboxes", stop: async () => { throw new Error("stop failed"); } },
        { name: "presence", stop: () => { calls.push("presence"); } },
      ],
      (name) => { failures.push(name); },
    );

    expect(calls).toEqual(["presence"]);
    expect(failures).toEqual(["inboxes"]);
  });
});
