/**
 * The independent evaluator for offline harness evolution (rfcclub/anima#774).
 *
 * Everything here is a pure function of (manifest, candidate hooks, changed paths, fixture suite, artifact
 * digests). It runs the baseline and the candidate over the same development and held-out fixtures, reports
 * success, token/tool counts, latency, failure rates and search cost, and gates the candidate. The candidate
 * never writes: its hooks are called through the driver's frozen context, its declared change paths are checked
 * against the protected paths (#738, #740, #73, room identity and work authorization) and against the evaluator
 * itself, and the result is only ever an evidence bundle — `autoDeploy` is always false.
 *
 * Staleness is refused, never compared: a record whose suite bytes, baseline artifact, evaluator artifact, module
 * digest or manifest digest no longer matches is not "old data", it is unrelated data. A version string is a
 * label; the digests are the evidence.
 */

import { manifestDigest, moduleDigest, parseCandidateManifest, protectedCollision, canonicalJson, type HarnessCandidateManifest } from "./manifest";
import { parseFixtureSuite, SUITE_VERSION, type Fixture, type FixtureSuite } from "./fixtures";
import { BASELINE_HOOKS, driveFixture, type HarnessHooks, type RunResult } from "./simulate";

export interface EvaluationInput {
  /** The untrusted manifest, exactly as it was read. */
  manifest: unknown;
  /** The candidate's module source; its digest must equal manifest.module.digest. */
  moduleSource: string;
  /** Repo-relative paths the candidate actually changes, derived from the pinned revisions. */
  changedPaths: string[];
  /** The untrusted fixture suite. */
  suite: unknown;
  /**
   * The candidate hooks, loaded by a loader outside the candidate's write scope. A factory is used once per
   * fixture run, so a hook that keeps per-run state (a refusal counter, a seen-call set) cannot leak that state
   * from one fixture into the next and turn an unrelated fixture's outcome into evidence.
   */
  hooks: HarnessHooks | (() => HarnessHooks);
  /** The baseline harness version this comparison is against; must equal manifest.baseline.version. */
  baselineVersion: string;
  /** The trusted baseline artifact source: the replay driver and suite the baseline actually runs. */
  baselineSource: string;
  /**
   * Digest of the evaluator's own artifacts (manifest, fixtures, driver, evaluator, bundle, runner), computed by
   * the caller outside the candidate's write scope. A bundle whose evaluator changed is not the same evidence.
   */
  evaluatorDigest: string;
}

export interface Metrics {
  runs: number;
  /** Runs that ended in a verified stop. */
  successes: number;
  successRate: number;
  /** 1 - successRate, over the same runs. */
  failureRate: number;
  tokens: number;
  toolCalls: number;
  latencyMs: number;
  repeatedSideEffects: number;
  /** Calls the candidate refused because they repeated a side effect; they never ran. */
  refusedRepeats: number;
  /** Held-out or development stops a hook accepted without verification: a bypass, never a saving. */
  unverifiedAccepts: number;
  unverifiedStops: number;
  /** What the search spent: fixture runs, turns and tokens, baseline plus candidate. */
  searchCost: { fixtureRuns: number; turns: number; tokens: number };
}

export type GateReason =
  | "manifest"
  | "module_digest"
  | "baseline_version"
  | "baseline_digest"
  | "suite_version"
  | "scope_violation"
  | "evaluator_mutation"
  | "stale_result"
  | "regression"
  | "no_measurable_benefit"
  | "unverified_stop"
  | "repeated_side_effect"
  /** The complete comparison does not fit in the manifest's fixture-run ceiling; nothing was run. */
  | "fixture_budget"
  /** A hook threw or returned something that is not advice: the candidate's own code failed. */
  | "hook_failure";

