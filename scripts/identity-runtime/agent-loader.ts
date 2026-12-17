/**
 * Identity half of `agent-loader`: for one roster agent and one harness, make sure a fresh
 * identity projection is cached on disk and print its path. Fail closed — any problem throws a
 * LoaderError with an exit code and nothing is printed. The launching (exec) half is
 * agent-loader.sh; Bun has no exec(2), so a TypeScript process cannot replace itself with the host.
 *
 * Usage: bun agent-loader.ts prepare --agent <id> --harness <name> [--force]
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import * as pathPosix from "node:path/posix";
import * as pathWin32 from "node:path/win32";
import { existsSync } from "node:fs";
import { isTenantId, readRosterAgentIds, resolveColonyPath } from "../../packages/identity-runtime/src/roster.ts";
import { isStale, writeCacheAtomic } from "./fetch-identity-cache.ts";
import { fetchIdentityProjection, type ProjectionFetcher } from "./fetch-projection.ts";

export const EXIT_USAGE = 64;
export const EXIT_FETCH = 69;
export const EXIT_WRITE = 73;
export const FETCH_TIMEOUT_MS = 10_000;

export class LoaderError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

interface Surface {
  clientId: string;
  surfaceId: (agent: string) => string;
}

/** Per-harness caller identity. Values match what the existing launchers send today. */
export const SURFACES: Record<string, Surface> = {
  claude: { clientId: "claude", surfaceId: (agent) => `claudia-${agent}` },
  codex: { clientId: "codex", surfaceId: (agent) => `codex-${agent}` },
  omp: { clientId: "omp", surfaceId: (agent) => `${agent}-omp` },
  reasonix: { clientId: "reasonix", surfaceId: (agent) => `reasonix-${agent}` },
  agy: { clientId: "agy", surfaceId: (agent) => `agy-${agent}` },
};

export interface PrepareOptions {
  agent: string;
  harness: string;
  force: boolean;
  origin: string;
  home: string;
  /** Roster files, first existing wins. None existing means the runtime's join is the authority. */
  rosterCandidates: string[];
  fetcher?: ProjectionFetcher;
  timeoutMs?: number;
}

