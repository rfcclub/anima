import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  drainBackgroundWrites,
  pendingBackgroundWrites,
  resetBackgroundWrites,
  trackBackgroundWrite,
} from "../../src/session/background-writes";

// The tracker is a process-wide Set, so a full-suite run can hand this file a
// still-pending write from an earlier file. Start each test from a drained
// baseline and assert deltas rather than absolute counts.
beforeEach(async () => {
  await drainBackgroundWrites(1_000);
  resetBackgroundWrites();
});

afterEach(() => {
  resetBackgroundWrites();
});

describe("background write tracker", () => {
  test("drainBackgroundWrites waits for a tracked write", async () => {
    let finished = false;
    const baseline = pendingBackgroundWrites();
    trackBackgroundWrite(Bun.sleep(20).then(() => { finished = true; }));

    expect(pendingBackgroundWrites() - baseline).toBe(1);
    expect(await drainBackgroundWrites()).toBe(true);
    expect(finished).toBe(true);
    expect(pendingBackgroundWrites()).toBe(baseline);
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
