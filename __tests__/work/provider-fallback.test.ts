import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderError, type Provider, type ProviderChunk, type ProviderRequest, type ProviderResponse } from "../../src/providers/interface";
import { createProviderForType } from "../../src/ui/services/providers";
import { createWorkProvider, providerErrorText, withFallback } from "../../src/work/provider-fallback";

const req = { messages: [{ role: "user", content: "hi" }], model: "primary-model" } as unknown as ProviderRequest;
const answer = (text: string): ProviderResponse => ({ message: { role: "assistant", content: text } } as unknown as ProviderResponse);
function failing(code: ConstructorParameters<typeof ProviderError>[0]): Provider & { calls: number } {
  const p = { name: "primary", calls: 0, query() { p.calls++; return Promise.reject(new ProviderError(code, "primary", code)); } };
  return p as never;
}
function ok(text: string): Provider & { calls: number; models: unknown[] } {
  const p = { name: "fallback", calls: 0, models: [] as unknown[], query(r: ProviderRequest) { p.calls++; p.models.push(r.model); return Promise.resolve(answer(text)); } };
  return p as never;
}
const target = (provider: Provider, model = "fallback-model") => ({ model, create: () => provider });
const collect = async (gen: unknown) => { const out: ProviderChunk[] = []; for await (const c of gen as AsyncGenerator<ProviderChunk>) out.push(c); return out; };

