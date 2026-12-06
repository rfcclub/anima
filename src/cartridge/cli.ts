import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { CartridgeRegistry, validateEntry } from "./registry";
import { CartridgeLoader } from "./loader";
import { previewCartridgeComposition, type CartridgePreview } from "./preview";
import { loadRoomConfig, type PermissionMode } from "../config/types";

export interface CartridgeCliOptions {
  projectRoot?: string;
  globalRoot?: string;
  colonyRoot?: string;
  write?: (s: string) => void;
  error?: (s: string) => void;
}

export async function runCartridgeCli(argv: string[], opts: CartridgeCliOptions = {}): Promise<number> {
  const write = opts.write ?? ((s: string) => process.stdout.write(s));
  const error = opts.error ?? ((s: string) => process.stderr.write(s));
  const projectRoot = opts.projectRoot ?? process.cwd();
  const registry = new CartridgeRegistry({
    projectRoot,
    globalRoot: opts.globalRoot,
    colonyRoot: opts.colonyRoot,
  });
  const [sub, name] = argv;

  if (sub === "preview") {
    return previewCommand(argv.slice(1), projectRoot, write, error);
  }

  if (sub === "validate") {
    let failures = 0;
    for (const path of await findUnparseable(projectRoot, opts)) {
      failures++;
      error(`${path}: failed to parse (missing required frontmatter or malformed YAML)\n`);
    }
    const entries = await registry.list("_cli");
    const counts = new Map<string, number>();
    for (const entry of entries) {
      counts.set(entry.scope, (counts.get(entry.scope) ?? 0) + 1);
      const errors = validateEntry(entry);
      const check = await registry.budgetCheck(entry);
      if (check.over) errors.push(`over budget: ~${check.estimate} tokens > ${check.budget}`);
      if (errors.length > 0) {
        failures++;
        error(`${entry.path}: ${errors.join("; ")}\n`);
      }
    }
    for (const [scope, n] of counts) write(`${scope}: ${n}\n`);
    return failures > 0 ? 1 : 0;
  }

  if (sub === "expand") {
    if (!name) {
      error("usage: anima cartridge expand <name>\n");
      return 1;
    }
    const entries = await registry.list("_cli");
    const entry = entries.find((e) => e.name === name);
    if (!entry) {
      error(`cartridge "${name}" not found (searched colony, global, project, agent tiers)\n`);
      return 1;
    }
    write(`${await registry.expand(entry)}\n`);
    return 0;
  }

  if (sub === "list") {
    for (const e of await registry.list("_cli")) {
      write(`${e.scope}/${e.category}/${e.name}\t${e.path}\n`);
    }
    return 0;
  }

  error("usage: anima cartridge <validate|expand <name>|list|preview <agent> [--message <text>] [--mode <plan|edit|auto>]>\n");
  return 1;
}

interface PreviewArgs {
  agent?: string;
  message: string;
  mode: PermissionMode;
}

function parsePreviewArgs(args: string[]): { parsed?: PreviewArgs; error?: string } {
  let agent: string | undefined;
  let message = "";
  let mode: PermissionMode = "edit";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--message" || arg === "--mode") {
      const value = args[i + 1] ?? "";
      if (arg === "--message") message = value;
      else if (!["plan", "edit", "auto"].includes(value)) return { error: `invalid mode: ${value}` };
      else mode = value as PermissionMode;
      i++;
    } else if (arg.startsWith("--")) {
      return { error: `unknown flag: ${arg}` };
    } else {
      agent = arg;
    }
  }
  return { parsed: { agent, message, mode } };
}

async function previewCommand(
  args: string[],
  projectRoot: string,
  write: (s: string) => void,
  error: (s: string) => void,
): Promise<number> {
  const usage = "usage: anima cartridge preview <agent> [--message <text>] [--mode <plan|edit|auto>]\n";
  const { parsed, error: parseError } = parsePreviewArgs(args);
  if (parseError) {
    error(`${parseError}\n${usage}`);
    return 1;
  }
  const agent = parsed!.agent;
  if (!agent) {
    error(usage);
    return 1;
  }

  const configPath = join(projectRoot, "rooms", agent, "config.yaml");
  if (!existsSync(configPath)) {
    error(`room config not found: ${configPath}\n`);
    return 1;
  }

  const config = loadRoomConfig(await readFile(configPath, "utf8"));
  const preview = await previewCartridgeComposition({
    agent,
    config,
    registry: new CartridgeRegistry({ projectRoot }),
    loader: new CartridgeLoader(),
    mode: parsed!.mode,
    message: parsed!.message,
  });

  write(formatPreview(preview));
  return 0;
}

function formatPreview(preview: CartridgePreview): string {
  const lines: string[] = [
    `agent: ${preview.agent}`,
    "",
    "## cartridges block ignored (today)",
    ...formatComposition(preview.ignored),
    "",
    "## cartridges block honored (after the fix)",
    ...formatComposition(preview.honored),
  ];
  if (preview.warnings.length > 0) {
    lines.push("", "## names that resolve to no cartridge");
    for (const warning of preview.warnings) lines.push(`${warning.field}: ${warning.name}`);
  }
  return `${lines.join("\n")}\n`;
}

function formatComposition(composition: CartridgePreview["ignored"]): string[] {
  const names = composition.blocks.map((block) => block.name);
  return [
    `blocks: ${names.length > 0 ? names.join(", ") : "(none)"}`,
    `tokens: ~${composition.estimatedTokens}`,
    `write scopes: ${composition.writeScopes.join(", ")}`,
  ];
}

async function findUnparseable(projectRoot: string, opts: CartridgeCliOptions): Promise<string[]> {
  const roots = [opts.colonyRoot, opts.globalRoot, projectRoot].filter((r): r is string => !!r);
  const bad: string[] = [];
  for (const root of roots) {
    for (const sub of ["shared", "pluggable", "dynamic"]) {
      const dir = join(root, "cartridges", sub);
      if (!existsSync(dir)) continue;
      for (const file of await readdir(dir)) {
        if (!file.endsWith(".md")) continue;
        const path = join(dir, file);
        const raw = await Bun.file(path).text();
        const match = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
        const hasName = match ? /(^|\n)name:\s*\S+/.test(match[1]) : false;
        const hasCategory = match ? /(^|\n)category:\s*\S+/.test(match[1]) : false;
        if (!match || !hasName || !hasCategory) bad.push(path);
      }
    }
  }
  return bad;
}
