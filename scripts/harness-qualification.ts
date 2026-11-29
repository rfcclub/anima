/**
 * Harness qualification (anima #72): decides whether a stock harness runtime may host ANIMA agents.
 *
 * The comparison of 2026-10-11 recommends Pi, qualified at 1.1.x in an isolated profile, with Crush as the
 * fallback. This module does not run the harness: it judges the evidence a qualification run leaves behind. A
 * "pass" needs a recorded exit code, raw output and a typed observation for every required step, so a process
 * that exits 0 with progress chatter proves nothing: the observation is what proves the named operation.
 * The same shape as scripts/mesh-cross-runtime-smoke.ts: the runner collects the evidence, this judges it.
 *
 * The evidence format is versioned in docs-site/adr/0003-harness-runtime.md.
 */

import { realpathSync } from "node:fs";
import { posix, win32 } from "node:path";

import { scanSecrets, redactSecrets } from "../src/work/publish-secrets";

export type StepId =
  | "launch"
  | "prompt"
  | "settled-report"
  | "revision-1"
  | "revision-2"
  | "cancellation"
  | "resume"
  | "codemode-store"
  | "codemode-load"
  | "codemode-load-after-resume"
  | "tool-denial"
  | "strong-model"
  | "extension-compat"
  | "global-install-unchanged";

/** Every step a qualification run must record, in report order. */
export const REQUIRED_STEPS: StepId[] = [
  "launch",
  "prompt",
  "settled-report",
  "revision-1",
  "revision-2",
  "cancellation",
  "resume",
  "codemode-store",
  "codemode-load",
  "codemode-load-after-resume",
  "tool-denial",
  "strong-model",
  "extension-compat",
];

/** Steps that live inside one session: they must all name the same session ID. */
const SESSION_STEPS = new Set<StepId>([
  "launch",
  "prompt",
  "settled-report",
  "revision-1",
  "revision-2",
  "resume",
  "codemode-store",
  "codemode-load",
  "codemode-load-after-resume",
]);

/** A step optional in the record: judged when present, not required. */
const OPTIONAL_STEPS: StepId[] = ["global-install-unchanged"];

const ALL_STEPS: StepId[] = [...REQUIRED_STEPS, ...OPTIONAL_STEPS];

/**
 * What the runner observed, as typed facts rather than prose. Each required step names the facts it must carry;
 * the judge reads them, so a recorded exit code alone cannot qualify a harness.
 */
export interface QualificationObservation {
  /** launch: the harness was driven over its RPC/JSONL mode. */
  rpcMode?: boolean;
  /** prompt and strong-model: how many characters of assistant response came back. */
  responseChars?: number;
  /** settled-report: the harness reported a settled (finished, not streaming) turn. */
  settled?: boolean;
  /** revision-1 / revision-2: revisions applied so far in this session (1, then 2). */
  revisionCount?: number;
  /** cancellation: the run asked the harness to cancel. */
  cancelled?: boolean;
  /** cancellation: the process was observed gone afterwards, not merely asked to stop. */
  exitProved?: boolean;
  /** resume: the session was reopened by the ID above rather than started fresh. */
  resumed?: boolean;
  /** codemode-store: the value the Code Mode script stored. */
  storedValue?: string;
  /** codemode-load and codemode-load-after-resume: the value `load` read back. */
  loadedValue?: string;
  /** tool-denial: the operation was refused inside the harness. */
  denied?: boolean;
  /** tool-denial: who refused it; only "harness" counts, ANIMA's tool layer is not enough. */
  deniedBy?: "harness" | "anima";
  /** strong-model: model and the custom provider it was reached through. */
  model?: string;
  provider?: string;
  /** extension-compat: one entry per extension checked in the isolated profile. */
  extensions?: Array<{ name: string; version: string; compatible: boolean }>;
  [fact: string]: unknown;
}

