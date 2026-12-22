/**
 * Freshness check for the committed project orientation heads.
 *
 * Each head records the repository paths it was written from and its date
 * (scripts/claude/orientation.ts). This check reads the current date of exactly
 * those paths from a local checkout, when one can be found, and reports every
 * head whose source is newer than the recorded date. It never edits a head:
 * a stale report is the signal to review the repository and rewrite the head.
 *
 *   bun scripts/claude/orientation-freshness.ts                    report only, exit 0
 *   bun scripts/claude/orientation-freshness.ts --check --root ..   exit 1 on a stale head
 *
 * A source that cannot be read (no checkout, no git history) is reported as
 * "unverified": the head already tells the agent to search before relying on it.
 * This command reads local files only and calls no network service.
 */
import { existsSync, readdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { ORIENTATIONS, orientationFreshness, orientationWarning, type Freshness, type Orientation } from "./orientation.ts";

export type FreshnessReport =
  | { project: string; status: "current" }
  | { project: string; status: "stale"; message: string }
  | { project: string; status: "unverified"; reason: string };

export interface FreshnessOptions {
  /** Directories to search for a checkout of each project (each is checked as `<root>/<repository>`). */
  roots: string[];
  /**
   * Where every project's checkout is, bypassing the search. Used by callers
   * that already know the layout (tests, a scheduled job).
   */
  checkout?(repository: string): string | undefined;
  /** Date lookup for a repository path; defaults to git's last commit date for that path. */
  sourceDate?(repositoryPath: string, file: string): string | undefined;
}

/** The newest commit date of exactly the paths a head declares it was written from; undefined when unreadable. */
export function newestSourceDate(orientation: Orientation, options: FreshnessOptions): string | undefined {
  const readDate = options.sourceDate ?? gitSourceDate;
  let newest: string | undefined;
  for (const check of orientation.checks) {
    const path = options.checkout?.(check.repository) ?? locate(check.repository, options.roots);
    if (!path) return undefined;
    const date = readDate(path, check.path);
    if (!date) return undefined;
    if (!newest || date > newest) newest = date;
  }
  return orientation.checks.length === 0 ? undefined : newest;
}

function gitSourceDate(repositoryPath: string, file: string): string | undefined {
  const result = Bun.spawnSync(["git", "-C", repositoryPath, "log", "-1", "--format=%cs", "--", file], { stderr: "ignore" });
  if (result.exitCode !== 0) return undefined;
  const date = result.stdout.toString().trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined;
}

function locate(repository: string, roots: string[]): string | undefined {
  // A checkout of the repository itself, or a work directory named after it
  // (the workspace layout keeps `<root>/<repository>/w<hash>/tree`).
  for (const root of roots) {
    if (!existsSync(root)) continue;
    // The root itself may be the checkout (the current project), a parent that
    // holds `<repository>`, or a workspace that holds `<repository>/<work>/tree`.
    if (basename(root) === repository && existsSync(join(root, ".git"))) return root;
    const direct = resolve(root, repository);
    if (existsSync(join(direct, ".git"))) return direct;
    // One level of work directories (`<root>/<repository>/<work>/tree`), the
    // layout the work harness uses. Plain readdir keeps this independent of glob
    // brace and symlink behaviour.
    let entries: string[] = [];
    try {
      entries = readdirSync(direct);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(direct, entry, "tree");
      if (existsSync(join(path, ".git"))) return path;
    }
  }
  return undefined;
}

export function checkFreshness(orientations: readonly Orientation[], options: FreshnessOptions): FreshnessReport[] {
  const readDate = options.sourceDate ?? gitSourceDate;
  return orientations.map((orientation): FreshnessReport => {
    if (orientation.checks.length === 0) {
      return { project: orientation.project, status: "unverified", reason: "no source file is recorded" };
    }
    // Follow exactly the paths the head says it was written from: a change to
    // any of them makes the head stale, so a file it never read cannot mask one
    // it did (the earlier check passed orca on a README the head never saw).
    let newest: string | undefined;
    for (const check of orientation.checks) {
      const path = options.checkout?.(check.repository) ?? locate(check.repository, options.roots);
      if (!path) {
        return { project: orientation.project, status: "unverified", reason: `no checkout of ${check.repository} was found` };
      }
      const date = readDate(path, check.path);
      if (!date) {
        return {
          project: orientation.project,
          status: "unverified",
          reason: `${check.path} has no readable date in ${basename(path)}`,
        };
      }
      if (!newest || date > newest) newest = date;
    }
    const message = orientationWarning(orientation, newest);
    return message ? { project: orientation.project, status: "stale", message } : { project: orientation.project, status: "current" };
  });
}

/**
 * The freshness resolver the production hook uses: for each head, the newest
 * commit date of exactly the paths it declares, resolved from the current
 * checkout and its parents. Memoized per process because the hook runs per turn.
 * A source that cannot be read stays "unknown", so the hook fails open.
 */
export function observedFreshness(options?: Partial<FreshnessOptions>): (orientation: Orientation) => Freshness {
  const resolved = new Map<string, Freshness>();
  const searchRoots = options?.roots ?? roots([]);
  return (orientation) => {
    const cached = resolved.get(orientation.project);
    if (cached) return cached;
    let freshness: Freshness = "unknown";
    try {
      const newest = newestSourceDate(orientation, { ...options, roots: searchRoots });
      freshness = orientationFreshness(orientation, newest);
    } catch {
      freshness = "unknown";
    }
    resolved.set(orientation.project, freshness);
    return freshness;
  };
}

function roots(args: string[]): string[] {
  const explicit = args.flatMap((arg) => (arg.startsWith("--root=") ? [arg.slice("--root=".length)] : []));
  const index = args.indexOf("--root");
  if (index >= 0 && args[index + 1]) explicit.push(args[index + 1]);
  if (explicit.length > 0) return explicit.map((root) => resolve(root));
  const fromEnv = Bun.env.ORIENTATION_SOURCE_ROOTS?.split(":").filter(Boolean) ?? [];
  // Default: the current checkout, its parent, and the workspace above them.
  const cwd = process.cwd();
  return [...fromEnv.map((root) => resolve(root)), cwd, resolve(cwd, ".."), resolve(cwd, "../..")];
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const reports = checkFreshness(ORIENTATIONS, { roots: roots(args) });
  for (const report of reports) {
    if (report.status === "stale") console.log(`WARN stale orientation: ${report.message}`);
    else if (report.status === "unverified") console.log(`note unverified orientation: ${report.project} (${report.reason})`);
    else console.log(`ok current orientation: ${report.project}`);
  }
  if (args.includes("--check") && reports.some((report) => report.status === "stale")) process.exitCode = 1;
}
