#!/usr/bin/env bun
/**
 * Offline gated evaluation of a harness candidate (rfcclub/anima#774).
 *
 * Usage: bun scripts/harness-evolution.ts <candidate-dir> [--bundle <dir>] [--base <rev>] [--head <rev>]
 *
 * A candidate directory holds `manifest.json` and one module exporting `createHooks(): HarnessHooks`.
 *
 * The order matters, because importing a module runs its initialization:
 *
 *   1. the manifest is parsed and validated (a manifest that names an arbitrary module is refused here);
 *   2. the exact artifact is bound — the module must lie in the reviewed registry and its bytes must equal the
 *      digest the manifest pins;
 *   3. the changed set is derived from the pinned revisions by git, never from the caller;
 *   4. only then is the module imported.
 *
 * Candidate code runs in this process: there is no separately enforced sandbox in this PoC, so acceptance is
 * limited to reviewed modules under `harness-candidates/` (and the in-repo candidate fixtures next to the
 * evaluator), and the digest check proves the bytes loaded are the bytes reviewed. Anything else exits 2 — the
 * boundary is unavailable, so the acceptance gate is unavailable too.
 *
 * Exit codes: 0 accepted, 1 refused by the gate, 2 the run itself could not be performed (never read as clean).
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { writeEvidenceBundle } from "../src/harness-evolution/bundle";
import { evaluateCandidate, type EvaluationBundle, type Metrics } from "../src/harness-evolution/evaluate";
import { SUITE } from "../src/harness-evolution/fixtures";
import {
  EVALUATOR_PATHS,
  insideTrustedRegistry,
  moduleDigest,
  parseCandidateManifest,
  TRUSTED_REGISTRY,
  type HarnessCandidateManifest,
} from "../src/harness-evolution/manifest";
import type { HarnessHooks } from "../src/harness-evolution/simulate";
import { baselineArtifactSource, BASELINE_VERSION } from "../src/harness-evolution/baseline";

/** The repository this evaluator lives in: its own artifacts are what an evaluation is measured with. */
const EVALUATOR_ROOT = join(import.meta.dir, "..");

/** Revisions to diff against. `HEAD^` is the default: the candidate's change is what its own commit introduced. */
const DEFAULT_BASE = "HEAD^";
const DEFAULT_HEAD = "HEAD";

