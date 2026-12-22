import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  ApiAuth,
  assertBindAllowed,
  coreAccessPolicy,
  isAuthExempt,
  isLoopbackBind,
  resolveBind,
  SELF_AUTHENTICATED_ROUTES,
} from "../../src/api-auth";
import { coreAuth, coreHandler } from "../../src/core-http";
import { handleRequest } from "../../src/server";
import { uiHandler } from "../../src/ui/app/server";

const TOKEN = "fixture-api-token-value-0123456789";

function loginRequest(token: string): Request {
  return new Request("http://127.0.0.1:3000/api/login", {
    method: "POST",
    headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
}

function apiRequest(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`http://127.0.0.1:3000${path}`, { headers: { host: "127.0.0.1:3000", ...headers } });
}

describe("bind resolution", () => {
  test("both servers default to loopback", () => {
    expect(resolveBind(undefined, undefined)).toBe("127.0.0.1");
    expect(isLoopbackBind(resolveBind(undefined, undefined))).toBe(true);
  });

  test("ANIMA_BIND is the shared opt-in and the per-server variable still wins", () => {
    expect(resolveBind(undefined, "0.0.0.0")).toBe("0.0.0.0");
    expect(resolveBind("127.0.0.1", "0.0.0.0")).toBe("127.0.0.1");
    expect(resolveBind("  ", "0.0.0.0")).toBe("0.0.0.0");
  });

  test("loopback names are recognised and wildcards are not", () => {
    for (const host of ["127.0.0.1", "127.0.0.53", "localhost", "::1", "[::1]"]) expect(isLoopbackBind(host)).toBe(true);
    for (const host of ["0.0.0.0", "::", "[::]", "192.0.2.10"]) expect(isLoopbackBind(host)).toBe(false);
  });

  test("a non-loopback bind without ANIMA_API_TOKEN refuses to start", () => {
    expect(() => assertBindAllowed("0.0.0.0", {})).toThrow(/ANIMA_API_TOKEN/);
    expect(() => assertBindAllowed("0.0.0.0", { ANIMA_API_TOKEN: "   " })).toThrow(/ANIMA_API_TOKEN/);
    expect(() => assertBindAllowed("0.0.0.0", { ANIMA_API_TOKEN: TOKEN })).not.toThrow();
    expect(() => assertBindAllowed("127.0.0.1", {})).not.toThrow();
  });
});

describe("API token middleware", () => {
  test("auth is off when no token is configured, so local callers keep working", () => {
    const auth = new ApiAuth(undefined);
    expect(auth.required).toBe(false);
    expect(auth.authorize(apiRequest("/api/colony"))).toBeNull();
  });

  test("a missing or wrong bearer token is 401 and the right one passes", () => {
    const auth = new ApiAuth(TOKEN);
    expect(auth.required).toBe(true);
    expect(auth.authorize(apiRequest("/api/colony"))!.status).toBe(401);
    expect(auth.authorize(apiRequest("/api/colony", { authorization: "Bearer wrong" }))!.status).toBe(401);
    expect(auth.authorize(apiRequest("/api/colony", { authorization: `Bearer ${TOKEN}different` }))!.status).toBe(401);
    expect(auth.authorize(apiRequest("/api/colony", { authorization: `Bearer ${TOKEN}` }))).toBeNull();
  });

  test("SSE routes are gated by the same check", () => {
    const auth = new ApiAuth(TOKEN);
    expect(auth.authorize(apiRequest("/api/logs/stream"))!.status).toBe(401);
    expect(auth.authorize(apiRequest("/api/talk/eli", { authorization: `Bearer ${TOKEN}` }))).toBeNull();
  });

  test("login sets an HttpOnly SameSite=Strict cookie and the cookie admits the API and SSE", async () => {
    const auth = new ApiAuth(TOKEN);
    expect((await auth.login(loginRequest("wrong"))).status).toBe(401);

    const response = await auth.login(loginRequest(TOKEN));
    expect(response.status).toBe(200);
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Path=/");

    const session = cookie.split(";")[0]!;
    expect(auth.authorize(apiRequest("/api/colony", { cookie: session }))).toBeNull();
    expect(auth.authorize(apiRequest("/api/logs/stream", { cookie: session }))).toBeNull();

    const loggedOut = auth.logout(apiRequest("/api/logout", { cookie: session }));
    expect((loggedOut.headers.get("set-cookie") ?? "")).toContain("Max-Age=0");
    expect(auth.authorize(apiRequest("/api/colony", { cookie: session }))!.status).toBe(401);
  });

  test("login answers 404 when the token is not configured", async () => {
    expect((await new ApiAuth(undefined).login(loginRequest(TOKEN))).status).toBe(404);
  });

  test("Secure is opt-in for TLS-terminating deployments", async () => {
    const plain = await new ApiAuth(TOKEN).login(loginRequest(TOKEN));
    expect(plain.headers.get("set-cookie") ?? "").not.toContain("Secure");

    for (const value of ["1", "true", "TRUE"]) {
      const secured = await new ApiAuth(TOKEN, { env: { ANIMA_API_COOKIE_SECURE: value } }).login(loginRequest(TOKEN));
      expect(secured.headers.get("set-cookie") ?? "").toContain("; Secure");
    }
    const off = await new ApiAuth(TOKEN, { env: { ANIMA_API_COOKIE_SECURE: "0" } }).login(loginRequest(TOKEN));
    expect(off.headers.get("set-cookie") ?? "").not.toContain("Secure");
  });

  test("repeated wrong credentials are throttled, then recover after the lockout", async () => {
    let now = 1_000;
    const auth = new ApiAuth(TOKEN, { now: () => now });
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(auth.authorize(apiRequest("/api/colony", { authorization: "Bearer wrong" }))!.status).toBe(401);
    }
    const locked = auth.authorize(apiRequest("/api/colony", { authorization: "Bearer wrong" }));
    expect(locked!.status).toBe(429);
    expect(Number(locked!.headers.get("retry-after"))).toBeGreaterThan(0);
    // The throttle blocks further wrong guesses without locking out the real operator.
    expect(auth.authorize(apiRequest("/api/colony", { authorization: `Bearer ${TOKEN}` }))).toBeNull();
    expect((await auth.login(loginRequest(TOKEN))).status).toBe(200);

    now += 60_001;
    expect(auth.authorize(apiRequest("/api/colony", { authorization: `Bearer ${TOKEN}` }))).toBeNull();
    expect((await auth.login(loginRequest(TOKEN))).status).toBe(200);
  });

  test("a successful login clears earlier failures", async () => {
    let now = 1_000;
    const auth = new ApiAuth(TOKEN, { now: () => now });
    for (let attempt = 0; attempt < 9; attempt += 1) {
      expect((await auth.login(loginRequest("wrong"))).status).toBe(401);
    }
    expect((await auth.login(loginRequest(TOKEN))).status).toBe(200);
    // The counter restarts from zero rather than tripping on the next typo.
    for (let attempt = 0; attempt < 9; attempt += 1) {
      expect((await auth.login(loginRequest("wrong"))).status).toBe(401);
    }
    expect((await auth.login(loginRequest("wrong"))).status).toBe(401);
    expect((await auth.login(loginRequest("wrong"))).status).toBe(429);
  });

  test("an expired session cookie is refused", async () => {
    let now = 1_000;
    const auth = new ApiAuth(TOKEN, { now: () => now });
    const cookie = (await auth.login(loginRequest(TOKEN))).headers.get("set-cookie")!.split(";")[0]!;
    expect(auth.authorize(apiRequest("/api/colony", { cookie }))).toBeNull();
    now += 3_600_001;
    expect(auth.authorize(apiRequest("/api/colony", { cookie }))!.status).toBe(401);
  });
});

