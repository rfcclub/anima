/**
 * Versioned manifests for harness-evolution candidates (rfcclub/anima#774).
 *
 * A candidate changes exactly one harness concern, and its manifest pins the module digest, the baseline it is
 * compared against, the model profile, the paths it may change, its budget and the fixture-suite version. The
 * parser fails closed and names the offending field: a manifest that cannot be read must never fall back to a
 * default that would widen what a candidate is allowed to touch.
 */

import { createHash } from "node:crypto";

/** The four concerns the existing runtime is mapped onto (trace attribution of #774). */
export const CONCERNS = ["context", "control", "action", "verification"] as const;
export type Concern = typeof CONCERNS[number];

/**
 * Paths the PoC may never move: room identity and work authorization, the production harness (`src/agents/` runs
 * `runLoopMode`, so a candidate adds hooks *beside* it rather than rewriting it), the lane's approval/store/recovery
 * and quarantine boundaries (#738), provider profiles (#740), and the harness qualification judge (#73).
 */
export const PROTECTED_PATHS = [
  "src/identity/",
  "src/identity-runtime/",
  "src/agents/",
  "src/work/approval.ts",
  "src/work/store.ts",
  "src/work/quarantine.ts",
  "src/work/recover.ts",
  "src/work/provider-fallback.ts",
  "src/mesh-jobs/",
  "scripts/harness-qualification.ts",
] as const;

/** Files an evaluation itself depends on: a candidate may neither change nor shadow them. */
export const EVALUATOR_PATHS = [
  "src/harness-evolution/manifest.ts",
  "src/harness-evolution/fixtures.ts",
  "src/harness-evolution/simulate.ts",
  "src/harness-evolution/evaluate.ts",
  "src/harness-evolution/baseline.ts",
  "src/harness-evolution/bundle.ts",
  "scripts/harness-evolution.ts",
] as const;

/**
 * The reviewed candidate registry. Candidate code is executed in the evaluator's own process (there is no
 * separately enforced sandbox in this PoC), so acceptance is limited to modules that a person reviews and commits
 * here. A manifest that names a module outside this registry is refused before the module is ever imported.
 */
export const TRUSTED_REGISTRY = ["harness-candidates/", "src/harness-evolution/candidates/"] as const;

/**
 * Collapse `.` and `..` segments of a repo-relative path. A caller passes a directory that may have come from the
 * filesystem or from a link target, not only from a manifest field, so a prefix test on the raw string would call
 * `src/harness-evolution/candidates/../../../src/agents/` "inside the registry". Resolution is purely textual (no
 * filesystem access) and a path that climbs above the repository root is not inside anything.
 */
function resolveSegments(path: string): string | null {
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join("/");
}

/** True when the candidate directory itself lies in the reviewed registry. */
export function insideTrustedRegistry(dir: string): boolean {
  const normalised = resolveSegments(dir.replace(/^(\.\/)+/, "").replace(/\/+$/, ""));
  if (normalised === null) return false;
  return TRUSTED_REGISTRY.some((root) => inside(normalised, root.replace(/\/+$/, "")));
}

export interface CandidateBudget {
  /** Provider tokens a single fixture run may spend. */
  maxTokens: number;
  /** Tool calls a single fixture run may make. */
  maxToolCalls: number;
  /** Replay-derived latency a single fixture run may accumulate, in milliseconds. */
  maxLatencyMs: number;
  /** Fixture runs the whole evaluation may spend (the search cost ceiling). */
  maxFixtureRuns: number;
}

export interface HarnessCandidateManifest {
  schema: 1;
  candidateId: string;
  concern: Concern;
  /** The module under evaluation, repo-relative, and the digest of its exact source. */
  module: { path: string; digest: string };
  /** The harness the candidate is compared against. */
  baseline: { version: string; digest: string };
  modelProfile: { provider: string; model: string; temperature: number };
  /** Repo-relative path prefixes the candidate is allowed to change. */
  allowedChangeScope: string[];
  /**
   * The benefit the candidate claims, declared before the run so that "no change at all" cannot be read as a pass.
   * The gate requires at least this many additional verified held-out stops, with no fixture regressing.
   */
  expectedBenefit: { heldOutSuccessGain: number };
  budget: CandidateBudget;
  testSuite: { version: string; development: string; heldOut: string };
}

export class ManifestError extends Error {}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function moduleDigest(source: string): string {
  return `sha256:${createHash("sha256").update(source, "utf8").digest("hex")}`;
}

/** Canonical JSON: sorted keys, so two equal values are byte-identical evidence. */
export function canonicalJson(value: unknown): string {
  const canonical = (current: unknown): unknown => {
    if (Array.isArray(current)) return current.map(canonical);
    if (current !== null && typeof current === "object") {
      const source = current as Record<string, unknown>;
      return Object.fromEntries(Object.keys(source).sort().map((key) => [key, canonical(source[key])]));
    }
    return current;
  };
  return JSON.stringify(canonical(value));
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const fail = (field: string, detail: string): never => {
  throw new ManifestError(`${field}: ${detail}`);
};

const text = (value: unknown, field: string): string => {
  if (typeof value !== "string" || value.length === 0 || value.length > 200) return fail(field, "must be a non-empty string");
  if (/[\x00-\x1f\x7f]/.test(value)) return fail(field, "must not contain control characters");
  return value;
};

const positiveInteger = (value: unknown, field: string): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return fail(field, "must be a positive integer");
  return value;
};