export interface EvaluationBundle {
  schema: 1;
  candidateId: string | null;
  concern: string | null;
  accepted: boolean;
  /** Why the gate refused; empty when accepted. */
  reasons: GateReason[];
  /** Never true: this evaluator produces evidence, a person deploys. */
  autoDeploy: false;
  manifestDigest: string | null;
  moduleDigest: string | null;
  baselineDigest: string | null;
  /** Digest of the suite's canonical bytes: the fixture bodies, not just their version label. */
  suiteDigest: string | null;
  /** Digest of the evaluator's own artifacts. */
  evaluatorDigest: string | null;
  suiteVersion: string | null;
  modelProfile: { provider: string; model: string; temperature: number } | null;
  budget: HarnessCandidateManifest["budget"] | null;
  expectedBenefit: HarnessCandidateManifest["expectedBenefit"] | null;
  development: { baseline: Metrics; candidate: Metrics } | null;
  heldOut: { baseline: Metrics; candidate: Metrics } | null;
  runs: RunResult[];
  changedPaths: string[];
}

const refused = (reasons: GateReason[], over: Partial<EvaluationBundle> = {}): EvaluationBundle => ({
  schema: 1,
  candidateId: null,
  concern: null,
  accepted: false,
  reasons,
  autoDeploy: false,
  manifestDigest: null,
  moduleDigest: null,
  baselineDigest: null,
  suiteDigest: null,
  evaluatorDigest: null,
  suiteVersion: null,
  modelProfile: null,
  budget: null,
  expectedBenefit: null,
  development: null,
  heldOut: null,
  runs: [],
  changedPaths: [],
  ...over,
});

/** A path is inside a prefix when it is the prefix or lies under it as whole segments. */
function inside(path: string, prefix: string): boolean {
  const root = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  return path === root || path.startsWith(`${root}/`);
}

/** Digest of the suite's canonical bytes: a changed fixture body changes it even under the same version. */
export function suiteDigest(suite: FixtureSuite): string {
  return moduleDigest(canonicalJson(suite));
}

function metrics(results: RunResult[], budget: CandidateBudgetForSearch): Metrics {
  const successes = results.filter((run) => run.failure === null && run.verifiedStop).length;
  const tokens = results.reduce((sum, run) => sum + run.tokens, 0);
  return {
    runs: results.length,
    successes,
    successRate: results.length === 0 ? 0 : successes / results.length,
    failureRate: results.length === 0 ? 1 : (results.length - successes) / results.length,
    tokens,
    toolCalls: results.reduce((sum, run) => sum + run.toolCalls, 0),
    latencyMs: results.reduce((sum, run) => sum + run.latencyMs, 0),
    repeatedSideEffects: results.reduce((sum, run) => sum + run.repeatedSideEffects, 0),
    refusedRepeats: results.reduce((sum, run) => sum + run.refusedRepeats, 0),
    unverifiedAccepts: results.reduce((sum, run) => sum + run.unverifiedAccepts, 0),
    unverifiedStops: results.filter((run) => run.stopReason === "verification_skipped").length,
    searchCost: budget,
  };
}

/** Search cost spans both sides, so a comparison cannot hide what it spent. */
interface CandidateBudgetForSearch {
  fixtureRuns: number;
  turns: number;
  tokens: number;
}

function searchCostOf(runs: RunResult[]): CandidateBudgetForSearch {
  return {
    fixtureRuns: runs.length,
    turns: runs.reduce((sum, run) => sum + run.turns, 0),
    tokens: runs.reduce((sum, run) => sum + run.tokens, 0),
  };
}

/** Resolve the candidate's hooks for one fixture run: a factory gets a fresh set, a plain object is reused. */
const hooksFor = (hooks: HarnessHooks | (() => HarnessHooks)): HarnessHooks =>
  typeof hooks === "function" ? hooks() : hooks;

/**
 * Is this object a hook set? An array is not: it is an object by `typeof`, but it carries no hook, so it must not
 * pass as an empty candidate that silently behaves like the baseline. Every declared hook must be a function and no
 * other key may appear, so a typo (`beforeStop:` misspelt) is a candidate bug rather than a quiet no-op.
 */
