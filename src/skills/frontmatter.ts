import yaml from "js-yaml";
import type { SkillFrontmatter, SkillWarning } from "./types";

const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;
const MAX_COMPATIBILITY_LENGTH = 500;

export type ParseSkillResult =
  | { ok: true; frontmatter: SkillFrontmatter; body: string }
  | { ok: false; warning: SkillWarning };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extracts raw YAML frontmatter and markdown body from a SKILL.md document.
 */
function extractFrontmatterBlock(content: string): { rawYaml: string; body: string } | null {
  const normalized = content.replace(/^\uFEFF/, "");
  const match = normalized.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/);
  if (!match) {
    return null;
  }
  return {
    rawYaml: match[1] ?? "",
    body: (match[2] ?? "").replace(/^\r?\n/, ""),
  };
}

/**
 * Lenient normalizer allowed by the Agent Skills client implementation guide:
 * quotes unquoted top-level scalar values that contain colons (e.g. `description: Step 1: check config`).
 */
export function normalizeUnquotedYamlColons(rawYaml: string): string {
  const lines = rawYaml.split(/\r?\n/);
  return lines
    .map((line) => {
      const match = line.match(/^([A-Za-z0-9_-]+):([ \t]+)(.+)$/);
      if (!match) return line;
      const [, key, spacing, rawValue] = match;
      const trimmed = rawValue!.trim();
      if (trimmed.length === 0) return line;
      // Leave already-quoted strings, flow collections, block scalars, anchors, and tags untouched.
      if (/^["'[{|>!&*]/.test(trimmed)) return line;
      // Only quote when an unquoted colon would otherwise trigger a YAML mapping error.
      if (!trimmed.includes(": ") && !trimmed.endsWith(":")) return line;
      return `${key}:${spacing}${JSON.stringify(trimmed)}`;
    })
    .join("\n");
}

function parseYamlLenient(rawYaml: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: yaml.load(rawYaml) };
  } catch (firstErr) {
    const normalized = normalizeUnquotedYamlColons(rawYaml);
    if (normalized !== rawYaml) {
      try {
        return { ok: true, value: yaml.load(normalized) };
      } catch (secondErr) {
        return {
          ok: false,
          error: secondErr instanceof Error ? secondErr.message : String(secondErr),
        };
      }
    }
    return {
      ok: false,
      error: firstErr instanceof Error ? firstErr.message : String(firstErr),
    };
  }
}

function parseAllowedTools(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  if (typeof raw === "string") {
    return raw
      .split(/\s+/)
      .map((token) => token.trim())
      .filter((token) => token.length > 0);
  }
  if (Array.isArray(raw) && raw.every((item) => typeof item === "string")) {
    return raw.map((token) => token.trim()).filter((token) => token.length > 0);
  }
  return null;
}

function parseMetadata(raw: unknown): Record<string, string> | null {
  if (!isPlainRecord(raw)) return null;
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === "string") {
      out[key] = val;
    } else if (typeof val === "number" || typeof val === "boolean") {
      out[key] = String(val);
    } else {
      return null;
    }
  }
  return out;
}

/**
 * Parses and validates a SKILL.md file against the agentskills.io specification.
 * Returns a warning naming `skillFile` whenever the skill is malformed or invalid.
 */
