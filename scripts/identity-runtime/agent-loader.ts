/**
 * Cross-platform `agent-loader` entrypoint:
 * - `prepare`: for one roster agent and one harness, make sure a fresh identity projection is
 *   cached on disk and print its path. Fail closed — any problem throws a LoaderError with an
 *   exit code and nothing is printed. Used by agent-loader.sh on POSIX (where `exec` replaces
 *   the shell with the host).
 * - `launch`: validate harness, agent, and launcher, prepare the identity projection, spawn
 *   the harness with inherited stdio, start the fail-open Colony Mesh sidecar, and exit with
 *   the harness's exit code. Used directly and by the Windows shims (agent-loader.cmd / .ps1).
 *
 * - `substrate`: list the substrate files a remote lease may load (virtual ids), or print one by
 *   id, through HostSession. Fail closed: any error exits non-zero and prints nothing.
 *
 * Usage:
 *   bun agent-loader.ts substrate --agent <id> --harness <name> [--id <virtual id>]
 *   bun agent-loader.ts prepare --agent <id> --harness <name> [--force]
 *   bun agent-loader.ts launch [--force] <agent> <harness> [host args...]
 */
import { spawn as nodeSpawn } from "node:child_process";
import { accessSync, closeSync, constants as fsConstants, mkdirSync, openSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import * as nativePath from "node:path";
import { join, posix as posixPath, resolve, win32 as win32Path } from "node:path";
import { isTenantId, readRosterAgentIds, resolveColonyPath } from "../../packages/identity-runtime/src/roster.ts";
import { isStale, writeCacheAtomic } from "./fetch-identity-cache.ts";
import { fetchIdentityProjection, type ProjectionFetcher } from "./fetch-projection.ts";
import { FileSessionStore, HostSession } from "./host-session.ts";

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
  kiro: { clientId: "kiro", surfaceId: (agent) => `kiro-${agent}` },
};

export type LauncherPlatform = "posix" | "win32";

export type LauncherSpec =
  | { kind: "path"; segments: readonly string[]; extensions: readonly string[] }
  | {
      kind: "command";
      command: string;
      extensions: readonly string[];
      /** Also looked up in the launch directory, so the launcher shipped in this repository is found. */
      launchDirSegments?: readonly string[];
    };

export type PathApi = Pick<typeof nativePath, "join" | "resolve" | "dirname" | "extname">;

const WIN32_SCRIPT_EXTS = [".cmd", ".exe", ".bat", ".ps1"] as const;
const WIN32_COMMAND_EXTS = [".exe", ".cmd", ".bat", ""] as const;

/** Per-platform launcher definitions covering every harness in SURFACES. */
export const LAUNCHERS: Record<LauncherPlatform, Record<string, LauncherSpec>> = {
  posix: {
    claude: { kind: "path", segments: ["claude", "claudia"], extensions: [""] },
    codex: { kind: "path", segments: ["codex", "codexia"], extensions: [""] },
    omp: { kind: "path", segments: ["omp", "omp-agent"], extensions: [""] },
    reasonix: { kind: "command", command: "reasonix-patched", extensions: [""] },
    agy: { kind: "path", segments: ["agy", "agyia"], extensions: [""] },
    kiro: { kind: "path", segments: ["kiro", "kiroia"], extensions: [""] },
  },
  win32: {
    claude: { kind: "path", segments: ["claude", "claudia"], extensions: WIN32_SCRIPT_EXTS },
    codex: { kind: "path", segments: ["codex", "codexia"], extensions: WIN32_SCRIPT_EXTS },
    omp: { kind: "path", segments: ["omp", "omp-agent"], extensions: WIN32_SCRIPT_EXTS },
    reasonix: {
      kind: "command",
      command: "reasonix-patched",
      extensions: WIN32_COMMAND_EXTS,
      launchDirSegments: ["reasonix-patched"],
    },
    agy: { kind: "path", segments: ["agy", "agyia"], extensions: WIN32_SCRIPT_EXTS },
    kiro: { kind: "path", segments: ["kiro", "kiroia"], extensions: WIN32_SCRIPT_EXTS },
  },
};

export function launcherPlatform(platform: string = process.platform): LauncherPlatform {
  return platform === "win32" ? "win32" : "posix";
}

