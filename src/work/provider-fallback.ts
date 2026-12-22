/**
 * A fallback model for the work lane (owner, 2026-11-28): when the pinned provider is rate limited, out of quota,
 * failing on its side or timing out, the same turn is sent to the configured fallback instead of failing the session.
 * Authentication errors and aborted requests are never hidden. A streamed answer falls back only before its first
 * chunk, so no turn is ever stitched together from two models. The fallback is asked with its own model, and it is
 * built only when a turn first needs it, so a broken fallback can never stop a healthy primary.
 */
import { ProviderError, type Provider, type ProviderChunk, type ProviderRequest, type ProviderResponse, type ProviderToolCall } from "../providers/interface";
import { redactSecrets } from "./publish-secrets";

const FALLBACK_CODES = new Set(["RATE_LIMITED", "QUOTA_EXHAUSTED", "SERVER_ERROR", "TIMEOUT"]);

/**
 * What a provider said when it failed, safe for the server log: one bounded line with endpoints and secrets removed.
 * The error code alone cannot tell an overload from an outage.
 */
export function providerErrorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return redactSecrets(redactEndpoints(text.replace(/\s+/g, " "))).slice(0, 300);
}

// A host name or address as a network error prints it: a dotted DNS name, localhost, or an IPv4 literal.
const DNS_LABEL = String.raw`[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?`;
const DNS_NAME = String.raw`(?:${DNS_LABEL}\.)+[a-z]{2,24}`;
const IPV4 = String.raw`(?:\d{1,3}\.){3}\d{1,3}`;
const PORT = String.raw`\d{1,5}`;
const NAMED_HOST = String.raw`(?:${DNS_NAME}|localhost|${IPV4})`;
/** The words and errno tokens that introduce the host an error is about: "connect ECONNREFUSED <host>", "lookup <host>: no such host". */
const HOST_INTRO = String.raw`\b(?:(?:connect|dial|lookup|resolv(?:e|ing)|getaddrinfo|socket|fetch failed|host(?:name)?)\b[\s:=]*|E[A-Z_]{3,}\b[\s:=]*)`;
/** A word a ":<number>" may follow without either being an endpoint: "status:500", "Content-Length:1234". */
const FIELD_NAMES = new Set([
  "status", "code", "error", "line", "column", "col", "length", "content-length", "size", "count",
  "index", "offset", "attempt", "retry", "step", "version", "timeout", "ttl", "port", "id", "ms", "row",
  "retry-after", "upstream", "limit", "remaining", "reset", "http", "http_status", "elapsed", "duration",
]);
/** Extensions that make a dotted name a file or module, "provider-fallback.ts:42", "package.json", rather than a host. */
const FILE_EXTENSIONS = new Set(["ts", "tsx", "jsx", "js", "mjs", "cjs", "json", "yml", "yaml", "toml", "txt", "log", "css", "html", "java", "lock"]);
const isFileName = (name: string): boolean => FILE_EXTENSIONS.has(name.slice(name.lastIndexOf(".") + 1).toLowerCase());
/** A header or field that carries a rate-limit number, "x-ratelimit-remaining-tokens:0", which diagnoses throttling. */
const isFieldName = (name: string): boolean => {
  if (FIELD_NAMES.has(name) || /^(?:x-)?rate-?limit/.test(name) || /^retry-after/.test(name)) return true;
  // A plural of a known field is still a field: "retries:3", "attempts:2", "errors:1".
  const singular = name.endsWith("ies") ? `${name.slice(0, -3)}y` : name.replace(/s$/, "");
  return singular !== name && (FIELD_NAMES.has(singular) || /^(?:x-)?rate-?limit/.test(singular));
};
/**
 * The English words a diagnostic prints after an errno, "EACCES permission denied", "ENOENT no such file or directory".
 * Only a word that is not one of these is the one-label host an error names: "connect ECONNREFUSED redis".
 */