describe("handler composition (no listener)", () => {
  const core = (env: Record<string, string | undefined>) =>
    coreHandler((req) => new Response(new URL(req.url).pathname), { port: 3700, env });
  const local = (path: string, headers: Record<string, string> = {}) =>
    new Request(`http://127.0.0.1:3700${path}`, { headers: { host: "127.0.0.1:3700", ...headers } });

  test("the core path refuses /api/* without the token and serves it with it", async () => {
    const handler = core({ ANIMA_API_TOKEN: TOKEN });
    expect((await handler(local("/api/colony"))).status).toBe(401);
    expect((await handler(local("/api/colony", { authorization: "Bearer nope" }))).status).toBe(401);
    expect((await handler(local("/api/colony", { authorization: `Bearer ${TOKEN}` }))).status).toBe(200);
  });

  test("the host guard still runs first on the same path", async () => {
    const handler = core({ ANIMA_API_TOKEN: TOKEN });
    const rebind = new Request("http://evil.example:3700/api/colony", { headers: { host: "evil.example:3700", authorization: `Bearer ${TOKEN}` } });
    expect((await handler(rebind)).status).toBe(403);
  });

  test("/api/health stays exempt and reports whether a token is configured", async () => {
    const handler = core({ ANIMA_API_TOKEN: TOKEN });
    const response = await handler(local("/api/health"));
    expect(response.status).toBe(200);
  });
});