function withTimeout(base: ProjectionFetcher, timeoutMs: number): ProjectionFetcher {
  return (url, init) => base(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function rosterCandidates(repoRoot: string, home: string = homedir()): string[] {
  return [join(home, ".anima", "data", "colony.json"), join(repoRoot, "data", "colony.json")];
}

/** Returns the absolute path of the agent's cached identity file, refreshed if needed. */
export async function prepareIdentity(options: PrepareOptions): Promise<string> {
  const { agent, harness } = options;
  if (!Object.hasOwn(SURFACES, harness)) {
    throw new LoaderError(
      EXIT_USAGE,
      `agent-loader: unsupported harness '${harness}' (supported: ${Object.keys(SURFACES).join(", ")})`,
    );
  }
  const surface = SURFACES[harness]!;

  if (!isTenantId(agent)) {
    throw new LoaderError(EXIT_USAGE, `agent-loader: unknown agent '${agent}'`);
  }
  const rosterPath = resolveColonyPath({ candidates: options.rosterCandidates });
  if (rosterPath && !readRosterAgentIds(rosterPath).includes(agent)) {
    throw new LoaderError(EXIT_USAGE, `agent-loader: unknown agent '${agent}' (not in ${rosterPath})`);
  }

  const target = join(options.home, ".agent-runtime", agent, "CORE_IDENTITY.md");
  if (!isStale(target, Date.now(), options.force).stale) return target;

  const surfaceId = surface.surfaceId(agent);
  let projection: string;
  try {
    projection = await fetchIdentityProjection({
      origin: options.origin,
      tenant: agent,
      clientId: surface.clientId,
      surfaceId,
      message: `Fetch ${agent} identity projection for ${surfaceId}.`,
      fetcher: withTimeout(options.fetcher ?? ((url, init) => fetch(url, init)), options.timeoutMs ?? FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    throw new LoaderError(EXIT_FETCH, `agent-loader: ${agent}: identity fetch failed: ${describe(error)}`);
  }

  try {
    writeCacheAtomic(target, projection);
  } catch (error) {
    throw new LoaderError(EXIT_WRITE, `agent-loader: ${agent}: cannot write ${target}: ${describe(error)}`);
  }
  return target;
}

export function parsePrepareArgs(argv: string[]): { agent: string; harness: string; force: boolean } {
  if (argv[0] !== "prepare") throw new LoaderError(EXIT_USAGE, "usage: agent-loader.ts prepare --agent <id> --harness <name> [--force]");
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i === -1 ? undefined : argv[i + 1];
  };
  const agent = flag("agent");
  const harness = flag("harness");
  if (!agent || !harness) throw new LoaderError(EXIT_USAGE, "agent-loader: --agent and --harness are required");
  return { agent, harness, force: argv.includes("--force") };
}

// ---------------------------------------------------------------------------
// Launch subcommand (used by the Windows shim and testable on any host)
// ---------------------------------------------------------------------------

export interface LaunchOptions {
  agent: string;
  harness: string;
  force: boolean;
  hostArgs: string[];
  origin: string;
  home: string;
  rosterCandidates: string[];
  platform?: string;
  launchDir?: string;
  binDir?: string;
  sidecarPath?: string;
  sidecarEnv?: Record<string, string>;
  cwd?: string;
}

const LAUNCHER_MAP: Record<string, Record<string, string>> = {
  posix: {
    claude: "{launchDir}/claude/claudia",
    codex: "{launchDir}/codex/codexia",
    omp: "{launchDir}/omp/omp-agent",
    reasonix: "{binDir}/reasonix-patched",
    agy: "{launchDir}/agy/agyia",
  },
  win32: {
    claude: "{launchDir}/claude/claudia.cmd",
    codex: "{launchDir}/codex/codexia.cmd",
    omp: "{launchDir}/omp/omp-agent.cmd",
    reasonix: "{binDir}/reasonix-patched.cmd",
    agy: "{launchDir}/agy/agyia.cmd",
  },
};

/**
 * LAUNCHER_MAP knows two families: Windows and everything else. `process.platform` reports
 * `linux`/`darwin` on POSIX hosts, so callers normalise through here before looking up the map.
 */
export function normalizePlatform(platform: string): string {
  return platform === "win32" ? "win32" : "posix";
}

export function resolveLauncher(harness: string, platform: string, launchDir: string, binDir: string): string {
  const family = normalizePlatform(platform);
  const map = LAUNCHER_MAP[family]!;
  const template = map[harness];
  if (!template) {
    throw new LoaderError(
      EXIT_USAGE,
      `agent-loader: unsupported harness '${harness}' (supported: ${Object.keys(map).join(", ")})`,
    );
  }
  const resolved = template.replaceAll("{launchDir}", launchDir).replaceAll("{binDir}", binDir);
  return family === "win32" ? pathWin32.normalize(resolved) : pathPosix.resolve(resolved);
}

function sidecarCommand(sidecarPath: string, agent: string, harness: string, parentPid: string, cwd: string): string[] {
  return [
    process.execPath,
    sidecarPath,
    "--agent", agent,
    "--harness", harness,
    "--parent", parentPid,
    "--cwd", cwd,
  ];
}

async function startSidecar(options: {
  sidecarPath: string;
  agent: string;
  harness: string;
  cwd: string;
  env: Record<string, string>;
}): Promise<ReturnType<typeof Bun.spawn> | null> {
  const { sidecarPath, agent, harness, cwd, env } = options;
  if (!existsSync(sidecarPath)) return null;
  const child = Bun.spawn(sidecarCommand(sidecarPath, agent, harness, String(process.pid), cwd), {
    cwd,
    env: { ...process.env, ...env },
    stdout: "ignore",
    stderr: "ignore",
    stdin: "ignore",
  });
  return child;
}

export function parseLaunchArgs(argv: string[]): { agent: string; harness: string; force: boolean; hostArgs: string[] } {
  const doubleDash = argv.indexOf("--");
  const before = doubleDash === -1 ? argv : argv.slice(0, doubleDash);
  const hostArgs = doubleDash === -1 ? [] : argv.slice(doubleDash + 1);

  if (before[0] !== "launch") throw new LoaderError(EXIT_USAGE, "usage: agent-loader.ts launch --agent <id> --harness <name> [--force] [--] [host args...]");
  const flag = (name: string): string | undefined => {
    const i = before.indexOf(`--${name}`);
    return i === -1 ? undefined : before[i + 1];
  };
  const agent = flag("agent");
  const harness = flag("harness");
  if (!agent || !harness) throw new LoaderError(EXIT_USAGE, "agent-loader: --agent and --harness are required");
  return { agent, harness, force: before.includes("--force"), hostArgs };
}

export async function launchIdentity(options: LaunchOptions): Promise<number> {
  const {
    agent, harness, force, hostArgs, origin, home, rosterCandidates,
    platform = process.platform,
    launchDir = process.env.AGENT_LOADER_LAUNCH_DIR ?? join(homedir(), "scripts"),
    binDir = process.env.AGENT_LOADER_BIN_DIR ?? join(homedir(), "bin"),
    sidecarPath = process.env.AGENT_LOADER_MESH_SIDECAR ?? "",
    sidecarEnv = {},
    cwd = process.cwd(),
  } = options;

  // 1. Validate harness and agent, prepare identity cache.
  const identityPath = await prepareIdentity({
    agent, harness, force, origin, home,
    rosterCandidates,
  });

  // 2. Resolve the platform-specific launcher.
  const launcher = resolveLauncher(harness, platform, launchDir, binDir);

  // 3. Build the spawn argv and env for this harness.
  let argv: string[];
  const env: Record<string, string> = { ...process.env, AGENT_NAME: agent, AGENT_IDENTITY_FILE: identityPath };
  switch (harness) {
    case "codex":
      argv = [launcher, identityPath, ...hostArgs];
      break;
    case "reasonix":
      env.REASONIX_APPENDIX_FILE = identityPath;
      argv = [launcher, ...hostArgs];
      break;
    default:
      argv = [launcher, ...hostArgs];
  }

  // 4. Start the Mesh sidecar best-effort (fail open): a sidecar problem must never block the launch.
  if (sidecarPath && process.env.AGENT_LOADER_MESH !== "0") {
    try {
      await startSidecar({ sidecarPath, agent, harness, cwd, env: sidecarEnv });
    } catch {
      // Ignored on purpose; the harness launch goes ahead without Mesh registration.
    }
  }

  // 5. Spawn the launcher with inherited stdio and wait for it.
  const child = Bun.spawn(argv, { cwd, env, stdout: "inherit", stderr: "inherit", stdin: "inherit" });
  const exitCode = await child.exited;

  // 6. If the sidecar is still running, let it exit on its own. We do not
  //    wait for it because it may outlive this process (e.g. heartbeat loop).
  return exitCode ?? 1;
}

if (import.meta.main) {
  const command = Bun.argv[2];
  try {
    if (command === "prepare") {
      const args = parsePrepareArgs(Bun.argv.slice(2));
      const path = await prepareIdentity({
        ...args,
        origin: Bun.env.IDENTITY_RUNTIME_URL ?? "http://127.0.0.1:13541",
        home: homedir(),
        rosterCandidates: rosterCandidates(resolve(import.meta.dir, "..", "..")),
      });
      process.stdout.write(`${path}\n`);
    } else if (command === "launch") {
      const args = parseLaunchArgs(Bun.argv.slice(2));
      const code = await launchIdentity({
        ...args,
        origin: Bun.env.IDENTITY_RUNTIME_URL ?? "http://127.0.0.1:13541",
        home: homedir(),
        rosterCandidates: rosterCandidates(resolve(import.meta.dir, "..", "..")),
      });
      process.exit(code);
    } else {
      throw new LoaderError(EXIT_USAGE, "usage: agent-loader.ts <prepare|launch> ...");
    }
  } catch (error) {
    if (!(error instanceof LoaderError)) throw error;
    console.error(error.message);
    process.exit(error.code);
  }
}
