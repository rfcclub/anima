import { describe, expect, test } from "bun:test";
import { ApiAuth, assertBindAllowed, isLoopbackBind, resolveBind } from "../../src/api-auth";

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

  test("an expired session cookie is refused", async () => {
    let now = 1_000;
    const auth = new ApiAuth(TOKEN, { now: () => now });
    const cookie = (await auth.login(loginRequest(TOKEN))).headers.get("set-cookie")!.split(";")[0]!;
    expect(auth.authorize(apiRequest("/api/colony", { cookie }))).toBeNull();
    now += 3_600_001;
    expect(auth.authorize(apiRequest("/api/colony", { cookie }))!.status).toBe(401);
  });
});
