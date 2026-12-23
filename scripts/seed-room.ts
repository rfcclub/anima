#!/usr/bin/env bun
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import yaml from "js-yaml";
import { loadRoomConfig, type BootConfig, type ProviderType } from "../src/config/types";
import { MaturationLedger } from "../src/continuity/maturation";
import { AllowlistEnforcement } from "../src/evaluation/allowlist";

interface AgentDefaults {
  label: string;
  provider: ProviderType;
  model: string;
  boot: BootConfig;
  allowedTools: string[];
}

const DEFAULT_PROVIDER: ProviderType = "claude";
const DEFAULT_MODEL = "claude-3-5-sonnet-20241022";
const DEFAULT_TOOLS = ["read", "grep", "glob"];

const cap = (value: string) => (value ? value.charAt(0).toUpperCase() + value.slice(1) : value);

function defaultsFor(label: string, boot: BootConfig): AgentDefaults {
  return { label, provider: DEFAULT_PROVIDER, model: DEFAULT_MODEL, boot, allowedTools: [...DEFAULT_TOOLS] };
}

export interface RosterEntry {
  name?: string;
  bootSequence?: string[];
  bootFiles?: {
    soul?: string;
    additional?: string[];
  };
}

function loadRosterEntries(): RosterEntry[] {
  const colonyPath = join(import.meta.dir, "..", "data", "colony.json");
  if (!existsSync(colonyPath)) return [];
  const data = JSON.parse(readFileSync(colonyPath, "utf8")) as { agents?: RosterEntry[] };
  return Array.isArray(data.agents) ? data.agents : [];
}

/** Resolve default boot files from an optional `data/colony.json` roster entry. */
export function resolveRosterBoot(entry?: RosterEntry): BootConfig {
  const explicitSoul = entry?.bootFiles?.soul?.trim();
  if (explicitSoul) {
    const additional = (entry?.bootFiles?.additional ?? [])
      .map((s) => s.trim())
      .filter(Boolean);
    return { soul: explicitSoul, additional };
  }

  if (Array.isArray(entry?.bootSequence)) {
    const seq = entry.bootSequence.map((s) => s.trim()).filter(Boolean);
    if (seq.length > 0) {
      const norm = (s: string) => (basename(s).includes(".") ? s : `${s}.md`);
      const normalized = seq.map(norm);
      return { soul: normalized[0], additional: normalized.slice(1) };
    }
  }

  return { soul: "SOUL.md", additional: [] };
}

const ROSTER_ENTRIES = loadRosterEntries();
const ROSTER_NAMES = ROSTER_ENTRIES.map((a) => a.name).filter((n): n is string => Boolean(n));

function usage(): never {
  console.error([
    "Usage: bun scripts/seed-room.ts <agent> <substrate-path> [options]",
    `  agent: <agent>${ROSTER_NAMES.length > 0 ? ` (roster: ${ROSTER_NAMES.join(" | ")})` : ""}`,
    "  --force              Overwrite existing files and symlinks",
    "  --boot <files>       Comma-separated boot files (first=soul, rest=additional). Default: SOUL.md",
    "  --no-auto-mode       Disable auto mode and set allowedTools to []",
  ].join("\n"));
  process.exit(1);
}

function parseSeedArgs(rawArgs: string[]): {
  boot: string | undefined;
  noAutoMode: boolean;
  force: boolean;
  positional: string[];
} {
  let boot: string | undefined;
  let noAutoMode = false;
  let force = false;
  const positional: string[] = [];

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === "--boot" && i + 1 < rawArgs.length) {
      boot = rawArgs[++i];
    } else if (arg === "--no-auto-mode") {
      noAutoMode = true;
    } else if (arg === "--force") {
      force = true;
    } else {
      positional.push(arg);
    }
  }

  return { boot, noAutoMode, force, positional };
}

