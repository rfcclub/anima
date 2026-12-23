import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";

interface PluginSettings {
  agentId: string;
  dbEnv: string;
  dbPath: string[];
  pluginId: string;
  pluginName: string;
  engineId: string;
  engineName: string;
  logName: string;
}

export function pluginSettings(input: unknown): PluginSettings {
  const value = (input as { runtimeCapabilities?: { sharedPlugin?: PluginSettings } } | null)?.runtimeCapabilities?.sharedPlugin;
  if (!value || ![value.agentId, value.dbEnv, value.pluginId, value.pluginName,
      value.engineId, value.engineName, value.logName].every(v => typeof v === "string" && v.trim()) ||
      !/^[a-z0-9][a-z0-9-]*$/.test(value.agentId) ||
      !Array.isArray(value.dbPath) || !value.dbPath.length ||
      value.dbPath.some(v => typeof v !== "string" || !v || v === "." || v === ".." || /[\\/]/.test(v))) {
    throw new Error("Invalid shared plugin configuration");
  }
  return value;
}

const path = process.env.IDENTITY_RUNTIME_COLONY_JSON || new URL("../../../data/colony.json", import.meta.url);
export const settings = pluginSettings(JSON.parse(readFileSync(path, "utf8")));

export function extractAgentId(sessionKey: string | undefined): string {
  const [prefix, id] = sessionKey?.split(":") ?? [];
  return (prefix === "agent" && id?.trim()) || settings.agentId;
}

export function sharedDbPath(env: Record<string, string | undefined> = process.env): string {
  return env[settings.dbEnv] || join(homedir(), ...settings.dbPath);
}

export function requireMemory<T>(id: string, lookup: (key: string) => { memory: T } | null): T {
  const state = lookup(id);
  if (!state) throw new Error("Session memory is not initialized");
  return state.memory;
}
