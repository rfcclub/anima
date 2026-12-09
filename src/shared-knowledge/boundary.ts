/**
 * The local-only boundary of the shared-knowledge index.
 *
 * The index and its content never leave the machine. Two things can carry it
 * off-host: a provider request (the catalog and recalled passages become prompt
 * text sent to the provider's endpoint) and a continuity recall response (the
 * passages travel to the joining runtime). Both are gated here, and both fail
 * closed: an unknown recipient is treated as remote.
 *
 * The owner can opt in explicitly with `ANIMA_SHARED_KNOWLEDGE_SHARE=1` for a
 * deliberate cross-host setup; without it, only a loopback endpoint receives
 * indexed content or source metadata.
 */

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1", "0.0.0.0"]);

/** True when a provider's base URL points at this machine (nothing leaves the host). */
export function isLoopbackBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const url = new URL(baseUrl);
    if (url.protocol === "file:") return true;
    return LOOPBACK_HOSTNAMES.has(url.hostname);
  } catch {
    // Not a URL (a local executable or socket): treat it as local only when it names no remote host.
    return !/^[a-z]+:\/\//i.test(baseUrl);
  }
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
 * May indexed content reach a remote continuity recipient (a joining runtime on
 * another host)? Only with the owner's explicit opt-in; the default is no.
 */
export function sharedKnowledgeMayReachRemoteRecipient(
  env: Record<string, string | undefined> = Bun.env,
): boolean {
  return sharedKnowledgeShareOptIn(env);
}