export interface PrepareOptions {
  agent: string;
  harness: string;
  force: boolean;
  origin: string;
  home: string;
  /** Roster files, first existing wins. None existing means the runtime's join is the authority. */
  rosterCandidates: string[];
  pathApi?: Pick<typeof nativePath, "join">;
  fetcher?: ProjectionFetcher;
  timeoutMs?: number;
}

export interface ResolveLauncherOptions {
  harness: string;
  launchDir: string;
  pathEnv?: string;
  platform?: LauncherPlatform | NodeJS.Platform;
  pathApi?: PathApi;
  accessCheck?: (candidate: string, platform: LauncherPlatform) => boolean;
}

export interface MeshSidecarOptions {
  agent: string;
  harness: string;
  parentPid: number;
  hostArgs: string[];
  cwd: string;
  home: string;
  repoRoot: string;
  env: Record<string, string | undefined>;
  pathApi?: PathApi;
}

export interface LaunchOptions {
  agent: string;
  harness: string;
  force: boolean;
  hostArgs: string[];
  origin: string;
  home: string;
  launchDir: string;
  rosterCandidates: string[];
  repoRoot: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  platform?: LauncherPlatform | NodeJS.Platform;
  pathApi?: PathApi;
  fetcher?: ProjectionFetcher;
  timeoutMs?: number;
  accessCheck?: (candidate: string, platform: LauncherPlatform) => boolean;
}