describe("work provider fallback", () => {
  test.each(["RATE_LIMITED", "QUOTA_EXHAUSTED", "SERVER_ERROR", "TIMEOUT"] as const)("a %s from the pinned provider is answered by the fallback", async (code) => {
    const seen: string[] = [];
    const fb = ok("from fallback");
    const r = await withFallback(failing(code), target(fb), { onFallback: (e) => seen.push(e.code) }).query(req) as ProviderResponse;
    expect(r.message.content).toBe("from fallback");
    expect(fb.calls).toBe(1);
    expect(seen).toEqual([code]);
  });

  test("an authentication error is not hidden by the fallback", async () => {
    const fb = ok("x");
    await expect(Promise.resolve(withFallback(failing("AUTH_ERROR"), target(fb)).query(req))).rejects.toThrow("AUTH_ERROR");
    expect(fb.calls).toBe(0);
  });

  test("without a fallback the pinned provider is returned unchanged", () => {
    const p = failing("RATE_LIMITED");
    expect(withFallback(p, undefined)).toBe(p);
  });

  test("an aborted request does not fall back", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const fb = ok("x");
    await expect(Promise.resolve(withFallback(failing("TIMEOUT"), target(fb)).query({ ...req, signal: ctrl.signal } as ProviderRequest))).rejects.toThrow("TIMEOUT");
    expect(fb.calls).toBe(0);
  });

  test("a streamed answer falls back only before its first chunk", async () => {
    const early: Provider = { name: "p", async *query() { throw new ProviderError("RATE_LIMITED", "p", "busy"); } };
    const late: Provider = { name: "p", async *query() { yield { type: "text", content: "partial" }; throw new ProviderError("SERVER_ERROR", "p", "cut"); } };
    const fbStream: Provider = { name: "f", async *query() { yield { type: "text", content: "fallback" }; } };
    expect(await collect(withFallback(early, target(fbStream)).query(req))).toEqual([{ type: "text", content: "fallback" }]);
    await expect(collect(withFallback(late, target(fbStream)).query(req))).rejects.toThrow("cut");
  });

  test("the fallback is asked with its own model, not the pinned one, in both response shapes", async () => {
    const fb = ok("x");
    await withFallback(failing("RATE_LIMITED"), target(fb, "step-3.7-flash")).query(req);
    const seen: unknown[] = [];
    const fbStream: Provider = { name: "f", async *query(r) { seen.push(r.model); yield { type: "text", content: "y" }; } };
    const early: Provider = { name: "p", async *query() { throw new ProviderError("RATE_LIMITED", "p", "busy"); } };
    await collect(withFallback(early, target(fbStream, "step-3.7-flash")).query(req));
    expect(fb.models).toEqual(["step-3.7-flash"]);
    expect(seen).toEqual(["step-3.7-flash"]);
  });

  test("the fallback is built only when a turn needs it, so a broken fallback cannot stop a healthy primary", async () => {
    let built = 0;
    const broken = { model: "m", create: () => { built++; throw new Error("unknown provider: gone"); } };
    const r = await withFallback(ok("primary answer"), broken).query(req) as ProviderResponse;
    expect(r.message.content).toBe("primary answer");
    expect(built).toBe(0);
  });

  test("when the fallback cannot be built, the primary's own error is kept and the cause reported", async () => {
    const unavailable: string[] = [];
    const broken = { model: "m", create: async () => { throw new Error("unknown provider: gone"); } };
    const wrapped = withFallback(failing("RATE_LIMITED"), broken, { onUnavailable: (e) => unavailable.push(String(e)) });
    await expect(Promise.resolve(wrapped.query(req))).rejects.toThrow("RATE_LIMITED");
    expect(unavailable).toEqual(["Error: unknown provider: gone"]);
  });

  test("a streamed primary can fall back to a provider that answers with a whole response", async () => {
    const early: Provider = { name: "p", async *query() { throw new ProviderError("RATE_LIMITED", "p", "busy"); } };
    const call = { id: "c1", name: "read_file", arguments: "{}" };
    const whole: Provider = { name: "f", query: async () => ({ message: { role: "assistant", content: "done" }, tool_calls: [call], usage: { input_tokens: 3, output_tokens: 4 } } as unknown as ProviderResponse) };
    const chunks = await collect(withFallback(early, target(whole)).query(req));
    expect(chunks.filter((c) => c.type === "text").map((c) => c.content).join("")).toBe("done");
    expect(chunks.filter((c) => c.type === "tool_call").map((c) => c.tool_call)).toEqual([call as never]);
    expect(chunks.at(-1)?.usage).toEqual({ input_tokens: 3, output_tokens: 4 } as never);
  });

  test("a turn canceled while the fallback is still being built never reaches the fallback", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fb = ok("too late");
    const slow = { model: "m", create: async () => { await gate; return fb; } };
    const ctrl = new AbortController();
    const pending = Promise.resolve(withFallback(failing("TIMEOUT"), slow).query({ ...req, signal: ctrl.signal } as ProviderRequest));
    await new Promise((r) => setTimeout(r, 5));
    ctrl.abort();
    release();
    await expect(pending).rejects.toThrow("TIMEOUT");
    expect(fb.calls).toBe(0);
  });

  test("a whole-response fallback with content blocks keeps their text when streamed, and every chunk keeps its type", async () => {
    const early: Provider = { name: "p", async *query() { throw new ProviderError("RATE_LIMITED", "p", "busy"); } };
    const blocks: Provider = { name: "f", query: async () => ({ message: { role: "assistant", content: [{ type: "text", text: "one " }, { type: "image", url: "x" }, { type: "text", text: "two" }] }, usage: { input_tokens: 1, output_tokens: 1 } } as unknown as ProviderResponse) };
    const chunks = await collect(withFallback(early, target(blocks)).query(req));
    expect(chunks).toEqual([{ type: "text", content: "one two", usage: { input_tokens: 1, output_tokens: 1 } as never }]);
  });

  test("usage rides on the last real chunk without changing its type", async () => {
    const early: Provider = { name: "p", async *query() { throw new ProviderError("RATE_LIMITED", "p", "busy"); } };
    const call = { id: "c1", name: "read_file", arguments: "{}" };
    const whole: Provider = { name: "f", query: async () => ({ message: { role: "assistant", content: "t" }, tool_calls: [call], usage: { input_tokens: 3, output_tokens: 4 } } as unknown as ProviderResponse) };
    expect(await collect(withFallback(early, target(whole)).query(req))).toEqual([
      { type: "text", content: "t" },
      { type: "tool_call", tool_call: call as never, usage: { input_tokens: 3, output_tokens: 4 } as never },
    ]);
  });

  test("a whole-response primary can fall back to a streaming provider", async () => {
    const call = { id: "c1", name: "bash", arguments: "{}" };
    const stream: Provider = { name: "f", async *query() { yield { type: "text", content: "a" }; yield { type: "text", content: "b" }; yield { type: "tool_call", tool_call: call as never, usage: { input_tokens: 1, output_tokens: 2 } as never }; } };
    const r = await withFallback(failing("TIMEOUT"), target(stream)).query(req) as ProviderResponse;
    expect(r.message.content).toBe("ab");
    expect(r.tool_calls).toEqual([call as never]);
    expect(r.usage).toEqual({ input_tokens: 1, output_tokens: 2 } as never);
  });

  test("the wrapper keeps the primary's other members", () => {
    class Extra { readonly name = "primary" as const; readonly sharedSafe = true; label = "kourier"; describe() { return this.label; } query() { return Promise.resolve(answer("x")); } }
    const wrapped = withFallback(new Extra() as unknown as Provider, target(ok("y"))) as unknown as Extra;
    expect(wrapped.name).toBe("primary");
    expect(wrapped.sharedSafe).toBe(true);
    expect(wrapped.describe()).toBe("kourier");
  });
});

