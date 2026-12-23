import { readFileSync } from "node:fs";
import { join } from "node:path";

const anima = Bun.env.ANIMA_CONTINUITY_URL ?? "http://127.0.0.1:3700";
const runtime = Bun.env.IDENTITY_RUNTIME_URL ?? "http://127.0.0.1:13541";

function resolveTenants(): string[] {
  const fromEnv = Bun.env.IDENTITY_SMOKE_TENANTS?.split(",").map((s) => s.trim()).filter(Boolean);
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  const fromArgs = Bun.argv.slice(2).map((s) => s.trim()).filter(Boolean);
  if (fromArgs.length > 0) return fromArgs;
  const colony = JSON.parse(readFileSync(join(import.meta.dir, "..", "data", "colony.json"), "utf8")) as {
    agents?: Array<{ name?: string }>;
  };
  const fromRoster = (colony.agents ?? []).map((a) => a.name).filter((n): n is string => Boolean(n)).slice(0, 2);
  if (fromRoster.length === 0) throw new Error("No tenants configured via IDENTITY_SMOKE_TENANTS, CLI args, or data/colony.json");
  return fromRoster;
}

const tenants = resolveTenants();

await requireOk(`${anima}/health`);
await requireOk(`${runtime}/health`);
const results: Array<{ tenant: string; joined: Record<string, unknown> }> = [];
for (const tenant of tenants) {
  const joined = await requireOk(`${runtime}/identity-runtime/${tenant}/join`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      clientId: "identity-runtime-smoke",
      surfaceId: `identity-runtime-smoke-${tenant}`,
      message: `Verify the deployed ${tenant} identity runtime boundary.`,
    }),
  });
  if (typeof joined.projection !== "string" || !joined.projection.trim()) throw new Error(`${tenant} join returned no projection`);
  for (const key of ["projectionId", "stateHash", "leaseId", "expiresAt", "sessionToken"]) {
    if (joined[key] === undefined || joined[key] === null) throw new Error(`${tenant} join returned no ${key}`);
  }
  results.push({ tenant, joined });
}
console.log(JSON.stringify({
  ok: true,
  tenants: results.map(({ tenant, joined }) => ({
    tenant,
    projectionChars: (joined.projection as string).length,
    leaseId: joined.leaseId,
    expiresAt: joined.expiresAt,
  })),
}));

async function requireOk(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(url, init);
  const body = await response.json() as Record<string, unknown>;
  if (!response.ok) throw new Error(`${url} failed: ${body.error ?? response.status}`);
  return body;
}