const DIAGNOSTIC_WORDS = new Set([
  "a", "address", "again", "already", "argument", "broken", "busy", "closed", "connection", "denied", "directory",
  "error", "exists", "exceeded", "failed", "failure", "file", "files", "found", "host", "in", "input", "interrupted",
  "invalid", "is", "limit", "many", "missing", "name", "network", "no", "not", "of", "open", "or", "out", "output",
  "permission", "pipe", "quota", "refused", "reset", "resource", "such", "temporary", "the", "time", "timed", "too",
  "unavailable", "unreachable", "unresolved", "use", "while",
]);
/** A one-label host after an errno or "lookup": "connect ECONNREFUSED redis", "lookup redis: no such host". An errno itself is not a host. */
const SINGLE_LABEL_HOST = /\b((?:connect\s+)?E[A-Z_]{3,}\s+|[Ll][Oo][Oo][Kk][Uu][Pp]\s+|[Hh][Oo][Ss][Tt](?:[Nn][Aa][Mm][Ee])?[=:]\s*)(?!E[A-Z_]{3,}\b)([A-Za-z_][A-Za-z0-9_-]{0,62})(?=[\s:,;)]|$)/g;
/** A bare IPv6 literal in the form Node prints it, "::" compression or all eight groups, so a clock time is never taken for an address. */
const BARE_IPV6 = /(?<![\w:.])(?:[0-9a-f]{0,4}:){2,7}(?:(?:\d{1,3}\.){3}\d{1,3}|[0-9a-f]{0,4})(?:%\w+)?(?![\w:]|\.\w)/gi;

/**
 * Replaces URLs, IP literals, the host a network error names and host:port tokens. The scan is bounded first:
 * the log line is cut to 300 characters anyway, and a long message must not cost quadratic backtracking.
 */
function redactEndpoints(text: string): string {
  return (text.length > 4000 ? text.slice(0, 4000) : text)
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .replace(/\[[0-9a-f:.]*:[0-9a-f:.]*(?:%\w+)?\](?::\d{1,5})?/gi, "<host>")
    .replace(BARE_IPV6, (m) => (m.includes("::") || m.split(":").length === 8 || (m.split(":").length === 7 && m.includes(".")) ? "<host>" : m))
    .replace(new RegExp(String.raw`(?<!\bversion\s|\bv)\b${IPV4}(?::${PORT})?(?!\w|\.\w)`, "gi"), "<host>")
    .replace(/\bgetaddrinfo\s+(?:E[A-Z_]+\s+)?[^\s,;)"']+/g, (m) => (/\s(?:E[A-Z_]+|<host>)$/.test(m) ? m : m.replace(/[^\s,;)"']+$/, "<host>")))
    .replace(new RegExp(String.raw`(?:${HOST_INTRO})+${NAMED_HOST}(?::${PORT})?`, "gi"), (m) => m.replace(new RegExp(String.raw`${NAMED_HOST}(?::${PORT})?$`, "i"), "<host>"))
    .replace(new RegExp(String.raw`\b(?:${DNS_NAME}|localhost|[a-z][a-z0-9-]{0,62}):${PORT}\b`, "gi"), (m) => {
      const name = m.slice(0, m.lastIndexOf(":"));
      return isFieldName(name.toLowerCase()) || isFileName(name) ? m : "<host>";
    })
    // A dotted name names a host wherever it stands, "unable to reach cache.internal.example": no keyword or port needed.
    .replace(new RegExp(String.raw`\b${DNS_NAME}\b`, "gi"), (m) => (isFileName(m) ? m : "<host>"))
    .replace(SINGLE_LABEL_HOST, (_m, intro: string, word: string) => (DIAGNOSTIC_WORDS.has(word.toLowerCase()) ? _m : `${intro}<host>`));
}

export interface FallbackTarget {
  /** The model the fallback is asked with; the request's own model belongs to the pinned provider. */
  model: string;
  /** Builds the fallback provider; called at most once, and only after a turn qualifies for fallback. */
  create: () => Provider | Promise<Provider>;
}

export interface FallbackHooks {
  /** A turn went to the fallback because of this error. */
  onFallback?: (error: ProviderError) => void;
  /** The fallback could not be built; the primary's own error is thrown instead. */
  onUnavailable?: (error: unknown) => void;
}

function shouldFallBack(error: unknown, req: ProviderRequest): error is ProviderError {
  const signal = (req as { signal?: AbortSignal }).signal;
  return error instanceof ProviderError && FALLBACK_CODES.has(error.code) && !signal?.aborted;
}

function isPromise<T>(value: unknown): value is Promise<T> {
  return typeof (value as { then?: unknown })?.then === "function";
}

async function toResponse(gen: AsyncGenerator<ProviderChunk>): Promise<ProviderResponse> {
  let text = "";
  let usage: ProviderResponse["usage"] | undefined;
  const toolCalls: ProviderToolCall[] = [];
  for await (const chunk of gen) {
    if (chunk.type === "error") throw new Error(chunk.error ?? "provider stream error");
    if (chunk.type === "text" && chunk.content) text += chunk.content;
    const call = chunk.tool_call ?? chunk.tool_use;
    if (call) toolCalls.push(call);
    if (chunk.usage) usage = chunk.usage;
  }
  return { message: { role: "assistant", content: text }, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}), ...(usage ? { usage } : {}) };
}

