/**
 * Backend API URL setting. Storage backend is injected (localStorage in the
 * app, in-memory in tests).
 */

export const DEFAULT_API_URL = "http://localhost:3000";

const KEY = "anima.apiUrl";
const TOKEN_KEY = "anima.apiToken";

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
   * The `ANIMA_API_TOKEN` of the server, when it was started with one. Empty
   * when the operator did not configure a token. Sent as a bearer header.
   */
  getApiToken(): string;
  setApiToken(raw: string): void;
  subscribe(fn: (url: string) => void): () => void;
  /** Notified when the token changes, so the poller retries with the new one. */
  subscribeToken(fn: () => void): () => void;
}

export function createSettingsStore(backend: StorageBackend): SettingsStore {
  const subscribers = new Set<(url: string) => void>();
  const tokenSubscribers = new Set<() => void>();

  return {
    getApiUrl() {
      const stored = backend.get(KEY);
      return stored !== null && normalizeApiUrl(stored) !== null
        ? normalizeApiUrl(stored)!
        : DEFAULT_API_URL;
    },
    setApiUrl(raw: string) {
      const normalized = normalizeApiUrl(raw);
      if (normalized === null) return false;
      backend.set(KEY, normalized);
      for (const fn of subscribers) fn(normalized);
      return true;
    },
    getApiToken() {
      return backend.get(TOKEN_KEY)?.trim() ?? "";
    },
    setApiToken(raw: string) {
      const trimmed = raw.trim();
      if (trimmed) backend.set(TOKEN_KEY, trimmed);
      else backend.set(TOKEN_KEY, "");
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
