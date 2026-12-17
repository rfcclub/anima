/**
 * kiroia: start Kiro CLI as a roster agent. Called by agent-loader (through the platform launcher),
 * which exports AGENT_NAME and AGENT_IDENTITY_FILE.
 *
 * The identity becomes a Kiro custom agent, written to the global agents directory on every
 * launch (atomic replace, so a reader never sees a partial file), and Kiro starts with that agent.
 * Kiro keeps its own login and settings; this launcher never reads or prints a credential.
 *
 * Environment (all optional): KIROIA_BIN (Kiro binary, default `kiro-cli` on PATH),
 * KIROIA_AGENTS_DIR (default ~/.kiro/agents).
 */
import { spawn as nodeSpawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const EXIT_FAIL = 1;
const AGENT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export class KiroiaError extends Error {}

export function kiroAgentName(agent: string): string {
  return `anima-${agent}`;
}

export function buildAgentFile(agent: string, identity: string): string {
  return `${JSON.stringify(
    {
      name: kiroAgentName(agent),
      description: `ANIMA identity of ${agent}`,
      // Inline text, not a file:// URI: the documented absolute file:// form is POSIX-only.
      prompt: identity,
      // Without a tools list Kiro gives a custom agent no tools.
      tools: ["*"],
    },
    null,
    2,
  )}\n`;
}

/**
 * Kiro subcommands that manage the installation rather than start a session. Only these pass
 * through without the agent. Anything else, including a bare positional such as an initial prompt,
 * gets `--agent`: an unknown word then fails loudly in Kiro, whereas dropping the agent would
 * start a session without the identity and say nothing.
 */
export const KIRO_PASSTHROUGH_SUBCOMMANDS: readonly string[] = [
  "settings",
  "mcp",
  "login",
  "logout",
  "whoami",
  "doctor",
  "update",
  "version",
  "help",
  "uninstall",
];

export function buildKiroArgs(agent: string, hostArgs: readonly string[]): string[] {
  const first = hostArgs[0];
  if (first !== undefined && KIRO_PASSTHROUGH_SUBCOMMANDS.includes(first)) return [...hostArgs];
  return ["--agent", kiroAgentName(agent), ...hostArgs];
}

export interface KiroiaOptions {
  env: Record<string, string | undefined>;
  args: readonly string[];
  home?: string;
  which?: (command: string) => string | null;
  spawn?: (command: string, args: string[], env: Record<string, string | undefined>) => Promise<number>;
}

/** A Windows batch file cannot be started directly (EINVAL); it must go through cmd.exe. */
export function isWindowsBatch(command: string, platform: string = process.platform): boolean {
  return platform === "win32" && /\.(cmd|bat)$/i.test(command);
}

export function windowsBatchCommandLine(command: string, args: readonly string[]): string {
  const quote = (value: string) => `"${value.replace(/"/g, '""')}"`;
  return `"${[command, ...args].map(quote).join(" ")}"`;
}

function defaultSpawn(command: string, args: string[], env: Record<string, string | undefined>): Promise<number> {
  return new Promise((resolve, reject) => {
    const batch = isWindowsBatch(command);
    const child = batch
      ? nodeSpawn("cmd.exe", ["/d", "/s", "/c", windowsBatchCommandLine(command, args)], {
          stdio: "inherit",
          env: env as NodeJS.ProcessEnv,
          windowsVerbatimArguments: true,
        })
      : nodeSpawn(command, args, { stdio: "inherit", env: env as NodeJS.ProcessEnv });
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? EXIT_FAIL));
  });
}

export async function runKiroia(options: KiroiaOptions): Promise<number> {
  const env = options.env;
  const agent = env.AGENT_NAME ?? "";
  if (!agent) throw new KiroiaError("kiroia: AGENT_NAME is not set (start through agent-loader)");
  if (!AGENT_NAME_PATTERN.test(agent)) throw new KiroiaError(`kiroia: unsafe AGENT_NAME: ${agent}`);

  const identityPath = env.AGENT_IDENTITY_FILE ?? "";
  if (!identityPath) throw new KiroiaError("kiroia: AGENT_IDENTITY_FILE is not set");
  let identity: string;
  try {
    identity = readFileSync(identityPath, "utf8");
  } catch {
    throw new KiroiaError(`kiroia: unreadable identity: ${identityPath}`);
  }
  if (!identity.trim()) throw new KiroiaError(`kiroia: identity file is empty: ${identityPath}`);

  const which = options.which ?? ((command: string) => Bun.which(command));
  const bin = env.KIROIA_BIN || which("kiro-cli");
  if (!bin) throw new KiroiaError("kiroia: kiro-cli not found (set KIROIA_BIN or put kiro-cli on PATH)");

  const agentsDir = env.KIROIA_AGENTS_DIR || join(options.home ?? homedir(), ".kiro", "agents");
  const target = join(agentsDir, `${kiroAgentName(agent)}.json`);
  const temp = join(agentsDir, `.${kiroAgentName(agent)}.json.${process.pid}.tmp`);
  try {
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(temp, buildAgentFile(agent, identity), { mode: 0o600 });
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    throw new KiroiaError(`kiroia: cannot write the agent file: ${(error as Error).message}`);
  }

  const run = options.spawn ?? defaultSpawn;
  return run(bin, buildKiroArgs(agent, options.args), env);
}

if (import.meta.main) {
  try {
    process.exit(await runKiroia({ env: process.env, args: Bun.argv.slice(2) }));
  } catch (error) {
    if (!(error instanceof KiroiaError)) throw error;
    console.error(error.message);
    process.exit(EXIT_FAIL);
  }
}
