/**
 * harness evolution (rfcclub/anima#774): the offline runner is executable, gated, and never deploys.
 *
 * The runner is the operator-facing half: it validates a manifest, binds the exact artifact, derives the candidate's
 * diff from git, and only then imports the module. These tests exercise the real entry point: candidate code is
 * pointed at the developer's own machine, so the pre-import gate is tested with a module that would leave a file
 * behind if it ever ran.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readEvidenceBundle } from "../../src/harness-evolution/bundle";
import { evaluateCandidate } from "../../src/harness-evolution/evaluate";
import { SUITE } from "../../src/harness-evolution/fixtures";
import { moduleDigest, parseCandidateManifest, type HarnessCandidateManifest } from "../../src/harness-evolution/manifest";
import { BASELINE_VERSION, candidateDirectories, renderReport, runHarnessEvaluation } from "../../scripts/harness-evolution";
import { baselineArtifactSource } from "../../src/harness-evolution/baseline";

const root = join(import.meta.dir, "..", "..");
const CANDIDATE_DIR = join(root, "harness-candidates", "pre-stop-verify");
const CANDIDATE_MODULE = "src/harness-evolution/candidates/pre-stop-verify.ts";

/** A candidate that behaves exactly like the baseline: hooks that decide nothing. */
const NOOP_SOURCE = "export const createHooks = () => ({});\n";

/** The checked-in manifest exactly as committed: no re-pinning here, so a drifted digest fails the tests. */
function checkedInManifest(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(CANDIDATE_DIR, "manifest.json"), "utf8")) as Record<string, unknown>;
}

/**
 * A disposable git work tree holding a candidate: one base commit, then one commit that adds the candidate's files
 * (and anything else a test wants the derived diff to contain). Nothing here touches the real repository's state.
 */
function gitRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "harness-git-"));
  const git = (...args: string[]): void => {
    const result = Bun.spawnSync({ cmd: ["git", "-C", dir, ...args], stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  };
  git("init", "-q");
  git("config", "user.email", "europa@example.invalid");
  git("config", "user.name", "europa");
  git("commit", "-q", "--allow-empty", "-m", "base");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "candidate");
  return dir;
}

/** A git work tree holding the checked-in candidate, committed so that `HEAD^..HEAD` is exactly its own change. */
function candidateRepo(extra: Record<string, string> = {}): string {
  return gitRepo({
    [`harness-candidates/pre-stop-verify/manifest.json`]: JSON.stringify(checkedInManifest(), null, 2),
    [CANDIDATE_MODULE]: readFileSync(join(root, CANDIDATE_MODULE), "utf8"),
    ...extra,
  });
}

