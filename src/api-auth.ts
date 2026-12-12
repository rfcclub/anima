/**
 * Bearer-token authentication for the `/api/*` surfaces of the core and Web UI servers, and the
 * bind resolution that keeps both listeners on loopback unless the operator opts out.
 *
 * The token comes from `ANIMA_API_TOKEN`. It is compared through SHA-256 digests with
 * `timingSafeEqual`, so neither content nor length leaks through the comparison. When no token is
 * configured the middleware is off (the loopback-only bind is then the only boundary); a
 * non-loopback bind without a token is refused at startup instead of serving unauthenticated.
 *
 * Browsers cannot set an `Authorization` header on `EventSource`, so the SPA exchanges the token at
 * `POST /api/login` for an `HttpOnly; SameSite=Strict` session cookie. The cookie is accepted on the
 * same routes as the bearer header, which keeps SSE streams working.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** The session cookie name; it carries only an unguessable session id. */
export const API_SESSION_COOKIE = "anima_api";
const SESSION_TTL_MS = 3_600_000;
const MAX_SESSIONS = 16;

type Env = Record<string, string | undefined>;

const LOOPBACK = /^(?:127(?:\.\d{1,3}){3}|localhost|::1|\[::1\])$/i;

/** True when `host` names the local machine only. Wildcards (`0.0.0.0`, `::`) are not loopback. */
export function isLoopbackBind(host: string): boolean {
  return LOOPBACK.test(host.trim());
}

/** The per-server variable wins; `ANIMA_BIND` is the shared opt-in; the default is loopback. */
export function resolveBind(perServer: string | undefined, shared: string | undefined): string {
  const value = perServer?.trim() || shared?.trim();
  return value || "127.0.0.1";
}

/**
 * Fail closed: exposing a listener to the network without a token would let any reachable client
 * drive the agents. Throws with an actionable message so the caller can refuse to start.
 */
export function assertBindAllowed(host: string, env: Env): void {
  if (isLoopbackBind(host)) return;
  if (env.ANIMA_API_TOKEN?.trim()) return;
  throw new Error(
    `refusing to bind to ${host}: set ANIMA_API_TOKEN to require authentication on a non-loopback listener, ` +
      `or leave ANIMA_BIND unset to listen on 127.0.0.1 only`,
  );
}

const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

function sameSecret(given: string, expected: Buffer): boolean {
  return timingSafeEqual(digest(given), expected);
}

function cookieHeader(session: string, maxAgeSeconds: number): string {
  return `${API_SESSION_COOKIE}=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}`;
}

