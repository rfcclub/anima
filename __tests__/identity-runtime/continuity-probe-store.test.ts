import { expect, test } from "bun:test";
import { ContinuityProbeStore } from "../../src/identity-runtime/continuity-probe";

test("runs on the same day come back in insertion order, not run id order", () => {
  const store = new ContinuityProbeStore(":memory:");
  store.add("r9", "a", "m", "pronounMiss", "s1", 1, 2, "2026-01-01");
  store.add("r10", "a", "m", "pronounMiss", "s1", 0, 2, "2026-01-01");
  expect(store.runs("a", "m", "pronounMiss").map((r) => r.runId)).toEqual(["r9", "r10"]);
  store.close();
});