export interface QualificationStep {
  id: StepId;
  /** Raw command output kept as evidence; a pass without output does not count. */
  output: string;
  /** The process exit code; null or absent means the result was not recorded. */
  exitCode: number | null;
  sessionId?: string;
  /** The typed facts the step proves. The judge fails a step whose facts are missing or mismatched. */
  observation?: QualificationObservation;
}

export interface QualificationRun {
  platform: "mac-mini" | "windows";
  harness: string;
  version: string;
  /** Profile the qualified harness was installed into; must not touch the global install. */
  isolatedProfile: string;
  /** The global install that must stay untouched. */
  globalProfile: string;
  steps: QualificationStep[];
  globalInstallDigestBefore?: string;
  globalInstallDigestAfter?: string;
}

export interface QualificationResult {
  pass: boolean;
  failures: string[];
}

export interface HarnessDecision {
  harness: "pi" | "crush";
  reasons: string[];
}

/**
 * How the machine that ran qualification resolves paths. Tests inject it so Windows and alias semantics can be
 * exercised on another host; on a real run the defaults are that machine's own path rules and its real paths.
 */
export interface QualificationEnv {
  platform?: NodeJS.Platform;
  /** Canonical path for an input path. Aliases and symlinks are resolved by the default. */
  canonicalise?: (path: string) => string;
}

const PI_VERSION = /^1\.1\.\d+$/;

function defaultCanonicalise(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // Not created yet (or evidence copied from another host): fall back to the lexical absolute path.
    return winPathIsAbsolute(path) || posix.isAbsolute(path) ? path : posix.resolve(path);
  }
}

function winPathIsAbsolute(path: string): boolean {
  // `\\?\` and `\\?\UNC\` are extended-length spellings of a fully-qualified path: judge the path they name.
  const extended = /^\\\\\?\\/i.exec(path);
  if (extended) {
    const rest = path.slice(4);
    return winPathIsAbsolute(/^UNC\\/i.test(rest) ? `\\\\${rest.slice(4)}` : rest);
  }
  // `\foo` and `\\foo` are drive-relative on Windows, not absolute: require a drive letter, or a UNC prefix that
  // names both a server and a share. `win32.isAbsolute` alone accepts the one-component `\\foo` spelling, which
  // `win32.normalize` rewrites to `\foo`, so it would be judged a separate root and skip the isolation check.
  return win32.isAbsolute(path) && (/^[A-Za-z]:[\\/]/.test(path) || /^\\\\[^\\]+[\\/][^\\/]+/.test(path));
}

function isAbsolutePath(path: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? winPathIsAbsolute(path) : posix.isAbsolute(path);
}

/**
 * Split an absolute Windows path into its root (drive or UNC share) and the segments under it. Windows treats
 * `\\?\` extended-length prefixes as the same path, ignores case, and ignores trailing dots and spaces on a
 * segment, so those are normalised here rather than compared literally.
 */
function winSegments(path: string): { root: string; segments: string[] } {
  let rest = win32.normalize(path);
  // `\\?\C:\dir` and `\\?\UNC\server\share\dir` name the same paths as the plain spellings.
  const extended = /^\\\\\?\\(UNC\\)?(.*)$/i.exec(rest);
  if (extended) rest = (extended[1] ? "\\\\" : "") + extended[2];
  const unc = /^\\\\\\([^\\]+)\\([^\\]+)(.*)$/.exec(rest);
  const drive = /^([A-Za-z]):(.*)$/.exec(rest);
  let root: string;
  let tail: string;
  if (unc) {
    root = `\\\\${unc[1]}\\${unc[2]}`.toLowerCase();
    tail = unc[3];
  } else if (drive) {
    root = `${drive[1].toLowerCase()}:`;
    tail = drive[2];
  } else {
    root = "";
    tail = rest;
  }
  const segments = tail
    .split(/[\\/]+/)
    .filter((segment) => segment !== "")
    // Windows drops trailing dots and spaces when it resolves a segment: `\.pi.` and `\.pi ` are `\.pi`.
    .map((segment) => segment.replace(/[. ]+$/, "").toLowerCase())
    .filter((segment) => segment !== "");
  return { root, segments };
}

