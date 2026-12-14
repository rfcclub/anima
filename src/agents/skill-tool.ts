import type { ProviderToolDefinition } from "../providers/interface";
import {
  discoverSkills,
  SkillSessionManager,
  type SkillCollision,
  type SkillsConfig,
  type SkillWarning,
} from "../skills";

export const ACTIVATE_SKILL_TOOL_NAME = "activate_skill";

export const ACTIVATE_SKILL_DEFINITION: ProviderToolDefinition = {
  name: ACTIVATE_SKILL_TOOL_NAME,
  description:
    "Activate a discovered Agent Skill by name to load its instructions and list its bundled resource paths (read-only; never executes scripts or widens tool permissions).",
  parameters: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "The exact skill name from the skill catalog.",
      },
    },
    required: ["name"],
  },
};

export interface ResolvedSkillSession {
  session: SkillSessionManager;
  warnings: SkillWarning[];
  collisions: SkillCollision[];
}

export async function resolveSkillSessionFromConfig(
  config: SkillsConfig | undefined,
  defaults?: { cleanProfile?: boolean },
): Promise<ResolvedSkillSession | undefined> {
  if (!config?.enabled) return undefined;
  const discovery = await discoverSkills({
    projectDirs: config.projectDirs,
    userDirs: config.userDirs,
    trustedWorkspace: config.trustedWorkspace === true,
    cleanProfile: config.cleanProfile ?? defaults?.cleanProfile,
    enabledSkills: config.enabledSkills,
  });
  return {
    session: new SkillSessionManager(discovery.skills),
    warnings: discovery.warnings,
    collisions: discovery.collisions,
  };
}

export function formatSkillsPromptSection(skillSession: SkillSessionManager | undefined): string {
  if (!skillSession) return "";
  const parts: string[] = [];
  const catalog = skillSession.formatCatalog();
  if (catalog) parts.push(catalog);
  const active = skillSession.formatActivatedSkillsPrompt();
  if (active) parts.push(active);
  return parts.join("\n\n");
}

export async function executeActivateSkillTool(
  skillSession: SkillSessionManager,
  rawArgs: string,
): Promise<{ text: string; ok: boolean }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArgs);
  } catch {
    return { text: "Error: invalid JSON arguments for activate_skill", ok: false };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { text: "Error: activate_skill arguments must be an object with a string 'name' field", ok: false };
  }
  const name = (parsed as Record<string, unknown>).name;
  if (typeof name !== "string" || name.trim().length === 0) {
    return { text: "Error: activate_skill requires a non-empty string 'name'", ok: false };
  }
  const result = await skillSession.activate(name.trim(), "tool");
  if (!result.ok) {
    return { text: `Error: ${result.error ?? `failed to activate skill "${name}"`}`, ok: false };
  }
  return { text: result.formatted ?? "", ok: true };
}
