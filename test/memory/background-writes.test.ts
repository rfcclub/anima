import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../src/memory/session-store";
import { SessionManager } from "../../src/session/manager";
import { closeOpenSessions } from "../../src/session/close-open-sessions";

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

describe("closeOpenSessions exposes the pending end writes", () => {
  test("the result's drain promise covers every serial end handler", async () => {
    const store = makeStore();
    store.createSession("bruno", "ui");
    store.createSession("eli", "ui");

    const done: string[] = [];
    const result = closeOpenSessions({
      store,
      agents: ["bruno", "eli"],
      channel: "ui",
      onEnd: async (_id, agent) => {
        await Bun.sleep(20);
        done.push(agent);
      },
    });

    expect(result.drained).toBeDefined();
    await result.drained;
    expect(done.sort()).toEqual(["bruno", "eli"]);
  });
});
