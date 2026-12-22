export const PLUGIN_CAPABILITIES = ["workTreeRead", "workTreeWrite", "tmpWrite"] as const;
export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];
export const MAX_MANIFEST_BYTES = 16 * 1024;
export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

const VERSION_RE = /^[A-Za-z0-9._+-]{1,32}$/;
const PROP_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
const CONTROL_RE = /[\x00-\x1f\x7f]/;
const CAP_SET: ReadonlySet<string> = new Set(PLUGIN_CAPABILITIES);
const TOP_KEYS = new Set(["id", "version", "entrypoint", "tools", "capabilities"]);
const TOOL_KEYS = new Set(["name", "description", "parameters"]);
const PARAM_KEYS = new Set(["type", "properties", "required"]);
const PROP_KEYS = new Set(["type", "description"]);
const PROP_TYPES = new Set(["string", "number", "boolean"]);
const FORBIDDEN_PROP_NAMES = new Set(["__proto__", "constructor", "prototype"]);

export interface PluginToolPropertySchema { readonly type: "string" | "number" | "boolean"; readonly description?: string; }
export interface PluginToolParametersSchema { readonly type: "object"; readonly properties: Readonly<Record<string, PluginToolPropertySchema>>; readonly required?: readonly string[]; }
export interface PluginToolManifest { readonly name: string; readonly description: string; readonly parameters: PluginToolParametersSchema; }
export interface PluginManifest { readonly id: string; readonly version: string; readonly entrypoint: string; readonly tools: readonly PluginToolManifest[]; readonly capabilities: readonly PluginCapability[]; }
export type ManifestErrorCode =
  | "manifest-too-large" | "invalid-json" | "invalid-shape" | "unknown-key" | "invalid-id" | "id-mismatch"
  | "invalid-version" | "invalid-entrypoint" | "invalid-tools" | "invalid-tool-name" | "duplicate-tool-name"
  | "invalid-parameters" | "invalid-capability" | "duplicate-capability";
export type ManifestParseResult = { readonly ok: true; readonly manifest: PluginManifest } | { readonly ok: false; readonly code: ManifestErrorCode };

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const hasUnknown = (o: Record<string, unknown>, allowed: ReadonlySet<string>) => Object.keys(o).some((k) => !allowed.has(k));
const validStr = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max && !CONTROL_RE.test(v);
const fail = (code: ManifestErrorCode): ManifestParseResult => ({ ok: false, code });

function parseParameters(v: unknown): PluginToolParametersSchema | ManifestErrorCode {
  if (!isPlain(v)) return "invalid-parameters";
  if (hasUnknown(v, PARAM_KEYS)) return "unknown-key";
  if (v.type !== "object" || !isPlain(v.properties)) return "invalid-parameters";
  const entries = Object.entries(v.properties);
  if (entries.length > 16) return "invalid-parameters";
  const properties: Record<string, PluginToolPropertySchema> = {};
  for (const [k, prop] of entries) {
    if (!PROP_NAME_RE.test(k) || FORBIDDEN_PROP_NAMES.has(k) || !isPlain(prop)) return "invalid-parameters";
    if (hasUnknown(prop, PROP_KEYS)) return "unknown-key";
    if (typeof prop.type !== "string" || !PROP_TYPES.has(prop.type)) return "invalid-parameters";
    if (prop.description !== undefined && !validStr(prop.description, 256)) return "invalid-parameters";
    const type = prop.type as PluginToolPropertySchema["type"];
    const schema = prop.description === undefined ? { type } : { type, description: prop.description };
    Object.defineProperty(properties, k, { value: schema, enumerable: true, configurable: true, writable: true });
  }
  if (v.required === undefined) return { type: "object", properties };
  if (!Array.isArray(v.required) || v.required.length > entries.length) return "invalid-parameters";
  const seenReq = new Set<string>();
  const required: string[] = [];
  for (const r of v.required) {
    if (typeof r !== "string" || !Object.prototype.hasOwnProperty.call(properties, r) || seenReq.has(r)) return "invalid-parameters";
    seenReq.add(r);
    required.push(r);
  }
  return { type: "object", properties, required };
}

export function parsePluginManifest(rawText: string, expectedId: string): ManifestParseResult {
  if (new TextEncoder().encode(rawText).byteLength > MAX_MANIFEST_BYTES) return fail("manifest-too-large");
  let raw: unknown;
  try { raw = JSON.parse(rawText); } catch { return fail("invalid-json"); }
  if (!isPlain(raw)) return fail("invalid-shape");
  if (hasUnknown(raw, TOP_KEYS)) return fail("unknown-key");
  if (typeof raw.id !== "string" || !PLUGIN_ID_RE.test(raw.id) || raw.id.includes("..")) return fail("invalid-id");
  if (raw.id !== expectedId) return fail("id-mismatch");
  if (typeof raw.version !== "string" || !VERSION_RE.test(raw.version)) return fail("invalid-version");
  if (!validStr(raw.entrypoint, 256) || raw.entrypoint.startsWith("/") || raw.entrypoint.includes("\\") || raw.entrypoint === "." || !raw.entrypoint.split("/").every((s) => s.length > 0 && s !== "..")) return fail("invalid-entrypoint");
  if (!Array.isArray(raw.tools) || raw.tools.length === 0 || raw.tools.length > 16) return fail("invalid-tools");
  const tools: PluginToolManifest[] = [];
  const seenTools = new Set<string>();
  for (const t of raw.tools) {
    if (!isPlain(t)) return fail("invalid-tools");
    if (hasUnknown(t, TOOL_KEYS)) return fail("unknown-key");
    if (typeof t.name !== "string" || !TOOL_NAME_RE.test(t.name)) return fail("invalid-tool-name");
    if (seenTools.has(t.name)) return fail("duplicate-tool-name");
    if (!validStr(t.description, 512)) return fail("invalid-tools");
    const params = parseParameters(t.parameters);
    if (typeof params === "string") return fail(params);
    seenTools.add(t.name);
    tools.push({ name: t.name, description: t.description, parameters: params });
  }
  if (!Array.isArray(raw.capabilities) || raw.capabilities.length > PLUGIN_CAPABILITIES.length) return fail("invalid-capability");
  const capabilities: PluginCapability[] = [];
  const seenCaps = new Set<string>();
  for (const c of raw.capabilities) {
    if (typeof c !== "string" || !CAP_SET.has(c)) return fail("invalid-capability");
    if (seenCaps.has(c)) return fail("duplicate-capability");
    seenCaps.add(c);
    capabilities.push(c as PluginCapability);
  }
  return { ok: true, manifest: { id: raw.id, version: raw.version, entrypoint: raw.entrypoint, tools, capabilities } };
}
