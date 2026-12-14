import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ProviderToolDefinition } from "../providers/interface";
import { sandboxCommand, sanitizedEnv, SANDBOX_BINARY, type SandboxProfile } from "../work/sandbox";
import { spawnSession, type SessionHandle, type StopResult } from "../work/supervisor";
import { loadEnabledPlugins, type LoadedPlugin, type PluginSkipLog } from "./loader";
import type { PluginCapability, PluginToolManifest } from "./manifest";

const READONLY_FALLBACK_ROOT = "/var/empty";
const STOP_GRACE_MS = 200;

export interface PluginAuditRecord {
  readonly event: "plugin_tool_call";
  readonly agent: string | undefined;
  readonly pluginId: string;
  readonly tool: string;
  readonly cwd: string;
  readonly ok: boolean;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly exitCode: number | null;
}

export interface WorkPluginsConfig {
  readonly pluginsDir: string;
  readonly enabled: readonly string[];
  readonly grantedCapabilities: ReadonlySet<PluginCapability> | readonly PluginCapability[];
  readonly reservedTools?: ReadonlySet<string>;
  readonly perCallMs?: number;
  readonly maxOutputChars?: number;
  readonly logSkip?: (entry: PluginSkipLog) => void;
  readonly logAudit?: (record: PluginAuditRecord) => void;
}

export interface RegisteredPluginTool {
  readonly plugin: LoadedPlugin;
  readonly tool: PluginToolManifest;
  readonly entrypointStat: { readonly dev: number; readonly ino: number; readonly mtimeMs: number };
}

export interface WorkPluginRegistry {
  readonly definitions: readonly ProviderToolDefinition[];
  readonly tools: ReadonlyMap<string, RegisteredPluginTool>;
  readonly skipped: readonly PluginSkipLog[];
}

export interface ExecutePluginToolOptions {
  readonly config: WorkPluginsConfig;
  readonly root: string;
  readonly tree: string;
  readonly tmp: string;
  readonly home: string;
  readonly denyReadRoots: string[];
  readonly parentEnv: Record<string, string | undefined>;
  readonly perCallMs: number;
  readonly maxOutput: number;
  readonly agent?: string;
  readonly sandboxBinary?: string;
  readonly signal?: AbortSignal;
  readonly onHandle?: (handle: SessionHandle) => void;
  readonly onHandleDone?: (handle: SessionHandle) => void;
}

const EMPTY_REGISTRY: WorkPluginRegistry = { definitions: [], tools: new Map(), skipped: [] };

const emitAudit = (config: WorkPluginsConfig, record: PluginAuditRecord): void => {
  try { (config.logAudit ?? ((r) => console.info(JSON.stringify(r))))(record); } catch { /* swallow throwing log sink */ }
};

/** Loads enabled plugins once at work-tool creation and pins each entrypoint stat for verify-before-exec. */
export function prepareWorkPlugins(config?: WorkPluginsConfig, extraReserved?: ReadonlySet<string>): WorkPluginRegistry {
  if (!config || config.enabled.length === 0) return EMPTY_REGISTRY;
  const reservedTools = extraReserved ? new Set([...(config.reservedTools ?? []), ...extraReserved]) : config.reservedTools;
  const { loaded, skipped } = loadEnabledPlugins({
    pluginsDir: config.pluginsDir, enabled: config.enabled, grantedCapabilities: config.grantedCapabilities,
    ...(reservedTools ? { reservedTools } : {}), ...(config.logSkip ? { log: config.logSkip } : {}),
  });
  const definitions: ProviderToolDefinition[] = [];
  const tools = new Map<string, RegisteredPluginTool>();
  const allSkipped: PluginSkipLog[] = [...skipped];
  for (const plugin of loaded) {
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(plugin.resolvedEntrypoint);
      if (!st.isFile() || st.nlink !== 1) throw new Error();
    } catch {
      const entry: PluginSkipLog = { pluginId: plugin.manifest.id, reason: "entrypoint-not-executable" };
      allSkipped.push(entry);
      try { config.logSkip?.(entry); } catch { /* swallow throwing log sink */ }
      continue;
    }
    const entrypointStat = { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs };
    for (const tool of plugin.manifest.tools) {
      definitions.push({
        name: tool.name, description: tool.description,
        parameters: { type: "object", properties: { ...tool.parameters.properties }, ...(tool.parameters.required ? { required: [...tool.parameters.required] } : {}) },
      });
      tools.set(tool.name, { plugin, tool, entrypointStat });
    }
  }
  return { definitions, tools, skipped: allSkipped };
}

function validatePluginArgs(tool: PluginToolManifest, args: Record<string, unknown>): string | null {
  const props = tool.parameters.properties;
  for (const key of Object.keys(args)) if (!Object.prototype.hasOwnProperty.call(props, key)) return `unknown argument '${key}'`;
  for (const req of tool.parameters.required ?? []) {
    if (!Object.prototype.hasOwnProperty.call(args, req) || args[req] === undefined) return `missing required argument '${req}'`;
  }
  for (const [key, schema] of Object.entries(props)) {
    if (!Object.prototype.hasOwnProperty.call(args, key) || args[key] === undefined) continue;
    const v = args[key];
    const ok = schema.type === "string" ? typeof v === "string" : schema.type === "number" ? typeof v === "number" && Number.isFinite(v) : typeof v === "boolean";
    if (!ok) return `argument '${key}' must be of type ${schema.type}`;
  }
  return null;
}

