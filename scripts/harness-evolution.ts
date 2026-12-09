#!/usr/bin/env bun
/**
 * Offline gated evaluation of a harness candidate (rfcclub/anima#774).
 *
 * Usage: bun scripts/harness-evolution.ts <candidate-dir> [--bundle <dir>] [--changed <path>]...
 *
 * A candidate directory holds `manifest.json` and one module exporting `createHooks(): HarnessHooks`. The runner
 * loads the module, evaluates it against the pinned baseline over the versioned fixture suite, prints the
 * comparison and, when asked, writes an evidence bundle. Nothing here reaches a provider, the network, a real
 * secret or production state, and there is no path that deploys anything: an accepted candidate is a person's
 * decision, not this script's.
 *
 * Exit codes: 0 accepted, 1 refused by the gate, 2 the run itself could not be performed (never read as clean).
 */

import { existsSync, readdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { writeEvidenceBundle } from "../src/harness-evolution/bundle";
import { evaluateCandidate, type EvaluationBundle, type Metrics } from "../src/harness-evolution/evaluate";
import { SUITE } from "../src/harness-evolution/fixtures";
import { moduleDigest } from "../src/harness-evolution/manifest";
import type { HarnessHooks } from "../src/harness-evolution/simulate";

const BASELINE_VERSION = "harness-baseline-1";
const BASELINE_SOURCE = "// the baseline harness: plain driver behaviour\n";

export interface RunnerOptions {
  candidateDir: string;
  bundleDir?: string;
  changedPaths?: string[];
  /** Test seam: the fixture suite to compare on. Defaults to the versioned repository suite. */
  suite?: unknown;
}

export interface RunnerResult {
  code: 0 | 1 | 2;
  bundle: EvaluationBundle | null;
  message: string;
}

const line = (label: string, side: Metrics): string =>
  `${label.padEnd(24)} runs=${side.runs} success=${side.successes} (${(side.successRate * 100).toFixed(0)}%) ` +
  `fail=${(side.failureRate * 100).toFixed(0)}% tokens=${side.tokens} tools=${side.toolCalls} ` +
  `latency=${side.latencyMs}ms repeats=${side.repeatedSideEffects}`;

/** Render the comparison a reviewer reads: metrics first, the search cost, then the gate. */
export function renderReport(bundle: EvaluationBundle): string {
  const lines = [
    `candidate: ${bundle.candidateId ?? "(unreadable)"} concern=${bundle.concern ?? "-"} module=${bundle.moduleDigest ?? "-"}`,
    `baseline:  ${bundle.baselineDigest ?? "-"} suite=${bundle.suiteVersion ?? "-"} manifest=${bundle.manifestDigest ?? "-"}`,
    `model:     ${bundle.modelProfile ? `${bundle.modelProfile.provider}/${bundle.modelProfile.model} t=${bundle.modelProfile.temperature}` : "-"}`,
  ];
  for (const [name, split] of [["development", bundle.development], ["held-out", bundle.heldOut]] as const) {
    if (!split) continue;
    lines.push("", `${name}:`, `  ${line("baseline", split.baseline)}`, `  ${line("candidate", split.candidate)}`);
  }
  const cost = bundle.heldOut?.candidate.searchCost ?? bundle.development?.candidate.searchCost;
  if (cost) lines.push("", `search cost: ${cost.fixtureRuns} fixture runs, ${cost.turns} turns, ${cost.tokens} tokens`);
  lines.push("", bundle.accepted
    ? "gate: ACCEPTED (evidence only — a person deploys, never this script)"
    : `gate: REFUSED (${bundle.reasons.join(", ")})`);
  return lines.join("\n");
}

/**
 * Load a candidate module and hand back its hook factory. The module must export `createHooks` returning a fresh
 * hook set; the driver calls it once per fixture run, so a hook that keeps per-run state starts clean every time.
 */
async function loadHooks(modulePath: string): Promise<(() => HarnessHooks) | null> {
  if (!existsSync(modulePath)) return null;
  const loaded = await import(pathToFileURL(modulePath).href);
  const factory = loaded.createHooks;
  return typeof factory === "function" ? (factory as () => HarnessHooks) : null;
}

export async function runHarnessEvaluation(options: RunnerOptions): Promise<RunnerResult> {
  const dir = resolve(options.candidateDir);
  if (!isAbsolute(options.candidateDir) && options.bundleDir !== undefined && !isAbsolute(options.bundleDir)) {
    return { code: 2, bundle: null, message: "the bundle directory must be absolute" };
  }
  const manifestPath = join(dir, "manifest.json");
  if (!existsSync(manifestPath)) return { code: 2, bundle: null, message: `no manifest.json in ${dir}` };

  let manifest: unknown;
  try {
    manifest = JSON.parse(await Bun.file(manifestPath).text());
  } catch {
    return { code: 2, bundle: null, message: `manifest.json in ${dir} is not readable JSON` };
  }

  const modulePath = (manifest as { module?: { path?: unknown } })?.module?.path;
  if (typeof modulePath !== "string" || modulePath.length === 0) {
    return { code: 2, bundle: null, message: "manifest.json names no module path" };
  }
  const absoluteModule = join(process.cwd(), modulePath);
  if (!existsSync(absoluteModule)) return { code: 2, bundle: null, message: `module ${modulePath} does not exist` };

  const hooks = await loadHooks(absoluteModule);
  if (hooks === null) return { code: 2, bundle: null, message: `${modulePath} exports no createHooks` };

  const moduleSource = await Bun.file(absoluteModule).text();
  // The changed paths are what the manifest allows unless the caller names them explicitly: the module itself.
  const changedPaths = options.changedPaths ?? [modulePath];

  const bundle = evaluateCandidate({
    manifest,
    moduleSource,
    changedPaths,
    suite: options.suite ?? SUITE,
    hooks,
    baselineVersion: BASELINE_VERSION,
    baselineSource: BASELINE_SOURCE,
  });

  if (options.bundleDir !== undefined) {
    try {
      writeEvidenceBundle(options.bundleDir, bundle);
    } catch (error) {
      return { code: 2, bundle, message: `could not write the evidence bundle: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  return { code: bundle.accepted ? 0 : 1, bundle, message: renderReport(bundle) };
}

/** Candidate directories under a root, for a caller that wants to evaluate every candidate it finds. */
export function candidateDirectories(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, "manifest.json")))
    .map((entry) => join(root, entry.name))
    .sort();
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const candidateDir = args.find((arg) => !arg.startsWith("--"));
  const bundleFlag = args.indexOf("--bundle");
  const changed = args.reduce<string[]>((paths, arg, index) => {
    if (arg === "--changed" && args[index + 1]) paths.push(args[index + 1]!);
    return paths;
  }, []);
  if (!candidateDir) {
    console.error("usage: bun scripts/harness-evolution.ts <candidate-dir> [--bundle <dir>] [--changed <path>]...");
    process.exit(2);
  }
  const result = await runHarnessEvaluation({
    candidateDir,
    ...(bundleFlag >= 0 && args[bundleFlag + 1] ? { bundleDir: args[bundleFlag + 1]! } : {}),
    ...(changed.length > 0 ? { changedPaths: changed } : {}),
  });
  console.log(result.message);
  process.exit(result.code);
}

export { BASELINE_SOURCE, BASELINE_VERSION };