function withTimeout(base: ProjectionFetcher, timeoutMs: number): ProjectionFetcher {
  return (url, init) => base(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultAccessCheck(candidate: string, platform: LauncherPlatform): boolean {
  try {
    const stats = statSync(candidate);
    if (!stats.isFile()) return false;
    if (platform === "posix") {
      accessSync(candidate, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function validateAgentAndHarness(agent: string, harness: string, candidates: string[]): Surface {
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
  const rosterPath = resolveColonyPath({ candidates });
  if (rosterPath && !readRosterAgentIds(rosterPath).includes(agent)) {
    throw new LoaderError(EXIT_USAGE, `agent-loader: unknown agent '${agent}' (not in ${rosterPath})`);
  }
  return surface;
}

/**
 * Directory that holds the per-harness launchers. `AGENT_LOADER_LAUNCH_DIR` always wins. Without
 * it, the main (POSIX) host keeps its launchers under the home `scripts` directory, and Windows
 * uses the launchers shipped in this repository.
 */
export function defaultLaunchDir(
  platform: LauncherPlatform | NodeJS.Platform,
  home: string,
  repoRoot: string,
  env: Record<string, string | undefined> = process.env,
  pathApi?: Pick<typeof nativePath, "join">,
): string {
  const override = env.AGENT_LOADER_LAUNCH_DIR;
  if (override) return override;
  const plat = launcherPlatform(platform);
  const api = pathApi ?? (plat === "win32" ? win32Path : posixPath);
  if (plat === "win32") return api.join(repoRoot, "scripts", "identity-runtime", "launchers", "win32");
  return api.join(home, "scripts");
}

export function rosterCandidates(
  repoRoot: string,
  home: string = homedir(),
  pathApi: Pick<typeof nativePath, "join"> = nativePath,
): string[] {
  return [pathApi.join(home, ".anima", "data", "colony.json"), pathApi.join(repoRoot, "data", "colony.json")];
}

export function identityCachePath(
  home: string,
  agent: string,
  pathApi: Pick<typeof nativePath, "join"> = nativePath,
): string {
  return pathApi.join(home, ".agent-runtime", agent, "CORE_IDENTITY.md");
}

/** Returns the absolute path of the agent's cached identity file, refreshed if needed. */
export async function prepareIdentity(options: PrepareOptions): Promise<string> {
  const { agent, harness } = options;
  const surface = validateAgentAndHarness(agent, harness, options.rosterCandidates);

  const target = identityCachePath(options.home, agent, options.pathApi);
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

export interface SubstrateOptions {
  agent: string;
  harness: string;
  /** A virtual id from the list; absent lists every file the lease may load. */
  id?: string;
  origin: string;
  home: string;
  rosterCandidates: string[];
  fetcher?: ProjectionFetcher;
  timeoutMs?: number;
}

/** The substrate list (no id) or one file (with id), as pretty JSON. Throws LoaderError on any failure. */
export async function substrateIdentity(options: SubstrateOptions): Promise<string> {
  const { agent, harness } = options;
  const surface = validateAgentAndHarness(agent, harness, options.rosterCandidates);
  const session = new HostSession({
    origin: options.origin,
    tenant: agent,
    clientId: surface.clientId,
    surfaceId: surface.surfaceId(agent),
    joinMessage: `Load ${agent} substrate for ${surface.surfaceId(agent)}.`,
    store: new FileSessionStore(join(options.home, ".agent-runtime", agent, `${harness}-substrate-session.json`)),
    fetcher: options.fetcher,
    timeoutMs: options.timeoutMs ?? FETCH_TIMEOUT_MS,
  });
  try {
    const result = options.id ? await session.loadSubstrate(options.id) : await session.listSubstrate();
    return JSON.stringify(result, null, 2);
  } catch (error) {
    throw new LoaderError(EXIT_FETCH, `agent-loader: ${agent}: substrate ${options.id ? "load" : "list"} failed: ${describe(error)}`);
  }
}

export function parseSubstrateArgs(argv: string[]): { agent: string; harness: string; id?: string } {
  const usage = "usage: agent-loader.ts substrate --agent <id> --harness <name> [--id <virtual id>]";
  if (argv[0] !== "substrate") throw new LoaderError(EXIT_USAGE, usage);
  const agent = readFlag(argv, "agent", usage);
  const harness = readFlag(argv, "harness", usage);
  if (!agent || !harness) throw new LoaderError(EXIT_USAGE, `agent-loader: --agent and --harness are required\n${usage}`);
  return { agent, harness, id: readFlag(argv, "id", usage) };
}

/** A flag value must be a real value: present and not the next flag. Fail closed otherwise. */
function readFlag(argv: string[], name: string, usage: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return undefined;
  const value = argv[i + 1];
  if (value === undefined || value.startsWith("-")) {
    throw new LoaderError(EXIT_USAGE, `agent-loader: --${name} requires a value\n${usage}`);
  }
  return value;
}

export function parsePrepareArgs(argv: string[]): { agent: string; harness: string; force: boolean } {
  const usage = "usage: agent-loader.ts prepare --agent <id> --harness <name> [--force]";
  if (argv[0] !== "prepare") throw new LoaderError(EXIT_USAGE, usage);
  const agent = readFlag(argv, "agent", usage);
  const harness = readFlag(argv, "harness", usage);
  if (!agent || !harness) throw new LoaderError(EXIT_USAGE, `agent-loader: --agent and --harness are required\n${usage}`);
  return { agent, harness, force: argv.includes("--force") };
}

export function parseLaunchArgs(argv: string[]): { agent: string; harness: string; force: boolean; hostArgs: string[] } {
  const usage = "usage: agent-loader [--force] <agent> <harness> [host args...]";
  if (argv[0] !== "launch") throw new LoaderError(EXIT_USAGE, usage);
  let i = 1;
  let force = false;
  if (argv[i] === "--force") {
    force = true;
    i += 1;
  }
  if (argv.length - i < 2) {
    throw new LoaderError(EXIT_USAGE, usage);
  }
  const [agent, harness] = [argv[i]!, argv[i + 1]!];
  // Positionals are a tenant id and a harness name; a flag shape here means the caller
  // forgot the value, so reject it instead of launching a harness named "--harness".
  for (const [name, value] of [["agent", agent], ["harness", harness]] as const) {
    if (value.startsWith("-")) {
      throw new LoaderError(EXIT_USAGE, `agent-loader: ${name} requires a value, got '${value}'\n${usage}`);
    }
  }
  return { agent, harness, force, hostArgs: argv.slice(i + 2) };
}

/** Resolves the platform-specific launcher executable or script for a harness. */
export function resolveLauncher(options: ResolveLauncherOptions): string {
  const plat = launcherPlatform(options.platform ?? process.platform);
  const pathApi = options.pathApi ?? (plat === "win32" ? win32Path : posixPath);
  const check = options.accessCheck ?? defaultAccessCheck;

  if (!Object.hasOwn(SURFACES, options.harness) || !Object.hasOwn(LAUNCHERS[plat], options.harness)) {
    throw new LoaderError(
      EXIT_USAGE,
      `agent-loader: unsupported harness '${options.harness}' (supported: ${Object.keys(SURFACES).join(", ")})`,
    );
  }

  const spec = LAUNCHERS[plat][options.harness]!;
  if (spec.kind === "command") {
    // A launcher shipped in the launch directory wins over PATH, like the other harnesses, so the
    // repository's own launcher (with its identity checks) is the one that runs on Windows.
    const launchDirBase = spec.launchDirSegments
      ? pathApi.join(options.launchDir, ...spec.launchDirSegments)
      : undefined;
    if (launchDirBase) {
      for (const ext of spec.extensions) {
        const candidate = `${launchDirBase}${ext}`;
        if (check(candidate, plat)) return candidate;
      }
    }
    const sep = plat === "win32" ? ";" : ":";
    const dirs = (options.pathEnv ?? "")
      .split(sep)
      .map((entry) => (plat === "win32" ? entry.replace(/^"(.*)"$/, "$1") : entry))
      .filter((entry) => entry.length > 0);
    for (const dir of dirs) {
      for (const ext of spec.extensions) {
        const candidate = pathApi.join(dir, `${spec.command}${ext}`);
        if (check(candidate, plat)) return candidate;
      }
    }
    const where = launchDirBase ? `${launchDirBase} or on PATH` : "on PATH";
    throw new LoaderError(EXIT_USAGE, `agent-loader: launcher not found ${where}: ${spec.command}`);
  }

  const base = pathApi.join(options.launchDir, ...spec.segments);
  for (const ext of spec.extensions) {
    const candidate = `${base}${ext}`;
    if (check(candidate, plat)) return candidate;
  }
  throw new LoaderError(EXIT_USAGE, `agent-loader: launcher not executable: ${base}`);
}

/** Wraps Windows script launchers (.ps1, .cmd, .bat) with their host interpreter when needed. */
export function buildSpawnCommand(
  launcherPath: string,
  spawnArgs: string[],
  platform: LauncherPlatform | NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): string[] {
  if (launcherPlatform(platform) === "win32") {
    const lower = launcherPath.toLowerCase();
    if (lower.endsWith(".ps1")) {
      return ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcherPath, ...spawnArgs];
    }
    if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
      const comspec = env.ComSpec || env.COMSPEC || "cmd.exe";
      return [comspec, "/c", launcherPath, ...spawnArgs];
    }
  }
  return [launcherPath, ...spawnArgs];
}

/** Determines the project directory the harness will run in, matching agent-loader.sh. */
export function resolveMeshCwd(
  harness: string,
  hostArgs: string[],
  cwd: string = process.cwd(),
  pathApi: Pick<typeof nativePath, "resolve"> = nativePath,
  realpath: (target: string) => string = realpathSync,
): string {
  let selected = cwd;
  if (harness === "omp") {
    if (hostArgs.length > 0 && hostArgs[0] !== "--") {
      selected = hostArgs[0]!;
    }
  } else if (harness === "codex") {
    let prev = "";
    for (const arg of hostArgs) {
      if (prev === "-C" || prev === "--cd") {
        selected = arg;
        prev = "";
        continue;
      }
      if (arg === "--") break;
      if (arg.startsWith("--cd=")) {
        selected = arg.slice("--cd=".length);
      } else if (arg.startsWith("-C") && arg.length > 2) {
        selected = arg.slice(2);
      }
      prev = arg;
    }
  }
  const resolved = pathApi.resolve(cwd, selected);
  try {
    return realpath(resolved);
  } catch {
    return resolved;
  }
}

/** Fail-open background launch of the Colony Mesh sidecar; never blocks or fails a harness launch. */
export function startMeshSidecar(options: MeshSidecarOptions): void {
  try {
    if (options.env.AGENT_LOADER_MESH === "0") return;
    const pathApi = options.pathApi ?? nativePath;
    const sidecar =
      options.env.AGENT_LOADER_MESH_SIDECAR ||
      pathApi.join(options.repoRoot, "node_modules", "colony-mesh", "bin", "mesh-sidecar.ts");
    if (!statSync(sidecar).isFile()) return;

    const meshLog = options.env.AGENT_LOADER_MESH_LOG || pathApi.join(options.home, ".anima", "logs", "mesh-sidecar.log");
    mkdirSync(pathApi.dirname(meshLog), { recursive: true });
    const meshCwd = resolveMeshCwd(options.harness, options.hostArgs, options.cwd, pathApi);

    const logFd = openSync(meshLog, "a");
    try {
      const child = nodeSpawn(
        process.execPath,
        [
          sidecar,
          "--agent",
          options.agent,
          "--harness",
          options.harness,
          "--parent",
          String(options.parentPid),
          "--cwd",
          meshCwd,
        ],
        {
          cwd: options.cwd,
          env: options.env,
          detached: true,
          stdio: ["ignore", logFd, logFd],
          windowsHide: true,
        },
      );
      child.unref();
    } finally {
      closeSync(logFd);
    }
  } catch {
    // Fail open: sidecar errors must never prevent launching the harness.
  }
}

/** Validates inputs and launcher, prepares identity, spawns the harness, and returns its exit code. */
export async function launch(options: LaunchOptions): Promise<number> {
  const plat = launcherPlatform(options.platform ?? process.platform);
  const pathApi = options.pathApi ?? (plat === "win32" ? win32Path : posixPath);
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();

  validateAgentAndHarness(options.agent, options.harness, options.rosterCandidates);
  const launcher = resolveLauncher({
    harness: options.harness,
    launchDir: options.launchDir,
    pathEnv: env.PATH ?? env.Path ?? "",
    platform: plat,
    pathApi,
    accessCheck: options.accessCheck,
  });

  const identity = await prepareIdentity({
    agent: options.agent,
    harness: options.harness,
    force: options.force,
    origin: options.origin,
    home: options.home,
    rosterCandidates: options.rosterCandidates,
    fetcher: options.fetcher,
    timeoutMs: options.timeoutMs,
  });

  const childEnv: Record<string, string | undefined> = {
    ...env,
    AGENT_NAME: options.agent,
    AGENT_IDENTITY_FILE: identity,
  };
  if (options.harness === "reasonix") {
    childEnv.REASONIX_APPENDIX_FILE = identity;
  }

  const spawnArgs = options.harness === "codex" ? [identity, ...options.hostArgs] : [...options.hostArgs];
  const cmd = buildSpawnCommand(launcher, spawnArgs, plat, childEnv);
  const proc = Bun.spawn(cmd, {
    cwd,
    env: childEnv,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });

  startMeshSidecar({
    agent: options.agent,
    harness: options.harness,
    parentPid: proc.pid,
    hostArgs: options.hostArgs,
    cwd,
    home: options.home,
    repoRoot: options.repoRoot,
    env: childEnv,
    pathApi,
  });

  return await proc.exited;
}

if (import.meta.main) {
  try {
    const argv = Bun.argv.slice(2);
    const subcommand = argv[0];
    const repoRoot = resolve(import.meta.dir, "..", "..");
    const home = homedir();
    const origin = Bun.env.IDENTITY_RUNTIME_URL ?? "http://127.0.0.1:13541";

    if (subcommand === "prepare") {
      const args = parsePrepareArgs(argv);
      const path = await prepareIdentity({
        ...args,
        origin,
        home,
        rosterCandidates: rosterCandidates(repoRoot, home),
      });
      process.stdout.write(`${path}\n`);
    } else if (subcommand === "substrate") {
      const args = parseSubstrateArgs(argv);
      const out = await substrateIdentity({
        ...args,
        origin,
        home,
        rosterCandidates: rosterCandidates(repoRoot, home),
      });
      process.stdout.write(`${out}\n`);
    } else if (subcommand === "launch") {
      const args = parseLaunchArgs(argv);
      const launchDir = defaultLaunchDir(process.platform, home, repoRoot, Bun.env);
      const code = await launch({
        ...args,
        origin,
        home,
        launchDir,
        rosterCandidates: rosterCandidates(repoRoot, home),
        repoRoot,
        cwd: process.cwd(),
        env: process.env,
      });
      process.exit(code);
    } else {
      throw new LoaderError(EXIT_USAGE, "usage: agent-loader.ts <prepare|launch|substrate> ...");
    }
  } catch (error) {
    if (!(error instanceof LoaderError)) throw error;
    console.error(error.message);
    process.exit(error.code);
  }
}
