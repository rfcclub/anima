#!/usr/bin/env bun
/**
 * Fixed-corpus evaluation of the code map (rfcclub/anima#278, Slice 2B).
 *
 * The paired benchmark harness (`src/work/fovea-benchmark.ts`) runs a fixed task set twice — without and with
 * `code_map` — under identical iteration and wall-time limits. This script is the runnable entry point that
 * reports that comparison as the issue's third success criterion asks: iterations, tokens and wall time with and
 * without the map, per task and in total.
 *
 * Fake providers and fake `fovea` binaries only: there is no live model call, no network host and no third-party
 * download. The numbers prove the plumbing, never a model's behaviour; a live run needs its own approval.
 *
 * Usage: bun scripts/evaluate-code-map.ts [--json] [--fovea <absolute path>] [--suite <file>]
 *
 * Exit codes: 0 the corpus was measured and at least one run passed, 1 the corpus was measured but no run passed in
 * either arm — a broken `fovea` binary or an unavailable sandbox makes every run fail, so a caller that only checks
 * the exit code cannot read that as a pass — and 2 the evaluation itself could not be performed: a live provider, an
 * unreadable suite or a refused binary.
 */

import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  assertFakeBenchmarkProvider,
  formatFoveaBenchmarkReport,
  runFoveaBenchmark,
  type FoveaBenchmarkReport,
  type FoveaBenchmarkSuite,
} from "../src/work/fovea-benchmark";

export const USAGE = [
  "usage: bun scripts/evaluate-code-map.ts [--json] [--fovea <absolute path>] [--suite <file>]",
  "",
  "  --json            print the structured report instead of the text table",
  "  --fovea <path>    absolute path to a pre-installed fovea executable (default: a disposable fake)",
  "  --suite <file>    the fixed task set to measure (default: __tests__/work/fixtures/fovea-benchmark.json)",
].join("\n");

/** The provider the evaluation fakes when none is named; a live name is refused, never substituted. */
export const DEFAULT_FAKE_EVAL_PROVIDER = "fake-code-map-eval";

/** The fixed task set the issue names; a run without `--suite` measures this corpus. */
export const DEFAULT_SUITE_PATH = join(import.meta.dir, "..", "__tests__", "work", "fixtures", "fovea-benchmark.json");

export interface EvaluateCodeMapArgs {
  json: boolean;
  foveaBinary?: string;
  suitePath?: string;
}

export interface RunCodeMapEvaluationOptions {
  /** Provider name to fake; only a `fake-*` name is accepted, so a live provider is refused before a session runs. */
  providerName?: string;
  model?: string;
  foveaBinary?: string;
  suitePath?: string;
  /** A suite already in memory (tests, or a caller that loaded its own corpus). */
  suite?: FoveaBenchmarkSuite;
  /** Clock override for deterministic wall-time fields. */
  now?: () => number;
  /** Return the structured report instead of the text table. */
  json?: boolean;
  perToolCallMs?: number;
  parentEnv?: Record<string, string | undefined>;
  /** Test seam: the paired harness. Defaults to the real `runFoveaBenchmark`. */
  runBenchmark?: (input: { suite: FoveaBenchmarkSuite; providerName?: string; foveaBinary?: string }) => Promise<FoveaBenchmarkReport>;
}

export interface CodeMapEvaluationResult {
  /**
   * 0 when the corpus was measured and at least one run passed, 1 when it was measured but every run failed in both
   * arms, 2 when the evaluation could not be performed at all.
   */
  code: 0 | 1 | 2;
  text: string;
  report?: FoveaBenchmarkReport;
}

/**
 * Parses the command line. A fovea binary is an absolute path or nothing: resolving a bare name would search a PATH
 * and a working directory the caller did not choose, so it is refused rather than guessed.
 */
export function parseEvaluateCodeMapArgs(argv: string[]): EvaluateCodeMapArgs {
  const args: EvaluateCodeMapArgs = { json: false };
  const value = (at: number, flag: string): string => {
    const next = argv[at + 1];
    if (next === undefined || next.startsWith("--")) throw new Error(`${flag} needs a value`);
    return next;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") args.json = true;
    else if (arg === "--fovea") {
      const binary = value(i, "--fovea");
      if (!isAbsolute(binary)) throw new Error("--fovea must be an absolute path to a fovea executable");
      args.foveaBinary = binary;
      i++;
    } else if (arg === "--suite") {
      args.suitePath = value(i, "--suite");
      i++;
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return args;
}

function loadSuite(path: string): FoveaBenchmarkSuite {
  const parsed = JSON.parse(readFileSync(path, "utf-8")) as FoveaBenchmarkSuite;
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.tasks) || parsed.tasks.length === 0) {
    throw new Error("the suite has no tasks");
  }
  return parsed;
}

