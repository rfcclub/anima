import { assertBindAllowed, ApiAuth, coreAccessPolicy, resolveBind, withAuth } from "./api-auth";
import { checkRequest, guardConfig, type GuardConfig } from "./ui/app/origin-guard";

type CoreHandler = (req: Request) => Response | Promise<Response>;
type CoreEnv = Record<string, string | undefined>;

/**
 * The one `ApiAuth` for a core configuration.
 *
 * Both composition sites — `startCoreHttpServer` and the server's `handleRequest` — must use the
 * same instance. It holds the sessions minted by `POST /api/login`; if each site built its own,
 * the listener would mint a cookie that the handler it wraps rejects as unknown. The instance
 * lives as long as the configuration, never per request.
 */
let sharedAuth: ApiAuth | undefined;
let sharedAuthKey: string | undefined;

export function coreAuth(env: CoreEnv): ApiAuth {
  const key = `${env.ANIMA_API_TOKEN ?? ""}\u0000${env.ANIMA_API_COOKIE_SECURE ?? ""}`;
  if (!sharedAuth || sharedAuthKey !== key) {
    sharedAuth = new ApiAuth(env.ANIMA_API_TOKEN, { env });
    sharedAuthKey = key;
  }
  return sharedAuth;
}

export function coreGuardConfig(port: number, env: CoreEnv): GuardConfig {
  return guardConfig(port, { ANIMA_UI_ALLOWED_ORIGINS: env.ANIMA_CORE_ALLOWED_ORIGINS });
}

export function withCoreGuard(handler: CoreHandler, config: GuardConfig): CoreHandler {
  return (req) => checkRequest(req, config) ?? handler(req);
}

/**
 * The core request path: Host/Origin guard first, then bearer-token auth for every route the core
 * dispatcher serves (see `coreAccessPolicy`). The guard runs first so an untrusted Host is refused
 * before a token could be checked (and before `POST /api/login` would be reachable from a rebinding
 * hostname).
 *
 * `auth` defaults to the shared instance for this listener configuration (see `coreAuth`), so a
 * handler composed here and the listener that wraps it agree about every session.
 */
export function coreHandler(
  handler: CoreHandler,
  { port, env, auth }: { port: number; env: CoreEnv; auth?: ApiAuth },
): CoreHandler {
  const sessions = auth ?? coreAuth(env);
  return withCoreGuard(withAuth(handler, sessions, coreAccessPolicy), coreGuardConfig(port, env));
}

/**
 * HTTP composition only: no schedulers, provider calls or room initialization.
 *
 * Binds to `ANIMA_CORE_HOST`, then `ANIMA_BIND`, then loopback; a non-loopback bind requires
 * `ANIMA_API_TOKEN`, and every route other than the public probes then requires that token (or its
 * session cookie).
 */
export function startCoreHttpServer(
  handler: CoreHandler,
  {
    port = Number(Bun.env.PORT ?? 3700),
    env = Bun.env,
    auth,
  }: { port?: number; env?: CoreEnv; auth?: ApiAuth } = {},
): ReturnType<typeof Bun.serve> {
  const hostname = resolveBind(env.ANIMA_CORE_HOST, env.ANIMA_BIND);
  assertBindAllowed(hostname, env);
  // Same instance `handleRequest` composes with: a cookie minted by the listener's `/api/login`
  // must be known to the handler the listener wraps.
  const sessions = auth ?? coreAuth(env);
  let guarded: CoreHandler | undefined;
  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port,
    hostname,
    // Preserve the existing bounded wait for slow provider replies and body limit.
    idleTimeout: 255,
    maxRequestBodySize: 1024 * 1024,
    fetch(req) {
      guarded ??= coreHandler(handler, { port: server.port ?? port, env, auth: sessions });
      return guarded(req);
    },
  });
  return server;
}
