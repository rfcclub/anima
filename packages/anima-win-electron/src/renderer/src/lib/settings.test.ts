import { describe, test, expect } from "bun:test";
import {
  DEFAULT_API_URL,
  normalizeApiUrl,
  createSettingsStore,
  tokenForSave,
} from "./settings";

describe("normalizeApiUrl", () => {
  test("accepts http/https URLs and strips trailing slash", () => {
    expect(normalizeApiUrl("http://localhost:3000")).toBe("http://localhost:3000");
    expect(normalizeApiUrl("http://localhost:3700/")).toBe("http://localhost:3700");
    expect(normalizeApiUrl("https://x.dev/api/")).toBe("https://x.dev/api");
  });

  test("trims whitespace", () => {
    expect(normalizeApiUrl("  http://a.dev  ")).toBe("http://a.dev");
  });

  test("rejects non-http schemes and garbage", () => {
    expect(normalizeApiUrl("ftp://x.dev")).toBeNull();
    expect(normalizeApiUrl("localhost:3000")).toBeNull();
    expect(normalizeApiUrl("")).toBeNull();
    expect(normalizeApiUrl("not a url")).toBeNull();
  });
});

describe("createSettingsStore", () => {
  const memoryBackend = () => {
    const m = new Map<string, string>();
    return {
      get: (k: string) => m.get(k) ?? null,
      set: (k: string, v: string) => void m.set(k, v),
    };
  };

  test("defaults to DEFAULT_API_URL when empty", () => {
    const store = createSettingsStore(memoryBackend());
    expect(store.getApiUrl()).toBe(DEFAULT_API_URL);
    expect(DEFAULT_API_URL).toBe("http://localhost:3000");
  });

  test("persists a valid URL and returns it", () => {
    const backend = memoryBackend();
    const store = createSettingsStore(backend);
    expect(store.setApiUrl("http://localhost:3700/")).toBe(true);
    expect(store.getApiUrl()).toBe("http://localhost:3700");
    // survives a fresh store on the same backend
    expect(createSettingsStore(backend).getApiUrl()).toBe("http://localhost:3700");
  });

  test("rejects an invalid URL and keeps the old value", () => {
    const store = createSettingsStore(memoryBackend());
    store.setApiUrl("http://good.dev");
    expect(store.setApiUrl("garbage")).toBe(false);
    expect(store.getApiUrl()).toBe("http://good.dev");
  });

  test("notifies subscribers on change", () => {
    const store = createSettingsStore(memoryBackend());
    const seen: string[] = [];
    store.subscribe((url) => seen.push(url));
    store.setApiUrl("http://one.dev");
    store.setApiUrl("bad"); // no notification
    store.setApiUrl("http://two.dev/");
    expect(seen).toEqual(["http://one.dev", "http://two.dev"]);
  });

  test("stores the API token, empty by default", () => {
    const backend = memoryBackend();
    const store = createSettingsStore(backend);
    expect(store.getApiToken()).toBe("");
    store.setApiToken("  tok  ");
    expect(store.getApiToken()).toBe("tok");
    expect(createSettingsStore(backend).getApiToken()).toBe("tok");
    store.setApiToken("");
    expect(store.getApiToken()).toBe("");
  });

  test("stores the API token and notifies token subscribers only when it changes", () => {
    const store = createSettingsStore(memoryBackend());
    expect(store.getApiToken()).toBe("");
    let seen = 0;
    store.subscribeToken(() => seen++);
    store.setApiToken("  tok-1  ");
    expect(store.getApiToken()).toBe("tok-1");
    expect(seen).toBe(1);
    store.setApiToken("");
    expect(store.getApiToken()).toBe("");
    expect(seen).toBe(2);
  });
});