function posixSegments(path: string): { root: string; segments: string[] } {
  return { root: "/", segments: posix.normalize(path).split("/").filter((segment) => segment !== "") };
}

/**
 * True when `inner` is `outer` or lies under it.
 *
 * Compared segment by segment on normalised absolute paths, never with `path.relative`: `win32.relative` is
 * drive-sensitive (a different drive comes back as an absolute "relative" path) and compares segment strings
 * literally, so an extended-length or trailing-dot spelling of a path inside the global install would be judged a
 * sibling. Whole-segment matching keeps `\.pi-local` a sibling of `\.pi`.
 */
function containment(outer: string, inner: string, platform: NodeJS.Platform): "same" | "inside" | "separate" {
  const split = platform === "win32" ? winSegments : posixSegments;
  const a = split(outer);
  const b = split(inner);
  // Different roots (another drive, another UNC share, a drive against a UNC path) cannot contain each other.
  if (a.root !== b.root) return "separate";
  if (a.segments.length > b.segments.length) return "separate";
  for (let i = 0; i < a.segments.length; i += 1) {
    if (a.segments[i] !== b.segments[i]) return "separate";
  }
  return a.segments.length === b.segments.length ? "same" : "inside";
}

function fact(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * The facts each required step must prove. Absent or mismatched facts fail the step: an exit code of 0 with
 * generic output is not evidence that cancellation, state across a resume, an in-harness denial or a strong-model
 * turn happened.
 */
function judgeObservation(step: QualificationStep, storedValue: unknown): string | undefined {
  const o = step.observation;
  const fail = (message: string) => `${step.id}: ${message}`;
  const missing = (key: string) => fail(`observation has no ${key}`);
  switch (step.id) {
    case "launch":
      if (fact(o, "rpcMode") !== true) return o && "rpcMode" in o ? fail("observation rpcMode is not true") : missing("rpcMode");
      return undefined;
    case "prompt":
    case "strong-model": {
      const chars = fact(o, "responseChars");
      if (typeof chars !== "number") return missing("responseChars");
      if (!(chars > 0)) return fail("observation responseChars is not greater than 0");
      if (step.id === "strong-model") {
        if (!nonEmptyString(fact(o, "model"))) return missing("model");
        if (!nonEmptyString(fact(o, "provider"))) return missing("provider");
      }
      return undefined;
    }
    case "settled-report": {
      const settled = fact(o, "settled");
      if (settled === undefined) return missing("settled");
      if (settled !== true) return fail("observation settled is not true");
      return undefined;
    }
    case "revision-1":
    case "revision-2": {
      const count = fact(o, "revisionCount");
      const expected = step.id === "revision-1" ? 1 : 2;
      if (typeof count !== "number") return missing("revisionCount");
      if (count !== expected) return fail(`observation revisionCount is ${count}, expected ${expected}`);
      return undefined;
    }
    case "cancellation":
      if (fact(o, "cancelled") !== true) return fact(o, "cancelled") === undefined ? missing("cancelled") : fail("observation cancelled is not true");
      if (fact(o, "exitProved") !== true) return fact(o, "exitProved") === undefined ? missing("exitProved") : fail("observation exitProved is not true");
      return undefined;
    case "resume":
      if (fact(o, "resumed") !== true) return fact(o, "resumed") === undefined ? missing("resumed") : fail("observation resumed is not true");
      return undefined;
    case "codemode-store":
      if (!nonEmptyString(fact(o, "storedValue"))) return missing("storedValue");
      return undefined;
    case "codemode-load":
    case "codemode-load-after-resume": {
      const loaded = fact(o, "loadedValue");
      if (!nonEmptyString(loaded)) return missing("loadedValue");
      if (!nonEmptyString(storedValue)) return fail("no storedValue to compare against");
      if (loaded !== storedValue) return fail(`observation loadedValue does not match the stored value`);
      return undefined;
    }
    case "tool-denial":
      if (fact(o, "denied") !== true) return fact(o, "denied") === undefined ? missing("denied") : fail("observation denied is not true");
      if (fact(o, "deniedBy") !== "harness") {
        return fact(o, "deniedBy") === undefined ? missing("deniedBy") : fail(`observation deniedBy is ${String(fact(o, "deniedBy"))}, expected harness`);
      }
      return undefined;
    case "extension-compat": {
      const extensions = fact(o, "extensions");
      if (!Array.isArray(extensions)) return missing("extensions");
      if (extensions.length === 0) return fail("observation lists no extensions");
      for (const entry of extensions) {
        if (!nonEmptyString(fact(entry, "name")) || !nonEmptyString(fact(entry, "version"))) {
          return fail("observation lists an extension without a name or version");
        }
        if (typeof fact(entry, "compatible") !== "boolean") return fail("observation lists an extension without a compatible flag");
      }
      return undefined;
    }
    case "global-install-unchanged":
      return undefined;
  }
}

/** One failure per step, so a report line stays a single reason. */
function judgeStep(step: QualificationStep, expectedSession: string | undefined, storedValue: unknown): string | undefined {
  if (step.output.trim() === "") return `${step.id}: a pass without output does not count`;
  const credential = scanSecrets(step.output);
  if (credential) return `${step.id}: output contains a credential (${credential})`;
  if (typeof step.exitCode !== "number") return `${step.id}: no exit code recorded`;
  // A cancelled run exits non-zero by design; its observation proves the exit, so 0 is not required there.
  if (step.exitCode !== 0 && step.id !== "cancellation") return `${step.id}: exited ${step.exitCode}`;
  if (SESSION_STEPS.has(step.id)) {
    if (!step.sessionId) return `${step.id}: no session ID recorded`;
    if (expectedSession && step.sessionId !== expectedSession) {
      return `${step.id}: session ${step.sessionId}, expected ${expectedSession}`;
    }
  }
  return judgeObservation(step, storedValue);
}

export function evaluateQualification(run: QualificationRun, env: QualificationEnv = {}): QualificationResult {
  const failures: string[] = [];
  const platform = env.platform ?? process.platform;
  const canonicalise = env.canonicalise ?? defaultCanonicalise;

  if (!PI_VERSION.test(run.version)) failures.push(`version ${run.version} is not 1.1.x`);

  // Compare canonical absolute paths as resolved on the machine that ran qualification, not spellings.
  if (!isAbsolutePath(run.isolatedProfile, platform)) {
    failures.push("isolated profile must be an absolute path");
  } else if (!isAbsolutePath(run.globalProfile, platform)) {
    failures.push("global install must be an absolute path");
  } else {
    const isolated = canonicalise(run.isolatedProfile);
    const global = canonicalise(run.globalProfile);
    if (!isAbsolutePath(isolated, platform) || !isAbsolutePath(global, platform)) {
      failures.push("isolated profile must be an absolute path");
    } else {
      const where = containment(global, isolated, platform);
      if (where === "same") failures.push("isolated profile is the global install");
      else if (where === "inside") failures.push("isolated profile is inside the global install");
      // The reverse nesting overlaps the global install too, so it is refused in both directions.
      else if (containment(isolated, global, platform) === "inside") failures.push("global install is inside the isolated profile");
    }
  }

  const storedValue = run.steps.find((step) => step.id === "codemode-store")?.observation?.storedValue;
  const firstSession = run.steps.find((step) => SESSION_STEPS.has(step.id) && step.sessionId)?.sessionId;
  for (const id of ALL_STEPS) {
    const step = run.steps.find((candidate) => candidate.id === id);
    if (!step) {
      if (REQUIRED_STEPS.includes(id)) failures.push(`${id}: missing`);
      continue;
    }
    const failure = judgeStep(step, firstSession, storedValue);
    if (failure) failures.push(failure);
  }

  if (!run.globalInstallDigestBefore || !run.globalInstallDigestAfter) {
    failures.push("global install digest was not recorded");
  } else if (run.globalInstallDigestBefore !== run.globalInstallDigestAfter) {
    failures.push(`global install changed: ${run.globalInstallDigestBefore} -> ${run.globalInstallDigestAfter}`);
  }

  return { pass: failures.length === 0, failures };
}

function stepOf(run: QualificationRun, failure: string): QualificationStep | undefined {
  const id = failure.split(": ", 1)[0];
  return run.steps.find((step) => step.id === id);
}

/**
 * Pi only when every Mac Mini run qualifies and no Windows failure is unrecorded. A Windows check that failed
 * with its output kept is a recorded failure, not a blocker, per the issue's Windows criterion. A Windows run
 * that never happened leaves the Pi decision provisional: the reasons say so, and the report does too.
 */
export function decideHarness(runs: QualificationRun[], env: QualificationEnv = {}): HarnessDecision {
  const reasons: string[] = [];
  let pi = runs.length > 0;

  for (const run of runs.filter((candidate) => candidate.platform === "mac-mini")) {
    if (run.harness !== "pi") {
      pi = false;
      reasons.push(`mac-mini: harness ${run.harness} is not pi`);
      continue;
    }
    const result = evaluateQualification(run, env);
    if (result.pass) reasons.push(`mac-mini: pi ${run.version} passed ${REQUIRED_STEPS.length} checks`);
    else {
      pi = false;
      for (const failure of result.failures) reasons.push(`mac-mini: ${failure}`);
    }
  }
  if (!runs.some((candidate) => candidate.platform === "mac-mini")) {
    pi = false;
    reasons.push("mac-mini: not run");
  }

  const windows = runs.filter((candidate) => candidate.platform === "windows");
  if (windows.length === 0) reasons.push("windows: not run, the Pi decision stays provisional");
  for (const run of windows) {
    if (run.harness !== "pi") {
      pi = false;
      reasons.push(`windows: harness ${run.harness} is not pi`);
      continue;
    }
    const result = evaluateQualification(run, env);
    if (result.pass) {
      reasons.push(`windows: pi ${run.version} passed ${REQUIRED_STEPS.length} checks`);
      continue;
    }
    for (const failure of result.failures) {
      const step = stepOf(run, failure);
      // Only a non-zero exit with its output kept is a recorded failure; a judged problem at exit 0 (a leaked
      // credential, a session mismatch) is still blocking.
      const recorded =
        step !== undefined && step.output.trim() !== "" && typeof step.exitCode === "number" && step.exitCode !== 0;
      if (recorded) reasons.push(`windows: ${step.id} exited ${step.exitCode}, recorded`);
      else {
        pi = false;
        reasons.push(`windows: ${failure}`);
      }
    }
  }

  return { harness: pi ? "pi" : "crush", reasons };
}

function cell(text: string): string {
  return redactSecrets(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join(" ").replace(/\|/g, "\\|").slice(0, 200);
}

function observed(observation: QualificationObservation | undefined): string {
  if (!observation) return "";
  return redactSecrets(JSON.stringify(observation)).replace(/\|/g, "\\|").slice(0, 240);
}

/** The recorded decision and the evidence behind it. The report never repeats a credential: output is redacted. */
export function renderReport(runs: QualificationRun[], env: QualificationEnv = {}): string {
  const decision = decideHarness(runs, env);
  const lines = ["# Harness qualification report", "", `decision: ${decision.harness}`, "", "## Reasons", ""];
  for (const reason of decision.reasons) lines.push(`- ${reason}`);
  lines.push("");
  for (const run of runs) {
    const result = evaluateQualification(run, env);
    lines.push(`## ${run.platform} — ${run.harness} ${run.version}`, "", `result: ${result.pass ? "pass" : "fail"}`, "");
    lines.push("| step | exit | observation | output |", "| --- | --- | --- | --- |");
    for (const id of ALL_STEPS) {
      const step = run.steps.find((candidate) => candidate.id === id);
      if (!step && OPTIONAL_STEPS.includes(id)) continue;
      const exit = step?.exitCode ?? "missing";
      lines.push(`| ${id} | ${exit} | ${observed(step?.observation)} | ${cell(step?.output ?? "")} |`);
    }
    for (const failure of result.failures) lines.push("", `- ${redactSecrets(failure)}`);
    lines.push("");
  }
  return lines.join("\n");
}

/** Fields a step may carry; anything else is refused rather than silently ignored. */
const STEP_FIELDS = new Set(["id", "output", "exitCode", "sessionId", "observation"]);

function checkStep(run: number, index: number, step: unknown): void {
  const where = `run ${run} step ${index}`;
  if (typeof step !== "object" || step === null || Array.isArray(step)) throw new Error(`${where} is not an object`);
  const record = step as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!STEP_FIELDS.has(key)) throw new Error(`${where} has unknown field ${key}`);
  }
  if (!nonEmptyString(record.id) || !ALL_STEPS.includes(record.id as StepId)) {
    throw new Error(`${where} has an unknown id ${JSON.stringify(record.id)}`);
  }
  if (typeof record.output !== "string") throw new Error(`${where} has no output`);
  if (record.exitCode !== null && typeof record.exitCode !== "number") {
    throw new Error(`${where} has an exitCode that is not a number or null`);
  }
  if (record.sessionId !== undefined && typeof record.sessionId !== "string") {
    throw new Error(`${where} has a sessionId that is not a string`);
  }
  if (record.observation !== undefined && (typeof record.observation !== "object" || record.observation === null || Array.isArray(record.observation))) {
    throw new Error(`${where} has an observation that is not an object`);
  }
}

