/**
 * `anima skills eval`: measure a skill with the agent's own configured provider and
 * model, using the catalog the agent would see, and store the result next to the
 * skill so `activation: on-demand` can be honored.
 *
 * The command writes one file — the skill's eval result — unless `--dry-run` is
 * passed. It never writes memory, inboxes or the work queue: the eval itself has
 * no store handles, and this command only reads a room config and a skill file.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Provider } from "../providers/interface";
import type { ProviderConfig } from "../config/types";
import { evalResultLine, runSkillEvalFile, skillPathCandidates } from "./eval-file";
import { isSafeSkillName } from "../cartridge/registry";
import { canonicalize, isPathInside } from "../tools/policy-enforcer";

export interface SkillsCliOptions {
  /** Cartridge/skills project root; defaults to the runtime's `resolve(roomsDir, "..")`. */
  projectRoot?: string;
  globalRoot?: string;
  colonyRoot?: string;
  /** Rooms directory; defaults to `ANIMA_ROOMS_DIR` or `~/.anima/rooms` exactly like `AgentLoader`. */
  roomsDir?: string;
  /** Provider for the eval's model calls — the agent's own in production, a fake in tests. */
  createProvider?: (agent: string, config: ProviderConfig) => Promise<Provider>;
  /** Read-only room config lookup; defaults to `AgentLoader.loadConfig`, a fake in tests. */
  loadRoomConfig?: (agent: string) => Promise<{ provider: ProviderConfig }>;
  /** Rooms directory resolver; defaults to `AgentLoader.resolveRoomsDir`. */
  resolveRoomsDir?: () => string;
  write?: (s: string) => void;
  error?: (s: string) => void;
}

interface EvalArgs {
  skill?: string;
  evalSet?: string;
  agent?: string;
  runs?: number;
  budget?: number;
  tool?: string;
  description?: string;
  dryRun: boolean;
}

const USAGE =
  "usage: anima skills eval <skill> --eval-set <path> --agent <room> [--runs <n>] [--budget <n>] " +
  "[--tool <name>] [--description <text>] [--dry-run]\n";

function parseEvalArgs(args: string[]): { parsed?: EvalArgs; error?: string } {
  const parsed: EvalArgs = { dryRun: false };
  const valueFlags = new Map<string, keyof EvalArgs>([
    ["--eval-set", "evalSet"],
    ["--agent", "agent"],
    ["--tool", "tool"],
    ["--description", "description"],
  ]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--dry-run") {
      parsed.dryRun = true;
      continue;
    }
    const key = valueFlags.get(arg);
    if (key) {
      const value = args[i + 1];
      if (value === undefined) return { error: `missing value for ${arg}` };
      (parsed as unknown as Record<string, unknown>)[key] = value;
      i++;
      continue;
    }
    if (arg === "--runs" || arg === "--budget") {
      const value = Number(args[i + 1]);
      if (!Number.isInteger(value) || value <= 0) return { error: `invalid value for ${arg}: ${args[i + 1]}` };
      parsed[arg === "--runs" ? "runs" : "budget"] = value;
      i++;
      continue;
    }
    if (arg.startsWith("--")) return { error: `unknown flag: ${arg}` };
    if (parsed.skill) return { error: `unexpected argument: ${arg}` };
    parsed.skill = arg;
  }
  if (!parsed.skill) return { error: "missing skill name or path" };
  if (!parsed.evalSet) return { error: "missing --eval-set" };
  if (parsed.description !== undefined && !parsed.dryRun) {
    // A result is tied to the description it measured; one recorded against an
    // override would never match the skill file, so recording it is refused.
    return { error: "--description measures a draft and is only valid with --dry-run" };
  }
  if (!parsed.agent && !parsed.dryRun) return { error: "missing --agent (the room whose provider and model the eval runs on)" };
  return { parsed };
}

/** Whether `target` (canonicalized) lives under one of the roots' `skills/` directories. */
function insideAnySkillsRoot(roots: string[], target: string): boolean {
  const canonical = canonicalize(target);
  return roots.some((root) => isPathInside(join(canonicalize(root), "skills"), canonical));
}

/**
 * Resolve a skill name to its file, searching the same roots the registry reads.
 *
 * The name is untrusted input: a bare name is refused when it could step out of the
 * skills directory (#685 review), and an explicit path is accepted only when it stays
 * inside one of the roots' `skills/` directories — otherwise the command would read,
 * and write an eval result next to, any file on disk.
 */
export function resolveSkillPath(nameOrPath: string, roots: string[]): string | null {
  if (nameOrPath.endsWith(".md") || nameOrPath.endsWith("SKILL.md")) {
    if (!existsSync(nameOrPath)) return null;
    const path = resolve(nameOrPath);
    return insideAnySkillsRoot(roots, path) ? path : null;
  }
  if (!isSafeSkillName(nameOrPath)) return null;
  for (const root of roots) {
    for (const candidate of skillPathCandidates(root, nameOrPath)) {
      if (!existsSync(candidate)) continue;
      // Defense in depth: a candidate built from a vetted name still has to land
      // inside the root it was built from.
      if (insideAnySkillsRoot([root], candidate)) return candidate;
    }
  }
  return null;
}

