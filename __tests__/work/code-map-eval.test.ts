/**
 * Fixed-corpus evaluation of the code map (rfcclub/anima#278, Slice 2B).
 *
 * The benchmark harness (Slice 2A) measures paired without/with `code_map` runs. This slice adds the runnable
 * entry point that reports those measurements as the issue's third success criterion asks: iterations, tokens and
 * wall time, with and without the map.
 *
 * Fake providers and fake `fovea` binaries only: no live spend, no network. The end-to-end case needs a working
 * write boundary, so it is gated on a real sandbox probe and states when it could not run.
 */

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatCodeMapEvaluation,
  parseEvaluateCodeMapArgs,
  runCodeMapEvaluation,
  USAGE,
} from "../../scripts/evaluate-code-map";
import type { FoveaBenchmarkReport, FoveaBenchmarkSuite } from "../../src/work/fovea-benchmark";
import { probeSandbox } from "../../src/work/sandbox";

const FIXTURE_PATH = join(import.meta.dir, "fixtures", "fovea-benchmark.json");
const FIXTURE = JSON.parse(readFileSync(FIXTURE_PATH, "utf-8")) as FoveaBenchmarkSuite;

const sandbox = probeSandbox();
if (!sandbox.ok) console.warn(`code-map evaluation end-to-end case skipped: ${sandbox.reason}`);
const sbx = sandbox.ok ? describe : describe.skip;

/** A report with the shape the harness returns, so formatting is checked without running a session. */
function syntheticReport(over: Partial<FoveaBenchmarkReport> = {}): FoveaBenchmarkReport {
  return {
    version: 1,
    suiteDescription: "fixed corpus",
    provider: { name: "fake-eval", model: "fake-eval-1" },
    summary: {
      taskCount: 2,
      withoutPassCount: 2,
      withPassCount: 1,
      totalIterationDelta: -3,
      totalTokenDelta: -1234,
      totalCodeMapBudgetedTokens: 1512,
      totalCodeMapOutputChars: 2048,
      totalWallTimeDeltaMs: -12.5,
    },
    runs: [
      {
        taskId: "explore-symbol-focus", profile: "withoutCodeMap", passed: true, stopCause: "done",
        limits: { maxIterations: 8, deadlineMs: 30_000 }, iterations: 4, wallTimeMs: 100,
        tokens: {
          input: 4200, output: 460, cacheRead: 800, cacheWrite: 0, total: 5460,
          codeMapBudgetedTokens: 0, codeMapOutputChars: 0, unknownCalls: 0, partialCalls: 0, estimateComplete: true,
        },
        codeMapCalls: 0, codeMapSucceededCalls: 0, codeMapTimeoutCount: 0, sawCodeMapError: false, filesMatch: true,
      },
      {
        taskId: "explore-symbol-focus", profile: "withCodeMap", passed: true, stopCause: "done",
        limits: { maxIterations: 8, deadlineMs: 30_000 }, iterations: 3, wallTimeMs: 90,
        tokens: {
          input: 2500, output: 320, cacheRead: 500, cacheWrite: 0, total: 3320,
          codeMapBudgetedTokens: 600, codeMapOutputChars: 1024, unknownCalls: 0, partialCalls: 0, estimateComplete: true,
        },
        codeMapCalls: 1, codeMapSucceededCalls: 1, codeMapTimeoutCount: 0, sawCodeMapError: false, filesMatch: true,
      },
    ],
    deltas: [
      {
        taskId: "explore-symbol-focus", limitsEqual: true, withoutPassed: true, withPassed: true,
        iterationDelta: -1, tokenDelta: -2140, codeMapBudgetedTokens: 600, codeMapOutputChars: 1024, wallTimeDeltaMs: -10,
      },
    ],
    ...over,
  };
}

/** A suite small enough to measure quickly, seeded from the shipped fixture's first task. */
function oneTaskSuite(): FoveaBenchmarkSuite {
  return { version: 1, description: "one task", tasks: [FIXTURE.tasks[0]!] };
}