export function parseSkillMarkdown(
  content: string,
  skillFile: string,
  expectedDirName: string,
): ParseSkillResult {
  const extracted = extractFrontmatterBlock(content);
  if (!extracted) {
    return {
      ok: false,
      warning: {
        path: skillFile,
        code: "missing_frontmatter",
        message: `Skipped skill at ${skillFile}: missing YAML frontmatter block delimited by ---`,
      },
    };
  }

  const parsed = parseYamlLenient(extracted.rawYaml);
  if (!parsed.ok) {
    return {
      ok: false,
      warning: {
        path: skillFile,
        code: "malformed_yaml",
        message: `Skipped skill at ${skillFile}: malformed YAML frontmatter (${parsed.error})`,
      },
    };
  }

  if (!isPlainRecord(parsed.value)) {
    return {
      ok: false,
      warning: {
        path: skillFile,
        code: "malformed_yaml",
        message: `Skipped skill at ${skillFile}: YAML frontmatter must be a key-value mapping`,
      },
    };
  }

  const record = parsed.value;

  // Validate required `name`
  const name = record.name;
  if (typeof name !== "string" || name.length === 0 || name.length > MAX_NAME_LENGTH || !SKILL_NAME_PATTERN.test(name)) {
    return {
      ok: false,
      warning: {
        path: skillFile,
        code: "invalid_name",
        message: `Skipped skill at ${skillFile}: invalid name "${String(name ?? "")}" (must be 1-${MAX_NAME_LENGTH} lowercase alphanumeric/single-hyphen chars)`,
      },
    };
  }

  if (name !== expectedDirName) {
    return {
      ok: false,
      warning: {
        path: skillFile,
        code: "name_mismatch",
        message: `Skipped skill at ${skillFile}: frontmatter name "${name}" does not match parent directory "${expectedDirName}"`,
      },
    };
  }

  // Validate required `description`
  const description = record.description;
  if (
    typeof description !== "string" ||
    description.trim().length === 0 ||
    description.length > MAX_DESCRIPTION_LENGTH
  ) {
    return {
      ok: false,
      warning: {
        path: skillFile,
        code: "invalid_description",
        message: `Skipped skill at ${skillFile}: description must be a non-empty string of at most ${MAX_DESCRIPTION_LENGTH} characters`,
      },
    };
  }

  // Validate optional `license`
  let license: string | undefined;
  if (record.license !== undefined && record.license !== null) {
    if (typeof record.license !== "string") {
      return {
        ok: false,
        warning: {
          path: skillFile,
          code: "invalid_field",
          message: `Skipped skill at ${skillFile}: license must be a string`,
        },
      };
    }
    license = record.license;
  }

  // Validate optional `compatibility`
  let compatibility: string | undefined;
  if (record.compatibility !== undefined && record.compatibility !== null) {
    if (typeof record.compatibility !== "string" || record.compatibility.length > MAX_COMPATIBILITY_LENGTH) {
      return {
        ok: false,
        warning: {
          path: skillFile,
          code: "invalid_compatibility",
          message: `Skipped skill at ${skillFile}: compatibility must be a string of at most ${MAX_COMPATIBILITY_LENGTH} characters`,
        },
      };
    }
    compatibility = record.compatibility;
  }

  // Validate optional `metadata`
  let metadata: Record<string, string> | undefined;
  if (record.metadata !== undefined && record.metadata !== null) {
    const parsedMeta = parseMetadata(record.metadata);
    if (!parsedMeta) {
      return {
        ok: false,
        warning: {
          path: skillFile,
          code: "invalid_field",
          message: `Skipped skill at ${skillFile}: metadata must be a mapping of string keys to scalar values`,
        },
      };
    }
    metadata = parsedMeta;
  }

  // Validate optional advisory `allowed-tools`
  let allowedTools: string[] | undefined;
  const rawAllowedTools = record["allowed-tools"];
  if (rawAllowedTools !== undefined && rawAllowedTools !== null) {
    const parsedTools = parseAllowedTools(rawAllowedTools);
    if (!parsedTools) {
      return {
        ok: false,
        warning: {
          path: skillFile,
          code: "invalid_field",
          message: `Skipped skill at ${skillFile}: allowed-tools must be a space-delimited string or string array`,
        },
      };
    }
    if (parsedTools.length > 0) {
      allowedTools = parsedTools;
    }
  }

  const frontmatter: SkillFrontmatter = {
    name,
    description: description.trim(),
    ...(license !== undefined ? { license } : {}),
    ...(compatibility !== undefined ? { compatibility } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(allowedTools !== undefined ? { allowedTools } : {}),
  };

  return {
    ok: true,
    frontmatter,
    body: extracted.body,
  };
}