export interface RunnerOptions {
  candidateDir: string;
  bundleDir?: string;
  /** Pinned base revision: the trusted revision the candidate's change is measured against. */
  base?: string;
  /** Pinned head revision. */
  head?: string;
  /** Root of the git work tree the candidate's diff is derived from. Defaults to the process cwd. */
  repoRoot?: string;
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
    `baseline:  ${bundle.baselineDigest ?? "-"} suite=${bundle.suiteVersion ?? "-"} suiteDigest=${bundle.suiteDigest ?? "-"}`,
    `evaluator: ${bundle.evaluatorDigest ?? "-"} manifest=${bundle.manifestDigest ?? "-"}`,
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
 * Load a candidate module and hand back its hook factory. Only ever called after the manifest, the module digest,
 * the registry and the changed set have been validated: importing a module runs its initialization.
 *
 * That initialization is candidate code, so a module that throws at import time is a run that could not be
 * performed (exit 2) rather than an exception out of the evaluator — and it is never a gate refusal, because the
 * gate's answer is about the candidate's behaviour, not about a module that never loaded.
 */
async function loadHooks(modulePath: string): Promise<{ hooks: (() => HarnessHooks) | null; error?: string }> {
  let loaded: Record<string, unknown>;
  try {
    loaded = (await import(pathToFileURL(modulePath).href)) as Record<string, unknown>;
  } catch (error) {
    return { hooks: null, error: error instanceof Error ? error.message : String(error) };
  }
  const factory = loaded.createHooks;
  return { hooks: typeof factory === "function" ? (factory as () => HarnessHooks) : null };
}

/**
 * The files the candidate actually changed, derived independently from the pinned revisions. Returns an error when
 * the query cannot be answered — a gate that cannot see the diff must not pretend it saw an empty one.
 */
/**
 * A revision must look like a revision. `--output=<file>` or `--upload-pack=<cmd>` handed to `git diff`/`merge-base`
 * is not a ref, it is an argument git parses — so a caller-supplied revision never reaches git unchecked.
 */
const REVISION = /^[A-Za-z0-9][A-Za-z0-9._/~^@{}-]*$/;

export function changedPathsFromGit(options: {
  repoRoot: string;
  base: string;
  head: string;
}): { paths: string[] } | { error: string } {
  for (const [name, revision] of [["base", options.base], ["head", options.head]] as const) {
    if (!REVISION.test(revision)) return { error: `${name} ${JSON.stringify(revision)} is not a revision` };
  }
  const run = (args: string[]) =>
    Bun.spawnSync({ cmd: ["git", "-C", options.repoRoot, ...args], stdout: "pipe", stderr: "pipe" });
  // `--end-of-options` is belt and braces: even a revision that slipped past the pattern stays an operand.
  const mergeBase = run(["merge-base", "--end-of-options", options.base, options.head]);
  if (mergeBase.exitCode !== 0) {
    return { error: `cannot resolve a common base for ${options.base} and ${options.head}` };
  }
  const base = mergeBase.stdout.toString().trim();
  if (base.length === 0) return { error: `no common base for ${options.base} and ${options.head}` };
  const diff = run(["diff", "--name-only", "--no-renames", "--end-of-options", base, options.head]);
  if (diff.exitCode !== 0) return { error: `cannot diff ${base}..${options.head}: ${diff.stderr.toString().trim()}` };
  const paths = diff.stdout
    .toString()
    .split("\n")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return { paths };
}

/** The evaluator's own artifacts, digested before any candidate code runs. */
export function evaluatorArtifactDigest(root: string = EVALUATOR_ROOT): string {
  const parts: string[] = [];
  for (const path of EVALUATOR_PATHS) {
    const file = join(root, path);
    if (!existsSync(file)) throw new Error(`evaluator artifact missing: ${path}`);
    parts.push(`${path}\n${moduleDigest(readFileSync(file, "utf8"))}`);
  }
  return moduleDigest(parts.join("\n"));
}

export async function runHarnessEvaluation(options: RunnerOptions): Promise<RunnerResult> {
  const dir = resolve(options.candidateDir);
  const repoRoot = resolve(options.repoRoot ?? process.cwd());
  if (!isAbsolute(options.candidateDir) && options.bundleDir !== undefined && !isAbsolute(options.bundleDir)) {
    return { code: 2, bundle: null, message: "the bundle directory must be absolute" };
  }
  const manifestPath = join(dir, "manifest.json");
  if (!existsSync(manifestPath)) return { code: 2, bundle: null, message: `no manifest.json in ${dir}` };

  // 1. The manifest is parsed and validated before anything is loaded: it never reaches import unvalidated.
  let raw: unknown;
  try {
    raw = JSON.parse(await Bun.file(manifestPath).text());
  } catch {
    return { code: 2, bundle: null, message: `manifest.json in ${dir} is not readable JSON` };
  }
  let manifest: HarnessCandidateManifest;
  try {
    manifest = parseCandidateManifest(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { code: 1, bundle: null, message: `gate: REFUSED (manifest) — ${message}` };
  }

  // 2. The exact artifact is bound before it is loaded: registry, existence, and byte-for-byte digest.
  //
  // The repository root is the caller's, so it may not exist or be inaccessible. Binding it first makes that a run
  // that could not be performed (exit 2) rather than an exception thrown out of the evaluator — and it is what the
  // symlink resolution below is measured against, so it must be resolved before any module path is trusted.
  let realRoot: string;
  try {
    realRoot = realpathSync(repoRoot);
  } catch (error) {
    return {
      code: 2,
      bundle: null,
      message: `inconclusive: the repository root ${repoRoot} is not readable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const absoluteModule = join(repoRoot, manifest.module.path);
  const moduleDir = manifest.module.path.split("/").slice(0, -1).join("/");
  if (!insideTrustedRegistry(`${moduleDir}/`)) {
    return {
      code: 2,
      bundle: null,
      message: `gate: REFUSED (trusted_registry) — ${manifest.module.path} is not a reviewed candidate artifact; ` +
        `candidate code runs in this process, so acceptance is limited to ${TRUSTED_REGISTRY.join(", ")}`,
    };
  }
  if (!existsSync(absoluteModule)) return { code: 2, bundle: null, message: `module ${manifest.module.path} does not exist` };
  // Resolve symlinks before the digest read and the import: both follow them, so a link inside the registry that
  // points outside it would load unreviewed code into this process and bypass the reviewed boundary.
  let realModule: string;
  try {
    realModule = realpathSync(absoluteModule);
  } catch (error) {
    return { code: 2, bundle: null, message: `module ${manifest.module.path} is not readable: ${error instanceof Error ? error.message : String(error)}` };
  }
  const resolved = relative(realRoot, realModule);
  const resolvedDir = resolved.split("/").slice(0, -1).join("/");
  if (resolved.startsWith("..") || isAbsolute(resolved) || !insideTrustedRegistry(`${resolvedDir}/`)) {
    return {
      code: 2,
      bundle: null,
      message: `gate: REFUSED (symlink) — ${manifest.module.path} resolves to ${resolved}, outside ${TRUSTED_REGISTRY.join(", ")}; ` +
        `candidate code runs in this process, so a symlink out of the reviewed registry is refused`,
    };
  }
  const moduleSource = await Bun.file(realModule).text();
  if (moduleDigest(moduleSource) !== manifest.module.digest) {
    return { code: 1, bundle: null, message: `gate: REFUSED (module_digest) — ${manifest.module.path} is not the bytes the manifest pins` };
  }

  // 3. The changed set comes from git, not from the caller: the evaluator attests the diff it did not receive.
  const base = options.base ?? DEFAULT_BASE;
  const head = options.head ?? DEFAULT_HEAD;
  const derived = changedPathsFromGit({ repoRoot, base, head });
  if ("error" in derived || derived.paths.length === 0) {
    return {
      code: 2,
      bundle: null,
      message: `inconclusive: cannot verify the candidate's diff against ${base}..${head}` +
        `${"error" in derived ? ` (${derived.error})` : " (empty diff)"}`,
    };
  }

  // 4. The evaluator's own artifacts are digested *before* any candidate code runs: a module that rewrote its
  // judge during import would otherwise be measured by the digest it had already changed.
  let evaluatorDigest: string;
  try {
    evaluatorDigest = evaluatorArtifactDigest(EVALUATOR_ROOT);
  } catch (error) {
    return { code: 2, bundle: null, message: `inconclusive: ${error instanceof Error ? error.message : String(error)}` };
  }

  // 5. Only now may the candidate's code run.
  const loaded = await loadHooks(realModule);
  if (loaded.error !== undefined) {
    return {
      code: 2,
      bundle: null,
      message: `inconclusive: importing ${manifest.module.path} failed: ${loaded.error}`,
    };
  }
  const hooks = loaded.hooks;
  if (hooks === null) return { code: 2, bundle: null, message: `${manifest.module.path} exports no createHooks` };

  const bundle = evaluateCandidate({
    manifest: raw,
    moduleSource,
    changedPaths: derived.paths,
    suite: options.suite ?? SUITE,
    hooks,
    baselineVersion: BASELINE_VERSION,
    baselineSource: baselineArtifactSource(EVALUATOR_ROOT),
    evaluatorDigest,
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
  const flag = (name: string): string | undefined => {
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
  };
  if (!candidateDir) {
    console.error("usage: bun scripts/harness-evolution.ts <candidate-dir> [--bundle <dir>] [--base <rev>] [--head <rev>]");
    process.exit(2);
  }
  const result = await runHarnessEvaluation({
    candidateDir,
    ...(flag("--bundle") ? { bundleDir: flag("--bundle")! } : {}),
    ...(flag("--base") ? { base: flag("--base")! } : {}),
    ...(flag("--head") ? { head: flag("--head")! } : {}),
  });
  console.log(result.message);
  process.exit(result.code);
}

export { EVALUATOR_ROOT, BASELINE_VERSION };
