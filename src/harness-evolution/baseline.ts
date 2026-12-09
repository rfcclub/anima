/**
 * The trusted baseline artifact (rfcclub/anima#774).
 *
 * A candidate is accepted against a baseline that is more than a label: the replay driver that decides when a run
 * ends and the exact fixture bytes both sides are driven by. This module names that artifact and digests it, so a
 * manifest pins the logic it was compared against and not a comment string.
 *
 * Nothing here executes anything: it reads two files that are part of the evaluator, never the candidate.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, moduleDigest } from "./manifest";
import { SUITE } from "./fixtures";

/** The baseline harness version. `baseline.digest` still has to match the artifact below. */
export const BASELINE_VERSION = "harness-baseline-1";

/** The replay driver's source: the file that owns when a run ends and how the budget is spent. */
export function driverSource(repoRoot: string): string {
  return readFileSync(join(repoRoot, "src", "harness-evolution", "simulate.ts"), "utf8");
}

/**
 * The canonical baseline artifact: the driver source followed by the suite's canonical bytes. Two evaluations whose
 * artifact digests differ were not run against the same baseline, whatever their version strings say.
 */
export function baselineArtifactSource(repoRoot: string): string {
  return `${driverSource(repoRoot)}\n--- suite ---\n${canonicalJson(SUITE)}\n`;
}

/** The digest a manifest's `baseline.digest` must equal. */
export function baselineArtifactDigest(repoRoot: string): string {
  return moduleDigest(baselineArtifactSource(repoRoot));
}
