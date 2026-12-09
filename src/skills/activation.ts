/**
 * The activation tool: how a turn loads the body of a skill that was served as a
 * catalog line. A skill only becomes on-demand when the turn that receives the
 * catalog line also offers this tool and can answer it — otherwise the body
 * would be gone with nothing left to load it (#685 review, P1).
 */
import type { ProviderToolDefinition } from "../providers/interface";

/** Name of the tool a turn must call to load a skill's body. */
export const ACTIVATE_TOOL = "activate_skill";

/** One skill this turn served as a catalog line. */
export interface ServedSkill {
  name: string;
  description: string;
  /** The body, kept so activation does not have to read the file again. */
  body: string;
}

/** The skills a turn may activate in this turn, and how to read one's body. */
export interface SkillCatalog {
  /** The skills this turn served as catalog lines. Anything else is refused. */
  names: readonly string[];
  /** The skill body, or null when the skill file cannot be read. */
  body(name: string): Promise<string | null>;
}

/**
 * Collects the catalog lines an expansion serves. The session passes one into
 * cartridge expansion, then offers the activation tool exactly when it holds at
 * least one line — so a line can never appear without a way to load its body.
 */
export interface SkillCatalogBuilder {
  add(skill: ServedSkill): void;
  /** Whether any skill was served on demand in this turn. */
  readonly empty: boolean;
  /** The catalog for the tool and the executor, or undefined when nothing was served. */
  build(): SkillCatalog | undefined;
}

export function createSkillCatalogBuilder(): SkillCatalogBuilder {
  const served = new Map<string, ServedSkill>();
  return {
    add(skill) {
      served.set(skill.name, skill);
    },
    get empty() {
      return served.size === 0;
    },
    build() {
      if (served.size === 0) return undefined;
      return {
        names: [...served.keys()],
        async body(name) {
          return served.get(name)?.body ?? null;
        },
      };
    },
  };
}

/** The tool definition offered to a turn that carries at least one catalog line. */
export function activationToolDefinition(catalog: SkillCatalog): ProviderToolDefinition {
  return {
    name: ACTIVATE_TOOL,
    description:
      "Load the body of a skill listed in the catalog. Call this before following the skill.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "The skill name from the catalog.",
          ...(catalog.names.length > 0 ? { enum: [...catalog.names] } : {}),
        },
      },
      required: ["name"],
    },
  };
}

/**
 * Answer an activation call. Only a skill this turn actually served as a
 * catalog line can be loaded: a name outside that set is refused, so the tool
 * can never turn into a way to read arbitrary files.
 */
export async function activateSkill(
  catalog: SkillCatalog | undefined,
  args: Record<string, unknown>,
): Promise<string> {
  if (!catalog) return "Error: no skill is on demand in this turn";
  const name = typeof args.name === "string" ? args.name : "";
  if (!name) return "Error: missing skill name";
  if (!catalog.names.includes(name)) {
    return `Error: skill "${name}" is not on demand in this turn`;
  }
  const body = await catalog.body(name);
  return body ?? `Error: skill "${name}" could not be read`;
}