describe("work provider fallback through the production provider factory", () => {
  function registry(ids: string[]) {
    const defs = new Map(ids.map((id) => [id, { id, label: id, baseUrl: "https://mock.local/v1", api: "openai-completions", apiKey: "k", models: [{ id: `${id}-model` }] }]));
    return {
      get: (id: string) => defs.get(id),
      list: () => [...defs.values()],
      resolve: (ref: string) => { const at = ref.lastIndexOf("@"); const provider = defs.get(ref.slice(at + 1))!; return { provider, model: provider.models.find((m) => m.id === ref.slice(0, at))! }; },
    };
  }
  function compose(primaryBehaviour: () => Promise<ProviderResponse>, dir: string) {
    const fallbackModels: unknown[] = [];
    let fallbackBuilt = 0;
    const reg = registry(["primary", "backup"]);
    const create = async (cfg: { type: string; model: string }) => {
      if (cfg.type === "backup") fallbackBuilt++;
      return createProviderForType(cfg as never, {
        registry: reg as never,
        breakerPath: join(dir, `breaker-${cfg.type}.json`),
        createProvider: (id) => ({ name: "mock", query: id === "primary" ? primaryBehaviour : async (r: ProviderRequest) => { fallbackModels.push(r.model); return answer("from backup"); } }) as Provider,
      });
    };
    const fell: string[] = [];
    const provider = createWorkProvider({
      work: { provider: "primary", model: "primary-model" },
      fallback: { provider: "backup", model: "backup-model" },
      create,
      onFallback: (e) => fell.push(e.code),
    });
    return { provider, fell, fallbackModels, built: () => fallbackBuilt };
  }

  test("an authentication failure of a registry primary is not sent to the fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "work-fallback-"));
    try {
      const c = compose(async () => { throw new ProviderError("AUTH_ERROR", "primary", "invalid key"); }, dir);
      const err = await Promise.resolve((await c.provider).query(req)).catch((e) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).code).toBe("AUTH_ERROR");
      expect(c.fell).toEqual([]);
      expect(c.built()).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a rate-limited registry primary falls back to the configured model", async () => {
    const dir = mkdtempSync(join(tmpdir(), "work-fallback-"));
    try {
      const c = compose(async () => { throw new ProviderError("RATE_LIMITED", "primary", "busy"); }, dir);
      const r = await (await c.provider).query(req) as ProviderResponse;
      expect(r.message.content).toBe("from backup");
      expect(c.fell).toEqual(["SERVER_ERROR"]);
      expect(c.fallbackModels).toEqual(["backup-model"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("providerErrorText", () => {
  test("keeps what the provider said, without endpoints or credentials", () => {
    const key = "sk-" + "a1B2c3D4".repeat(5);
    const text = providerErrorText(new Error(`429 too many concurrent requests from https://gw.example.invalid/v1/chat key=${key} Authorization: Bearer ${key}`));

    expect(text).toContain("429 too many concurrent requests");
    expect(text).not.toContain("example.invalid");
    expect(text).not.toContain("a1B2c3D4");
  });

  test("replaces bare addresses and host names", () => {
    const cases = [
      "connect ECONNREFUSED 192.0.2.10:8080",
      "getaddrinfo ENOTFOUND gateway.internal.example",
      "host=192.0.2.10:8080 refused",
      "connect ECONNREFUSED [2001:db8::1]:443",
      "dial gateway.internal.example:8443 failed",
      "connect ECONNREFUSED 2001:db8::1",
      "connect ETIMEDOUT 2001:db8::1:443",
      "connect ECONNREFUSED ::1:8080",
      "connect ECONNREFUSED 2001:db8:0:0:0:0:0:1",
      "connect ECONNREFUSED 192.0.2.10.",
      "connect ECONNREFUSED ::ffff:192.0.2.128",
      "connect ECONNREFUSED [::ffff:192.0.2.128]:8080",
      "connect ECONNREFUSED 127.0.0.1.",
      "Connect ECONNREFUSED redis",
      "dial gateway:8443 failed",
      "connect ECONNREFUSED redis:6379",
      "dial gateway.internal.example:8 failed",
    ];
    for (const m of cases) {
      const text = providerErrorText(new Error(m));
      expect(text).not.toMatch(/192\.0\.2|internal\.example:8|2001:db8|::1|8080|127\.0\.0|:8443|:6379|redis/);
    }
    expect(providerErrorText(new Error("connect ECONNREFUSED 192.0.2.10:8080"))).toContain("ECONNREFUSED");
    expect(providerErrorText(new Error("::ffff:192.0.2.128"))).toBe("<host>");
    expect(providerErrorText(new Error("getaddrinfo gateway.internal.example"))).toBe("getaddrinfo <host>");
    expect(providerErrorText(new Error("connect ECONNREFUSED localhost:8"))).toBe("connect ECONNREFUSED <host>");
    expect(providerErrorText(new Error("429 too many requests"))).toBe("429 too many requests");
    expect(providerErrorText(new Error("server error at 12:30:45"))).toBe("server error at 12:30:45");
    expect(providerErrorText(new Error("fetch failed: api.example.com"))).toBe("fetch failed: <host>");
  });

  test("replaces a host named without an error code, and a single-label host with a one-digit port", () => {
    expect(providerErrorText(new Error("dial tcp: lookup db.internal.example: no such host"))).toBe("dial tcp: lookup <host>: no such host");
    expect(providerErrorText(new Error("connect ECONNREFUSED gateway.internal.example"))).toBe("connect ECONNREFUSED <host>");
    expect(providerErrorText(new Error("lookup cache.internal.example: i/o timeout"))).toBe("lookup <host>: i/o timeout");
    expect(providerErrorText(new Error("redis:8"))).toBe("<host>");
    expect(providerErrorText(new Error("gateway:8"))).toBe("<host>");
  });

  test("keeps a field name with a number, so a status or a length is not taken for an endpoint", () => {
    expect(providerErrorText(new Error("status:500"))).toBe("status:500");
    expect(providerErrorText(new Error("Content-Length:1234"))).toBe("Content-Length:1234");
    expect(providerErrorText(new Error("line:42 parse error"))).toBe("line:42 parse error");
    expect(providerErrorText(new Error("version 1.2.3 unsupported"))).toBe("version 1.2.3 unsupported");
  });

  test("replaces a one-label host after an errno or lookup, and keeps errnos and diagnostics", () => {
    expect(providerErrorText(new Error("connect ECONNREFUSED redis"))).toBe("connect ECONNREFUSED <host>");
    expect(providerErrorText(new Error("dial tcp: lookup redis: no such host"))).toBe("dial tcp: lookup <host>: no such host");
    expect(providerErrorText(new Error("getaddrinfo EAI_AGAIN"))).toBe("getaddrinfo EAI_AGAIN");
    expect(providerErrorText(new Error("retry-after:60 x-ratelimit-remaining-tokens:0 upstream:502"))).toBe("retry-after:60 x-ratelimit-remaining-tokens:0 upstream:502");
    expect(providerErrorText(new Error("version 1.2.3.4 unsupported"))).toBe("version 1.2.3.4 unsupported");
  });

  test("keeps an English diagnostic after an errno instead of taking it for a host", () => {
    expect(providerErrorText(new Error("EACCES permission denied"))).toBe("EACCES permission denied");
    expect(providerErrorText(new Error("ENOENT no such file or directory"))).toBe("ENOENT no such file or directory");
    expect(providerErrorText(new Error("connect ECONNREFUSED permission denied"))).toBe("connect ECONNREFUSED permission denied");
  });

  test("keeps a plural rate-limit field and a timing field with its number", () => {
    expect(providerErrorText(new Error("429 rate limited: retries:3 elapsed:120"))).toBe("429 rate limited: retries:3 elapsed:120");
    expect(providerErrorText(new Error("attempts:2 errors:1"))).toBe("attempts:2 errors:1");
  });

  test("replaces a named host that has neither a keyword nor a port", () => {
    expect(providerErrorText(new Error("unable to reach cache.internal.example"))).toBe("unable to reach <host>");
    expect(providerErrorText(new Error("TLS handshake failed with gateway.example.com"))).toBe("TLS handshake failed with <host>");
    expect(providerErrorText(new Error("upstream api.example.com is slow"))).toBe("upstream <host> is slow");
  });

  test("a host= field keeps its spacing", () => {
    expect(providerErrorText(new Error("host=db.example"))).toBe("host=<host>");
    expect(providerErrorText(new Error("hostname=db.example"))).toBe("hostname=<host>");
    expect(providerErrorText(new Error("host: db.example"))).toBe("host: <host>");
  });

  test("is one bounded line", () => {
    const text = providerErrorText(new Error("upstream failed\n" + "x".repeat(2000)));

    expect(text).not.toContain("\n");
    expect(text.length).toBeLessThanOrEqual(300);
  });

  test("keeps file names and clock times, redacts underscore hosts and bare single-label hosts", () => {
    const keep = ["Error in provider-fallback.ts:42", "Cannot find module 'package.json'", "server error at 12:30:45"];
    for (const m of keep) expect(providerErrorText(new Error(m))).toBe(m);
    expect(providerErrorText(new Error("db_master.internal.example"))).toBe("<host>");
    expect(providerErrorText(new Error("connect ECONNREFUSED REDIS"))).toBe("connect ECONNREFUSED <host>");
    expect(providerErrorText(new Error("lookup DB_HOST: no such host"))).toBe("lookup <host>: no such host");
    expect(providerErrorText(new Error("host=redis"))).toBe("host=<host>");
    expect(providerErrorText(new Error("connect ECONNREFUSED 1:2:3:4:5:6:1.2.3.4"))).toBe("connect ECONNREFUSED <host>");
  });

  test("a very long message is scanned in bounded time, not quadratic backtracking", () => {
    const started = performance.now();
    const text = providerErrorText(new Error("a.".repeat(64000) + " connect ECONNREFUSED gateway.internal.example"));

    expect(performance.now() - started).toBeLessThan(1000);
    expect(text.length).toBeLessThanOrEqual(300);
  });
});
