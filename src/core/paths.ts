// ---------------------------------------------------------------------------
// AnimaPaths: the one module that resolves anima directories and per-agent
// file paths. It is the only reader of ANIMA_ROOMS_DIR, ANIMA_STATE_DIR,
// ANIMA_SUBSTRATE_DIR and homedir() for anima paths.
// ---------------------------------------------------------------------------

import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export interface AnimaPathsOptions {
  /** Rooms directory. Default: `ANIMA_ROOMS_DIR`, else `~/.anima/rooms`. */
  roomsDir?: string;
  /** State directory. Default: `ANIMA_STATE_DIR`, else `<cwd>/state`. */
  stateDir?: string;
  /** Default substrate root. Default: `ANIMA_SUBSTRATE_DIR`, else `~/substrate`. */
  substrateDir?: string;
  /** Home directory. Default: the OS home directory. */
  home?: string;
  /** Environment to read. Default: `process.env`. */
  env?: Record<string, string | undefined>;
}

export class AnimaPaths {
  readonly home: string;
  readonly roomsDir: string;
  readonly stateDir: string;
  readonly defaultSubstrateDir: string;
  /** Per-agent data root: `~/.anima/agents`. */
  readonly agentsDir: string;

  constructor(options: AnimaPathsOptions = {}) {
    const env = options.env ?? process.env;
    this.home = options.home ?? env.HOME ?? homedir();
    this.roomsDir = resolve(this.expand(options.roomsDir ?? env.ANIMA_ROOMS_DIR ?? join(this.home, ".anima", "rooms")));
    this.stateDir = resolve(this.expand(options.stateDir ?? env.ANIMA_STATE_DIR ?? join(process.cwd(), "state")));
    this.defaultSubstrateDir = resolve(this.expand(options.substrateDir ?? env.ANIMA_SUBSTRATE_DIR ?? join(this.home, "substrate")));
    this.agentsDir = join(this.home, ".anima", "agents");
  }

  /** Expand a leading `~` against this home directory. */
  expand(path: string): string {
    if (path === "~") return this.home;
    if (path.startsWith("~/")) return join(this.home, path.slice(2));
    return path;
  }

  roomDir(agent: string): string {
    return join(this.roomsDir, agent);
  }

  agentDir(agent: string): string {
    return join(this.agentsDir, agent);
  }

  memoryDb(agent: string): string {
    return join(this.agentDir(agent), "memory.db");
  }

  hindsightRetainState(agent: string): string {
    return join(this.agentDir(agent), "hindsight-retain-state.json");
  }

  contextDb(agent: string): string {
    return join(this.roomDir(agent), "context.db");
  }

  /** The configured `memory.substrateDir` for an agent, or the colony default. */
  substrateDir(_agent: string, configured?: string): string {
    if (!configured) return this.defaultSubstrateDir;
    const expanded = this.expand(configured);
    return isAbsolute(expanded) ? expanded : resolve(expanded);
  }

  sessionsDb(): string {
    return join(this.stateDir, "sessions.db");
  }

  threadsDb(): string {
    return join(this.stateDir, "threads.db");
  }
}

/** Paths for the current environment. Built per call so a changed environment variable is seen. */
export function animaPaths(): AnimaPaths {
  return new AnimaPaths();
}
