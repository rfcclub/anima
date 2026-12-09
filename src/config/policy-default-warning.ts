import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { inheritsToolPolicyEnforce } from "./types";

type Warning = (message: string, fields: Record<string, unknown>) => void;

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/** Same room discovery used by the server's status endpoint. */
export async function listRoomNames(roomsDir: string): Promise<string[]> {
  try {
    const entries = await readdir(roomsDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_"))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

/** Warn once per server start. Inspection is read-only and never changes enforcement. */
export async function warnAboutInheritedToolPolicy(roomsDir: string, warn: Warning): Promise<void> {
  let candidates: string[];
  try {
    candidates = await listRoomNames(roomsDir);
  } catch {
    warn("could not inspect rooms for inherited tool policy", { event: "tool_policy_rooms_unreadable" });
    return;
  }

  const rooms: string[] = [];
  for (const room of candidates) {
    try {
      const text = await Bun.file(join(roomsDir, room, "config.yaml")).text();
      if (inheritsToolPolicyEnforce(text)) rooms.push(room);
    } catch (error) {
      // Some directories are not rooms. Never log parser errors or raw YAML: they can repeat secrets.
      if (!missing(error)) {
        warn("could not inspect room config for inherited tool policy", { event: "tool_policy_room_unreadable", room });
      }
    }
  }
  if (rooms.length > 0) {
    warn("rooms inherit policy.enforce: warn; violations are logged and tools still run. Set policy.enforce: block to refuse them.", {
      event: "tool_policy_default_warn",
      rooms,
    });
  }
}
