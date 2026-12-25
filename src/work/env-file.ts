/**
 * Reading an operator's env file at run time (#1334). The server starts with the env its service manager gave it
 * (systemd `EnvironmentFile`, or a shell that sourced `~/.anima/anima.env`); a change to a setting that must take
 * effect without a restart is read from that same file while the process runs.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Where the operator's env file lives: `ANIMA_ENV_FILE`, else `$ANIMA_HOME/anima.env`, else `~/.anima/anima.env`. */
export function resolveAnimaEnvFile(env: Readonly<Record<string, string | undefined>> = process.env): string {
  if (env.ANIMA_ENV_FILE?.trim()) return env.ANIMA_ENV_FILE.trim();
  const home = env.ANIMA_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".anima");
  return join(home, "anima.env");
}

/**
 * The `KEY=value` pairs of an env file. A `#` line or a blank line is skipped, an optional leading `export ` is
 * dropped, and one pair of matching surrounding quotes is removed. A malformed line is skipped rather than failing
 * the read: one bad line must not hide every other setting.
 */
export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = body.slice(eq + 1).trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

/** The env file's values, or an empty map when the file is missing or unreadable. */
export function readEnvFile(path: string): Record<string, string> {
  try {
    if (!existsSync(path)) return {};
    return parseEnvFile(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}