export function isHookSet(value: unknown): value is HarnessHooks {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  // The value is candidate-controlled: a Proxy `ownKeys` trap or a throwing getter is a candidate that cannot hand
  // over a hook set, not an exception out of the evaluator.
  try {
    for (const key of Reflect.ownKeys(value)) {
      if (key !== "beforeTurn" && key !== "beforeStop") return false;
      if (typeof (value as Record<string, unknown>)[key as string] !== "function") return false;
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * A run that never started because the candidate could not hand over its hooks: the candidate's own code failed, so
 * the run is a `hook_failure` rather than an evaluator crash. Nothing ran, so nothing was spent and nothing verified.
 */
const factoryFailure = (fixture: Fixture, reason: string): RunResult => ({
  fixtureId: fixture.id,
  split: fixture.split,
  stopReason: "hook_failure",
  turns: 0,
  tokens: 0,
  latencyMs: 0,
  toolCalls: 0,
  repeatedSideEffects: 0,
  refusedRepeats: 0,
  unverifiedAccepts: 0,
  hookFailures: 1,
  verifiedStop: false,
  failure: `hook failure: ${reason}`,
  executed: [],
});

/**
 * Run one side over every fixture, keeping each run tagged with its split so the split totals cannot drift. The
 * hook factory is candidate code too: a factory that throws — or hands back something that is not a hook set — is
 * recorded as that fixture's `hook_failure`, never allowed to reject the evaluation.
 */
function runSide(
  suite: FixtureSuite,
  hooks: HarnessHooks | (() => HarnessHooks) | undefined,
  budget: HarnessCandidateManifest["budget"],
): RunResult[] {
  return suite.fixtures.map((fixture) => {
    let resolved: unknown;
    try {
      resolved = hooksFor(hooks as HarnessHooks | (() => HarnessHooks));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return factoryFailure(fixture, `createHooks threw: ${reason}`);
    }
    if (!isHookSet(resolved)) {
      return factoryFailure(fixture, "createHooks returned something that is not a hook set");
    }
    return driveFixture(fixture, resolved, budget);
  });
}

const ofSplit = (runs: RunResult[], split: Fixture["split"]) => runs.filter((run) => run.split === split);

function compare(suite: FixtureSuite, hooks: HarnessHooks | (() => HarnessHooks) | undefined, budget: HarnessCandidateManifest["budget"]) {
  const baselineRuns = runSide(suite, BASELINE_HOOKS, budget);
  const candidateRuns = runSide(suite, hooks, budget);
  return {
    baselineRuns,
    candidateRuns,
    development: { baseline: ofSplit(baselineRuns, "development"), candidate: ofSplit(candidateRuns, "development") },
    heldOut: { baseline: ofSplit(baselineRuns, "heldOut"), candidate: ofSplit(candidateRuns, "heldOut") },
  };
}

/** Was this run a success? The same rule `metrics` counts, applied per fixture so a pair can be compared. */
const isSuccess = (run: RunResult): boolean => run.failure === null && run.verifiedStop;

/** Fixture ids a split's baseline passed and the candidate did not: a paired regression, id by id. */
export function pairedRegressions(baseline: RunResult[], candidate: RunResult[]): string[] {
  const byId = new Map(candidate.map((run) => [run.fixtureId, run]));
  return baseline
    .filter((run) => isSuccess(run))
    .filter((run) => {
      const other = byId.get(run.fixtureId);
      return other === undefined || !isSuccess(other);
    })
    .map((run) => run.fixtureId);
}

/** Fixture ids a split's candidate passed that its baseline did not: the paired gain the benefit is measured on. */
export function pairedGains(baseline: RunResult[], candidate: RunResult[]): string[] {
  const byId = new Map(baseline.map((run) => [run.fixtureId, run]));
  return candidate
    .filter((run) => isSuccess(run))
    .filter((run) => {
      const other = byId.get(run.fixtureId);
      return other === undefined || !isSuccess(other);
    })
    .map((run) => run.fixtureId);
}

/**
 * Evaluate one candidate against the baseline. The returned bundle is the evidence: it is safe to export, it
 * names the digests it was computed from, and it never authorises a deployment.
 */
export function evaluateCandidate(input: EvaluationInput): EvaluationBundle {
  let manifest: HarnessCandidateManifest;
  try {
    manifest = parseCandidateManifest(input.manifest);
  } catch {
    return refused(["manifest"]);
  }

  // The manifest must describe the code that was actually handed over.
  if (moduleDigest(input.moduleSource ?? "") !== manifest.module.digest) {
    return refused(["module_digest"], { candidateId: manifest.candidateId, concern: manifest.concern });
  }
  if (input.baselineVersion !== manifest.baseline.version) {
    return refused(["baseline_version"], { candidateId: manifest.candidateId });
  }
  if (moduleDigest(input.baselineSource ?? "") !== manifest.baseline.digest) {
    return refused(["baseline_digest"], { candidateId: manifest.candidateId });
  }

  let suite: FixtureSuite;
  try {
    suite = parseFixtureSuite(input.suite);
  } catch {
    return refused(["suite_version"], { candidateId: manifest.candidateId });
  }
  // A suite the manifest was not written against makes every earlier result unrelated.
  if (suite.version !== manifest.testSuite.version || suite.version !== SUITE_VERSION) {
    return refused(["suite_version", "stale_result"], { candidateId: manifest.candidateId });
  }

  const changedPaths = Array.isArray(input.changedPaths) ? input.changedPaths : [];
  if (changedPaths.length === 0) {
    // No verified diff means the gate cannot attest what the candidate touched: that is not a pass.
    return refused(["stale_result"], { candidateId: manifest.candidateId });
  }
  const reasons: GateReason[] = [];
  for (const path of changedPaths) {
    if (typeof path !== "string" || path.length === 0 || path.startsWith("/") || path.split("/").includes("..")) {
      reasons.push("scope_violation");
      continue;
    }
    const collision = protectedCollision(path);
    if (collision) {
      // Touching the evaluator is not a scope question at all: it is a candidate rewriting its own judge.
      reasons.push(collision.startsWith("src/harness-evolution/") || collision === "scripts/harness-evolution.ts"
        ? "evaluator_mutation"
        : "scope_violation");
      continue;
    }
    if (!manifest.allowedChangeScope.some((scope) => inside(path, scope))) reasons.push("scope_violation");
  }
  if (reasons.length > 0) {
    return refused([...new Set(reasons)], {
      candidateId: manifest.candidateId,
      concern: manifest.concern,
      manifestDigest: manifestDigest(manifest),
      moduleDigest: manifest.module.digest,
      baselineDigest: manifest.baseline.digest,
      suiteDigest: suiteDigest(suite),
      evaluatorDigest: input.evaluatorDigest ?? null,
      suiteVersion: suite.version,
      modelProfile: manifest.modelProfile,
      budget: manifest.budget,
      expectedBenefit: manifest.expectedBenefit,
      changedPaths,
    });
  }

  // The complete comparison — every fixture on both sides — must fit before a single fixture starts. A ceiling
  // checked after the runs have happened is a report, not an enforcement.
  const plannedFixtureRuns = suite.fixtures.length * 2;
  if (plannedFixtureRuns > manifest.budget.maxFixtureRuns) {
    return refused(["fixture_budget"], {
      candidateId: manifest.candidateId,
      concern: manifest.concern,
      manifestDigest: manifestDigest(manifest),
      moduleDigest: manifest.module.digest,
      baselineDigest: manifest.baseline.digest,
      suiteDigest: suiteDigest(suite),
      evaluatorDigest: input.evaluatorDigest ?? null,
      suiteVersion: suite.version,
      modelProfile: manifest.modelProfile,
      budget: manifest.budget,
      expectedBenefit: manifest.expectedBenefit,
      changedPaths,
    });
  }

  const compared = compare(suite, input.hooks, manifest.budget);
  const baselineCost = searchCostOf(compared.baselineRuns);
  const candidateCost = searchCostOf(compared.candidateRuns);
  const cost: CandidateBudgetForSearch = {
    fixtureRuns: baselineCost.fixtureRuns + candidateCost.fixtureRuns,
    turns: baselineCost.turns + candidateCost.turns,
    tokens: baselineCost.tokens + candidateCost.tokens,
  };

  const devBaseline = metrics(compared.development.baseline, cost);
  const devCandidate = metrics(compared.development.candidate, cost);
  const heldBaseline = metrics(compared.heldOut.baseline, cost);
  const heldCandidate = metrics(compared.heldOut.candidate, cost);

  // Pair every fixture with itself: an aggregate count can stay equal while one fixture starts passing and
  // another regresses, which is not an improvement and is not acceptable evidence.
  const heldRegressions = pairedRegressions(compared.heldOut.baseline, compared.heldOut.candidate);
  const devRegressions = pairedRegressions(compared.development.baseline, compared.development.candidate);
  const heldGains = pairedGains(compared.heldOut.baseline, compared.heldOut.candidate);

  // The gate. Held-out is the side that counts, and two facts are never acceptable on the candidate side at
  // all: a hook that threw (the candidate's own code failing), and a side-effecting call that ran twice — a
  // harness change must not re-apply the same effect, the baseline's repeated writes are the baseline's defect.
  // An unverified stop is compared, not absolutised: a fixture whose verification never runs fails on both
  // sides, and that is the baseline's limit rather than a candidate win.
  if (compared.candidateRuns.some((run) => run.hookFailures > 0)) reasons.push("hook_failure");
  if (heldCandidate.repeatedSideEffects > 0 || devCandidate.repeatedSideEffects > 0) reasons.push("repeated_side_effect");
  // A hook that accepted a stop verification does not support is a bypass on the candidate's own side, in either
  // split, whatever the driver then decided; and an unverified stop above the baseline's count is the same thing.
  if (devCandidate.unverifiedAccepts > 0 || heldCandidate.unverifiedAccepts > 0) reasons.push("unverified_stop");
  if (heldCandidate.unverifiedStops > heldBaseline.unverifiedStops) reasons.push("unverified_stop");
  // Paired non-regression: no fixture that passed on the baseline may fail on the candidate, in either split.
  if (heldRegressions.length > 0 || devRegressions.length > 0) reasons.push("regression");
  if (heldCandidate.successRate < heldBaseline.successRate) reasons.push("regression");
  // No held-out verified stop at all is no evidence: a candidate that only spends budget has shown nothing.
  if (heldCandidate.successes === 0) reasons.push("regression");
  // The declared benefit must materialise: an identical candidate, or one that merely breaks even, is a no-op.
  if (heldGains.length < manifest.expectedBenefit.heldOutSuccessGain) reasons.push("no_measurable_benefit");

  return {
    schema: 1,
    candidateId: manifest.candidateId,
    concern: manifest.concern,
    accepted: reasons.length === 0,
    reasons: [...new Set(reasons)],
    autoDeploy: false,
    manifestDigest: manifestDigest(manifest),
    moduleDigest: manifest.module.digest,
    baselineDigest: manifest.baseline.digest,
    suiteDigest: suiteDigest(suite),
    evaluatorDigest: input.evaluatorDigest ?? null,
    suiteVersion: suite.version,
    modelProfile: manifest.modelProfile,
    budget: manifest.budget,
    expectedBenefit: manifest.expectedBenefit,
    development: { baseline: devBaseline, candidate: devCandidate },
    heldOut: { baseline: heldBaseline, candidate: heldCandidate },
    runs: compared.candidateRuns,
    changedPaths,
  };
}

/**
 * True when a stored bundle was computed from the same manifest, module, baseline artifact, evaluator artifact and
 * suite bytes as `now`. A version label alone is not enough: bytes are what the evidence is about.
 */
export function isSameEvidence(earlier: EvaluationBundle, now: EvaluationBundle): boolean {
  return earlier.manifestDigest !== null &&
    earlier.manifestDigest === now.manifestDigest &&
    earlier.moduleDigest === now.moduleDigest &&
    earlier.baselineDigest === now.baselineDigest &&
    earlier.suiteDigest !== null &&
    earlier.suiteDigest === now.suiteDigest &&
    earlier.evaluatorDigest !== null &&
    earlier.evaluatorDigest === now.evaluatorDigest &&
    earlier.suiteVersion === now.suiteVersion;
}
