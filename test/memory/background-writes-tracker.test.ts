import { afterEach, describe, expect, test } from "bun:test";
import {
  drainBackgroundWrites,
  pendingBackgroundWrites,
  resetBackgroundWrites,
  trackBackgroundWrite,
} from "../../src/session/background-writes";

afterEach(() => {
  resetBackgroundWrites();
});

describe("background write tracker", () => {
  test("drainBackgroundWrites waits for a tracked write", async () => {
    let finished = false;
    trackBackgroundWrite(Bun.sleep(20).then(() => { finished = true; }));

    expect(pendingBackgroundWrites()).toBe(1);
    expect(await drainBackgroundWrites()).toBe(true);
    expect(finished).toBe(true);
    expect(pendingBackgroundWrites()).toBe(0);
  });

  test("a write started while draining is awaited too", async () => {
    let second = false;
    trackBackgroundWrite(
      Bun.sleep(5).then(() => {
        trackBackgroundWrite(Bun.sleep(15).then(() => { second = true; }));
      }),
    );

    expect(await drainBackgroundWrites()).toBe(true);
    expect(second).toBe(true);
  });

  test("a rejected write is tracked and drained, not rethrown", async () => {
    trackBackgroundWrite(Promise.reject(new Error("beam write failed")));
    expect(await drainBackgroundWrites()).toBe(true);
  });

  test("a hung write is bounded by the timeout", async () => {
    trackBackgroundWrite(new Promise(() => {}));
    expect(await drainBackgroundWrites(30)).toBe(false);
  });
});
