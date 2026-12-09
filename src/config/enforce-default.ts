/**
 * `policy.enforce` defaults to `warn` (#751): a room that declares no mode logs a violation and still
 * runs the tool. That is the first behaviour a new deployment inherits, so the server names every room
 * relying on it at startup instead of leaving it implicit.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import yaml from "js-yaml";
import { DEFAULT_POLICY_ENFORCE, type PolicyEnforceMode } from "./types";

export interface InheritDefaultRecord {
  event: "policy_enforce_default";
  mode: PolicyEnforceMode;
  rooms: string[];
}

/**
 * True when the config text has a `policy` block that declares no `enforce`, i.e. the room silently
 * runs in the default mode. Unparseable or shapeless text answers false: it is not a room the server
 * can report, and config loading already rejects it.
 */
export function inheritsEnforceDefault(configText: string): boolean {
  let parsed: unknown;
  try {
    parsed = yaml.load(configText);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
  const policy = (parsed as Record<string, unknown>).policy;
  if (typeof policy !== "object" || policy === null || Array.isArray(policy)) return false;
  return (policy as Record<string, unknown>).enforce === undefined;
}

export interface WarnInheritingOptions {
  roomsDir: string;
  /** Receives one record per startup when any room inherits the default. Defaults to one JSON line on stderr. */
  log?: (record: InheritDefaultRecord) => void;
}

function defaultLog(record: InheritDefaultRecord): void {
  process.stderr.write(JSON.stringify(record) + "\n");
}

/**
 * Read every room's `config.yaml` and return the sorted names (room directories, `_`-prefixed dirs
 * skipped) whose policy leaves `enforce` at the default. Logs one line naming them; logs nothing when
 * every room declares a mode, and treats a missing rooms directory as "nothing to report".
 */
export async function warnRoomsInheritingEnforceDefault(options: WarnInheritingOptions): Promise<string[]> {
  const { roomsDir, log = defaultLog } = options;
  let entries;
  try {
    entries = await readdir(roomsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const names = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_"))
    .map((entry) => entry.name)
    .sort();
  const inheriting: string[] = [];
  for (const name of names) {
    let text: string;
    try {
      text = await readFile(join(roomsDir, name, "config.yaml"), "utf8");
    } catch {
      continue;
    }
    if (inheritsEnforceDefault(text)) inheriting.push(name);
  }
  if (inheriting.length > 0) log({ event: "policy_enforce_default", mode: DEFAULT_POLICY_ENFORCE, rooms: inheriting });
  return inheriting;
}

/** Rooms directories already reported in this process, keyed so a second startup in one process stays silent. */
const reportedRoomsDirs = new Set<string>();

/**
 * The one startup entry point (#831 review). A room that inherits the default must produce exactly one
 * `policy_enforce_default` record per process, so this wraps the scan with a once-guard keyed by the rooms
 * directory: a repeated `startServer`, or a second call site, cannot log the same condition twice.
 */
export async function reportEnforceDefaultOnce(options: WarnInheritingOptions): Promise<string[]> {
  if (reportedRoomsDirs.has(options.roomsDir)) return [];
  const inheriting = await warnRoomsInheritingEnforceDefault(options);
  reportedRoomsDirs.add(options.roomsDir);
  return inheriting;
}
