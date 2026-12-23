import { profiles } from "../../identity-runtime/src/continuity-profiles.ts";
import { WatchedRuntime, type WatchedRecallInput, type WatchedRememberInput, type JoinWatchedInput } from "./runtime";
import { assertConfidentialServiceTransport } from "../../identity-runtime/src/listener-transport.ts";
import { privateTransportSecurity, type SecurityProvider } from "./security";

export function startWatchedRuntimeHttp(runtime: WatchedRuntime, host: string, port: number, security: SecurityProvider = privateTransportSecurity): ReturnType<typeof Bun.serve> {
  // This wrapper re-exports the shared bearer policy, so it owes the same transport guard: a
  // bearer credential is the identity, and a plaintext routable bind would let it be replayed.
  // The wrapper serves plaintext only, so a bearer policy may bind loopback and nothing else.
  assertConfidentialServiceTransport({
    hostname: host,
    bearerServiceAdmission: security.requiresConfidentialTransport === true,
  });
  return Bun.serve({
    hostname: host,
    port,
    fetch: async (request) => {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/health") return Response.json({ ok: true, identity: profiles.watched.id });
      if (request.method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      if (!(await security.admit(request))) return Response.json({ error: "admission denied" }, { status: 401 });
      try {
        const body = await request.json();
        if (url.pathname === "/v1/join") {
          if (isRecord(body) && body.identity !== undefined && body.identity !== profiles.watched.id) {
            return Response.json({ error: `this runtime admits ${profiles.watched.display} only` }, { status: 400 });
          }
          return Response.json(await runtime.join(body as JoinWatchedInput));
        }
        if (url.pathname === "/v1/continuity/remember") return Response.json(await runtime.remember(body as WatchedRememberInput));
        if (url.pathname === "/v1/continuity/recall") return Response.json(await runtime.recall(body as WatchedRecallInput));
        return Response.json({ error: "not found" }, { status: 404 });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : "runtime request failed" }, { status: 409 });
      }
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