export async function runSkillsCli(argv: string[], opts: SkillsCliOptions = {}): Promise<number> {
  const write = opts.write ?? ((s: string) => process.stdout.write(s));
  const error = opts.error ?? ((s: string) => process.stderr.write(s));
  const [sub, ...rest] = argv;
  if (sub !== "eval") {
    error(USAGE);
    return 1;
  }

  const { parsed, error: parseError } = parseEvalArgs(rest);
  if (parseError) {
    error(`${parseError}\n${USAGE}`);
    return 1;
  }
  const args = parsed!;
  const roomsDir = (opts.resolveRoomsDir ?? defaultRoomsDir(opts.roomsDir))();
  const projectRoot = opts.projectRoot ?? resolve(roomsDir, "..");

  const skillPath = resolveSkillPath(args.skill!, [
    projectRoot,
    opts.globalRoot ?? join(homedir(), ".anima"),
    opts.colonyRoot ?? join(homedir(), "agora"),
  ]);
  if (!skillPath) {
    error(`skill not found: ${args.skill}\n`);
    return 1;
  }
  if (!existsSync(args.evalSet!)) {
    error(`eval set not found: ${args.evalSet}\n`);
    return 1;
  }

  let model: string | undefined;
  let provider: Provider | undefined;
  let providerType: string | undefined;
  if (args.agent) {
    const loadRoomConfig = opts.loadRoomConfig ?? defaultLoadRoomConfig(opts.roomsDir);
    let config: { provider: ProviderConfig };
    try {
      // Read-only lookup: no boot actions, no substrate, no memory, no session.
      config = await loadRoomConfig(args.agent);
    } catch (err) {
      if (err instanceof Error && err.name === "RoomNotFoundError") {
        error(`room config not found: ${join(roomsDir, args.agent, "config.yaml")}\n`);
        return 1;
      }
      error(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
    model = config.provider.model;
    providerType = config.provider.type;
    if (!model) {
      error(`room ${args.agent} declares no provider.model — an eval result is tied to a model\n`);
      return 1;
    }
    const createProvider = opts.createProvider ?? defaultCreateProvider;
    // The eval is pinned: a provider that can fall back to another model would let
    // that model earn a receipt for the configured one (#685 review, P1).
    provider = await createProvider(args.agent, pinnedProviderConfig(config.provider));
  }
  if (!provider || !model) {
    // --dry-run without --agent: the skill and eval set resolve, but there is no
    // provider and model to measure with, so nothing is called or stored.
    write(`${args.skill}: dry run, no result stored\n`);
    return 0;
  }

  const report = await runSkillEvalFile({
    skillPath,
    evalSetPath: args.evalSet!,
    provider: provider!,
    agent: args.agent!,
    model: model!,
    providerId: providerType,
    runsPerQuery: args.runs,
    maxRuns: args.budget,
    tool: args.tool,
    descriptionOverride: args.description,
    record: !args.dryRun,
  });

  write(`${evalResultLine(report, skillPath)}\n`);
  write(`${JSON.stringify(report, null, 2)}\n`);
  return report.passed ? 0 : 1;
}

/**
 * The agent's provider config without its fallback chain. An eval receipt is tied to
 * the model that actually answered, so the eval never offers a route to another
 * model — one that fails is a failed eval, not a receipt for the configured model
 * (#685 review, P1).
 */
export function pinnedProviderConfig(config: ProviderConfig): ProviderConfig {
  const { fallback: _fallback, ...pinned } = config;
  return pinned;
}

/** Lazy room lookup, so argument errors and a bad skill path never load the runtime. */
function defaultLoadRoomConfig(roomsDir: string | undefined): (agent: string) => Promise<{ provider: ProviderConfig }> {
  return async (agent) => {
    const { AgentLoader } = await import("../agents/loader");
    return new AgentLoader({ roomsDir, log: () => {} }).loadConfig(agent);
  };
}

function defaultRoomsDir(roomsDir: string | undefined): () => string {
  return () => {
    if (roomsDir) return resolve(roomsDir);
    return process.env.ANIMA_ROOMS_DIR
      ? resolve(process.env.ANIMA_ROOMS_DIR)
      : join(process.env.HOME ?? homedir(), ".anima", "rooms");
  };
}

/** The agent's own configured provider, created lazily so a bad path never touches it. */
async function defaultCreateProvider(_agent: string, config: ProviderConfig): Promise<Provider> {
  const { createProviderForType } = await import("../ui/services/providers");
  return createProviderForType(config);
}