describe("code-map evaluation entry point (#278 Slice 2B)", () => {
  test("[EV-1] the text report names both arms and reports iterations, tokens and wall time per task and in total", () => {
    const report = syntheticReport();
    const text = formatCodeMapEvaluation(report);

    expect(text).toContain(report.suiteDescription);
    expect(text).toContain(report.provider.name);
    // one row per run, labelled with its arm
    expect(text.match(/withoutCodeMap/g)?.length).toBe(1);
    expect(text.match(/withCodeMap/g)?.length).toBe(1);
    for (const heading of ["iterations", "tokens", "wall"]) expect(text.toLowerCase()).toContain(heading);
    // the per-run numbers are all present: 4 and 3 iterations, the two token totals, both wall times
    expect(text).toContain(String(report.runs[0]!.iterations));
    expect(text).toContain(String(report.runs[1]!.iterations));
    expect(text).toContain(String(report.runs[0]!.tokens.total));
    expect(text).toContain(String(report.runs[1]!.tokens.total));
    expect(text).toContain(String(report.runs[1]!.wallTimeMs));

    // totals and paired deltas, so a reader can quote the comparison from one place
    expect(text).toContain(`without ${report.summary.withoutPassCount}/${report.summary.taskCount}`);
    expect(text).toContain(`with ${report.summary.withPassCount}/${report.summary.taskCount}`);
    expect(text).toContain(String(report.summary.totalIterationDelta));
    expect(text).toContain(String(report.summary.totalTokenDelta));
    expect(text).toContain(String(report.summary.totalWallTimeDeltaMs));
    // the map's own budgeted output is visible: a map that costs more than it saves must not look free
    expect(text).toContain(String(report.summary.totalCodeMapBudgetedTokens));
    expect(text).toContain(String(report.summary.totalCodeMapOutputChars));
  });

  test("[EV-2] the JSON form is the structured report itself, so a run can be recorded", () => {
    const report = syntheticReport();
    const json = formatCodeMapEvaluation(report, { json: true });
    expect(JSON.parse(json)).toEqual(JSON.parse(JSON.stringify(report)));
    expect(json).toContain("fake-eval");
  });

  test("[EV-3] parses --json, --fovea and --suite, and refuses what it cannot honour", () => {
    expect(parseEvaluateCodeMapArgs([])).toEqual({ json: false });
    expect(parseEvaluateCodeMapArgs(["--json"])).toEqual({ json: true });
    expect(parseEvaluateCodeMapArgs(["--fovea", "/opt/fovea"])).toEqual({ json: false, foveaBinary: "/opt/fovea" });
    expect(parseEvaluateCodeMapArgs(["--suite", "x.json"])).toEqual({ json: false, suitePath: "x.json" });
    // A relative binary would be resolved against a PATH or a cwd the caller did not choose: refuse it.
    expect(() => parseEvaluateCodeMapArgs(["--fovea", "fovea"])).toThrow(/absolute/);
    expect(() => parseEvaluateCodeMapArgs(["--fovea"])).toThrow(/value/);
    expect(() => parseEvaluateCodeMapArgs(["--suite"])).toThrow(/value/);
    expect(() => parseEvaluateCodeMapArgs(["--bogus"])).toThrow(/unknown option/);
    expect(() => parseEvaluateCodeMapArgs(["stray"])).toThrow(/unknown option/);
    expect(USAGE).toContain("--json");
    expect(USAGE).toContain("--fovea");
  });

  test("[EV-4] refuses a live provider before any session runs, and reports an unrunnable evaluation as unrunnable", async () => {
    let harnessCalls = 0;
    const refused = await runCodeMapEvaluation({
      providerName: "claude",
      runBenchmark: async () => { harnessCalls += 1; return syntheticReport(); },
    });
    expect(refused.code).toBe(2);
    expect(refused.text).toMatch(/live provider/i);
    expect(refused.report).toBeUndefined();
    expect(harnessCalls).toBe(0);

    // A suite file that does not exist cannot be measured either, and that is not a passing report.
    const missing = await runCodeMapEvaluation({
      suitePath: join(tmpdir(), "no-such-suite.json"),
      runBenchmark: async () => { harnessCalls += 1; return syntheticReport(); },
    });
    expect(missing.code).toBe(2);
    expect(missing.text).toMatch(/could not/i);
    expect(harnessCalls).toBe(0);
  });

  test("[EV-5] a measured run returns exit 0, the report, and the same report in JSON when asked", async () => {
    const report = syntheticReport();
    const result = await runCodeMapEvaluation({ suite: oneTaskSuite(), runBenchmark: async () => report });
    expect(result.code).toBe(0);
    expect(result.report).toEqual(report);
    expect(result.text).toContain("withoutCodeMap");
    expect(result.text).toContain("withCodeMap");

    const asJson = await runCodeMapEvaluation({ suite: oneTaskSuite(), json: true, runBenchmark: async () => report });
    expect(asJson.code).toBe(0);
    expect(JSON.parse(asJson.text)).toEqual(JSON.parse(JSON.stringify(report)));
  });

  test("[EV-8] a measured run where every run failed in both arms is exit 1, never a pass", async () => {
    // A host without a sandbox, or a broken `fovea` binary, fails every run in both arms: the report is real, but a
    // caller that only checks the exit code must not see success.
    const allFailed: FoveaBenchmarkReport = {
      ...syntheticReport(),
      summary: { ...syntheticReport().summary, withoutPassCount: 0, withPassCount: 0 },
      runs: syntheticReport().runs.map((run) => ({ ...run, passed: false })),
    };
    const result = await runCodeMapEvaluation({ suite: oneTaskSuite(), runBenchmark: async () => allFailed });
    expect(result.code).toBe(1);
    expect(result.report).toEqual(allFailed);
    expect(result.text).toContain("without 0/");
    expect(result.text).toContain("with 0/");

    // The JSON form is unchanged: the exit code carries the failure, the report still records what ran.
    const asJson = await runCodeMapEvaluation({ suite: oneTaskSuite(), json: true, runBenchmark: async () => allFailed });
    expect(asJson.code).toBe(1);
    expect(JSON.parse(asJson.text)).toEqual(JSON.parse(JSON.stringify(allFailed)));

    // One passing run in either arm is enough to make the measurement itself usable.
    for (const passing of [
      { withoutPassCount: 1, withPassCount: 0 },
      { withoutPassCount: 0, withPassCount: 1 },
    ]) {
      const partial = await runCodeMapEvaluation({
        suite: oneTaskSuite(),
        runBenchmark: async () => ({ ...allFailed, summary: { ...allFailed.summary, ...passing } }),
      });
      expect(partial.code).toBe(0);
    }
  });

  test("[EV-6] a harness that throws is exit 2, never a clean report", async () => {
    const failed = await runCodeMapEvaluation({
      suite: oneTaskSuite(),
      runBenchmark: async () => { throw new Error("Live provider \"claude\" is forbidden"); },
    });
    expect(failed.code).toBe(2);
    expect(failed.report).toBeUndefined();
    expect(failed.text).toContain("could not run");
  });
});

sbx("code-map evaluation against the fixed corpus (#278 Slice 2B)", () => {
  test("[EV-7] the shipped corpus is measured end to end with a fake fovea binary", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "code-map-eval-")));
    try {
      const bin = join(dir, "fake-fovea.sh");
      writeFileSync(bin, [
        "#!/bin/sh",
        "case \"$1\" in",
        "  sketch) find -L \"$2\" -maxdepth 3 -type f | sed \"s|^$2||\" | sort ;;",
        "  focus) grep -rnR \"$3\" \"$2\" | head -n 5 ;;",
        "  impact) git -C \"$2\" status --short ;;",
        "  *) exit 2 ;;",
        "esac",
      ].join("\n"));
      chmodSync(bin, 0o755);
      const result = await runCodeMapEvaluation({ foveaBinary: bin, suite: oneTaskSuite() });
      expect(result.code).toBe(0);
      expect(result.report?.runs).toHaveLength(2);
      expect(result.report?.provider.name.startsWith("fake-")).toBe(true);
      expect(result.text).toContain("withoutCodeMap");
      expect(result.text).toContain("withCodeMap");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