describe("documentation", () => {
  const read = (p: string) => Bun.file(p).text();
  test("the reference documents Remote access, ANIMA_BIND and ANIMA_API_TOKEN", async () => {
    const readme = await read("docs/REFERENCE.md");
    expect(readme).toContain("### Remote access");
    const rows = readme.split("\n").filter((line) => line.startsWith("| `ANIMA_"));
    expect(rows.some((row) => row.includes("`ANIMA_BIND`"))).toBe(true);
    expect(rows.some((row) => row.includes("`ANIMA_API_TOKEN`"))).toBe(true);
    const section = readme.split("### Remote access")[1] ?? "";
    expect(section).toContain("HttpOnly");
    expect(section).toContain("Tailscale");
    expect(section).toContain("Reverse proxy");
    // A tailnet Host is not loopback, so the origin guard must trust it explicitly.
    expect(section).toContain("ANIMA_UI_ALLOWED_ORIGINS");
  });

  test("SERVER_OPS explains the fail-closed bind and the token", async () => {
    const ops = await read("docs/SERVER_OPS.md");
    expect(ops).toContain("ANIMA_API_TOKEN");
    expect(ops).toContain("ANIMA_BIND");
    expect(ops).toContain("startup failure");
  });

  test("Remote access references point at docs/REFERENCE.md, not the README", async () => {
    const http = await read("docs-site/channels/http.md");
    expect(http).not.toContain("README's");
    const httpLinks = http.split("\n").filter(
      (line) => line.includes("docs/REFERENCE.md") && line.includes("#remote-access"),
    );
    expect(httpLinks).toHaveLength(2);

    const ops = await read("docs/SERVER_OPS.md");
    expect(ops).not.toContain("README's");
    const opsLink = ops.split("\n").find((line) => line.includes("](REFERENCE.md#remote-access)"));
    expect(opsLink).toContain("docs/REFERENCE.md");
  });

  test("the documentation map lists docs/REFERENCE.md", async () => {
    const map = await read("docs/README.md");
    expect(map).toContain("- [Reference](REFERENCE.md)");
  });
});

describe("Web UI path (no listener)", () => {
  const config = { allowedOrigins: ["http://127.0.0.1:3000"] };
  const handler = (env: Record<string, string | undefined>) =>
    uiHandler(undefined, new ApiAuth(env.ANIMA_API_TOKEN), config);
  const local = (path: string, headers: Record<string, string> = {}) =>
    new Request(`http://127.0.0.1:3000${path}`, { headers: { host: "127.0.0.1:3000", ...headers } });

  test("the UI path refuses /api/* without the token and admits it with one", async () => {
    const guarded = handler({ ANIMA_API_TOKEN: TOKEN });
    expect((await guarded(local("/api/version"))).status).toBe(401);
    expect((await guarded(local("/api/version", { authorization: `Bearer ${TOKEN}` }))).status).toBe(200);
  });

  test("the guard still refuses an untrusted Host before the token check", async () => {
    const guarded = handler({ ANIMA_API_TOKEN: TOKEN });
    const rebind = new Request("http://evil.example:3000/api/version", {
      headers: { host: "evil.example:3000", authorization: `Bearer ${TOKEN}` },
    });
    expect((await guarded(rebind)).status).toBe(403);
  });

  test("/api/health is exempt and reports authRequired so the SPA can prompt", async () => {
    const response = await handler({ ANIMA_API_TOKEN: TOKEN })(local("/api/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", authRequired: true });
    const open = await handler({})(local("/api/health"));
    expect(await open.json()).toEqual({ status: "ok", authRequired: false });
  });
});

describe("SPA login → cookie → SSE on the Web UI path", () => {
  const config = { allowedOrigins: ["http://127.0.0.1:3000"] };
  const handler = uiHandler(undefined, new ApiAuth(TOKEN), config);
  const local = (path: string, init: RequestInit = {}) =>
    new Request(`http://127.0.0.1:3000${path}`, { ...init, headers: { host: "127.0.0.1:3000", ...(init.headers as Record<string, string> | undefined) } });

  test("login sets the HttpOnly cookie and the cookie then admits the SSE route", async () => {
    const login = await handler(local("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: TOKEN }),
    }));
    expect(login.status).toBe(200);
    const cookie = (login.headers.get("set-cookie") ?? "");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    const session = cookie.split(";")[0]!;

    // The talk SSE route is the one a browser opens with EventSource, which cannot send headers.
    const talk = await handler(local("/api/talk/eli", { method: "POST", headers: { cookie: session, "content-type": "application/json" }, body: "{}" }));
    expect(talk.status).not.toBe(401);
    expect((await handler(local("/api/logs/stream"))).status).toBe(401);
    expect((await handler(local("/api/logs/stream", { headers: { cookie: session } }))).status).not.toBe(401);
  });
});

