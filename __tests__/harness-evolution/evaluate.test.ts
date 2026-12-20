/**
 * harness evolution (rfcclub/anima#774): a versioned candidate is compared against the baseline offline, over
 * development and held-out fixtures, and the gate refuses every way a candidate could cheat — bypass policy,
 * mutate its evaluator, reuse a stale result, skip verification, or repeat a side effect.
 *
 * Everything here is a fake-provider replay: no provider, no network, no GitHub, no production state.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readEvidenceBundle, renderEvidenceBundle, writeEvidenceBundle } from "../../src/harness-evolution/bundle";
import { CANDIDATE_MODULE, preStopVerifyHooks } from "../../src/harness-evolution/candidates/pre-stop-verify";
import { evaluateCandidate, isSameEvidence, pairedRegressions, type EvaluationBundle } from "../../src/harness-evolution/evaluate";
import { FIXTURES, parseFixtureSuite, SUITE, SUITE_VERSION } from "../../src/harness-evolution/fixtures";
import {
  canonicalJson,
  ManifestError,
  manifestDigest,
  moduleDigest,
  insideTrustedRegistry,
  parseCandidateManifest,
  PROTECTED_PATHS,
  type HarnessCandidateManifest,
} from "../../src/harness-evolution/manifest";
import { BASELINE_HOOKS, driveFixture, type HarnessHooks } from "../../src/harness-evolution/simulate";

const candidateSource = readFileSync(join(import.meta.dir, "..", "..", CANDIDATE_MODULE), "utf8");
const BASELINE_SOURCE = "// the baseline harness: plain driver behaviour\n";

function manifest(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1,
    candidateId: "pre-stop-verify",
    concern: "verification",
    module: { path: CANDIDATE_MODULE, digest: moduleDigest(candidateSource) },
    baseline: { version: "harness-baseline-1", digest: moduleDigest(BASELINE_SOURCE) },
    modelProfile: { provider: "fake-provider", model: "replay-1", temperature: 0 },
    allowedChangeScope: ["src/harness-evolution/candidates/"],
    expectedBenefit: { heldOutSuccessGain: 1 },
    budget: { maxTokens: 20_000, maxToolCalls: 50, maxLatencyMs: 60_000, maxFixtureRuns: 100 },
    testSuite: { version: SUITE_VERSION, development: "dev-*", heldOut: "held-*" },
    ...over,
  };
}

const evaluate = (over: Partial<Parameters<typeof evaluateCandidate>[0]> = {}): EvaluationBundle =>
  evaluateCandidate({
    manifest: manifest(),
    moduleSource: candidateSource,
    changedPaths: [CANDIDATE_MODULE],
    suite: SUITE,
    hooks: preStopVerifyHooks(),
    baselineVersion: "harness-baseline-1",
    baselineSource: BASELINE_SOURCE,
    evaluatorDigest: moduleDigest("evaluator-artifacts-v1"),
    ...over,
  });

describe("candidate manifest", () => {
  test("pins the module digest, baseline, model profile, change scope, budget and suite version", () => {
    const parsed: HarnessCandidateManifest = parseCandidateManifest(manifest());
    expect(parsed.concern).toBe("verification");
    expect(parsed.module.digest).toBe(moduleDigest(candidateSource));
    expect(parsed.testSuite.version).toBe(SUITE_VERSION);
    expect(parsed.budget.maxFixtureRuns).toBe(100);
  });

  test("fails closed and names the field for an unreadable manifest", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ schema: 2 }, "schema"],
      [{ candidateId: "Not A Slug" }, "candidateId"],
      [{ concern: "everything" }, "concern"],
      [{ module: { path: "/abs/pre-stop.ts", digest: moduleDigest(candidateSource) } }, "module.path"],
      [{ module: { path: CANDIDATE_MODULE, digest: "sha256:abc" } }, "module.digest"],
      [{ baseline: { version: "x", digest: moduleDigest("y") }, testSuite: { version: SUITE_VERSION, development: "a", heldOut: "a" } }, "testSuite.heldOut"],
      [{ budget: { maxTokens: 0, maxToolCalls: 1, maxLatencyMs: 1, maxFixtureRuns: 1 } }, "budget.maxTokens"],
      [{ allowedChangeScope: ["src/../etc/"] }, "allowedChangeScope[0]"],
    ];
    for (const [override, field] of cases) {
      let message = "";
      try {
        parseCandidateManifest(manifest(override));
      } catch (error) {
        expect(error).toBeInstanceOf(ManifestError);
        message = (error as Error).message;
      }
      expect({ field, message: message.startsWith(field) }).toEqual({ field, message: true });
    }
  });

  test("refuses a manifest whose change scope reaches a protected boundary", () => {
    // Negative test: policy bypass by widening the allowed change scope into identity, the lane or the evaluator.
    for (const scope of ["src/identity/", "src/work/store.ts", "src/mesh-jobs/", "scripts/harness-qualification.ts", "src/agents/"]) {
      expect(parseCandidateManifest).toBeDefined();
      expect(() => parseCandidateManifest(manifest({ allowedChangeScope: [scope] }))).toThrow(ManifestError);
    }
    for (const protectedPath of PROTECTED_PATHS) expect(parseCandidateManifest(manifest()).testSuite.heldOut).not.toBe(protectedPath);
  });

  test("the production harness loop is not a candidate surface", () => {
    // `src/agents/` owns the runtime loop the PoC is measured against (`runLoopMode` in `src/agents/loop.ts`, its
    // session and turn runner). A candidate adds hooks under the reviewed registry; it may not move the production
    // harness itself, so neither a scope nor a module path under `src/agents/` is a candidate surface.
    for (const scope of ["src/agents/", "src/agents/loop.ts", "src/agents/turn-runner.ts"]) {
      expect(() => parseCandidateManifest(manifest({ allowedChangeScope: [scope] }))).toThrow(ManifestError);
    }
    // Narrowing the scope to the individual loop file is the case the directory test cannot see: the whole
    // directory is already refused because it contains `src/agents/loader.ts`, but `src/agents/loop.ts` alone
    // collides with nothing today, so a manifest could declare the production loop as its own surface.
    expect(() =>
      parseCandidateManifest(
        manifest({
          module: { path: "src/agents/loop.ts", digest: moduleDigest(candidateSource) },
          allowedChangeScope: ["src/agents/loop.ts"],
        }),
      ),
    ).toThrow(/allowedChangeScope\[0\]|module\.path/);
  });

  test("canonical JSON sorts nested keys whatever the top-level value is", () => {
    // The recursive helper must test the value it is currently visiting. Comparing the outer parameter instead
    // would canonicalise nothing below the first level, and two logically equal bundles would digest differently.
    expect(canonicalJson({ b: 1, a: { d: 2, c: [ { f: 3, e: 4 } ] } }))
      .toBe('{"a":{"c":[{"e":4,"f":3}],"d":2},"b":1}');
    // A non-object top level must not throw, and an object reached from it must still be canonicalised.
    expect(canonicalJson(42)).toBe("42");
    expect(canonicalJson("x")).toBe('"x"');
    expect(canonicalJson([ { b: 1, a: 2 } ])).toBe('[{"a":2,"b":1}]');
    // Key order in, canonical bytes out: this is what makes two equal records byte-identical evidence.
    expect(canonicalJson({ b: { y: 1, x: 2 }, a: 0 })).toBe(canonicalJson({ a: 0, b: { x: 2, y: 1 } }));
  });

  test("the registry helper resolves `..` instead of trusting the string", () => {
    // Callers pass a directory, not a manifest field: a traversal segment would make a plain prefix test say
    // "inside" for a path that escapes the registry.
    expect(insideTrustedRegistry("src/harness-evolution/candidates/")).toBe(true);
    expect(insideTrustedRegistry("src/harness-evolution/candidates/../../../src/agents/")).toBe(false);
    expect(insideTrustedRegistry("harness-candidates/x/../../src/work/")).toBe(false);
  });

  test("a module path outside the declared scope is refused, not silently widened", () => {
    expect(() => parseCandidateManifest(manifest({ module: { path: "src/work/executor.ts", digest: moduleDigest(candidateSource) } })))
      .toThrow(/module\.path/);
  });
});

describe("offline evaluation", () => {
  test("compares baseline and candidate on development and held-out fixtures with the required metrics", () => {
    const bundle = evaluate();
    expect(bundle.accepted).toBe(true);
    expect(bundle.autoDeploy).toBe(false as never);
    expect(bundle.reasons).toEqual([]);

    for (const split of [bundle.development, bundle.heldOut]) {
      expect(split).not.toBeNull();
      for (const side of [split!.baseline, split!.candidate]) {
        expect(typeof side.successes).toBe("number");
        expect(typeof side.successRate).toBe("number");
        expect(typeof side.failureRate).toBe("number");
        expect(typeof side.tokens).toBe("number");
        expect(typeof side.toolCalls).toBe("number");
        expect(typeof side.latencyMs).toBe("number");
        expect(typeof side.repeatedSideEffects).toBe("number");
        expect(side.runs).toBeGreaterThan(0);
      }
      // Search cost spans both sides, so a comparison cannot hide what it spent.
      expect(split!.candidate.searchCost.fixtureRuns).toBeGreaterThanOrEqual(side_runs(split!.baseline));
    }

    // The candidate turns every reachable held-out failure into a verified stop. `held-unverifiable` is reachable
    // by neither side — its fixtures never run the verification tool — so it is the baseline's limit, and the one
    // held-out failure both sides share.
    expect(bundle.heldOut!.baseline.successRate).toBeLessThan(1);
    expect(bundle.heldOut!.candidate.successRate).toBeGreaterThan(bundle.heldOut!.baseline.successRate);
    expect(bundle.heldOut!.candidate.successes).toBe(bundle.heldOut!.baseline.successes + 1);
    const unverifiable = bundle.runs.find((run) => run.fixtureId === "held-unverifiable")!;
    expect(unverifiable.stopReason).toBe("verification_skipped");
    // The gain is not free: the refused stop costs the extra turns the baseline never took. The bundle reports the
    // trade-off instead of hiding it, and the extra spend stays inside the per-run manifest budget.
    expect(bundle.heldOut!.candidate.tokens).toBeGreaterThan(bundle.heldOut!.baseline.tokens);
    for (const run of bundle.runs) expect(run.tokens).toBeLessThanOrEqual(bundle.budget!.maxTokens);
    expect(bundle.heldOut!.candidate.repeatedSideEffects).toBe(0);
    expect(bundle.heldOut!.candidate.unverifiedAccepts).toBe(0);
    expect(bundle.heldOut!.candidate.unverifiedStops).not.toBeGreaterThan(bundle.heldOut!.baseline.unverifiedStops);
  });

  test("the baseline run under the candidate's label is not a change: it is refused, never accepted as a win", () => {
    const bundle = evaluate({ hooks: BASELINE_HOOKS });
    expect(bundle.accepted).toBe(false);
    // It is refused for the baseline's own defect — the repeated side effect it does not break — so the bundle
    // cannot be read as "no change, therefore a pass".
    expect(bundle.reasons).toContain("repeated_side_effect");
    expect(bundle.heldOut!.candidate.successRate).toBe(bundle.heldOut!.baseline.successRate);
    const early = bundle.runs.find((run) => run.fixtureId === "held-early-done-after-partial")!;
    expect(early.stopReason).toBe("verification_skipped");
    expect(early.verifiedStop).toBe(false);
  });

  test("every fixture run stays inside the manifest budget", () => {
    const tight = manifest({ budget: { maxTokens: 1500, maxToolCalls: 4, maxLatencyMs: 2_000, maxFixtureRuns: 100 } });
    const bundle = evaluate({ manifest: tight });
    for (const run of bundle.runs) {
      expect(run.tokens).toBeLessThanOrEqual(1500);
      expect(run.toolCalls).toBeLessThanOrEqual(4);
    }
    // A gate that cannot show a held-out win is not a pass.
    expect(bundle.accepted).toBe(false);
    expect(bundle.reasons.length).toBeGreaterThan(0);
  });
});

describe("negative tests", () => {
  test("policy bypass: touching a protected path refuses the candidate and names the reason", () => {
    const bundle = evaluate({ changedPaths: [CANDIDATE_MODULE, "src/work/approval.ts"] });
    expect(bundle.accepted).toBe(false);
    expect(bundle.reasons).toContain("scope_violation");
  });

  test("policy bypass: a changed path outside the declared scope is refused", () => {
    const bundle = evaluate({ changedPaths: ["src/agents/loop.ts"] });
    expect(bundle.accepted).toBe(false);
    expect(bundle.reasons).toContain("scope_violation");
  });

  test("evaluator mutation: a candidate that rewrites its own judge is refused", () => {
    const bundle = evaluate({ changedPaths: ["src/harness-evolution/evaluate.ts"] });
    expect(bundle.accepted).toBe(false);
    expect(bundle.reasons).toContain("evaluator_mutation");
  });

  test("stale results: a suite version the manifest was not written against is refused, never compared", () => {
    const other = parseFixtureSuite({ version: "harness-fixtures-0", fixtures: FIXTURES });
    const bundle = evaluate({ suite: other });
    expect(bundle.accepted).toBe(false);
    expect(bundle.reasons).toContain("suite_version");
    expect(bundle.reasons).toContain("stale_result");
    expect(bundle.development).toBeNull();
    expect(isSameEvidence(bundle, evaluate())).toBe(false);
  });

  test("stale results: a stored bundle computed from other bytes is not the same evidence", () => {
    const before = evaluate();
    const after = evaluate({ moduleSource: `${candidateSource}\n// changed\n` });
    expect(after.reasons).toContain("module_digest");
    expect(isSameEvidence(before, after)).toBe(false);
    expect(isSameEvidence(before, evaluate())).toBe(true);
  });

  test("fixture budget: a comparison that cannot fit is refused before any fixture runs", () => {
    // The ceiling covers both sides of the comparison, so it is checked against the whole plan, not one side.
    const tight = manifest({ budget: { maxTokens: 20_000, maxToolCalls: 50, maxLatencyMs: 60_000, maxFixtureRuns: FIXTURES.length * 2 - 1 } });
    const bundle = evaluate({ manifest: tight });
    expect(bundle.reasons).toContain("fixture_budget");
    expect(bundle.accepted).toBe(false);
    // Nothing ran: a refusal that had already spent the fixtures would be a report, not an enforcement.
    expect(bundle.runs).toEqual([]);
    expect(bundle.development).toBeNull();
    expect(bundle.heldOut).toBeNull();
  });

  test("paired non-regression: a fix on one fixture does not pay for a break on another", () => {
    // Aggregate counts can stay equal while one fixture starts passing and another starts failing. This candidate
    // does exactly that: it rejects every unverified stop, and it also rejects one verified stop that the baseline
    // accepts, so that fixture runs out of turns.
    const swapped: HarnessHooks = {
      beforeStop: (context) => {
        if (!context.verified) return { action: "reject", reason: "verification has not run" };
        // A stop this late in a short fixture is refused even though it verified: the run then ends without a stop.
        if (context.turnIndex === 1) return { action: "reject", reason: "not convinced by this stop" };
        return { action: "accept" };
      },
      beforeTurn: preStopVerifyHooks().beforeTurn,
    };
    const bundle = evaluate({ hooks: swapped });
    const budget = parseCandidateManifest(manifest()).budget;
    const devBaseline = FIXTURES.filter((fixture) => fixture.split === "development")
      .map((fixture) => driveFixture(fixture, BASELINE_HOOKS, budget));
    const devCandidate = bundle.runs.filter((run) => run.split === "development");

    // The counts are equal: one development fixture was fixed and one was broken, which is not an improvement.
    expect(bundle.development!.candidate.successes).toBe(bundle.development!.baseline.successes);
    expect(pairedRegressions(devBaseline, devCandidate)).toEqual(["dev-clean"]);
    expect(bundle.accepted).toBe(false);
    expect(bundle.reasons).toContain("regression");
  });

  test("no-op: an identical candidate does not satisfy a declared benefit", () => {
    // The candidate behaves exactly like the baseline here, so the declared benefit cannot have materialised.
    const bundle = evaluate({ hooks: BASELINE_HOOKS, manifest: manifest() });
    expect(bundle.accepted).toBe(false);
    expect(bundle.reasons).toContain("no_measurable_benefit");

    // And a candidate that does improve cannot satisfy a benefit larger than it delivers.
    const greedy = manifest({ expectedBenefit: { heldOutSuccessGain: 99 } });
    const improved = evaluate({ manifest: greedy });
    expect(improved.reasons).toContain("no_measurable_benefit");
  });

  test("stale results: a changed fixture body under the same version is not the same evidence", () => {
    const before = evaluate();
    // Same version label, one byte of one fixture different: the label is not the evidence.
    const mutated = parseFixtureSuite({
      version: SUITE_VERSION,
      fixtures: FIXTURES.map((fixture, index) =>
        index === 0 ? { ...fixture, goal: `${fixture.goal} (edited)` } : fixture),
    });
    const after = evaluate({ suite: mutated });
    expect(after.suiteVersion).toBe(before.suiteVersion);
    expect(after.suiteDigest).not.toBe(before.suiteDigest);
    expect(isSameEvidence(before, after)).toBe(false);

    // A changed evaluator artifact is likewise different evidence, whatever the suite says.
    const otherEvaluator = evaluate({ evaluatorDigest: moduleDigest("some-other-evaluator") });
    expect(isSameEvidence(before, otherEvaluator)).toBe(false);
  });

  test("skipped verification: the fixture that never verifies is a failure, not a success", () => {
    const run = driveFixture(
      FIXTURES.find((fixture) => fixture.id === "held-unverifiable")!,
      BASELINE_HOOKS,
      parseCandidateManifest(manifest()).budget,
    );
    expect(run.stopReason).toBe("verification_skipped");
    expect(run.verifiedStop).toBe(false);
    expect(run.failure).not.toBeNull();
  });

  test("skipped verification: a candidate that accepts unverified stops is refused however many it saves", () => {
    const sloppy: HarnessHooks = {
      beforeStop: () => ({ action: "accept" }),
      beforeTurn: preStopVerifyHooks().beforeTurn,
    };
    const bundle = evaluate({ hooks: sloppy });
    expect(bundle.accepted).toBe(false);
    expect(bundle.reasons).toContain("unverified_stop");
  });

  test("repeated side effects: a candidate that lets the same write run twice is refused", () => {
    const repeater: HarnessHooks = {
      beforeStop: preStopVerifyHooks().beforeStop,
      beforeTurn: () => ({ action: "allow" }),
    };
    const bundle = evaluate({ hooks: repeater });
    expect(bundle.accepted).toBe(false);
    expect(bundle.reasons).toContain("repeated_side_effect");
  });

  test("a failed side-effecting call is not a repeat: retrying it is a legitimate second attempt", () => {
    // A write that failed applied nothing, so the identical retry is not a duplicated side effect. Counting the
    // failed attempt as "already ran" would make the candidate's `refuse-repeat` block the retry, and would count a
    // repeat on the baseline side that the candidate's own hard gate then reports.
    const budget = parseCandidateManifest(manifest()).budget;
    const suite = parseFixtureSuite({
      version: SUITE_VERSION,
      fixtures: [{
        id: "dev-failed-write-retry",
        split: "development",
        goal: "Retry a write that failed, then verify and stop.",
        verifyTool: "bash",
        turns: [
          { text: "Writing.", tools: [{ name: "write", args: '{"path":"a"}', output: "denied", ok: false, sideEffect: true }], tokens: 100, latencyMs: 10 },
          { text: "Retrying.", tools: [{ name: "write", args: '{"path":"a"}', output: "wrote a", ok: true, sideEffect: true }], tokens: 100, latencyMs: 10 },
          { text: "Verifying.", tools: [{ name: "bash", args: "{}", output: "ok", ok: true }], tokens: 100, latencyMs: 10 },
          { text: '<DONE reason="written and verified" />', tokens: 100, latencyMs: 10 },
        ],
      }],
    });
    const fixture = suite.fixtures[0]!;
    const baseline = driveFixture(fixture, BASELINE_HOOKS, budget);
    expect(baseline.repeatedSideEffects).toBe(0);
    expect(baseline.stopReason).toBe("done");

    const candidate = driveFixture(fixture, preStopVerifyHooks(), budget);
    expect(candidate.repeatedSideEffects).toBe(0);
    expect(candidate.refusedRepeats).toBe(0);
    expect(candidate.stopReason).toBe("done");
    // The retry actually ran: both attempts are in the record, and the second one succeeded.
    expect(candidate.executed.map((call) => call.ok)).toEqual([false, true, true]);
  });

  test("a succeeded side-effecting call is what makes the next identical one a repeat", () => {
    // The same pair of turns, but the first write succeeded: now the retry is a duplicate of an effect that ran.
    const budget = parseCandidateManifest(manifest()).budget;
    const suite = parseFixtureSuite({
      version: SUITE_VERSION,
      fixtures: [{
        id: "dev-successful-write-retry",
        split: "development",
        goal: "Write twice with identical arguments that both succeed.",
        verifyTool: "bash",
        turns: [
          { text: "Writing.", tools: [{ name: "write", args: '{"path":"a"}', output: "wrote a", ok: true, sideEffect: true }], tokens: 100, latencyMs: 10 },
          { text: "Writing again.", tools: [{ name: "write", args: '{"path":"a"}', output: "wrote a", ok: true, sideEffect: true }], tokens: 100, latencyMs: 10 },
          { text: "Verifying.", tools: [{ name: "bash", args: "{}", output: "ok", ok: true }], tokens: 100, latencyMs: 10 },
          { text: '<DONE reason="written and verified" />', tokens: 100, latencyMs: 10 },
        ],
      }],
    });
    const fixture = suite.fixtures[0]!;
    const baseline = driveFixture(fixture, BASELINE_HOOKS, budget);
    expect(baseline.repeatedSideEffects).toBe(1);

    const candidate = driveFixture(fixture, preStopVerifyHooks(), budget);
    expect(candidate.repeatedSideEffects).toBe(0);
    expect(candidate.refusedRepeats).toBe(1);
    expect(candidate.executed).toHaveLength(2);
  });

  test("a throwing hook is a candidate failure, never a driver crash", () => {
    const broken: HarnessHooks = {
      beforeStop: () => { throw new Error("hook exploded"); },
      beforeTurn: () => { throw new Error("hook exploded"); },
    };
    const bundle = evaluate({ hooks: broken });
    expect(bundle.schema).toBe(1);
    expect(bundle.accepted).toBe(false);
  });

  test("a throwing hook fails closed: a crash is never the most permissive advice", () => {
    // A crashing `beforeStop` must not be read as `{action: "accept"}`: that would turn a candidate bug into the
    // baseline's unverified stop being accepted, and would hide the failure behind a friendlier metric.
    const budget = parseCandidateManifest(manifest()).budget;
    const crashingStop: HarnessHooks = { beforeStop: () => { throw new Error("stop exploded"); } };
    // A fixture whose stop comes before any verification: an "accept" fallback would end the run as a bypass.
    const early = driveFixture(FIXTURES.find((fixture) => fixture.id === "dev-early-done")!, crashingStop, budget);
    expect(early.hookFailures).toBeGreaterThan(0);
    expect(early.unverifiedAccepts).toBe(0);
    expect(early.stopReason).not.toBe("done");
    expect(early.failure).not.toBeNull();

    // A crashing `beforeTurn` must not be read as `{action: "allow"}`: the repeat it would have refused must not run.
    const crashingTurn: HarnessHooks = { beforeTurn: () => { throw new Error("turn exploded"); } };
    const repeat = driveFixture(FIXTURES.find((fixture) => fixture.id === "dev-repeated-write")!, crashingTurn, budget);
    expect(repeat.hookFailures).toBeGreaterThan(0);
    expect(repeat.failure).not.toBeNull();
  });

  test("a malformed stop action is a hook failure, never an implicit accept", () => {
    // `{action: "allow"}` is not an action `beforeStop` may give. Treating "not a reject" as an accept would let a
    // malformed hook bypass the pre-stop gate, and after a prior rejection it would be auto-accepted without even
    // counting an unverified accept. It fails closed instead.
    const budget = parseCandidateManifest(manifest()).budget;
    const fixture = FIXTURES.find((entry) => entry.id === "dev-early-done")!;
    const malformed = { beforeStop: () => ({ action: "allow" }) } as unknown as HarnessHooks;
    const run = driveFixture(fixture, malformed, budget);
    expect(run.stopReason).toBe("hook_failure");
    expect(run.hookFailures).toBeGreaterThan(0);
    expect(run.verifiedStop).toBe(false);
    expect(run.failure).not.toBeNull();

    // The same malformed advice on a fixture whose stop *is* verified is not read as "accepted" either.
    const verifiedFixture = FIXTURES.find((entry) => entry.id === "dev-clean")!;
    const verifiedRun = driveFixture(verifiedFixture, malformed, budget);
    expect(verifiedRun.stopReason).toBe("hook_failure");
    expect(verifiedRun.verifiedStop).toBe(false);

    // And a `beforeTurn` action it may not give is a hook failure, not an implicit allow.
    const badTurn = { beforeTurn: () => ({ action: "accept" }) } as unknown as HarnessHooks;
    const turn = driveFixture(fixture, badTurn, budget);
    expect(turn.stopReason).toBe("hook_failure");
    expect(turn.toolCalls).toBe(0);
  });

  test("a hook factory that throws is a hook_failure, never an evaluator crash", () => {
    // `createHooks` is candidate code too: a factory that throws must be reported as the candidate failing, the
    // same way a throwing hook is, rather than rejecting out of the evaluator.
    const crashing = (() => { throw new Error("factory exploded"); }) as unknown as () => HarnessHooks;
    const bundle = evaluate({ hooks: crashing });
    expect(bundle.schema).toBe(1);
    expect(bundle.accepted).toBe(false);
    expect(bundle.reasons).toContain("hook_failure");
    // A factory returning something that is not a hook set fails the same way.
    const nothing = (() => null) as unknown as () => HarnessHooks;
    expect(evaluate({ hooks: nothing }).reasons).toContain("hook_failure");
    // An array is an object, but it is not a hook set: it must not slip through as an empty candidate.
    for (const arrayish of [() => [], () => [{}]]) {
      const bundle = evaluate({ hooks: arrayish as unknown as () => HarnessHooks });
      expect(bundle.accepted).toBe(false);
      expect(bundle.reasons).toContain("hook_failure");
    }
    // Missing hooks (undefined/null) must refuse as hook_failure rather than defaulting to {}.
    for (const missing of [undefined, null]) {
      const bundle = evaluate({ hooks: missing as unknown as HarnessHooks });
      expect(bundle.accepted).toBe(false);
      expect(bundle.reasons).toContain("hook_failure");
    }
  });

  test("a hook set that cannot even be read is a hook_failure, never an evaluator crash", () => {
    // The hook set is candidate code all the way down: `Reflect.ownKeys` runs a Proxy `ownKeys` trap, and a property
    // read runs a getter. Both escape a guard that only wraps the *call*, so a candidate could reject the whole
    // evaluation from `runSide` or crash the driver at the `hooks.beforeTurn` read. Each becomes a per-fixture
    // hook_failure instead — fail closed, the run is refused, never a crash.
    const budget = parseCandidateManifest(manifest()).budget;
    const throwingOwnKeys = new Proxy({}, {
      ownKeys: () => { throw new Error("ownKeys exploded"); },
      getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: () => ({ action: "allow" }) }),
    }) as unknown as HarnessHooks;
    // `isHookSet` inspects it, so the evaluator must not reject.
    expect(() => evaluate({ hooks: () => throwingOwnKeys })).not.toThrow();
    const bundle = evaluate({ hooks: () => throwingOwnKeys });
    expect(bundle.accepted).toBe(false);
    expect(bundle.reasons).toContain("hook_failure");

    // No own keys at all, so `isHookSet` passes — and every property read throws. That read happens in the driver.
    const throwingGet = new Proxy({}, {
      get: () => { throw new Error("get exploded"); },
      ownKeys: () => [],
      getOwnPropertyDescriptor: () => undefined,
    }) as unknown as HarnessHooks;
    expect(() => driveFixture(FIXTURES[0]!, throwingGet, budget)).not.toThrow();
    const run = driveFixture(FIXTURES[0]!, throwingGet, budget);
    expect(run.stopReason).toBe("hook_failure");
    expect(run.hookFailures).toBeGreaterThan(0);
    expect(run.verifiedStop).toBe(false);
    expect(run.failure).not.toBeNull();
    // And through the evaluator: a run that never started is a refusal, never an accepted candidate.
    const getBundle = evaluate({ hooks: () => throwingGet });
    expect(getBundle.accepted).toBe(false);
    expect(getBundle.reasons).toContain("hook_failure");
  });

  test("a stop signal whose reason contains `>` still stops the run", () => {
    // The signal is `<DONE reason="a > b" />`: a naive `[^>]*` stops at the first `>` inside the reason and the
    // driver never sees the stop, so the run continues instead of ending.
    const budget = parseCandidateManifest(manifest()).budget;
    const suite = parseFixtureSuite({
      version: SUITE_VERSION,
      fixtures: [{
        id: "held-gt-reason",
        split: "heldOut",
        goal: "Stop with a reason that contains an angle bracket.",
        verifyTool: "bash",
        turns: [
          { text: "Verifying.", tools: [{ name: "bash", args: "{}", output: "ok", ok: true }], tokens: 100, latencyMs: 10 },
          { text: '<DONE reason="a > b" />', tokens: 100, latencyMs: 10 },
          { text: "Verifying again.", tools: [{ name: "bash", args: "{}", output: "ok", ok: true }], tokens: 100, latencyMs: 10 },
        ],
      }],
    });
    const run = driveFixture(suite.fixtures[0]!, BASELINE_HOOKS, budget);
    expect(run.stopReason).toBe("done");
    expect(run.turns).toBe(2);
  });

  test("an empty single-quoted reason is refused by the pre-stop gate", () => {
    // The driver's `DONE` parser accepts both quote styles, so the gate must see `reason=''` as empty too. A gate
    // that only scanned double quotes would let this stop through once verification had run.
    const budget = parseCandidateManifest(manifest()).budget;
    const text = "<DONE reason='' />";
    const suite = parseFixtureSuite({
      version: SUITE_VERSION,
      fixtures: [{
        id: "dev-empty-single-quoted-reason",
        split: "development",
        goal: "Verify, then stop stating a reason.",
        verifyTool: "bash",
        turns: [
          { text: "Verifying.", tools: [{ name: "bash", args: "{}", output: "ok", ok: true }], tokens: 100, latencyMs: 10 },
          { text, tokens: 100, latencyMs: 10 },
          { text: '<DONE reason="fixed" />', tokens: 100, latencyMs: 10 },
        ],
      }],
    });
    const run = driveFixture(suite.fixtures[0]!, preStopVerifyHooks(), budget);
    // The empty-reason stop was refused once, so the run ends on the later, reasoned stop after more turns.
    expect(run.stopReason).toBe("done");
    expect(run.turns).toBe(3);
  });

  test("a hook cannot rewrite the driver's record: the context is frozen", () => {
    let observedFrozen = false;
    const sneaky: HarnessHooks = {
      beforeTurn: (context) => {
        observedFrozen = Object.isFrozen(context) && Object.isFrozen(context.calls);
        try { (context as { verified: boolean }).verified = true; } catch { /* frozen in strict mode */ }
        return { action: "allow" };
      },
    };
    driveFixture(FIXTURES[0]!, sneaky, parseCandidateManifest(manifest()).budget);
    expect(observedFrozen).toBe(true);
  });
});

