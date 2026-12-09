/**
 * harness evolution (rfcclub/anima#774): the offline runner is executable, gated, and never deploys.
 *
 * The runner is the operator-facing half: it reads a candidate directory, loads the module, evaluates it against
 * the pinned baseline and reports. These tests exercise the real entry point with a real candidate directory in
 * this repository, a disposable bundle directory, and the failure paths an operator would hit.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readEvidenceBundle } from "../../src/harness-evolution/bundle";
import { evaluateCandidate } from "../../src/harness-evolution/evaluate";
import { SUITE } from "../../src/harness-evolution/fixtures";
import { moduleDigest, parseCandidateManifest, type HarnessCandidateManifest } from "../../src/harness-evolution/manifest";
import { BASELINE_SOURCE, BASELINE_VERSION, candidateDirectories, renderReport, runHarnessEvaluation } from "../../scripts/harness-evolution";

const root = join(import.meta.dir, "..", "..");
const CANDIDATE_DIR = join(root, "harness-candidates", "pre-stop-verify");

/** The checked-in manifest exactly as committed: no re-pinning here, so a drifted digest fails the tests. */
function checkedInManifest(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(CANDIDATE_DIR, "manifest.json"), "utf8")) as Record<string, unknown>;
}

function candidateDir(over: (manifest: Record<string, unknown>) => Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "harness-candidate-"));
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(over(checkedInManifest())));
  return dir;
}

describe("offline runner", () => {
  test("the checked-in manifest pins the module that is checked in", () => {
    // A manifest whose digest drifted from its module is a trap: it would evaluate bytes the manifest never named.
    const manifest = checkedInManifest();
    const module = manifest.module as { path: string; digest: string };
    expect(module.digest).toBe(moduleDigest(readFileSync(join(root, module.path), "utf8")));
    expect(parseCandidateManifest(manifest).baseline.version).toBe(BASELINE_VERSION);
  });

  test("evaluates the checked-in candidate and reports the comparison without deploying", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-bundle-"));
    try {
      const result = await runHarnessEvaluation({ candidateDir: CANDIDATE_DIR, bundleDir: dir });
      expect(result.code).toBe(0);
      expect(result.bundle).not.toBeNull();
      expect(result.bundle!.accepted).toBe(true);
      expect(result.bundle!.autoDeploy).toBe(false as never);
      // The report names both sides, the cost and the gate.
      expect(result.message).toContain("development:");
      expect(result.message).toContain("held-out:");
      expect(result.message).toContain("search cost:");
      expect(result.message).toContain("gate: ACCEPTED");
      // The export is the bundle, readable back byte-identically, and still not a deployment.
      const read = readEvidenceBundle(join(dir, "evidence.json")) as { autoDeploy: boolean; accepted: boolean };
      expect(read.autoDeploy).toBe(false);
      expect(read.accepted).toBe(true);

      // The report is a pure rendering of the bundle: same digests, no hidden re-run.
      expect(renderReport(result.bundle!)).toBe(result.message);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a refused candidate exits 1 with the gate reasons, and writes no accepted bundle", async () => {
    // Negative test: policy bypass through the runner's own manifest, widened into room identity.
    const dir = candidateDir((manifest) => ({ ...manifest, allowedChangeScope: ["src/identity/"] }));
    try {
      const result = await runHarnessEvaluation({ candidateDir: dir });
      // The manifest is refused: its module cannot lie inside a scope that reaches room identity.
      expect(result.code).toBe(1);
      expect(result.bundle!.accepted).toBe(false);
      expect(result.bundle!.reasons).toContain("manifest");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // A manifest that is valid but whose changed paths reach outside its scope is a gate refusal, not a crash.
    const scoped = candidateDir((manifest) => manifest);
    try {
      const result = await runHarnessEvaluation({ candidateDir: scoped, changedPaths: ["src/work/store.ts"] });
      expect(result.code).toBe(1);
      expect(result.bundle!.accepted).toBe(false);
      expect(result.bundle!.reasons).toContain("scope_violation");
      expect(result.message).toContain("gate: REFUSED");
    } finally {
      rmSync(scoped, { recursive: true, force: true });
    }
  });

  test("a missing or unreadable candidate is a run failure (exit 2), never read as clean", async () => {
    const missing = await runHarnessEvaluation({ candidateDir: join(root, "harness-candidates", "does-not-exist") });
    expect(missing.code).toBe(2);
    expect(missing.bundle).toBeNull();

    const dir = mkdtempSync(join(tmpdir(), "harness-broken-"));
    try {
      writeFileSync(join(dir, "manifest.json"), "{not json");
      expect((await runHarnessEvaluation({ candidateDir: dir })).code).toBe(2);
      writeFileSync(join(dir, "manifest.json"), JSON.stringify({ schema: 1 }));
      expect((await runHarnessEvaluation({ candidateDir: dir })).code).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a manifest whose module digest does not match the module on disk is refused", () => {
    const manifest: HarnessCandidateManifest = parseCandidateManifest(checkedInManifest());
    const bundle = evaluateCandidate({
      manifest,
      moduleSource: `${readFileSync(join(root, manifest.module.path), "utf8")}\n// drifted\n`,
      changedPaths: [manifest.module.path],
      suite: SUITE,
      hooks: () => ({}),
      baselineVersion: BASELINE_VERSION,
      baselineSource: BASELINE_SOURCE,
    });
    expect(bundle.accepted).toBe(false);
    expect(bundle.reasons).toContain("module_digest");
  });

  test("the candidate directory is discoverable without loading its code", () => {
    expect(candidateDirectories(join(root, "harness-candidates"))).toEqual([CANDIDATE_DIR]);
    expect(candidateDirectories(join(root, "harness-candidates", "does-not-exist"))).toEqual([]);
  });
});
