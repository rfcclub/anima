import { accessSync, closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { MAX_MANIFEST_BYTES, PLUGIN_CAPABILITIES, PLUGIN_ID_RE, parsePluginManifest, type PluginCapability, type PluginManifest } from "./manifest";

export const DEFAULT_RESERVED_TOOLS: ReadonlySet<string> = new Set(["bash", "read", "write", "edit", "publish", "code_map"]);

export type PluginSkipReason =
  | "plugins-dir-unavailable" | "invalid-plugin-id" | "duplicate-plugin-id" | "missing-plugin-dir"
  | "plugin-dir-outside-root" | "manifest-missing" | "manifest-symlink" | "manifest-hardlinked"
  | "manifest-too-large" | "manifest-unreadable" | "invalid-manifest" | "capability-not-granted"
  | "entrypoint-missing" | "entrypoint-outside-plugin-dir" | "entrypoint-hardlinked"
  | "entrypoint-not-executable" | "tool-collision";

export interface PluginSkipLog { readonly pluginId: string; readonly reason: PluginSkipReason; readonly detail?: string; }
export interface LoadedPlugin { readonly manifest: PluginManifest; readonly resolvedPluginDir: string; readonly resolvedEntrypoint: string; }
export interface LoadPluginsOptions {
  readonly pluginsDir: string;
  readonly enabled: readonly string[];
  readonly grantedCapabilities: ReadonlySet<PluginCapability> | readonly PluginCapability[];
  readonly reservedTools?: ReadonlySet<string>;
  readonly log?: (entry: PluginSkipLog) => void;
}
export interface LoadPluginsResult { readonly loaded: readonly LoadedPlugin[]; readonly skipped: readonly PluginSkipLog[]; }

const VALID_CAPS: ReadonlySet<string> = new Set(PLUGIN_CAPABILITIES);
const isSafeId = (id: string): boolean => PLUGIN_ID_RE.test(id) && !id.includes("..");
const isStrictlyInside = (parentReal: string, childReal: string): boolean => {
  const prefix = parentReal.endsWith(sep) ? parentReal : parentReal + sep;
  return childReal.startsWith(prefix) && childReal.length > prefix.length;
};

export function loadEnabledPlugins(opts: LoadPluginsOptions): LoadPluginsResult {
  if (opts.enabled.length === 0) return { loaded: [], skipped: [] };
  const loaded: LoadedPlugin[] = [];
  const skipped: PluginSkipLog[] = [];
  const skip = (rawId: string, reason: PluginSkipReason, detail?: string) => {
    const entry: PluginSkipLog = detail === undefined
      ? { pluginId: isSafeId(rawId) ? rawId : "<invalid>", reason }
      : { pluginId: isSafeId(rawId) ? rawId : "<invalid>", reason, detail };
    skipped.push(entry);
    try { opts.log?.(entry); } catch { /* swallow throwing log sink */ }
  };

  let baseReal: string;
  try {
    baseReal = realpathSync(opts.pluginsDir);
    if (!statSync(baseReal).isDirectory()) throw new Error();
  } catch {
    for (const rawId of opts.enabled) skip(rawId, "plugins-dir-unavailable");
    return { loaded, skipped };
  }

  const granted = new Set<PluginCapability>();
  for (const cap of opts.grantedCapabilities) if (VALID_CAPS.has(cap)) granted.add(cap);
  const reserved = opts.reservedTools ? new Set([...DEFAULT_RESERVED_TOOLS, ...opts.reservedTools]) : DEFAULT_RESERVED_TOOLS;
  const seenIds = new Set<string>();
  const seenTools = new Set<string>();

  for (const rawId of opts.enabled) {
    if (!isSafeId(rawId)) { skip(rawId, "invalid-plugin-id"); continue; }
    if (seenIds.has(rawId)) { skip(rawId, "duplicate-plugin-id"); continue; }
    seenIds.add(rawId);

    const expectedDir = join(baseReal, rawId);
    let dirReal: string;
    try {
      dirReal = realpathSync(expectedDir);
      if (!statSync(dirReal).isDirectory()) { skip(rawId, "missing-plugin-dir"); continue; }
    } catch { skip(rawId, "missing-plugin-dir"); continue; }
    if (dirReal !== expectedDir) { skip(rawId, "plugin-dir-outside-root"); continue; }

    let rawText: string | null = null;
    let fd: number;
    try { fd = openSync(join(dirReal, "manifest.json"), constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      skip(rawId, code === "ELOOP" ? "manifest-symlink" : code === "ENOENT" ? "manifest-missing" : "manifest-unreadable");
      continue;
    }
    try {
      const fStat = fstatSync(fd);
      if (!fStat.isFile()) { skip(rawId, "manifest-unreadable"); continue; }
      if (fStat.nlink !== 1) { skip(rawId, "manifest-hardlinked"); continue; }
      if (fStat.size > MAX_MANIFEST_BYTES) { skip(rawId, "manifest-too-large"); continue; }
      const buf = Buffer.allocUnsafe(MAX_MANIFEST_BYTES + 1);
      let total = 0;
      while (total < buf.length) {
        const n = readSync(fd, buf, total, buf.length - total, null);
        if (n === 0) break;
        total += n;
      }
      if (total > MAX_MANIFEST_BYTES) { skip(rawId, "manifest-too-large"); continue; }
      rawText = buf.subarray(0, total).toString("utf8");
    } catch { skip(rawId, "manifest-unreadable"); continue; }
    finally { closeSync(fd); }
    const parsed = parsePluginManifest(rawText, rawId);
    if (!parsed.ok) { skip(rawId, parsed.code === "manifest-too-large" ? "manifest-too-large" : "invalid-manifest", parsed.code); continue; }

    const missingCap = parsed.manifest.capabilities.find((c) => !granted.has(c));
    if (missingCap !== undefined) { skip(rawId, "capability-not-granted", missingCap); continue; }

    let entryReal: string;
    try { entryReal = realpathSync(join(dirReal, parsed.manifest.entrypoint)); } catch { skip(rawId, "entrypoint-missing"); continue; }
    if (!isStrictlyInside(dirReal, entryReal)) { skip(rawId, "entrypoint-outside-plugin-dir"); continue; }
    try {
      const eStat = statSync(entryReal);
      if (!eStat.isFile()) { skip(rawId, "entrypoint-not-executable"); continue; }
      if (eStat.nlink !== 1) { skip(rawId, "entrypoint-hardlinked"); continue; }
      accessSync(entryReal, constants.X_OK);
    } catch { skip(rawId, "entrypoint-not-executable"); continue; }

    const colliding = parsed.manifest.tools.find((t) => reserved.has(t.name) || seenTools.has(t.name));
    if (colliding !== undefined) { skip(rawId, "tool-collision", colliding.name); continue; }

    for (const t of parsed.manifest.tools) seenTools.add(t.name);
    loaded.push({ manifest: parsed.manifest, resolvedPluginDir: dirReal, resolvedEntrypoint: entryReal });
  }
  return { loaded, skipped };
}