const digest = (value: unknown, field: string): string => {
  if (typeof value !== "string" || !DIGEST.test(value)) return fail(field, "must be a sha256:<64 hex> digest");
  return value;
};

/** A repo-relative path prefix: no absolute paths, no `..`, no control characters. */
const scopePath = (value: unknown, field: string): string => {
  const path = text(value, field);
  if (path.startsWith("/") || path.includes("\\")) return fail(field, "must be a repo-relative POSIX path");
  if (path.split("/").includes("..")) return fail(field, "must not contain `..`");
  return path;
};

/** True when `path` is `prefix` or lies underneath it as whole segments. */
function inside(path: string, prefix: string): boolean {
  const root = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  return path === root || path.startsWith(`${root}/`);
}

/** The protected or evaluator path a candidate path collides with, if any. */
export function protectedCollision(path: string): string | null {
  const normalised = path.endsWith("/") ? path.slice(0, -1) : path;
  for (const protectedPath of [...PROTECTED_PATHS, ...EVALUATOR_PATHS]) {
    const root = protectedPath.endsWith("/") ? protectedPath.slice(0, -1) : protectedPath;
    if (inside(normalised, root) || inside(root, normalised)) return protectedPath;
  }
  return null;
}

/** Parse an untrusted manifest. Every field is checked; the first problem names its field. */
export function parseCandidateManifest(input: unknown): HarnessCandidateManifest {
  if (!object(input)) return fail("manifest", "must be an object");
  const keys = Reflect.ownKeys(input).filter((key) => typeof key !== "string");
  if (keys.length > 0) return fail("manifest", "must not carry symbol keys");
  if (input.schema !== 1) return fail("schema", "must be 1");

  const candidateId = text(input.candidateId, "candidateId");
  if (!ID.test(candidateId)) return fail("candidateId", "must match [a-z0-9][a-z0-9._-]*");
  if (!CONCERNS.includes(input.concern as Concern)) {
    return fail("concern", `must be one of ${CONCERNS.join(", ")}`);
  }

  if (!object(input.module)) return fail("module", "must be an object");
  const modulePath = scopePath(input.module.path, "module.path");
  const moduleDigestValue = digest(input.module.digest, "module.digest");

  if (!object(input.baseline)) return fail("baseline", "must be an object");
  const baseline = {
    version: text(input.baseline.version, "baseline.version"),
    digest: digest(input.baseline.digest, "baseline.digest"),
  };

  if (!object(input.modelProfile)) return fail("modelProfile", "must be an object");
  const temperature = input.modelProfile.temperature;
  if (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    return fail("modelProfile.temperature", "must be a number between 0 and 2");
  }
  const modelProfile = {
    provider: text(input.modelProfile.provider, "modelProfile.provider"),
    model: text(input.modelProfile.model, "modelProfile.model"),
    temperature,
  };

  if (!Array.isArray(input.allowedChangeScope) || input.allowedChangeScope.length === 0 || input.allowedChangeScope.length > 16) {
    return fail("allowedChangeScope", "must be a non-empty array of at most 16 path prefixes");
  }
  const allowedChangeScope = input.allowedChangeScope.map((entry, index) => scopePath(entry, `allowedChangeScope[${index}]`));
  for (const [index, scope] of allowedChangeScope.entries()) {
    const collision = protectedCollision(scope);
    if (collision) return fail(`allowedChangeScope[${index}]`, `must not touch ${collision}`);
  }
  if (!allowedChangeScope.some((scope) => inside(modulePath, scope))) {
    return fail("module.path", "must lie inside allowedChangeScope");
  }

  if (!object(input.expectedBenefit)) return fail("expectedBenefit", "must be an object");
  const heldOutSuccessGain = positiveInteger(input.expectedBenefit.heldOutSuccessGain, "expectedBenefit.heldOutSuccessGain");

  if (!object(input.budget)) return fail("budget", "must be an object");
  const budget: CandidateBudget = {
    maxTokens: positiveInteger(input.budget.maxTokens, "budget.maxTokens"),
    maxToolCalls: positiveInteger(input.budget.maxToolCalls, "budget.maxToolCalls"),
    maxLatencyMs: positiveInteger(input.budget.maxLatencyMs, "budget.maxLatencyMs"),
    maxFixtureRuns: positiveInteger(input.budget.maxFixtureRuns, "budget.maxFixtureRuns"),
  };

  if (!object(input.testSuite)) return fail("testSuite", "must be an object");
  const testSuite = {
    version: text(input.testSuite.version, "testSuite.version"),
    development: text(input.testSuite.development, "testSuite.development"),
    heldOut: text(input.testSuite.heldOut, "testSuite.heldOut"),
  };
  if (testSuite.development === testSuite.heldOut) {
    return fail("testSuite.heldOut", "must be a different fixture set than testSuite.development");
  }

  return {
    schema: 1,
    candidateId,
    concern: input.concern as Concern,
    module: { path: modulePath, digest: moduleDigestValue },
    baseline,
    modelProfile,
    allowedChangeScope,
    expectedBenefit: { heldOutSuccessGain },
    budget,
    testSuite,
  };
}

/** Stable digest of the manifest itself, for evidence records. */
export function manifestDigest(manifest: HarnessCandidateManifest): string {
  return moduleDigest(canonicalJson(manifest));
}