/**
 * Runs the corpus and reports the comparison. Never throws: a refused provider, an unreadable suite or a failing
 * harness becomes exit code 2 with a reason, so an unrunnable evaluation cannot be mistaken for a clean result.
 */
export async function runCodeMapEvaluation(options: RunCodeMapEvaluationOptions = {}): Promise<CodeMapEvaluationResult> {
  // Refuse a live provider first: no suite read, no fovea check, no session, for a name the harness would reject.
  const providerName = options.providerName ?? DEFAULT_FAKE_EVAL_PROVIDER;
  try {
    assertFakeBenchmarkProvider(providerName);
  } catch (error) {
    return { code: 2, text: `code-map evaluation refused: ${error instanceof Error ? error.message : String(error)}` };
  }
  let suite = options.suite;
  if (!suite) {
    try {
      suite = loadSuite(options.suitePath ?? DEFAULT_SUITE_PATH);
    } catch (error) {
      return { code: 2, text: `code-map evaluation could not read its suite: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  try {
    const report = options.runBenchmark
      ? await options.runBenchmark({ suite, providerName, ...(options.foveaBinary ? { foveaBinary: options.foveaBinary } : {}) })
      : await runFoveaBenchmark({
        suite,
        providerName,
        ...(options.model ? { model: options.model } : {}),
        ...(options.foveaBinary ? { foveaBinary: options.foveaBinary } : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(options.perToolCallMs !== undefined ? { perToolCallMs: options.perToolCallMs } : {}),
        ...(options.parentEnv ? { parentEnv: options.parentEnv } : {}),
      });
    // A measured run where every run failed in both arms is not a result a caller can act on: an unavailable sandbox
    // or a broken `fovea` binary makes both arms fail everywhere, so the exit code must not read as success.
    const measured = report.summary.withoutPassCount + report.summary.withPassCount > 0 ? 0 : 1;
    return { code: measured, text: formatCodeMapEvaluation(report, { ...(options.json ? { json: true } : {}) }), report };
  } catch (error) {
    return { code: 2, text: `code-map evaluation could not run: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * The human-readable comparison: one line per task and arm, then the totals and paired deltas. The JSON form is the
 * report itself, so a caller can record a run without a second serializer.
 */
export function formatCodeMapEvaluation(report: FoveaBenchmarkReport, options: { json?: boolean } = {}): string {
  if (options.json) return formatFoveaBenchmarkReport(report);
  const lines = [
    `code-map evaluation: ${report.suiteDescription}`,
    `provider: ${report.provider.name}/${report.provider.model}, ${report.summary.taskCount} task(s), fake providers only`,
    "",
    "task                          arm              pass  iterations  tokens  wall-ms",
  ];
  for (const run of report.runs) {
    lines.push([
      run.taskId.padEnd(29),
      run.profile.padEnd(16),
      (run.passed ? "yes" : "no").padEnd(5),
      String(run.iterations).padEnd(11),
      String(run.tokens.total).padEnd(7),
      String(run.wallTimeMs),
    ].join(" "));
  }
  lines.push(
    "",
    `total: without ${report.summary.withoutPassCount}/${report.summary.taskCount} passed, `
      + `with ${report.summary.withPassCount}/${report.summary.taskCount} passed`,
    `paired delta (with - without): iterations ${report.summary.totalIterationDelta}, `
      + `tokens ${report.summary.totalTokenDelta}, wall ${report.summary.totalWallTimeDeltaMs} ms`,
    `code_map output: ${report.summary.totalCodeMapBudgetedTokens} budgeted token(s) over `
      + `${report.summary.totalCodeMapOutputChars} char(s)`,
  );
  return lines.join("\n") + "\n";
}

if (import.meta.main) {
  let args: EvaluateCodeMapArgs;
  try {
    args = parseEvaluateCodeMapArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    process.exit(2);
  }
  const result = await runCodeMapEvaluation({
    ...(args.json ? { json: true } : {}),
    ...(args.foveaBinary ? { foveaBinary: args.foveaBinary } : {}),
    ...(args.suitePath ? { suitePath: args.suitePath } : {}),
  });
  if (result.code === 2) {
    console.error(result.text);
    process.exit(2);
  }
  // A measured-but-every-run-failed report still prints its numbers; only the exit code marks it as a failure.
  // `exitCode` rather than `process.exit(1)` so the report is fully flushed to a pipe before the process ends.
  if (result.code === 1) process.exitCode = 1;
  process.stdout.write(result.text);
}
