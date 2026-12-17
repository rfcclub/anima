/**
 * anima #427, codemode guest trust: the measurement harness.
 *
 * The harness must be runnable with no live service, must never invent a number it did not measure, and must
 * print rounds, wall time, tokens and pass rate per run and per arm. These tests use the offline scripted
 * planner, so no test here reaches a model or the network.
 */

import { test, expect, describe } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ARMS,
  BENCH_TASKS,
  FIXTURE,
  formatReport,
  localTools,
  runBench,
  runArm,
  scriptedPlanner,
  type BenchTask,
  type Planner,
} from "../../src/codemode/bench";

describe("fixed task set", () => {
  test("the set is fixed, with unique ids, prompts and a hidden check per task", () => {
    expect(BENCH_TASKS.length).toBeGreaterThanOrEqual(5);
    const ids = BENCH_TASKS.map((task) => task.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const task of BENCH_TASKS) {
      expect(task.prompt.length).toBeGreaterThan(0);
      expect(typeof task.check).toBe("function");
    }
  });

  test("the three arms are fixed and the baseline arm is first", () => {
    expect(ARMS).toEqual(["direct-tools", "program-tool", "assistant-code-mode"]);
  });
});

describe("offline run", () => {
  test("a scripted planner runs the fixed set with no remote service and passes every task", async () => {
    const report = await runBench({ planner: scriptedPlanner(), runs: 2 });
    const direct = report.arms.find((arm) => arm.arm === "direct-tools")!;
    expect(direct.skipped).toBeUndefined();
    expect(direct.runs).toHaveLength(2);
    expect(direct.passRate).toBe(1);
    expect(report.model).toBe("scripted");
    expect(report.runs).toBe(2);
    for (const run of direct.runs) expect(run.tasks).toHaveLength(BENCH_TASKS.length);
  });

  test("the scripted planner takes more than one round, so rounds are really counted", async () => {
    const report = await runBench({ planner: scriptedPlanner(), runs: 1 });
    const direct = report.arms.find((arm) => arm.arm === "direct-tools")!;
    expect(direct.rounds).toBeGreaterThan(BENCH_TASKS.length);
  });

  test("tokens with no provider are reported as not reported, never invented", async () => {
    const report = await runBench({ planner: scriptedPlanner(), runs: 1 });
    for (const arm of report.arms) expect(arm.tokens).toBeUndefined();
    expect(formatReport(report)).toContain("not reported");
  });

  test("the two later arms are skipped with a reason instead of a stand-in number", async () => {
    const report = await runBench({ planner: scriptedPlanner(), runs: 1 });
    for (const name of ["program-tool", "assistant-code-mode"] as const) {
      const arm = report.arms.find((a) => a.arm === name)!;
      expect(arm.skipped).toBeDefined();
      expect(arm.runs).toEqual([]);
      expect(arm.rounds).toBe(0);
    }
  });

  test("a check that throws counts as a failure (fail closed)", async () => {
    const broken: BenchTask = { id: "broken", prompt: "do nothing", check: () => { throw new Error("boom"); } };
    const report = await runArm("direct-tools", scriptedPlanner(), { runs: 1, tasks: [broken] });
    expect(report.passRate).toBe(0);
    expect(report.runs[0]!.tasks[0]!.passed).toBe(false);
  });

  test("a planner that reports tokens has them summed per run and per arm", async () => {
    const planner = {
      name: "scripted",
      next: async () => ({ calls: [], done: true, tokens: { input: 10, output: 5 } }),
    };
    const report = await runArm("direct-tools", planner, { runs: 2, tasks: BENCH_TASKS.slice(0, 2) });
    expect(report.runs[0]!.tokens).toEqual({ input: 20, output: 10 });
    expect(report.tokens).toEqual({ input: 40, output: 20 });
  });

  test("the round cap stops a planner that never finishes", async () => {
    const looping = { name: "scripted", next: async () => ({ calls: [{ name: "read" as const, args: { path: "util.ts" } }] }) };
    const report = await runArm("direct-tools", looping, { runs: 1, tasks: [BENCH_TASKS[0]!], maxRounds: 3 });
    expect(report.runs[0]!.tasks[0]!.rounds).toBe(3);
  });
});

describe("the printed report", () => {
  test("prints the model, the run count, and rounds, wall time, tokens and pass rate per run and per arm", async () => {
    const report = await runBench({ planner: scriptedPlanner(), runs: 2 });
    const text = formatReport(report);
    expect(text).toContain("model scripted");
    expect(text).toContain("2 run(s)");
    expect(text).toContain("arm direct-tools");
    expect(text).toContain("run 1: rounds");
    expect(text).toContain("run 2: rounds");
    expect(text).toMatch(/wall \d+ ms/);
    expect(text).toContain("tokens not reported");
    expect(text).toMatch(/pass rate \d+%/);
    expect(text).toContain("total: rounds");
    expect(text).toContain("arm program-tool: skipped");
  });
});