describe("credentials are bound to the server origin", () => {
  const memoryBackend = () => {
    const m = new Map<string, string>();
    return {
      get: (k: string) => m.get(k) ?? null,
      set: (k: string, v: string) => void m.set(k, v),
      raw: m,
    };
  };

  test("a token entered for one origin is not returned for another", () => {
    const store = createSettingsStore(memoryBackend());
    store.setApiUrl("http://a.dev:3700");
    store.setApiToken("token-a");
    expect(store.getApiToken()).toBe("token-a");

    store.setApiUrl("http://b.dev:3700");
    expect(store.getApiToken()).toBe("");
  });

  test("switching back to the first origin restores its own token", () => {
    const store = createSettingsStore(memoryBackend());
    store.setApiUrl("http://a.dev:3700");
    store.setApiToken("token-a");
    store.setApiUrl("http://b.dev:3700");
    store.setApiToken("token-b");
    expect(store.getApiToken()).toBe("token-b");

    store.setApiUrl("http://a.dev:3700");
    expect(store.getApiToken()).toBe("token-a");
  });

  test("a different port is a different origin; the same origin with a new path keeps the token", () => {
    const store = createSettingsStore(memoryBackend());
    store.setApiUrl("http://localhost:3700");
    store.setApiToken("tok");
    store.setApiUrl("http://localhost:3000");
    expect(store.getApiToken()).toBe("");
    store.setApiUrl("http://localhost:3000/api");
    expect(store.getApiToken()).toBe("");
    store.setApiUrl("http://localhost:3000");
    store.setApiToken("tok-3000");
    store.setApiUrl("http://localhost:3000/");
    expect(store.getApiToken()).toBe("tok-3000");
  });

  test("an origin change notifies token subscribers before the poller can retry", () => {
    const store = createSettingsStore(memoryBackend());
    store.setApiUrl("http://a.dev:3700");
    store.setApiToken("token-a");
    const events: string[] = [];
    store.subscribe(() => events.push(`url:${store.getApiToken()}`));
    store.subscribeToken(() => events.push(`token:${store.getApiToken()}`));

    store.setApiUrl("http://b.dev:3700");
    // The URL listener already observes the new origin with no credential, and
    // the token listener fires so the poller restarts without the old token.
    expect(events).toEqual(["url:", "token:"]);
  });

  test("an unchanged origin (trailing slash only) does not drop the token", () => {
    const store = createSettingsStore(memoryBackend());
    store.setApiUrl("http://a.dev:3700");
    store.setApiToken("token-a");
    let tokenEvents = 0;
    store.subscribeToken(() => tokenEvents++);
    store.setApiUrl("http://a.dev:3700/");
    expect(store.getApiToken()).toBe("token-a");
    expect(tokenEvents).toBe(0);
  });

  test("a legacy origin-independent token slot is cleared, never replayed", () => {
    const backend = memoryBackend();
    backend.set("anima.apiToken", "legacy-token");
    backend.set("anima.apiUrl", "http://a.dev:3700");
    const store = createSettingsStore(backend);
    expect(store.getApiToken()).toBe("");
    store.setApiUrl("http://a.dev:3700/");
    expect(backend.get("anima.apiToken")).toBe("");
  });
});

describe("saving the URL and the token together", () => {
  const memoryBackend = () => {
    const m = new Map<string, string>();
    return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v) };
  };

  test("a URL-only edit does not rebind the previous origin's token to the new one", () => {
    const store = createSettingsStore(memoryBackend());
    store.setApiUrl("http://a.example:3700");
    store.setApiToken("token-for-a");
    // The form mounted while A was current, so its token field still holds A's token.
    const mounted = store.getApiToken();

    const next = tokenForSave(store, "http://b.example:3700", mounted);
    // Nothing is written for B: A's credential never reaches the new origin.
    expect(next).toBeNull();
    store.setApiUrl("http://b.example:3700");
    if (next !== null) store.setApiToken(next);

    expect(store.getApiToken()).toBe("");
    // A keeps its own credential, untouched by the edit.
    store.setApiUrl("http://a.example:3700");
    expect(store.getApiToken()).toBe("token-for-a");
  });

  test("a URL-only edit does not erase a credential the new origin already has", () => {
    const store = createSettingsStore(memoryBackend());
    store.setApiUrl("http://a.example:3700");
    store.setApiToken("token-for-a");
    store.setApiUrl("http://b.example:3700");
    store.setApiToken("token-for-b");
    store.setApiUrl("http://a.example:3700");
    const mounted = store.getApiToken();

    // Back on A: the URL moves to B again and B's own token must survive.
    const next = tokenForSave(store, "http://b.example:3700", mounted);
    store.setApiUrl("http://b.example:3700");
    if (next !== null) store.setApiToken(next);
    expect(store.getApiToken()).toBe("token-for-b");
  });

  test("a token typed for the new origin is kept", () => {
    const store = createSettingsStore(memoryBackend());
    store.setApiUrl("http://a.example:3700");
    store.setApiToken("token-for-a");

    const next = tokenForSave(store, "http://b.example:3700", "token-for-b");
    store.setApiUrl("http://b.example:3700");
    if (next !== null) store.setApiToken(next);
    expect(store.getApiToken()).toBe("token-for-b");
  });

  test("an unchanged origin keeps the token, so a token-only save still works", () => {
    const store = createSettingsStore(memoryBackend());
    store.setApiUrl("http://a.example:3700");
    store.setApiToken("token-for-a");
    const mounted = store.getApiToken();

    expect(tokenForSave(store, "http://a.example:3700/", mounted)).toBe(mounted);
    store.setApiToken(tokenForSave(store, "http://a.example:3700/", mounted) ?? "");
    expect(store.getApiToken()).toBe("token-for-a");
  });

  test("an emptied token field clears the current origin's token", () => {
    const store = createSettingsStore(memoryBackend());
    store.setApiUrl("http://a.example:3700");
    store.setApiToken("token-for-a");
    expect(tokenForSave(store, "http://a.example:3700", "   ")).toBe("");
  });

  test("an emptied token field after an origin change does not erase the new origin's token", () => {
    const store = createSettingsStore(memoryBackend());
    store.setApiUrl("http://b.example:3700");
    store.setApiToken("token-for-b");
    // The form mounted while A was current and A has no token, so the field is empty.
    store.setApiUrl("http://a.example:3700");
    const mounted = store.getApiToken();
    expect(mounted).toBe("");

    const next = tokenForSave(store, "http://b.example:3700", mounted);
    expect(next).toBeNull();
    store.setApiUrl("http://b.example:3700");
    if (next !== null) store.setApiToken(next);
    expect(store.getApiToken()).toBe("token-for-b");
  });
});