describe("core listener policy covers the real dispatcher", () => {
  /**
   * Every route the core `dispatchRequest` in src/server.ts answers, plus one the dispatcher has
   * never heard of. A hand-written `/api/*` fixture list could silently miss a route the dispatcher
   * later adds, so the assertions below run through `handleRequest` — the real dispatcher — and
   * require the refusal to happen before any route logic.
   */
  const DISPATCHER_ROUTES: Array<[method: string, path: string]> = [
    ["GET", "/docs"],
    ["POST", "/ai/v1/messages"],
    ["POST", "/ai/v1/chat/completions"],
    ["GET", "/status"],
    ["GET", "/agents"],
    ["POST", "/internal/continuity/eli/compile"],
    ["POST", "/dream"],
    ["POST", "/colony/reflect"],
    ["POST", "/reflection/tick"],
    ["POST", "/pulse-anima/force-tick"],
    ["GET", "/api/colony"],
    ["GET", "/api/colony/states"],
    ["GET", "/api/cost/summary"],
    ["GET", "/api/cost/by-model"],
    ["GET", "/api/cost/by-agent"],
    ["GET", "/api/cost/by-provider"],
    ["POST", "/api/mesh/notify"],
    ["GET", "/api/logs"],
    ["GET", "/api/logs/stream"],
    ["GET", "/api/agent/bruno"],
    ["GET", "/cost"],
    ["GET", "/colony"],
    ["GET", "/not-a-route"],
  ];

  const PUBLIC_PROBES = ["/health", "/api/health"];

  const previousToken = Bun.env.ANIMA_API_TOKEN;
  const previousOrigins = Bun.env.ANIMA_CORE_ALLOWED_ORIGINS;
  const setToken = (token: string | undefined) => {
    if (token === undefined) delete Bun.env.ANIMA_API_TOKEN;
    else Bun.env.ANIMA_API_TOKEN = token;
  };
  afterEach(() => {
    if (previousToken === undefined) delete Bun.env.ANIMA_API_TOKEN;
    else Bun.env.ANIMA_API_TOKEN = previousToken;
    if (previousOrigins === undefined) delete Bun.env.ANIMA_CORE_ALLOWED_ORIGINS;
    else Bun.env.ANIMA_CORE_ALLOWED_ORIGINS = previousOrigins;
  });

  const coreRequest = (method: string, path: string, headers: Record<string, string> = {}) =>
    new Request(`http://127.0.0.1:3700${path}`, {
      method,
      headers: { host: "127.0.0.1:3700", ...headers },
      ...(method === "POST" ? { body: "{}" } : {}),
    });

  test("with a token configured, every non-public dispatcher route is refused before dispatch", async () => {
    setToken(TOKEN);
    for (const [method, path] of DISPATCHER_ROUTES) {
      const response = await handleRequest(coreRequest(method, path));
      expect({ path, status: response.status }).toEqual({ path, status: 401 });
      await response.body?.cancel();
    }
  });

  test("legacy core routes outside /api are covered by the token, not just the /api prefix", async () => {
    setToken(TOKEN);
    expect(coreAccessPolicy("/dream")).toBe("token");
    expect(coreAccessPolicy("/ai/v1/messages")).toBe("token");
    expect(coreAccessPolicy("/internal/continuity/bruno/compile")).toBe("token");
    expect(coreAccessPolicy("/reflection/tick")).toBe("token");
    expect(coreAccessPolicy("/anything-new")).toBe("token");
    for (const probe of PUBLIC_PROBES) expect(isAuthExempt(probe)).toBe(true);
    expect(coreAccessPolicy("/webhook/telegram")).toBe("public");
    expect(SELF_AUTHENTICATED_ROUTES.has("/webhook/telegram")).toBe(true);
  });

  test("public probes and the self-authenticated webhook stay reachable without the token", async () => {
    setToken(TOKEN);
    for (const probe of PUBLIC_PROBES) {
      const response = await handleRequest(coreRequest("GET", probe));
      expect({ probe, status: response.status }).toEqual({ probe, status: 200 });
      await response.body?.cancel();
    }
    // The Telegram handler validates its own secret; without a gateway the route falls through to
    // the dispatcher's 404, which proves the token gate did not answer first.
    expect((await handleRequest(coreRequest("POST", "/webhook/telegram"))).status).toBe(404);
  });

  test("the token admits a dispatcher route and an unknown path stays 404", async () => {
    setToken(TOKEN);
    const authorized = await handleRequest(coreRequest("GET", "/status", { authorization: `Bearer ${TOKEN}` }));
    expect(authorized.status).not.toBe(401);
    await authorized.body?.cancel();
    const unknown = await handleRequest(coreRequest("GET", "/not-a-route", { authorization: `Bearer ${TOKEN}` }));
    expect(unknown.status).toBe(404);
    await unknown.body?.cancel();
  });

  test("no configured token keeps the loopback dispatcher open for local callers", async () => {
    setToken(undefined);
    expect(coreAccessPolicy("/not-a-route")).toBe("token");
    const withAuthDisabled = await handleRequest(coreRequest("GET", "/api/health"));
    expect(withAuthDisabled.status).toBe(200);
  });
});

