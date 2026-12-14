import { readdir, realpath, stat, readFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { parseSkillMarkdown } from "./frontmatter";
import type {
  SkillCollision,
  SkillDiscoveryResult,
  SkillEntry,
  SkillResourceList,
  SkillScope,
  SkillWarning,
} from "./types";

const SKILL_FILE_NAME = "SKILL.md";
const RESOURCE_DIRS = ["scripts", "references", "assets"] as const;

export interface DiscoverSkillsOptions {
  projectDirs?: string[];
  userDirs?: string[];
  /** Must be true to scan projectDirs. Default false. */
  trustedWorkspace?: boolean;
  /** When true, only skills listed in enabledSkills are loaded (0 by default). */
  cleanProfile?: boolean;
  /** Explicit allowlist of skill names. */
  enabledSkills?: string[];
}

/**
 * Returns true if `candidate` is strictly inside `root` (both expected to be resolved realpaths).
 */
export function isPathInside(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function toPosixRelative(root: string, fullPath: string): string {
  return relative(root, fullPath).split(sep).join("/");
}

async function scanRoot(
  rootDir: string,
  scope: SkillScope,
  byName: Map<string, SkillEntry>,
  warnings: SkillWarning[],
  collisions: SkillCollision[],
): Promise<void> {
  let realRoot: string;
  try {
    realRoot = await realpath(rootDir);
    const rootStat = await stat(realRoot);
    if (!rootStat.isDirectory()) return;
  } catch {
    // Missing or unreadable configured skill root is skipped quietly.
    return;
  }

  let dirEntries;
  try {
    dirEntries = await readdir(realRoot, { withFileTypes: true });
  } catch (err) {
    warnings.push({
      path: realRoot,
      code: "read_error",
      message: `Failed to read skill directory ${realRoot}: ${err instanceof Error ? err.message : String(err)}`,
    });
    return;
  }

  dirEntries.sort((a, b) => a.name.localeCompare(b.name));

  for (const dirent of dirEntries) {
    if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;

    const candidateDir = join(realRoot, dirent.name);
    let realSkillDir: string;
    try {
      realSkillDir = await realpath(candidateDir);
    } catch (err) {
      warnings.push({
        path: candidateDir,
        code: "read_error",
        message: `Skipped skill entry ${candidateDir}: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    if (!isPathInside(realSkillDir, realRoot)) {
      warnings.push({
        path: candidateDir,
        code: "symlink_escape",
        message: `Skipped skill at ${candidateDir}: symlink target resolves outside root ${realRoot}`,
      });
      continue;
    }

    let skillDirStat;
    try {
      skillDirStat = await stat(realSkillDir);
    } catch {
      continue;
    }
    if (!skillDirStat.isDirectory()) continue;

    const candidateSkillFile = join(realSkillDir, SKILL_FILE_NAME);
    let realSkillFile: string;
    try {
      realSkillFile = await realpath(candidateSkillFile);
    } catch {
      // Directory without SKILL.md is not a skill.
      continue;
    }

    if (!isPathInside(realSkillFile, realSkillDir)) {
      warnings.push({
        path: candidateSkillFile,
        code: "symlink_escape",
        message: `Skipped skill at ${candidateSkillFile}: SKILL.md symlink resolves outside skill directory ${realSkillDir}`,
      });
      continue;
    }

    let content: string;
    try {
      content = await readFile(realSkillFile, "utf-8");
    } catch (err) {
      warnings.push({
        path: realSkillFile,
        code: "read_error",
        message: `Skipped skill at ${realSkillFile}: failed to read file (${err instanceof Error ? err.message : String(err)})`,
      });
      continue;
    }

    const parsed = parseSkillMarkdown(content, realSkillFile, dirent.name);
    if (!parsed.ok) {
      warnings.push(parsed.warning);
      continue;
    }

    const entry: SkillEntry = {
      name: parsed.frontmatter.name,
      description: parsed.frontmatter.description,
      dir: realSkillDir,
      skillFile: realSkillFile,
      scope,
      sourceRoot: realRoot,
      frontmatter: parsed.frontmatter,
    };

    const existing = byName.get(entry.name);
    if (existing) {
      collisions.push({
        name: entry.name,
        winner: {
          scope: existing.scope,
          dir: existing.dir,
          skillFile: existing.skillFile,
        },
        loser: {
          scope: entry.scope,
          dir: entry.dir,
          skillFile: entry.skillFile,
        },
        message: `Skill name collision for "${entry.name}": kept ${existing.scope} skill (${existing.skillFile}), ignored ${entry.scope} skill (${entry.skillFile})`,
      });
      continue;
    }

    byName.set(entry.name, entry);
  }
}

/**
 * Discovers valid Agent Skills in deterministic project-before-user order.
 *
 * - Project directories are scanned ONLY when `trustedWorkspace === true`.
 * - Clean profiles (`cleanProfile === true`) expose ONLY skills listed in `enabledSkills` (0 by default).
 * - Zero network calls; never executes scripts or reads bundled resources.
 */
export async function discoverSkills(options: DiscoverSkillsOptions): Promise<SkillDiscoveryResult> {
  const byName = new Map<string, SkillEntry>();
  const warnings: SkillWarning[] = [];
  const collisions: SkillCollision[] = [];

  if (options.trustedWorkspace === true && options.projectDirs) {
    for (const dir of options.projectDirs) {
      await scanRoot(dir, "project", byName, warnings, collisions);
    }
  }

  if (options.userDirs) {
    for (const dir of options.userDirs) {
      await scanRoot(dir, "user", byName, warnings, collisions);
    }
  }

  let skills = Array.from(byName.values());

  if (options.cleanProfile === true) {
    const allowlist = new Set(options.enabledSkills ?? []);
    skills = skills.filter((skill) => allowlist.has(skill.name));
  } else if (options.enabledSkills !== undefined) {
    const allowlist = new Set(options.enabledSkills);
    skills = skills.filter((skill) => allowlist.has(skill.name));
  }

  return { skills, warnings, collisions };
}

async function walkResourceDir(
  dir: string,
  realSkillDir: string,
  visitedDirs: Set<string>,
  results: string[],
): Promise<void> {
  let realDir: string;
  try {
    realDir = await realpath(dir);
  } catch {
    return;
  }

  if (!isPathInside(realDir, realSkillDir)) return;
  if (visitedDirs.has(realDir)) return;
  visitedDirs.add(realDir);

  let entries;
  try {
    entries = await readdir(realDir, { withFileTypes: true });
  } catch {
    return;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const candidate = join(realDir, entry.name);
    let realTarget: string;
    try {
      realTarget = await realpath(candidate);
    } catch {
      continue;
    }

    if (!isPathInside(realTarget, realSkillDir)) continue;

    let targetStat;
    try {
      targetStat = await stat(realTarget);
    } catch {
      continue;
    }

    if (targetStat.isDirectory()) {
      await walkResourceDir(realTarget, realSkillDir, visitedDirs, results);
    } else if (targetStat.isFile()) {
      results.push(toPosixRelative(realSkillDir, realTarget));
    }
  }
}

/**
 * Lists relative POSIX resource paths under `scripts/`, `references/`, and `assets/`
 * on demand without reading file contents or executing any scripts.
 */
export async function listSkillResources(skillDir: string): Promise<SkillResourceList> {
  const result: SkillResourceList = {
    scripts: [],
    references: [],
    assets: [],
  };

  let realSkillDir: string;
  try {
    realSkillDir = await realpath(skillDir);
  } catch {
    return result;
  }

  const visitedDirs = new Set<string>([realSkillDir]);
  for (const bucket of RESOURCE_DIRS) {
    const bucketPath = join(realSkillDir, bucket);
    await walkResourceDir(bucketPath, realSkillDir, visitedDirs, result[bucket]);
    result[bucket].sort((a, b) => a.localeCompare(b));
  }

  return result;
}
