/**
 * The host's remote full-suite step (anima #1245). A work session never runs the whole test suite on the agent host;
 * it asks the host, which runs the suite for one commit on a configured build machine and returns the outcome.
 *
 * The machine is host configuration: a JSON file named by ANIMA_REMOTE_SUITE_CONFIG, outside the repository. Its
 * `command` is an argument list in which `{commit}` is replaced by the commit. The session sees only the outcome text,
 * never the configuration. Runs on one host are serialized, and only a small number may wait, so they cannot pile up.
 */

import { readFileSync } from "node:fs";

export interface RemoteSuiteConfig {
  /** Program and arguments that run the suite for a commit and print the test output; `{commit}` is replaced. */
  command: string[];
  /** Wall limit of one run. Default 20 minutes. */
  timeoutMs?: number;
  /** Exit codes that mean the machine could not be reached (not that tests failed). Default [255]. */
  unavailableExitCodes?: number[];
}

export interface RemoteRunResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
}

/** Runs one remote command. It may throw when the machine cannot be started or reached. */
export type RemoteRunner = (argv: string[], opts: { timeoutMs: number; signal?: AbortSignal }) => Promise<RemoteRunResult>;

export type RemoteSuiteResult =
  | { kind: "pass" }
  | { kind: "fail"; failing: string[]; detail: string }
  | { kind: "timeout"; timeoutMs: number }
  | { kind: "unavailable"; reason: string }
  | { kind: "not-configured" }
  | { kind: "busy" }
  | { kind: "invalid-commit" };

const DEFAULT_TIMEOUT_MS = 20 * 60_000;
const COMMIT = /^[0-9a-f]{7,40}$/;
const MAX_FAILING = 50;
const MAX_DETAIL = 2000;

/** Reads the host configuration, or null when none is set or it is unusable. */
export function loadRemoteSuiteConfig(env: Record<string, string | undefined> = process.env): RemoteSuiteConfig | null {
  const path = env.ANIMA_REMOTE_SUITE_CONFIG;
  if (!path) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<RemoteSuiteConfig>;
    if (!Array.isArray(parsed.command) || parsed.command.length === 0 || !parsed.command.every((w) => typeof w === "string")) return null;
    return parsed as RemoteSuiteConfig;
  } catch {
    return null;
  }
}

/** Names of failing tests in bun's output: lines that start with `(fail)`. */
export function failingTests(output: string): string[] {
  const names: string[] = [];
  for (const line of output.split("\n")) {
    const m = /^\(fail\)\s+(.*?)(?:\s+\[[\d.]+m?s\])?\s*$/.exec(line);
    if (m && !names.includes(m[1]!)) names.push(m[1]!);
    if (names.length >= MAX_FAILING) break;
  }
  return names;
}

export function classifyRun(config: RemoteSuiteConfig, run: RemoteRunResult): RemoteSuiteResult {
  if (run.timedOut) return { kind: "timeout", timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS };
  if (run.exitCode === null) return { kind: "unavailable", reason: "the remote command did not exit normally" };
  if ((config.unavailableExitCodes ?? [255]).includes(run.exitCode)) return { kind: "unavailable", reason: "the build machine could not be reached" };
  const failing = failingTests(run.output);
  // Only a clean exit with no failing test is a pass.
  if (run.exitCode === 0 && failing.length === 0) return { kind: "pass" };
  return { kind: "fail", failing, detail: run.output.slice(-MAX_DETAIL) };
}

export interface RemoteSuite {
  run(commit: string, signal?: AbortSignal): Promise<RemoteSuiteResult>;
}

/** One remote run at a time per host; at most `maxWaiting` more may queue, the rest are told the machine is busy. */
export function createRemoteSuite(input: { config: RemoteSuiteConfig | null; runner: RemoteRunner; maxWaiting?: number }): RemoteSuite {
  const maxWaiting = input.maxWaiting ?? 1;
  let tail: Promise<unknown> = Promise.resolve();
  let pending = 0; // running plus waiting

  const runOne = async (config: RemoteSuiteConfig, commit: string, signal?: AbortSignal): Promise<RemoteSuiteResult> => {
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const argv = config.command.map((w) => w.split("{commit}").join(commit));
    try {
      return classifyRun(config, await input.runner(argv, { timeoutMs, ...(signal ? { signal } : {}) }));
    } catch {
      // The reason is not passed on: it could carry host names or key paths.
      return { kind: "unavailable", reason: "the build machine could not be started or reached" };
    }
  };

  return {
    async run(commit, signal) {
      if (!input.config) return { kind: "not-configured" };
      if (!COMMIT.test(commit)) return { kind: "invalid-commit" };
      if (pending > maxWaiting) return { kind: "busy" };
      pending++;
      const config = input.config;
      const result = tail.then(() => runOne(config, commit, signal));
      tail = result.catch(() => undefined);
      try {
        return await result;
      } finally {
        pending--;
      }
    },
  };
}

/** The text a session receives. It starts with PASS only for a real pass. */
export function formatRemoteSuite(result: RemoteSuiteResult): string {
  switch (result.kind) {
    case "pass": return "PASS: the full suite passed on the build machine.";
    case "fail": {
      const names = result.failing.length > 0 ? `\nFailing tests:\n${result.failing.map((n) => `- ${n}`).join("\n")}` : `\n${result.detail}`;
      return `FAIL: the full suite failed on the build machine.${names}`;
    }
    case "timeout": return `TIMEOUT: the full suite did not finish within ${Math.round(result.timeoutMs / 1000)}s. This is not a pass.`;
    case "unavailable": return `UNAVAILABLE: ${result.reason}. The suite did not run. This is not a pass; CI runs the full suite on the pull request.`;
    case "not-configured": return "NOT CONFIGURED: this host has no build machine. The full suite runs in CI on the pull request.";
    case "busy": return "BUSY: a remote run is already waiting. Try again later; CI runs the full suite on the pull request.";
    case "invalid-commit": return "ERROR: the commit must be 7 to 40 hex digits.";
  }
}

/** The default runner: starts the configured command on the host and captures its output. */
export const spawnRemoteRunner: RemoteRunner = async (argv, opts) => {
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; proc.kill(); }, opts.timeoutMs);
  const onAbort = () => proc.kill();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const exitCode = await proc.exited;
    return { exitCode: timedOut ? null : exitCode, output: `${out}\n${err}`, timedOut };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
};
