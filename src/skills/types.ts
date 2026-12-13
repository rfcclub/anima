/**
 * Core types for Agent Skills (agentskills.io specification).
 *
 * Skills are untrusted procedural instructions discovered from local directories
 * with zero network access and no automatic script execution.
 */

export type SkillScope = "project" | "user";

export interface SkillsConfig {
  /** Whether Agent Skills discovery and activation are enabled. Default false. */
  enabled?: boolean;
  /** Project-level skill root directories (scanned ONLY when trustedWorkspace === true). */
  projectDirs?: string[];
  /** User-level skill root directories. */
  userDirs?: string[];
  /** Explicit allowlist of skill names. Required in clean profiles (work/review) to load any skill. */
  enabledSkills?: string[];
  /** Must be true to load project-level skills from projectDirs. Default false. */
  trustedWorkspace?: boolean;
  /** Clean profile (work/review/headless): loads ONLY skills listed in enabledSkills (0 by default). */
  cleanProfile?: boolean;
}

export interface SkillFrontmatter {
  name: string;
  description: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  /** Advisory only — never widens configured ToolPolicy or work tool grants. */
  allowedTools?: string[];
}

export interface SkillEntry {
  name: string;
  description: string;
  dir: string;
  skillFile: string;
  scope: SkillScope;
  sourceRoot: string;
  frontmatter: SkillFrontmatter;
}

export type SkillWarningCode =
  | "missing_frontmatter"
  | "malformed_yaml"
  | "invalid_name"
  | "name_mismatch"
  | "invalid_description"
  | "invalid_compatibility"
  | "invalid_field"
  | "symlink_escape"
  | "read_error";

export interface SkillWarning {
  path: string;
  code: SkillWarningCode;
  message: string;
}

export interface SkillCollisionEndpoint {
  scope: SkillScope;
  dir: string;
  skillFile: string;
}

export interface SkillCollision {
  name: string;
  winner: SkillCollisionEndpoint;
  loser: SkillCollisionEndpoint;
  message: string;
}

export interface SkillDiscoveryResult {
  skills: SkillEntry[];
  warnings: SkillWarning[];
  collisions: SkillCollision[];
}

export interface SkillResourceList {
  scripts: string[];
  references: string[];
  assets: string[];
}

export interface ActivatedSkill {
  name: string;
  description: string;
  scope: SkillScope;
  dir: string;
  skillFile: string;
  body: string;
  resources: SkillResourceList;
  /** Advisory only — never widens configured ToolPolicy or work tool grants. */
  allowedTools?: string[];
  activatedBy: "tool" | "user";
}

export interface SkillActivationResult {
  ok: boolean;
  alreadyActive: boolean;
  skill?: ActivatedSkill;
  formatted?: string;
  error?: string;
}