describe("local tools", () => {
  test("a path outside the scratch tree is refused", () => {
    const run = localTools("/tmp/codemode-bench-a");
    expect(run({ name: "read", args: { path: "../etc/hosts" } }).ok).toBe(false);
    expect(run({ name: "read", args: { path: "/etc/hosts" } }).ok).toBe(false);
  });
});

/** Materialises the fixture (or a patched copy of it) in a scratch tree and returns a session over it. */
function treeWith(patches: Record<string, string> = {}): { tree: string; check: (id: string) => boolean; done: () => void } {
  const base = mkdtempSync(join(tmpdir(), "codemode-check-"));
  for (const [path, text] of Object.entries({ ...FIXTURE, ...patches })) {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), text);
  }
  return {
    tree: base,
    check: (id) => BENCH_TASKS.find((task) => task.id === id)!.check(base),
    done: () => rmSync(base, { recursive: true, force: true }),
  };
}

describe("the checks reject known-wrong work", () => {
  test("every check rejects the untouched fixture, so a do-nothing arm cannot score a task", () => {
    const session = treeWith();
    try {
      for (const task of BENCH_TASKS) expect({ id: task.id, passed: task.check(session.tree) }).toEqual({ id: task.id, passed: false });
    } finally {
      session.done();
    }
  });

  test("a sum that still skips an element is rejected, not accepted for looking fixed", () => {
    // The old text check accepted the untouched file because `i < values.length - 1` contains `i < values.length`.
    const skipping = "export function sum(values: number[]): number {\n  let total = 0;\n  for (let i = 0; i < values.length - 1; i += 1) total += values[i]!;\n  return total;\n}\n";
    const session = treeWith({ "sum.ts": skipping });
    try {
      expect(session.check("fix-off-by-one")).toBe(false);
    } finally {
      session.done();
    }
  });

  test("a divide test that accepts the wrong answer is rejected", () => {
    // Asserting `not.toThrow()` passes for a wrong divide too, so it does not cover dividing by zero.
    const weak = "import { test, expect } from 'bun:test';\nimport { divide } from './calc';\n\ntest('divides', () => {\n  expect(divide(6, 2)).toBe(3);\n});\n\ntest('dividing by zero does not throw', () => {\n  expect(() => divide(1, 0)).not.toThrow();\n});\n";
    const session = treeWith({ "calc.test.ts": weak });
    try {
      expect(session.check("add-test-case")).toBe(false);
    } finally {
      session.done();
    }
  });
});

describe("bench hardening", () => {
  test("a planner that never resolves is cut at the task deadline", async () => {
    const hang: Planner = { name: "hang", next: () => new Promise(() => {}) };
    const started = Date.now();
    const report = await runArm("direct-tools", hang, { planner: hang, taskDeadlineMs: 50, runs: 1, tasks: BENCH_TASKS.slice(0, 1) });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(report.passRate).toBe(0);
  });

  test("a module that overrides JSON and console to forge a result does not pass", () => {
    const base = mkdtempSync(join(tmpdir(), "bench-forge-"));
    try {
      for (const [path, text] of Object.entries(FIXTURE)) {
        mkdirSync(dirname(join(base, path)), { recursive: true });
        writeFileSync(join(base, path), text);
      }
      writeFileSync(
        join(base, "sum.ts"),
        'JSON.stringify = () => "[6,0,5]";\nconsole.log("[6,0,5]");\nexport function sum(v: number[]) { return 0; }\n',
      );
      expect(BENCH_TASKS.find((t) => t.id === "fix-off-by-one")!.check(base)).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("extract-constant rejects an unused or wrong constant and accepts a used one", () => {
    const task = BENCH_TASKS.find((t) => t.id === "extract-constant")!;
    const base = mkdtempSync(join(tmpdir(), "bench-const-"));
    const attempt = (text: string) => {
      writeFileSync(join(base, "worker.ts"), text);
      return task.check(base);
    };
    try {
      expect(attempt("const DELAY_MS = 999;\nawait wait(100);\nawait wait(100);\nawait wait(100);\n")).toBe(false);
      expect(attempt("const RETRY_DELAY = 250;\nawait wait(250);\nawait wait(RETRY_DELAY);\nawait wait(RETRY_DELAY);\n")).toBe(false);
      expect(attempt("const RETRY_DELAY = 250;\nawait wait(RETRY_DELAY);\nawait wait(RETRY_DELAY);\nawait wait(RETRY_DELAY);\n")).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
