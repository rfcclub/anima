import { profiles } from "../../identity-runtime/src/continuity-profiles.ts";
import { StaticRuntime, type StaticRememberInput, type JoinStaticInput } from "./runtime.ts";
import { privateTenantRuntimeSecurity as privateTransportSecurity, type TenantRuntimeSecurity as SecurityProvider } from "../../identity-runtime/src/tenant-security.ts";
import { recall, type RecallDeps } from "./recall-dispatcher.ts";

export function startStaticRuntimeHttp(
  runtime: StaticRuntime,
  host: string,
  port: number,
  security: SecurityProvider = privateTransportSecurity,
  recallDeps: RecallDeps = {},
): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: host,
    port,
    fetch: async (request) => {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/health") return Response.json({ ok: true, identity: profiles.static.id });
      if (request.method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      if (!(await security.admit(request))) return Response.json({ error: "admission denied" }, { status: 401 });
      try {
        const body = await request.json();
        if (url.pathname === "/v1/join") {
          if (isRecord(body) && body.identity !== undefined && body.identity !== profiles.static.id) {
            return Response.json({ error: `this runtime admits ${profiles.static.display} only` }, { status: 400 });
          }
          return Response.json(await runtime.join(body as JoinStaticInput));
        }
        if (url.pathname === "/v1/continuity/remember") return Response.json(await runtime.remember(body as StaticRememberInput));
        if (url.pathname === "/v1/continuity/recall") {
          if (!isRecord(body) || typeof body.query !== "string" || !body.query) {
            return Response.json({ error: "query is required" }, { status: 400 });
          }
          return Response.json(await recall(body.query, recallDeps));
        }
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
