import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flatMetrics, measureTurns, overBudget, parseBudget, percentile, summarize, type BenchReport } from "./bench-runtime";

test("percentile uses nearest rank", () => {
  const v = [5, 1, 4, 2, 3, 10, 9, 8, 7, 6];
  expect(percentile(v, 50)).toBe(5);
  expect(percentile(v, 95)).toBe(10);
  expect(summarize([2, 4]).mean).toBe(3);
  expect(() => percentile([], 50)).toThrow();
});

test("over budget reports only measured metrics above their limit", () => {
  const report = {
    startup: { startupMs: null, serverRssMb: null },
    turns: { overheadMs: { p50: 1, p95: 9, mean: 2, max: 9 } },
    memory: { afterSetupMb: 50, afterRunMb: 60 },
  } as unknown as BenchReport;
  const metrics = flatMetrics(report);
  expect(metrics.startupMs).toBeUndefined();
  expect(overBudget(metrics, { turnOverheadMsP50: 2, turnOverheadMsP95: 5, startupMs: 1 }))
    .toEqual([{ metric: "turnOverheadMsP95", value: 9, budget: 5 }]);
});

test("the scripted run is identical every time and runs the tool loop", async () => {
  const root = mkdtempSync(join(tmpdir(), "bench-runtime-test-"));
  try {
    const run = await measureTurns(root, 6);
    expect(run.count).toBe(6);
    expect(run.toolTurns).toBe(2);
    expect(run.overheadMs.p95).toBeGreaterThanOrEqual(run.overheadMs.p50);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseBudget rejects non-numeric values", () => {
  expect(parseBudget({ startupMs: 5 })).toEqual({ startupMs: 5 });
  expect(() => parseBudget({ startupMs: "5" })).toThrow();
  expect(() => parseBudget([])).toThrow();
});