function sessionCookie(req: Request): string | undefined {
  const values = (req.headers.get("cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${API_SESSION_COOKIE}=`));
  return values.length === 1 ? values[0]!.slice(API_SESSION_COOKIE.length + 1) : undefined;
}

type Verdict = "ok" | "missing" | "wrong";

export class ApiAuth {
  private readonly expected: Buffer | null;
  private readonly sessions = new Map<string, number>();
  private readonly now: () => number;

  constructor(token: string | undefined, options: { now?: () => number } = {}) {
    const trimmed = token?.trim();
    this.expected = trimmed ? digest(trimmed) : null;
    this.now = options.now ?? Date.now;
  }

  /** False when no token is configured: the middleware then lets every request through. */
  get required(): boolean {
    return this.expected !== null;
  }

  private prune(): void {
    for (const [id, expiresAt] of this.sessions) if (expiresAt <= this.now()) this.sessions.delete(id);
  }

  private check(req: Request): Verdict {
    const expected = this.expected!;
    const bearer = /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
    if (bearer !== undefined) return sameSecret(bearer, expected) ? "ok" : "wrong";
    const session = sessionCookie(req);
    if (session === undefined) return "missing";
    this.prune();
    for (const id of this.sessions.keys()) {
      if (sameSecret(session, digest(id)) && this.sessions.has(id)) return "ok";
    }
    return "wrong";
  }

  /** Returns a 401 refusal, or null when the request may reach the route. */
  authorize(req: Request): Response | null {
    if (!this.required) return null;
    const verdict = this.check(req);
    if (verdict === "ok") return null;
    return Response.json({ error: verdict === "missing" ? "api_token_required" : "api_token_invalid" }, {
      status: 401,
      headers: { "www-authenticate": 'Bearer realm="anima"' },
    });
  }

  /** `POST /api/login`: exchanges the token for an HttpOnly session cookie. */
  async login(req: Request): Promise<Response> {
    if (!this.required) return Response.json({ error: "api_token_not_configured" }, { status: 404 });
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return Response.json({ error: "invalid_json_body" }, { status: 400 });
    }
    const token = (body as { token?: unknown } | null)?.token;
    if (typeof token !== "string" || token.length === 0) {
      return Response.json({ error: "token_required" }, { status: 400 });
    }
    if (!sameSecret(token, this.expected!)) {
      return Response.json({ error: "api_token_invalid" }, { status: 401 });
    }
    this.prune();
    if (this.sessions.size >= MAX_SESSIONS) {
      return Response.json({ error: "session_limit_reached" }, { status: 429 });
    }
    const session = randomBytes(32).toString("base64url");
    const expiresAt = this.now() + SESSION_TTL_MS;
    this.sessions.set(session, expiresAt);
    return Response.json({ expiresAt }, {
      headers: { "set-cookie": cookieHeader(session, SESSION_TTL_MS / 1000), "cache-control": "no-store" },
    });
  }

  /** `POST /api/logout`: drops the session (when present) and clears the cookie. */
  logout(req: Request): Response {
    const session = sessionCookie(req);
    if (session !== undefined) {
      for (const id of this.sessions.keys()) if (sameSecret(session, digest(id))) this.sessions.delete(id);
    }
    return Response.json({ loggedOut: true }, { headers: { "set-cookie": cookieHeader("", 0), "cache-control": "no-store" } });
  }
}

/**
 * Public probes: liveness only, reachable without a token so deploys and load balancers can poll
 * them. They carry no operational data.
 */
export const PUBLIC_PROBES: ReadonlySet<string> = new Set(["/health", "/api/health"]);

/**
 * Routes that authenticate their own caller instead of using `ANIMA_API_TOKEN`. Telegram posts here
 * with its own secret token header, which `handleWebhook` verifies in constant time.
 */
export const SELF_AUTHENTICATED_ROUTES: ReadonlySet<string> = new Set(["/webhook/telegram"]);

/** The login exchange and logout must be reachable before a session cookie exists. */
const SESSION_ROUTES: ReadonlySet<string> = new Set(["/api/login", "/api/logout"]);

/** True when this pathname is answered without a bearer token or session cookie. */
export function isAuthExempt(pathname: string): boolean {
  return PUBLIC_PROBES.has(pathname) || SESSION_ROUTES.has(pathname);
}

/** How one route admits callers: no token at all, or the token/cookie unless none is configured. */
export type RouteAccess = "public" | "token";
export type AccessPolicy = (pathname: string) => RouteAccess;

/**
 * Core listener policy: deny by default. Only the public probes and the self-authenticated
 * integration stay open when a token is configured — every other route the core dispatcher serves
 * (`/api/*`, `/ai/v1/*`, `/internal/continuity/*`, `/dream`, `/reflection/tick`, …) and anything
 * unknown needs the token. This is checked against the dispatcher in the tests so a newly added
 * route cannot silently escape the gate.
 */
export const coreAccessPolicy: AccessPolicy = (pathname) =>
  isAuthExempt(pathname) || SELF_AUTHENTICATED_ROUTES.has(pathname) ? "public" : "token";

/**
 * Web UI listener policy: only `/api/*` is data. The SPA shell, its assets and the docs it links to
 * are static files and stay public; the login/logout exchanges and the health probe are exempt.
 */
export const uiAccessPolicy: AccessPolicy = (pathname) =>
  pathname.startsWith("/api/") && !isAuthExempt(pathname) ? "token" : "public";

/**
 * Gate the routes chosen by `policy` with the bearer token or session cookie (SSE included). The
 * login exchange and logout are served here so both listeners answer them identically, from the
 * same `auth` instance — the sessions it mints must outlive the request that created them.
 */
export function withAuth(
  handler: (req: Request) => Response | Promise<Response>,
  auth: ApiAuth,
  policy: AccessPolicy,
): (req: Request) => Promise<Response> {
  return async (req) => {
    const { pathname } = new URL(req.url);
    if (policy(pathname) === "token") {
      const refusal = auth.authorize(req);
      if (refusal) return refusal;
    }
    if (pathname === "/api/login") return auth.login(req);
    if (pathname === "/api/logout") return auth.logout(req);
    return handler(req);
  };
}

/** The `/api/*`-only gate used by the Web UI listener. */
export function withApiAuth(
  handler: (req: Request) => Response | Promise<Response>,
  auth: ApiAuth,
): (req: Request) => Promise<Response> {
  return withAuth(handler, auth, uiAccessPolicy);
}