function toChunks(res: ProviderResponse): ProviderChunk[] {
  const chunks: ProviderChunk[] = [];
  const content = res.message.content;
  const text = typeof content === "string" ? content
    : Array.isArray(content) ? content.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("") : "";
  if (text) chunks.push({ type: "text", content: text });
  for (const call of res.tool_calls ?? []) chunks.push({ type: "tool_call", tool_call: call });
  if (res.usage) {
    if (chunks.length === 0) chunks.push({ type: "text", content: "" });
    chunks[chunks.length - 1] = { ...chunks[chunks.length - 1]!, usage: res.usage };
  }
  return chunks;
}

export function withFallback(primary: Provider, fallback: FallbackTarget | undefined, hooks: FallbackHooks = {}): Provider {
  if (!fallback) return primary;
  let built: Promise<Provider> | undefined;
  /** The fallback's turn, or the primary's own error when the fallback cannot be built. */
  const second = async (req: ProviderRequest, error: ProviderError): Promise<ProviderResponse | AsyncGenerator<ProviderChunk>> => {
    built ??= Promise.resolve().then(fallback.create);
    let provider: Provider;
    try { provider = await built; } catch (cause) {
      built = undefined;
      hooks.onUnavailable?.(cause);
      throw error;
    }
    // The turn may have been canceled while the fallback was being built: never dispatch it then.
    if ((req as { signal?: AbortSignal }).signal?.aborted) throw error;
    hooks.onFallback?.(error);
    return provider.query({ ...req, model: fallback.model });
  };
  const query = (req: ProviderRequest): AsyncGenerator<ProviderChunk> | Promise<ProviderResponse> => {
    const first = primary.query(req);
    if (isPromise<ProviderResponse>(first)) {
      return first.catch(async (error: unknown) => {
        if (!shouldFallBack(error, req)) throw error;
        const answer = await second(req, error);
        return isPromise<ProviderResponse>(answer) || !(Symbol.asyncIterator in answer) ? answer as ProviderResponse : toResponse(answer);
      });
    }
    return (async function* () {
      let yielded = false;
      try {
        for await (const chunk of first) { yielded = true; yield chunk; }
      } catch (error) {
        if (yielded || !shouldFallBack(error, req)) throw error;
        const answer = await second(req, error);
        if (Symbol.asyncIterator in answer) yield* answer as AsyncGenerator<ProviderChunk>;
        else yield* toChunks(answer as ProviderResponse);
      }
    })();
  };
  // Every other member of the primary (name, sharedSafe, methods, metadata) stays reachable.
  return new Proxy(primary, {
    get(target, prop) {
      if (prop === "query") return query;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The work lane's provider: the pinned provider, wrapped with the configured fallback (both executors use this). */
export async function createWorkProvider(input: {
  work: { provider: string; model: string };
  fallback?: { provider: string; model: string };
  create: (config: { type: string; model: string }) => Promise<Provider>;
  onFallback?: (error: ProviderError) => void;
  onUnavailable?: (error: unknown) => void;
}): Promise<Provider> {
  const primary = await input.create({ type: input.work.provider, model: input.work.model });
  const fb = input.fallback;
  if (!fb) return primary;
  return withFallback(primary, { model: fb.model, create: () => input.create({ type: fb.provider, model: fb.model }) }, {
    ...(input.onFallback ? { onFallback: input.onFallback } : {}),
    ...(input.onUnavailable ? { onUnavailable: input.onUnavailable } : {}),
  });
}

/**
 * The legacy per-turn fallback pair a host may configure (issue #740): kept for hosts that have not defined profiles,
 * where every work runs the single host-wide pair. In profile mode the fallback is never used — a turn must run on the
 * provider whose slot the session reserved, and a switch to another provider is the bounded, recorded profile switch.
 */
export function legacyFallback(work: { fallback?: { provider: string; model: string }; profiles?: unknown }): { provider: string; model: string } | undefined {
  if (work.profiles) return undefined;
  return work.fallback;
}
