// ---------------------------------------------------------------------------
// Hindsight sync destination routing
// ---------------------------------------------------------------------------
// The Hindsight sync CLI must resolve an agent's memory destination exactly the
// way the server does: same room root, same config, same dedicated backend. A
// routed agent's Hindsight memories land in its dedicated episodic store, and
// nothing in this path may re-create the retired per-agent `memory.db`.
// ---------------------------------------------------------------------------

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadRoomConfig, type RoomConfig } from "../src/config/types";
import { expandHomePath } from "../src/memory/dedicated-episodic-store";

/**
 * The deployment's room root, resolved like the server's `roomsDir()`.
 * `ANIMA_ROOMS_DIR` wins; otherwise the server's `./rooms` default.
 */
export function resolveRoomsDir(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): string {
  return env["ANIMA_ROOMS_DIR"] ?? join(cwd, "rooms");
}

export interface HindsightRouteOptions {
  /** Agent whose memory the sync writes. */
  agent: string;
  /** Explicit `--config` path, when the operator passed one. */
  configPath?: string;
  /** Explicit `--db` destination, which wins over the configured backend. */
  dbPath?: string;
  env?: Record<string, string | undefined>;
  cwd?: string;
}

export interface HindsightRoute {
  /** Where the sync writes. */
  dbPath: string;
  /** True when the destination is the agent's dedicated backend. */
  dedicated: boolean;
  /** Row owner recorded in the dedicated backend. */
  agentName: string;
  /** The room config used for routing, when one was read. */
  config?: RoomConfig;
}

/** Raised when the routing itself is unusable; the CLI exits instead of guessing. */
export class HindsightRouteError extends Error {}

/**
 * Resolve where a Hindsight sync for `agent` writes.
 *
 * - `--db` is an explicit destination and wins.
 * - An explicit `--config` must exist and parse; a missing or broken file is an
 *   error rather than "no routing", because falling through would re-create the
 *   agent's retired `memory.db`.
 * - A config that declares `memory.dedicatedStore` routes the sync there and
 *   refuses to attribute the agent's memories to another owner.
 * - Only an agent with no dedicated backend configured keeps the legacy store.
 */
export function resolveHindsightRoute(
  options: HindsightRouteOptions,
): HindsightRoute {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const explicitDb = options.dbPath;

  let config: RoomConfig | undefined;
  if (options.configPath !== undefined) {
    const path = expandHomePath(options.configPath);
    if (!existsSync(path)) {
      throw new HindsightRouteError(
        `hindsight-neuron-sync.ts: config not found: ${path}`,
      );
    }
    try {
      config = loadRoomConfig(readFileSync(path, "utf8"));
    } catch (err) {
      throw new HindsightRouteError(
        `hindsight-neuron-sync.ts: cannot read config ${path}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  } else {
    const path = join(resolveRoomsDir(env, cwd), options.agent, "config.yaml");
    if (existsSync(path)) {
      try {
        config = loadRoomConfig(readFileSync(path, "utf8"));
      } catch (err) {
        // The deployment routes this agent through this file, so an unreadable
        // config must not silently downgrade the agent to the legacy store.
        throw new HindsightRouteError(
          `hindsight-neuron-sync.ts: cannot read config ${path}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  const dedicated = config?.memory?.dedicatedStore;
  // The mismatch check applies whether or not `--db` was passed: `agentName`
  // comes from the config, so a `--db` destination with a config routing an
  // agent to another owner's store would still mis-attribute its memories.
  if (dedicated && dedicated.agent !== options.agent) {
    throw new HindsightRouteError(
      `hindsight-neuron-sync.ts: config routes ${options.agent} to the dedicated store for ${dedicated.agent}`,
    );
  }

  if (explicitDb !== undefined) {
    return {
      dbPath: expandHomePath(explicitDb),
      dedicated: dedicated !== undefined,
      agentName: dedicated?.agent ?? options.agent,
      config,
    };
  }
  if (dedicated !== undefined) {
    return {
      dbPath: expandHomePath(dedicated.dbPath),
      dedicated: true,
      agentName: dedicated.agent,
      config,
    };
  }
  return {
    dbPath: join(homedir(), ".anima", "agents", options.agent, "memory.db"),
    dedicated: false,
    agentName: options.agent,
    config,
  };
}
