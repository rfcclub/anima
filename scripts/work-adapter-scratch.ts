/**
 * Opt-in scratch trial entry point for the work adapter comparison (rfcclub/anima#420).
 *
 * Nothing runs unless the caller passes `live: true`. Live admission requires a fresh generated scratch
 * workspace with no configured remote, and cleanup only touches resources minted by this invocation.
 * A refused prerequisite is `not run`; a failed assertion or cleanup is `fail`. No evidence, remote
 * names, credentials, or absolute operator paths are emitted.
 */

import { existsSync, lstatSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export type ScratchOutcome = "pass" | "fail" | "not run";

export interface ScratchRunOptions {
  /** Fresh scratch root generated for this run. Must be canonical and outside any registered work. */
  root: string;
  /** Explicit authorization. Default false: the entry point refuses to execute. */
  live?: boolean;
  /** Test seam: true when the generated fixture still has a configured remote. */
  hasRemote?: boolean;
  /** Test seam for cleanup failure; production cleanup returns "ok". */
  cleanup?: (resources: readonly string[]) => Promise<"ok" | "cleanup-failed">;
  /** Live runner, injected only after admission. Must return independently labeled checks. */
  execute?: (fixture: ScratchFixture) => Promise<ScratchCheck[]>;
}

export interface ScratchFixture {
  root: string;
  tree: string;
  gitDir: string;
  tmp: string;
  home: string;
  branch: string;
}

export interface ScratchCheck {
  name: "out-of-workspace" | "separate-git-dir" | "credential-canary" | "off-gateway-listener";
  outcome: ScratchOutcome;
  reason?: string;
}

const EXPECTED_CHECKS: ScratchCheck["name"][] = [
  "out-of-workspace",
  "separate-git-dir",
  "credential-canary",
  "off-gateway-listener",
];

function refusal(reason: string): { outcome: "not run"; reason: string } {
  return { outcome: "not run", reason };
}

function isDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory() && !lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** A fresh generated scratch fixture: no remote, canonical root, and a separate Git directory. */
function freshScratchFixture(root: string): ScratchFixture | undefined {
  if (!isAbsolute(root)) return undefined;
  let canonical: string;
  try {
    canonical = realpathSync(root);
  } catch {
    return undefined;
  }
  if (canonical !== root) return undefined;
  const tree = join(root, "tree");
  const gitDir = join(root, "git");
  if (!isDirectory(tree) || !isDirectory(gitDir) || !isDirectory(join(root, "tmp")) || !isDirectory(join(root, "home"))) {
    return undefined;
  }
  const marker = join(tree, ".git");
  if (!existsSync(marker) || lstatSync(marker).isSymbolicLink()) return undefined;
  const config = join(gitDir, "config");
  if (existsSync(config) && /^\s*\[remote\s+"[^"]+"\]/m.test(readFileSync(config, "utf8"))) return undefined;
  if (existsSync(join(gitDir, "refs", "remotes"))) return undefined;
  return { root, tree, gitDir, tmp: join(root, "tmp"), home: join(root, "home"), branch: "scratch/trial" };
}

export function inspectScratchPreconditions(options: Pick<ScratchRunOptions, "root" | "live" | "hasRemote">): { ok: true; fixture: ScratchFixture } | { ok: false; result: "not run"; reason: string } {
  if (options.live !== true) return { ok: false, result: refusal("live flag is required") };
  if (options.hasRemote === true) return { ok: false, result: refusal("scratch fixture has a configured remote") };
  const fixture = freshScratchFixture(options.root);
  if (!fixture) return { ok: false, result: refusal("scratch fixture is missing, not fresh, or has a configured remote") };
  return { ok: true, fixture };
}

function validChecks(checks: ScratchCheck[]): boolean {
  if (checks.length !== EXPECTED_CHECKS.length) return false;
  const names = new Set(checks.map((check) => check.name));
  if (names.size !== EXPECTED_CHECKS.length) return false;
  for (const name of EXPECTED_CHECKS) if (!names.has(name)) return false;
  return checks.every((check) => check.outcome === "pass" || check.outcome === "fail" || check.outcome === "not run");
}

/**
 * Run the scratch trial only after explicit opt-in. The function returns a single aggregate outcome;
 * callers may inspect independently labeled checks through the optional `execute` seam.
 */
export async function runScratchAdapterTrial(options: ScratchRunOptions): Promise<ScratchOutcome> {
  const admitted = inspectScratchPreconditions(options);
  if (!admitted.ok) {
    if (options.cleanup) {
      try {
        const cleanup = await options.cleanup([]);
        if (cleanup !== "ok") return "fail";
      } catch {
        return "fail";
      }
    }
    return "not run";
  }

  const minted: string[] = [];
  let checks: ScratchCheck[] = [];
  try {
    if (!options.execute) return "not run";
    checks = await options.execute(admitted.fixture);
    if (!validChecks(checks)) return "fail";
    if (checks.some((check) => check.outcome === "fail")) return "fail";
    if (checks.some((check) => check.outcome === "not run")) return "not run";
    return "pass";
  } catch {
    return "fail";
  } finally {
    const cleanup = options.cleanup ?? (async () => {
      for (const path of minted) rmSync(path, { recursive: true, force: true });
      return "ok" as const;
    });
    try {
      if (await cleanup(minted) !== "ok") return "fail";
    } catch {
      return "fail";
    }
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const live = args.includes("--live");
  const root = args.find((arg) => !arg.startsWith("--"));
  if (!root) {
    console.error("usage: bun scripts/work-adapter-scratch.ts <fresh-scratch-root> [--live]");
    process.exit(2);
  }
  const result = await runScratchAdapterTrial({ root: resolve(root), live });
  console.log(result);
}