function verifyEntrypoint(entry: RegisteredPluginTool): boolean {
  try {
    const current = realpathSync(join(entry.plugin.resolvedPluginDir, entry.plugin.manifest.entrypoint));
    if (current !== entry.plugin.resolvedEntrypoint) return false;
    const st = statSync(current);
    const { dev, ino, mtimeMs } = entry.entrypointStat;
    if (!st.isFile() || st.nlink !== 1 || st.dev !== dev || st.ino !== ino || st.mtimeMs !== mtimeMs) return false;
    accessSync(current, constants.X_OK);
    return true;
  } catch { return false; }
}

function buildSandboxForPlugin(
  entry: RegisteredPluginTool,
  opts: Pick<ExecutePluginToolOptions, "tree" | "tmp" | "denyReadRoots">,
): { profile: SandboxProfile; cwd: string } {
  const caps = new Set<PluginCapability>(entry.plugin.manifest.capabilities);
  const writableRoots: string[] = [];
  if (caps.has("workTreeWrite")) writableRoots.push(opts.tree);
  if (caps.has("tmpWrite")) writableRoots.push(opts.tmp);
  if (writableRoots.length === 0) writableRoots.push(READONLY_FALLBACK_ROOT);
  const hasRead = caps.has("workTreeRead");
  return {
    profile: { writableRoots, denyReadRoots: hasRead ? [...opts.denyReadRoots] : [...opts.denyReadRoots, opts.tree], allowNetwork: false },
    cwd: hasRead ? opts.tree : entry.plugin.resolvedPluginDir,
  };
}

/** Runs one registered plugin tool inside a capability-scoped sandboxed supervised child process. */
export async function executePluginTool(
  entry: RegisteredPluginTool,
  args: Record<string, unknown>,
  opts: ExecutePluginToolOptions,
): Promise<{ text: string; ok: boolean }> {
  const { plugin, tool } = entry;
  const { profile, cwd } = buildSandboxForPlugin(entry, opts);
  const audit = (ok: boolean, timedOut: boolean, aborted: boolean, exitCode: number | null) =>
    emitAudit(opts.config, { event: "plugin_tool_call", agent: opts.agent, pluginId: plugin.manifest.id, tool: tool.name, cwd, ok, timedOut, aborted, exitCode });

  const argError = validatePluginArgs(tool, args);
  if (argError) { audit(false, false, false, null); return { text: `Error: invalid arguments for ${tool.name}: ${argError}`, ok: false }; }
  if (!verifyEntrypoint(entry)) { audit(false, false, false, null); return { text: `Error: plugin tool ${tool.name} entrypoint changed or unavailable`, ok: false }; }

  const deadlineMs = Math.max(50, Math.min(opts.config.perCallMs ?? opts.perCallMs, opts.perCallMs));
  const requestedOutput = typeof opts.config.maxOutputChars === "number" && Number.isFinite(opts.config.maxOutputChars) && opts.config.maxOutputChars > 0
    ? opts.config.maxOutputChars
    : opts.maxOutput;
  const captureChars = Math.max(256, Math.min(requestedOutput, opts.maxOutput));
  const argv = sandboxCommand(profile, [plugin.resolvedEntrypoint], opts.sandboxBinary ?? SANDBOX_BINARY);
  const env: Record<string, string> = {
    ...sanitizedEnv(opts.parentEnv, { home: opts.home, tmp: opts.tmp }),
    ANIMA_PLUGIN_ID: plugin.manifest.id, ANIMA_PLUGIN_TOOL: tool.name,
  };
  const handle = spawnSession({ argv, cwd, env, root: opts.root, deadlineMs, captureChars, stdin: JSON.stringify({ tool: tool.name, arguments: args }) });
  opts.onHandle?.(handle);
  let aborted = false;
  let keepHandleActive = false;
  let stopPromise: Promise<StopResult> | undefined;
  const ensureStopped = () => (stopPromise ??= handle.stopAndProve({ graceMs: STOP_GRACE_MS }));
  const onAbort = () => { aborted = true; void ensureStopped().catch(() => undefined); };
  if (opts.signal) {
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const exit = await handle.exited;
    const out = await handle.output;
    const stop = await ensureStopped();
    if (!stop.proven) keepHandleActive = true;
    const ok = !exit.timedOut && !aborted && exit.code === 0 && stop.proven;
    audit(ok, exit.timedOut, aborted, exit.code);
    if (exit.timedOut) return { text: `Error: plugin tool ${tool.name} timed out after ${Math.max(1, Math.round(deadlineMs / 1000))}s${stop.proven ? " and stopped" : "; could not confirm the process stopped"}`, ok: false };
    if (aborted) return { text: `Error: plugin tool ${tool.name} aborted${stop.proven ? " and stopped" : "; could not confirm the process stopped"}`, ok: false };
    if (exit.code !== 0) {
      const detail = out.text.trim();
      return { text: `Error: plugin tool ${tool.name} failed (exit code ${exit.code})${!stop.proven ? "; could not confirm the process stopped" : ""}${detail ? `\n${detail}` : ""}`, ok: false };
    }
    if (!stop.proven) return { text: `Error: plugin tool ${tool.name} finished, but could not confirm all processes stopped`, ok: false };
    return { text: out.text + (out.truncated ? "\n…[output truncated]" : ""), ok: true };
  } catch (error) {
    let proven = false;
    try { proven = (await ensureStopped()).proven; } catch { proven = false; }
    if (!proven) keepHandleActive = true;
    audit(false, false, aborted, null);
    const reason = error instanceof Error ? error.message : String(error);
    return { text: `Error: plugin tool ${tool.name} failed: ${reason}${proven ? "" : "; could not confirm the process stopped"}`, ok: false };
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    if (!keepHandleActive) opts.onHandleDone?.(handle);
  }
}

export const runPluginTool = executePluginTool;