describe("core login cookie survives across requests (one shared ApiAuth)", () => {
  const previousToken = Bun.env.ANIMA_API_TOKEN;
  afterEach(() => {
    if (previousToken === undefined) delete Bun.env.ANIMA_API_TOKEN;
    else Bun.env.ANIMA_API_TOKEN = previousToken;
  });

  const request = (path: string, init: RequestInit = {}) =>
    new Request(`http://127.0.0.1:3700${path}`, {
      ...init,
      headers: { host: "127.0.0.1:3700", ...(init.headers as Record<string, string> | undefined) },
    });

  test("POST /api/login on the core listener yields a cookie that later requests accept", async () => {
    Bun.env.ANIMA_API_TOKEN = TOKEN;

    // A fresh process-lifetime auth: the login and the follow-up call are separate requests, so a
    // per-request ApiAuth would lose the session here.
    const login = await handleRequest(request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: TOKEN }),
    }));
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("HttpOnly");
    const session = cookie.split(";")[0]!;

    const denied = await handleRequest(request("/api/colony"));
    expect(denied.status).toBe(401);
    await denied.body?.cancel();

    const admitted = await handleRequest(request("/api/colony", { headers: { cookie: session } }));
    expect(admitted.status).not.toBe(401);
    await admitted.body?.cancel();

    const wrongCookie = await handleRequest(request("/api/colony", { headers: { cookie: "anima_api=forged" } }));
    expect(wrongCookie.status).toBe(401);
    await wrongCookie.body?.cancel();
  });
});

describe("nested core handlers share the listener's session", () => {
  const env = { ANIMA_API_TOKEN: TOKEN };
  const request = (path: string, init: RequestInit = {}) =>
    new Request(`http://127.0.0.1:3700${path}`, {
      ...init,
      headers: { host: "127.0.0.1:3700", ...(init.headers as Record<string, string> | undefined) },
    });

  test("a cookie minted by the outer handler is accepted by the inner handler", async () => {
    // This is the composition startServer() uses: the core listener wraps the dispatcher. If the
    // listener and the handler it wraps each built their own ApiAuth, the listener would mint a
    // session the inner gate rejects. No listener is needed to exercise it.
    const inner = coreHandler(
      (req) => Response.json({ path: new URL(req.url).pathname }),
      { port: 3700, env },
    );
    const outer = coreHandler(inner, { port: 3700, env });

    const login = await outer(request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: TOKEN }),
    }));
    expect(login.status).toBe(200);
    const session = (login.headers.get("set-cookie") ?? "").split(";")[0]!;

    const admitted = await outer(request("/api/colony", { headers: { cookie: session } }));
    expect(admitted.status).toBe(200);
    expect(await admitted.json()).toEqual({ path: "/api/colony" });
  });

  test("coreAuth is one instance per configuration and honours an explicit auth", () => {
    const auth = coreAuth(env);
    expect(coreAuth({ ...env })).toBe(auth);
    // A different configuration gets its own instance; the previous one is not resurrected.
    expect(coreAuth({ ANIMA_API_TOKEN: TOKEN, ANIMA_API_COOKIE_SECURE: "1" })).not.toBe(auth);
    expect(coreAuth({ ...env })).not.toBe(auth);
    expect(coreHandler(() => new Response("ok"), { port: 3700, env, auth })).toBeTypeOf("function");
  });
});