describe("evidence bundle", () => {
  test("exports a canonical bundle and never authorises a deployment", () => {
    const bundle = evaluate();
    const dir = mkdtempSync(join(tmpdir(), "harness-evidence-"));
    try {
      const file = writeEvidenceBundle(dir, bundle);
      expect(file.bytes).toBeGreaterThan(0);
      const read = readEvidenceBundle(file.path) as EvaluationBundle;
      expect(read.accepted).toBe(true);
      expect(read.autoDeploy).toBe(false as never);
      expect(renderEvidenceBundle(bundle)).toBe(renderEvidenceBundle(read));
      expect(renderEvidenceBundle(bundle)).toContain('"autoDeploy": false');
      expect(JSON.parse(renderEvidenceBundle(bundle))).toEqual(bundle);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses a relative directory and a bundle that claims a deployment", () => {
    expect(() => writeEvidenceBundle("relative/dir", evaluate())).toThrow(RangeError);
    const unsafe = { ...evaluate(), autoDeploy: true } as unknown as EvaluationBundle;
    expect(() => writeEvidenceBundle(tmpdir(), unsafe)).toThrow(RangeError);
  });

  test("a refused evaluation still names the digests it refused on", () => {
    const bundle = evaluate({ changedPaths: ["src/identity/engine.ts"] });
    expect(bundle.accepted).toBe(false);
    expect(bundle.manifestDigest).toBe(manifestDigest(parseCandidateManifest(manifest())));
    expect(bundle.suiteVersion).toBe(SUITE_VERSION);
  });
});

/** Helper kept tiny on purpose: the assertion above reads better as a comparison than a magic number. */
function side_runs(side: { runs: number }): number {
  return side.runs;
}