/**
 * The runner writes evidence as `{ "runs": [...] }`; this reads it back so the judgement runs on the record, not on
 * a summary of it. Evidence that is not a run list, or a run with fields the judgement cannot read, is refused with
 * exit 2 — never judged as a pass, and never allowed to crash the judge.
 */
export function loadRuns(text: string): QualificationRun[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("evidence is not JSON");
  }
  const runs = (parsed as { runs?: unknown } | null)?.runs;
  if (!Array.isArray(runs)) throw new Error("evidence has no runs array");
  runs.forEach((run, index) => {
    if (typeof run !== "object" || run === null) throw new Error(`run ${index} has no steps`);
    const record = run as Record<string, unknown>;
    if (record.platform !== "mac-mini" && record.platform !== "windows") throw new Error(`run ${index} has no platform`);
    for (const field of ["harness", "version", "isolatedProfile", "globalProfile"] as const) {
      if (typeof record[field] !== "string") throw new Error(`run ${index} has no ${field}`);
    }
    for (const field of ["globalInstallDigestBefore", "globalInstallDigestAfter"] as const) {
      if (record[field] !== undefined && typeof record[field] !== "string") {
        throw new Error(`run ${index} has a ${field} that is not a string`);
      }
    }
    if (!Array.isArray(record.steps)) throw new Error(`run ${index} has no steps`);
    const seen = new Set<string>();
    record.steps.forEach((step, stepIndex) => {
      checkStep(index, stepIndex, step);
      const id = (step as { id: StepId }).id;
      if (seen.has(id)) throw new Error(`run ${index} has a duplicate step ${id}`);
      seen.add(id);
    });
  });
  return runs as QualificationRun[];
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) {
    console.error("usage: bun scripts/harness-qualification.ts <evidence.json>");
    process.exit(2);
  }
  let runs: QualificationRun[];
  try {
    runs = loadRuns(await Bun.file(path).text());
  } catch (error) {
    console.error(`harness qualification could not read evidence: ${error instanceof Error ? error.message : String(error)} (this is not a pass)`);
    process.exit(2);
  }
  console.log(renderReport(runs));
  process.exit(decideHarness(runs).harness === "pi" ? 0 : 1);
}
