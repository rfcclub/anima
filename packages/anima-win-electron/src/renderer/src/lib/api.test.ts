import { describe, test, expect } from "bun:test";
import { createApiClient, type HealthResponse, type ColonyResponse, type Transport } from "./api";
import { createSettingsStore } from "./settings";

const HEALTH: HealthResponse = {
  status: "ok",
  version: "0.1.0",
  uptime: 57036.1,
  agents: ["bruno", "eli"],
};

const COLONY: ColonyResponse = {
  agents: [
    {
      name: "eli",
      substrateName: "Codex-One",
      platform: "cli",
      trust: { domains: [{ domain: "code_review", score: 0.47, samples: 0 }] },
    },
  ],
  agora: {},
};

function mockTransport(routes: Record<string, unknown>) {
  const calls: string[] = [];
  return {
    calls,
    fetchJson: async (url: string) => {
      calls.push(url);
      const hit = Object.entries(routes).find(([path]) => url.endsWith(path));
      if (!hit) return { ok: false, status: 404, json: { error: "not_found" } };
      return { ok: true, status: 200, json: hit[1] };
    },
  };
}

describe("createApiClient", () => {
  test("getHealth hits {base}/health and parses the payload", async () => {
    const t = mockTransport({ "/health": HEALTH });
    const api = createApiClient(() => "http://localhost:3700", t.fetchJson);
    const health = await api.getHealth();
    expect(t.calls).toEqual(["http://localhost:3700/health"]);
    expect(health.uptime).toBe(57036.1);
    expect(health.agents.length).toBe(2);
  });

  test("getColony hits {base}/api/colony", async () => {
    const t = mockTransport({ "/api/colony": COLONY });
    const api = createApiClient(() => "http://localhost:3700", t.fetchJson);
    const colony = await api.getColony();
    expect(t.calls).toEqual(["http://localhost:3700/api/colony"]);
    expect(colony.agents[0]!.name).toBe("eli");
  });

  test("getAgent hits {base}/api/agent/:id with encoding", async () => {
    const t = mockTransport({ "/api/agent/a%20b": { name: "a b" } });
    const api = createApiClient(() => "http://x.dev", t.fetchJson);
    const agent = await api.getAgent("a b");
    expect(t.calls).toEqual(["http://x.dev/api/agent/a%20b"]);
    expect(agent.name).toBe("a b");
  });

  test("uses the CURRENT base url at call time (settings change applies immediately)", async () => {
    const t = mockTransport({ "/health": HEALTH });
    let base = "http://old.dev";
    const api = createApiClient(() => base, t.fetchJson);
    await api.getHealth().catch(() => {});
    base = "http://new.dev";
    await api.getHealth().catch(() => {});
    expect(t.calls).toEqual(["http://old.dev/health", "http://new.dev/health"]);
  });

  test("non-ok responses throw", async () => {
    const t = mockTransport({});
    const api = createApiClient(() => "http://x.dev", t.fetchJson);
    await expect(api.getHealth()).rejects.toThrow();
  });

  test("sends the configured token as a bearer header", async () => {
    const seen: Array<{ url: string; headers?: Record<string, string> }> = [];
    const transport: Transport = async (url, init) => {
      seen.push({ url, headers: init?.headers });
      return { ok: true, status: 200, json: HEALTH };
    };
    const withToken = createApiClient(() => "http://localhost:3700", transport, () => "tok");
    await withToken.getColony();
    expect(seen[0]!.headers).toEqual({ authorization: "Bearer tok" });

    const without = createApiClient(() => "http://localhost:3700", transport, () => undefined);
    await without.getColony();
    expect(seen[1]!.headers).toBeUndefined();
  });
});

describe("token is scoped to its server", () => {
  const memoryBackend = () => {
    const m = new Map<string, string>();
    return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v) };
  };

  test("switching endpoints never sends the previous server's token", async () => {
    const seen: Array<{ url: string; headers?: Record<string, string> }> = [];
    const transport: Transport = async (url, init) => {
      seen.push({ url, headers: init?.headers });
      return { ok: true, status: 200, json: HEALTH };
    };
    const store = createSettingsStore(memoryBackend());
    store.setApiUrl("http://a.example:3700");
    store.setApiToken("token-for-a");
    const api = createApiClient(() => store.getApiUrl(), transport, () => store.getApiToken() || undefined);

    await api.getHealth();
    expect(seen[0]).toEqual({ url: "http://a.example:3700/health", headers: { authorization: "Bearer token-for-a" } });

    // A new server (even the same process, different origin) must not inherit it.
    store.setApiUrl("http://b.example:3700");
    await api.getHealth();
    expect(seen[1]).toEqual({ url: "http://b.example:3700/health", headers: undefined });

    // ...and going back does not resurrect it onto a stale endpoint either.
    store.setApiUrl("http://a.example:3700");
    await api.getHealth();
    expect(seen[2]!.url).toBe("http://a.example:3700/health");
    expect(seen[2]!.headers).toEqual({ authorization: "Bearer token-for-a" });
  });
});
