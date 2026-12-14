/**
 * The local-only boundary of the shared-knowledge index.
 *
 * The index and its content never leave the machine. Two things can carry it
 * off-host: a provider request (the catalog and recalled passages become prompt
 * text sent to the provider's endpoint) and a continuity recall response (the
 * passages travel to the joining runtime). Both are gated here, and both fail
 * closed: an unknown recipient is treated as remote.
 *
 * The continuity boundary fails closed: a continuity recipient carries no proof
 * that it runs on this machine, so it receives nothing unless the owner
 * explicitly sets `ANIMA_SHARED_KNOWLEDGE_SHARE=1`. The same setting is the
 * provider opt-in, for an owner who deliberately accepts a remote provider.
 */

/** Loopback names. `0.0.0.0`/`[::]` are *not* here: they mean "all interfaces". */
const LOOPBACK_HOSTNAMES = new Set(["localhost", "[::1]", "::1"]);

/** One dotted-quad octet, 0–255. A value outside that range is not an address. */
const IPV4_OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";

/**
 * A dotted quad naming `127.0.0.0/8`. Every octet is validated as 0–255, so a
 * malformed value such as `127.256.0.1` is not an address at all and never
 * matches: the boundary fails closed rather than calling it local.
 */
const IPV4_LOOPBACK = new RegExp(`^127(?:\\.${IPV4_OCTET}){3}$`);

/**
 * A scheme-less endpoint that positively names this machine, e.g.
 * `127.0.0.1:11434` or `localhost:1234/v1`. Anything else without a scheme is a
 * host name or an unknown destination and is treated as remote.
 */
const SCHEMELESS_LOOPBACK = new RegExp(
  `^(?:127(?:\\.${IPV4_OCTET}){3}|localhost|\\[::1\\]|::1)(?::\\d+)?(?:[/?#]|$)`,
  "i",
);

function isLoopbackHostname(hostname: string): boolean {
  if (LOOPBACK_HOSTNAMES.has(hostname.toLowerCase())) return true;
  // All of 127.0.0.0/8 is loopback; `0.0.0.0` and `[::]` are every interface.
  return IPV4_LOOPBACK.test(hostname);
}

/**
 * True when a provider's base URL points at this machine (nothing leaves the host).
 * Fail closed: only a positively identified local executable/socket path, a
 * loopback URL, or a `file:` URL is local. A malformed value or a scheme-less
 * remote host such as `api.openai.com/v1` is remote.
 */
export function isLoopbackBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  // WHATWG strips ASCII tab/LF/CR anywhere in a URL before parsing, so they
  // cannot hide a separator: `/\t/host` resolves to `http://host/`, and judging
  // the raw string would read the single leading `/` as a local path and fail
  // open. Clean once, then judge the string the resolver actually sees.
  const value = baseUrl.trim().replace(/[\t\n\r]/g, "");
  if (!value) return false;
  // A network-path reference (`//host/share`) starts with `/` but names a host, so
  // it is a UNC share like `\\server\share`: local only when that host is loopback.
  // Judging it as a filesystem path would fail open for a remote machine. WHATWG
  // URL resolution for special schemes treats `\` exactly like `/`, so `/\host/x`,
  // `\\host\x` and `\host\x` name that host too and must be judged the same way.
  const leadingSeparators = /^[/\\]+/.exec(value)?.[0];
  if (leadingSeparators && (leadingSeparators.length > 1 || leadingSeparators === "\\")) {
    try {
      return isLoopbackHostname(new URL(`http:${value}`).hostname);
    } catch {
      // No authority to judge: unidentifiable, so remote.
      return false;
    }
  }
  // A local executable or unix socket is named by a filesystem path, never a host.
  // A Windows drive path (`C:\models\llama.exe`) is local too; a UNC share
  // (`\\server\share`) is a remote host and stays remote.
  if (/^(?:\/|\.{1,2}\/|~\/)/.test(value)) return true;
  if (/^[A-Za-z]:[\\/]/.test(value)) return true;
  if (SCHEMELESS_LOOPBACK.test(value)) return true;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    // Scheme-less and not a local path or loopback name: unidentifiable, so remote.
    return false;
  }
  // A `file:` URL names a path on this machine only when it carries no host (three
  // slashes) or a loopback one; `file://server/share` is another machine's file.
  if (url.protocol === "file:") return url.hostname === "" || isLoopbackHostname(url.hostname);
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return isLoopbackHostname(url.hostname);
}

/** True when the owner explicitly allowed shared knowledge to cross hosts. */
export function sharedKnowledgeShareOptIn(env: Record<string, string | undefined> = Bun.env): boolean {
  return env.ANIMA_SHARED_KNOWLEDGE_SHARE === "1";
}

/**
 * May indexed content and its source metadata reach this provider? A provider
 * that does not declare itself local fails closed, so a test double or a new
 * remote provider receives nothing by default.
 */
export function sharedKnowledgeMayReachProvider(
  provider: { localOnly?: boolean } | undefined,
  env: Record<string, string | undefined> = Bun.env,
): boolean {
  if (sharedKnowledgeShareOptIn(env)) return true;
  return provider?.localOnly === true;
}

/**
 * May indexed content and its source metadata reach a continuity recipient (the
 * joining runtime that talks to the continuity port)? No by default. The request
 * carries no proof that the recipient runs on this machine -- the runtime may
 * join over a network address -- so the boundary fails closed and only the
 * owner's explicit `ANIMA_SHARED_KNOWLEDGE_SHARE=1` lets shared knowledge cross
 * to it. An unset, empty or any other value withholds it.
 *
 * The prompt path is separate and does not depend on this gate: an agent's own
 * provider is judged by `sharedKnowledgeMayReachProvider`, which positively
 * identifies a local endpoint.
 */
export function sharedKnowledgeMayReachContinuityRecipient(
  env: Record<string, string | undefined> = Bun.env,
): boolean {
  return sharedKnowledgeShareOptIn(env);
}
