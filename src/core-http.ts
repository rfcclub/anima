import { assertBindAllowed, ApiAuth, resolveBind, withApiAuth } from "./api-auth";
import { checkRequest, guardConfig, type GuardConfig } from "./ui/app/origin-guard";

type CoreHandler = (req: Request) => Response | Promise<Response>;
type CoreEnv = Record<string, string | undefined>;

export function coreGuardConfig(port: number, env: CoreEnv): GuardConfig {
  return guardConfig(port, { ANIMA_UI_ALLOWED_ORIGINS: env.ANIMA_CORE_ALLOWED_ORIGINS });
}

export function withCoreGuard(handler: CoreHandler, config: GuardConfig): CoreHandler {
  return (req) => checkRequest(req, config) ?? handler(req);
}

/**
 * The core request path: Host/Origin guard first, then bearer-token auth for `/api/*`. The guard runs
 * first so an untrusted Host is refused before a token could be checked (and before `POST /api/login`
 * would be reachable from a rebinding hostname).
 */
export function coreHandler(handler: CoreHandler, { port, env }: { port: number; env: CoreEnv }): CoreHandler {
  return withCoreGuard(withApiAuth(handler, new ApiAuth(env.ANIMA_API_TOKEN)), coreGuardConfig(port, env));
}

/**
 * HTTP composition only: no schedulers, provider calls or room initialization.
 *
 * Binds to `ANIMA_CORE_HOST`, then `ANIMA_BIND`, then loopback; a non-loopback bind requires
 * `ANIMA_API_TOKEN`, and every `/api/*` route then requires that token (or its session cookie).
 */
export function startCoreHttpServer(
  handler: CoreHandler,
  { port = Number(Bun.env.PORT ?? 3700), env = Bun.env }: { port?: number; env?: CoreEnv } = {},
): ReturnType<typeof Bun.serve> {
  const hostname = resolveBind(env.ANIMA_CORE_HOST, env.ANIMA_BIND);
  assertBindAllowed(hostname, env);
  let guarded: CoreHandler | undefined;
  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port,
    hostname,
    // Preserve the existing bounded wait for slow provider replies and body limit.
    idleTimeout: 255,
    maxRequestBodySize: 1024 * 1024,
    fetch(req) {
      guarded ??= coreHandler(handler, { port: server.port ?? port, env });
      return guarded(req);
    },
  });
  return server;
}
