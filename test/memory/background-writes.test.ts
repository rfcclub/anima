import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../src/memory/session-store";
import { SessionManager } from "../../src/session/manager";
import { closeOpenSessions } from "../../src/session/close-open-sessions";
import { drainBackgroundWrites, resetBackgroundWrites } from "../../src/session/background-writes";

// These SessionManager and closeOpenSessions hooks register process-wide
// tracked writes. Drain and drop them after each test so a still-pending write
// from this file cannot leak into another file's tracker assertions.
afterEach(async () => {
  await drainBackgroundWrites(1_000);
  resetBackgroundWrites();
});

function makeStore() {
  return new SessionStore(join(tmpdir(), `test-bg-writes-${Date.now()}-${Math.random()}.db`));
}

describe("SessionManager tracks its session-end writes", () => {
  test("drain() waits for an onEnd handler that is still running", async () => {
    const store = makeStore();
    const manager = new SessionManager({ store });
    manager.openSession("bruno", "ui");

    let finished = false;
    const slow = new SessionManager({
      store,
      onEnd: async () => {
        await Bun.sleep(30);
        finished = true;
      },
    });
    slow.closeSession("bruno", "ui");

    // closeSession returns before the summary is written; drain() is the wait.
    expect(finished).toBe(false);
    await slow.drain();
    expect(finished).toBe(true);
  });

  test("drain() waits for the write started by newSession()", async () => {
    const store = makeStore();
    const manager = new SessionManager({ store });
    manager.openSession("eli", "ui");

    let finished = false;
    const replacing = new SessionManager({
      store,
      onEnd: async () => {
        await Bun.sleep(30);
        finished = true;
      },
    });
    replacing.newSession("eli", "ui");

    expect(finished).toBe(false);
    await replacing.drain();
    expect(finished).toBe(true);
  });

  test("drain() resolves when no handler is pending", async () => {
    const manager = new SessionManager({ store: makeStore() });
    await manager.drain();
  });
});

describe("closeOpenSessions reports its end writes as settled", () => {
  test("the result reports every serial end handler finished", async () => {
    const store = makeStore();
    store.createSession("bruno", "ui");
    store.createSession("eli", "ui");

    const done: string[] = [];
    const result = await closeOpenSessions({
      store,
      agents: ["bruno", "eli"],
      channel: "ui",
      onEnd: async (_id, agent) => {
        await Bun.sleep(20);
        done.push(agent);
      },
    });

    expect(result.drained).toBe(true);
    expect(done.sort()).toEqual(["bruno", "eli"]);
  });
});

describe("SessionManager.drain tolerates a misbehaving tracked promise", () => {
  test("drain() returns instead of throwing when a tracked write rejects", async () => {
    const store = makeStore();
    const manager = new SessionManager({ store });
    manager.openSession("bruno", "ui");

    // A handler whose own error boundary is broken: `.catch()` hands back a
    // rejected promise instead of a swallowed one. The drain must still
    // settle (Promise.all would reject here and throw out of drain).
    const broken = {
      then: (onFulfilled: () => void) => Promise.resolve().then(onFulfilled),
      catch: () => Promise.reject(new Error("handler error boundary failed")),
    };
    const misbehaving = new SessionManager({
      store,
      onEnd: (() => broken) as unknown as () => Promise<void>,
    });
    misbehaving.closeSession("bruno", "ui");

    expect(await misbehaving.drain(1_000)).toBe(true);
  });
});