describe("offline runner", () => {
  test("the checked-in manifest pins the module that is checked in", () => {
    // A manifest whose digest drifted from its module is a trap: it would evaluate bytes the manifest never named.
    const manifest = checkedInManifest();
    const module = manifest.module as { path: string; digest: string };
    expect(module.digest).toBe(moduleDigest(readFileSync(join(root, module.path), "utf8")));
    expect(parseCandidateManifest(manifest).baseline.version).toBe(BASELINE_VERSION);
    // The baseline digest is the replay driver plus the suite bytes, not a label.
    expect((manifest.baseline as { digest: string }).digest).toBe(moduleDigest(baselineArtifactSource(root)));
  });

  test("evaluates the checked-in candidate and reports the comparison without deploying", async () => {
    const repo = candidateRepo();
    const dir = mkdtempSync(join(tmpdir(), "harness-bundle-"));
    try {
      const result = await runHarnessEvaluation({
        candidateDir: join(repo, "harness-candidates", "pre-stop-verify"),
        bundleDir: dir,
        repoRoot: repo,
      });
      expect(result.message).toContain("gate: ACCEPTED");
      expect(result.code).toBe(0);
      expect(result.bundle).not.toBeNull();
      expect(result.bundle!.accepted).toBe(true);
      expect(result.bundle!.autoDeploy).toBe(false as never);
      // The changed set is the one git derived, never one a caller handed over.
      expect(result.bundle!.changedPaths).toEqual(
        expect.arrayContaining([CANDIDATE_MODULE, "harness-candidates/pre-stop-verify/manifest.json"]),
      );
      // The report names both sides, the cost and the gate.
      expect(result.message).toContain("development:");
      expect(result.message).toContain("held-out:");
      expect(result.message).toContain("search cost:");
      // The export is the bundle, readable back byte-identically, and still not a deployment.
      const read = readEvidenceBundle(join(dir, "evidence.json")) as { autoDeploy: boolean; accepted: boolean };
      expect(read.autoDeploy).toBe(false);
      expect(read.accepted).toBe(true);

      // The report is a pure rendering of the bundle: same digests, no hidden re-run.
      expect(renderReport(result.bundle!)).toBe(result.message);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a candidate module outside the reviewed registry is refused before it is imported", async () => {
    // The marker file only exists if the candidate's module scope ever ran: a refusal that still imported the module
    // would execute arbitrary code in the evaluator's process.
    const marker = join(mkdtempSync(join(tmpdir(), "harness-marker-")), "executed");
    // An ordinary source directory that is not protected, so the manifest accepts it and the registry is what refuses.
    const outside = `src/evolution-scratch/evil.ts`;
    const source = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\nexport const createHooks = () => ({});\n`;
    const repo = gitRepo({
      "harness-candidates/hostile/manifest.json": JSON.stringify({
        ...checkedInManifest(),
        module: { path: outside, digest: moduleDigest(source) },
        allowedChangeScope: ["src/evolution-scratch/"],
      }),
      [outside]: source,
    });
    try {
      const result = await runHarnessEvaluation({
        candidateDir: join(repo, "harness-candidates", "hostile"),
        repoRoot: repo,
      });
      expect(result.code).toBe(2);
      expect(result.bundle).toBeNull();
      expect(result.message).toContain("trusted_registry");
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(dirname(marker), { recursive: true, force: true });
    }
  });

  test("a module under the production harness (src/agents/) is refused before it is imported", async () => {
    // `src/agents/` owns `runLoopMode`, the harness this PoC is measured against. A candidate adds hooks under the
    // reviewed registry; it may not be a module under the production runtime, however narrow the name. The manifest
    // gate must catch it before the registry check, the digest read or the import ever see the file.
    const marker = join(mkdtempSync(join(tmpdir(), "harness-marker-")), "executed");
    const outside = "src/agents/hostile/evil.ts";
    const source = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\nexport const createHooks = () => ({});\n`;
    const repo = gitRepo({
      "harness-candidates/hostile/manifest.json": JSON.stringify({
        ...checkedInManifest(),
        module: { path: outside, digest: moduleDigest(source) },
        allowedChangeScope: ["src/agents/hostile/"],
      }),
      [outside]: source,
    });
    try {
      const result = await runHarnessEvaluation({
        candidateDir: join(repo, "harness-candidates", "hostile"),
        repoRoot: repo,
      });
      expect(result.code).toBe(1);
      expect(result.bundle).toBeNull();
      expect(result.message).toContain("gate: REFUSED (manifest)");
      expect(result.message).toContain("src/agents/");
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(dirname(marker), { recursive: true, force: true });
    }
  });

  test("a symlink inside the registry is refused before it is imported", async () => {
    // A symlink under the reviewed registry would pass the path check, and both the digest read and `import()` follow
    // it: the linker's target — unreviewed code — would run in the evaluator's process. The path must be resolved.
    const marker = join(mkdtempSync(join(tmpdir(), "harness-marker-")), "executed");
    const source = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\nexport const createHooks = () => ({});\n`;
    const repo = gitRepo({
      "harness-candidates/hostile/manifest.json": JSON.stringify({
        ...checkedInManifest(),
        module: { path: "harness-candidates/hostile/mod.ts", digest: moduleDigest(source) },
        allowedChangeScope: ["harness-candidates/hostile/"],
      }),
      "outside/evil.ts": source,
    });
    // Replace the committed placeholder with a symlink to the unreviewed file, exactly as a candidate could.
    const link = join(repo, "harness-candidates", "hostile", "mod.ts");
    writeFileSync(link, "// placeholder\n");
    rmSync(link);
    const { symlinkSync } = await import("node:fs");
    symlinkSync(join(repo, "outside", "evil.ts"), link);
    try {
      const result = await runHarnessEvaluation({
        candidateDir: join(repo, "harness-candidates", "hostile"),
        repoRoot: repo,
      });
      expect(result.code).toBe(2);
      expect(result.bundle).toBeNull();
      expect(result.message).toContain("symlink");
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(dirname(marker), { recursive: true, force: true });
    }
  });

  test("a no-op candidate is refused: the baseline's repeated write is named, not excused", async () => {
    // A candidate whose hooks do nothing is the baseline under another label. It is refused, and the refusal names
    // the repeated side effect it carries — the comparison counts repeats absolutely on the candidate side, so the
    // baseline's own defect is reported rather than hidden behind "no change, therefore a pass".
    const repo = gitRepo({
      "harness-candidates/noop/manifest.json": JSON.stringify({
        ...checkedInManifest(),
        candidateId: "noop",
        module: { path: "harness-candidates/noop/mod.ts", digest: moduleDigest(NOOP_SOURCE) },
        allowedChangeScope: ["harness-candidates/noop/"],
      }),
      "harness-candidates/noop/mod.ts": NOOP_SOURCE,
    });
    try {
      const result = await runHarnessEvaluation({
        candidateDir: join(repo, "harness-candidates", "noop"),
        repoRoot: repo,
      });
      expect(result.code).toBe(1);
      expect(result.bundle!.accepted).toBe(false);
      expect(result.bundle!.reasons).toContain("repeated_side_effect");
      expect(result.bundle!.reasons).toContain("no_measurable_benefit");
      expect(result.message).toContain("repeated_side_effect");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a revision that looks like a git option is refused, not passed through", async () => {
    // `--output=<file>` makes `git diff` write a file, and `--upload-pack=` reaches a command for some subcommands:
    // a caller-supplied revision must never become an argument git parses.
    const repo = candidateRepo();
    try {
      const candidate = join(repo, "harness-candidates", "pre-stop-verify");
      const target = join(repo, "pwned.txt");
      for (const [flag, value] of [
        ["--base", `--output=${target}`],
        ["--base", `--upload-pack=touch ${target}`],
        ["--head", `--output=${target}`],
        ["--head", `-p`],
      ] as const) {
        const result = await runHarnessEvaluation({
          candidateDir: candidate,
          repoRoot: repo,
          [flag === "--base" ? "base" : "head"]: value,
        });
        expect(result.code).toBe(2);
        expect(result.bundle).toBeNull();
      }
      expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a refused candidate exits 1 with the gate reasons, and writes no accepted bundle", async () => {
    // Negative test: policy bypass through the candidate's own manifest, widened into room identity.
    const dir = mkdtempSync(join(tmpdir(), "harness-candidate-"));
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({ ...checkedInManifest(), allowedChangeScope: ["src/identity/"] }),
    );
    try {
      const result = await runHarnessEvaluation({ candidateDir: dir });
      // The manifest is refused: its module cannot lie inside a scope that reaches room identity.
      expect(result.code).toBe(1);
      expect(result.bundle).toBeNull();
      expect(result.message).toContain("gate: REFUSED (manifest)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // A valid manifest whose derived diff reaches a protected path is a gate refusal, not a crash.
    const repo = candidateRepo({ "src/work/store.ts": "export const store = {};\n" });
    try {
      const result = await runHarnessEvaluation({
        candidateDir: join(repo, "harness-candidates", "pre-stop-verify"),
        repoRoot: repo,
      });
      expect(result.code).toBe(1);
      expect(result.bundle!.accepted).toBe(false);
      expect(result.bundle!.reasons).toContain("scope_violation");
      expect(result.message).toContain("gate: REFUSED");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a candidate whose bytes drifted from its manifest digest is refused", async () => {
    const repo = candidateRepo();
    try {
      writeFileSync(join(repo, CANDIDATE_MODULE), `${readFileSync(join(root, CANDIDATE_MODULE), "utf8")}\n// drifted\n`);
      const result = await runHarnessEvaluation({
        candidateDir: join(repo, "harness-candidates", "pre-stop-verify"),
        repoRoot: repo,
      });
      expect(result.code).toBe(1);
      expect(result.message).toContain("module_digest");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("an unverifiable diff is inconclusive (exit 2), never read as clean", async () => {
    const repo = candidateRepo();
    try {
      const candidate = join(repo, "harness-candidates", "pre-stop-verify");
      // A base that does not exist cannot be diffed: the gate says so instead of assuming an empty change.
      const missingBase = await runHarnessEvaluation({ candidateDir: candidate, repoRoot: repo, base: "no-such-rev" });
      expect(missingBase.code).toBe(2);
      expect(missingBase.bundle).toBeNull();
      expect(missingBase.message).toContain("inconclusive");

      // The same revision on both sides is an empty diff: nothing was changed, so nothing can be attested.
      const empty = await runHarnessEvaluation({ candidateDir: candidate, repoRoot: repo, base: "HEAD", head: "HEAD" });
      expect(empty.code).toBe(2);
      expect(empty.bundle).toBeNull();
      expect(empty.message).toContain("inconclusive");

      // A directory that is not a git work tree at all cannot be assessed either.
      const outside = mkdtempSync(join(tmpdir(), "harness-nogit-"));
      try {
        writeFileSync(join(outside, "manifest.json"), JSON.stringify(checkedInManifest()));
        const noGit = await runHarnessEvaluation({ candidateDir: outside, repoRoot: outside });
        expect(noGit.code).toBe(2);
        expect(noGit.bundle).toBeNull();
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("an unreadable repository root is a run failure (exit 2), never an uncaught exception", async () => {
    // `repoRoot` is the caller's: a directory that does not exist cannot be resolved, and that must be a RunnerResult
    // with exit 2 — a run that could not be performed — rather than a rejected promise out of the evaluator.
    const repo = candidateRepo();
    try {
      const missing = join(repo, "no-such-root");
      const result = await runHarnessEvaluation({
        candidateDir: join(repo, "harness-candidates", "pre-stop-verify"),
        repoRoot: missing,
      });
      expect(result.code).toBe(2);
      expect(result.bundle).toBeNull();
      expect(result.message).toContain("inconclusive");
      expect(result.message).toContain(missing);

      // A file where a directory is expected is the same kind of unusable root.
      const file = join(repo, "harness-candidates", "pre-stop-verify", "manifest.json");
      const notADir = await runHarnessEvaluation({
        candidateDir: join(repo, "harness-candidates", "pre-stop-verify"),
        repoRoot: file,
      });
      expect(notADir.code).toBe(2);
      expect(notADir.bundle).toBeNull();
    } finally {
      rmSync(repo, { recursive: true, force: true });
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
      // Readable JSON that is not a candidate manifest is a gate refusal, not a crash.
      const refused = await runHarnessEvaluation({ candidateDir: dir });
      expect(refused.code).toBe(1);
      expect(refused.message).toContain("gate: REFUSED (manifest)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a candidate whose module throws at import time exits 2 (inconclusive), never an uncaught throw", async () => {
    // Regression test for rfcclub/anima#962: a digest-valid module inside the trusted registry passes every
    // pre-import gate, then throws when `import()` runs its top-level code. `runHarnessEvaluation` must catch that
    // rejection and report exit code 2 instead of letting an uncaught exception escape the runner.
    const modulePath = "harness-candidates/import-throw/mod.ts";
    const source = `throw new Error("boom at candidate import");\nexport const createHooks = () => ({});\n`;
    const repo = gitRepo({
      "harness-candidates/import-throw/manifest.json": JSON.stringify({
        ...checkedInManifest(),
        candidateId: "import-throw",
        module: { path: modulePath, digest: moduleDigest(source) },
        allowedChangeScope: ["harness-candidates/import-throw/"],
      }),
      [modulePath]: source,
    });
    try {
      const result = await runHarnessEvaluation({
        candidateDir: join(repo, "harness-candidates", "import-throw"),
        repoRoot: repo,
      });
      expect(result.code).toBe(2);
      expect(result.bundle).toBeNull();
      expect(result.message).toContain("inconclusive");
      expect(result.message).toContain(modulePath);
      expect(result.message).toContain("boom at candidate import");
    } finally {
      rmSync(repo, { recursive: true, force: true });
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
      baselineSource: baselineArtifactSource(root),
      evaluatorDigest: moduleDigest("evaluator-artifacts-v1"),
    });
    expect(bundle.accepted).toBe(false);
    expect(bundle.reasons).toContain("module_digest");
  });

  test("the candidate directory is discoverable without loading its code", () => {
    expect(candidateDirectories(join(root, "harness-candidates"))).toEqual([CANDIDATE_DIR]);
    expect(candidateDirectories(join(root, "harness-candidates", "does-not-exist"))).toEqual([]);
  });
});