async function main(): Promise<void> {
  const { boot: bootOverride, noAutoMode, force, positional } = parseSeedArgs(process.argv.slice(2));

  if (positional.length !== 2) {
    usage();
  }

  const [agent, rawSubstratePath] = positional;
  if (!isAgentName(agent)) {
    usage();
  }

  const substratePath = resolve(expandHome(rawSubstratePath));
  if (!existsSync(substratePath)) {
    throw new Error(`substrate path does not exist: ${substratePath}`);
  }

  const rosterEntry = ROSTER_ENTRIES.find((a) => a.name === agent);
  const defaults = defaultsFor(cap(agent), resolveRosterBoot(rosterEntry));
  const projectRoot = process.cwd();
  const roomDir = join(projectRoot, "rooms", agent);
  const stagingDir = join(roomDir, "staging");
  const sessionsDir = join(roomDir, "sessions");
  const mountPath = join(roomDir, "mount");
  const configPath = join(roomDir, "config.yaml");
  const soulAliasPath = join(roomDir, "SOUL.md");

  mkdirSync(stagingDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });

  writeSymlink(mountPath, substratePath, force);

  // Resolve boot configuration
  let soulFile: string;
  let boot: BootConfig;
  if (bootOverride) {
    const files = bootOverride.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
    if (files.length === 0) {
      throw new Error("--boot must specify at least one file");
    }
    soulFile = files[0];
    boot = { soul: soulFile, additional: files.slice(1) };
  } else {
    soulFile = defaults.boot.soul;
    boot = defaults.boot;
  }

  writeSymlink(soulAliasPath, join("mount", soulFile), force);

  const config = buildConfig(agent, defaults, roomDir, noAutoMode, boot);
  writeText(configPath, yaml.dump(config, { lineWidth: 120 }), force);
  loadRoomConfig(await Bun.file(configPath).text());

  // Phase 6: Initialize MATURATION.md
  const ledger = new MaturationLedger();
  if (!existsSync(join(roomDir, "MATURATION.md"))) {
    await ledger.write(roomDir, {
      stage: "accumulating",
      profile: "gentle",
      sessionsCompleted: 0,
      milestonesCompleted: [],
      nextMilestone: "first-crossing",
      peerReviewsReceived: 0,
    });
  }

  // Phase 7: Seed default allowlist.json (task 7.3)
  const allowlist = new AllowlistEnforcement({ rootDir: projectRoot });
  await allowlist.seedDefault(agent);

  console.log(JSON.stringify({ status: "seeded", agent, roomDir, substratePath }));
}

function buildConfig(
  agent: string,
  defaults: AgentDefaults,
  roomDir: string,
  noAutoMode: boolean | undefined,
  boot: BootConfig,
): unknown {
  let allowedTools = defaults.allowedTools;
  if (noAutoMode) {
    allowedTools = [];
  }

  return {
    identity: {
      name: agent,
      label: defaults.label,
    },
    provider: {
      type: defaults.provider,
      model: defaults.model,
    },
    policy: {
      allowedRoots: [join(roomDir, "staging")],
      readOnlyRoots: [join(roomDir, "mount")],
      allowedTools,
      deniedPatterns: ["rooms/*/mount/**"],
    },
    session: {
      defaultMode: "plan",
      autoModeOptIn: false,
      maxTokens: 4096,
    },
    gate: {
      model: "haiku",
      fallbackModel: "flash",
      threshold: 0.7,
      peerReview: false,
      profile: "gentle",
    },
    boot,
  };
}

function writeText(path: string, content: string, force: boolean): void {
  if (existsSync(path) && !force) {
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf-8");
}

function writeSymlink(path: string, target: string, force: boolean): void {
  if (existsSync(path) || isBrokenSymlink(path)) {
    if (!force) {
      return;
    }
    rmSync(path, { force: true, recursive: true });
  }
  symlinkSync(target, path);
}

function isBrokenSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function expandHome(path: string): string {
  if (path === "~") {
    return Bun.env.HOME ?? path;
  }
  if (path.startsWith("~/")) {
    return join(Bun.env.HOME ?? "~", path.slice(2));
  }
  return path;
}

function isAgentName(value: string): boolean {
  return /^[a-z0-9][a-z0-9_-]*$/.test(value);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(JSON.stringify({ status: "error", message: error instanceof Error ? error.message : String(error) }));
    process.exit(1);
  });
}
