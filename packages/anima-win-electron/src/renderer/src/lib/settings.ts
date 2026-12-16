/**
 * Backend API URL setting. Storage backend is injected (localStorage in the
 * app, in-memory in tests).
 */

export const DEFAULT_API_URL = "http://localhost:3000";

const KEY = "anima.apiUrl";
/** Legacy, origin-independent token slot; only read to clear it (see `boundTokenKey`). */
const LEGACY_TOKEN_KEY = "anima.apiToken";

/**
 * Credentials are bound to the normalized origin they were entered for. A token
 * for `http://a:3700` is never sent to `http://b:3700` after the URL changes.
 */
const boundTokenKey = (origin: string): string => `anima.apiToken::${origin}`;

/** The normalized origin of a URL, or null when it does not parse. */
export function apiOrigin(raw: string): string | null {
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

export interface StorageBackend {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

/** Returns the normalized URL, or null when invalid. */
export function normalizeApiUrl(raw: string): string | null {
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
}

export interface SettingsStore {
  getApiUrl(): string;
  /** Returns false (and keeps the old value) when the URL is invalid. */
  setApiUrl(raw: string): boolean;
  /**
   * The `ANIMA_API_TOKEN` of the *current* server origin, when it was started
   * with one. Empty when the operator did not configure a token, or when the
   * token was entered for a different origin. Sent as a bearer header.
   */
  getApiToken(): string;
  /** Stores the token for the current origin only. */
  setApiToken(raw: string): void;
  subscribe(fn: (url: string) => void): () => void;
  /** Notified when the token changes, so the poller retries with the new one. */
  subscribeToken(fn: () => void): () => void;
}

export function createSettingsStore(backend: StorageBackend): SettingsStore {
  const subscribers = new Set<(url: string) => void>();
  const tokenSubscribers = new Set<() => void>();

  function currentUrl(): string {
    const stored = backend.get(KEY);
    return stored !== null && normalizeApiUrl(stored) !== null
      ? normalizeApiUrl(stored)!
      : DEFAULT_API_URL;
  }

  return {
    getApiUrl() {
      return currentUrl();
    },
    setApiUrl(raw: string) {
      const normalized = normalizeApiUrl(raw);
      if (normalized === null) return false;
      const previous = apiOrigin(currentUrl());
      backend.set(KEY, normalized);
      // Drop the origin-independent legacy slot so it can never be replayed
      // against a different server.
      backend.set(LEGACY_TOKEN_KEY, "");
      for (const fn of subscribers) fn(normalized);
      // A different origin means a different credential (usually none yet).
      // Notify before the poller retries so it cannot probe the new server
      // with the previous one's token.
      if (apiOrigin(normalized) !== previous) {
        for (const fn of tokenSubscribers) fn();
      }
      return true;
    },
    getApiToken() {
      const origin = apiOrigin(currentUrl());
      if (origin === null) return "";
      return backend.get(boundTokenKey(origin))?.trim() ?? "";
    },
    setApiToken(raw: string) {
      const origin = apiOrigin(currentUrl());
      if (origin === null) return;
      backend.set(boundTokenKey(origin), raw.trim());
      for (const fn of tokenSubscribers) fn();
    },
    subscribe(fn) {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    subscribeToken(fn) {
      tokenSubscribers.add(fn);
      return () => tokenSubscribers.delete(fn);
    },
  };
}

/**
 * The token to write when the URL and the token are saved together, or null
 * when nothing should be written for the new origin.
 *
 * A credential is bound to the origin it was entered for, so it must not follow
 * a URL-only edit to another server: when the URL moves to a different origin
 * and the entered value is still the previous origin's stored token, that token
 * is not carried over. Null rather than "" because the new origin may already
 * have a credential of its own, which a URL-only edit must not erase.
 *
 * A different value was typed for the server the URL now points at (the
 * migration flow), so it is kept.
 *
 * An emptied field means "clear this server's token" only when the origin did
 * not change; on an origin change it is the new origin's field, and the new
 * origin's own credential must survive.
 */
export function tokenForSave(store: SettingsStore, rawUrl: string, typed: string): string | null {
  const trimmed = typed.trim();
  const previousOrigin = apiOrigin(store.getApiUrl());
  const nextOrigin = apiOrigin(rawUrl);
  const originChanged =
    previousOrigin !== null && nextOrigin !== null && nextOrigin !== previousOrigin;
  if (trimmed === "") return originChanged ? null : "";
  if (previousOrigin === null || nextOrigin === null || !originChanged) return typed;
  return trimmed === store.getApiToken().trim() ? null : typed;
}

export function localStorageBackend(): StorageBackend {
  return {
    get: (k) => {
      try {
        return localStorage.getItem(k);
      } catch {
        return null;
      }
    },
    set: (k, v) => {
      try {
        localStorage.setItem(k, v);
      } catch {
        // storage unavailable; value stays in memory for this session
      }
    },
  };
}
