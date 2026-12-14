import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultTenantDefinitions, parseServiceTenants } from "../../packages/identity-runtime/src/default-tenants.ts";
import { StaticServiceContinuity } from "../../packages/identity-runtime/src/service-continuity.ts";
import { TenantIdentityRuntime } from "../../packages/identity-runtime/src/tenant-runtime.ts";

let root: string | undefined;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

const installation = { harness: "poller", cwd: "/srv/anima/github-poller", machine: "poller-host" };
const principalId = "poller-principal";
/** What the boundary reports after it authenticated the poller's own credential. */
const caller = { authenticated: true as const, kind: "service" as const, principalId };

function sessionKinds(dbPath: string): string[] {
  const db = new Database(dbPath);
  try {
    return (db.query("SELECT kind FROM identity_runtime_sessions").all() as Array<{ kind: string }>)
      .map((row) => row.kind);
  } finally {
    db.close();
  }
}

function serviceRuntime(
  dbPath: string,
  admission: { principalId: string; clientId: string; surfaceId: string; installation: typeof installation } = { principalId, clientId: "poller", surfaceId: "poller", installation },
  extra: { enroll?: (agentId: string, hint: unknown) => Promise<unknown>; mesh?: { registerRecipient: (r: unknown) => void } } = {},
) {
  return new TenantIdentityRuntime({
    dbPath,
    tenants: new Map([[
      "github-poller",
      {
        kind: "service" as const,
        continuity: new StaticServiceContinuity("github-poller"),
        serviceAdmission: admission,
        ...(extra.mesh ? { mesh: extra.mesh } : {}),
      },
    ]]),
    ...(extra.enroll ? { meshEnrollment: { enroll: extra.enroll, proof: () => "proof" } } : {}),
    now: () => 1_000,
    idGenerator: (() => { let n = 0; return () => `id-${++n}`; })(),
  });
}

describe("service tenant admission binding", () => {
  test("a service join from an unconfigured client is refused", async () => {
    root = mkdtempSync(join(tmpdir(), "service-admission-"));
    const dbPath = join(root, "runtime.db");
    const runtime = serviceRuntime(dbPath);

    await expect(runtime.join("github-poller", {
      clientId: "claude-cli", surfaceId: "poller", message: "join", mesh: installation, caller,
    })).rejects.toThrow("service tenant admission is invalid");
    expect(sessionKinds(dbPath)).toEqual([]);
  });

  test("a service join without its configured installation is refused", async () => {
    root = mkdtempSync(join(tmpdir(), "service-admission-"));
    const dbPath = join(root, "runtime.db");
    const enrolls: string[] = [];
    const runtime = serviceRuntime(dbPath, undefined, {
      enroll: async (agentId) => { enrolls.push(agentId); return { status: "enrolled" }; },
    });

    await expect(runtime.join("github-poller", {
      clientId: "poller", surfaceId: "poller", message: "join", caller,
    })).rejects.toThrow("service tenant admission is invalid");
    expect(enrolls).toEqual([]);
    expect(sessionKinds(dbPath)).toEqual([]);
  });

  test("a service join from a different installation is refused", async () => {
    root = mkdtempSync(join(tmpdir(), "service-admission-"));
    const dbPath = join(root, "runtime.db");
    const runtime = serviceRuntime(dbPath);

    for (const forged of [
      { ...installation, cwd: "/srv/anima/other" },
      { ...installation, harness: "claude" },
      { ...installation, machine: "other-host" },
    ]) {
      await expect(runtime.join("github-poller", {
        clientId: "poller", surfaceId: "poller", message: "join", mesh: forged, caller,
      })).rejects.toThrow("service tenant admission is invalid");
    }
    expect(sessionKinds(dbPath)).toEqual([]);
  });

  test("a service join from another surface is refused", async () => {
    root = mkdtempSync(join(tmpdir(), "service-admission-"));
    const dbPath = join(root, "runtime.db");
    const enrolls: string[] = [];
    const runtime = serviceRuntime(dbPath, undefined, {
      enroll: async (agentId) => { enrolls.push(agentId); return { status: "enrolled" }; },
    });

    // The surface decides the Mesh instance id, so an unconfigured surface would be a second
    // installation under the service's credential.
    await expect(runtime.join("github-poller", {
      clientId: "poller", surfaceId: "poller-2", message: "join", mesh: installation, caller,
    })).rejects.toThrow("service tenant admission is invalid");
    expect(enrolls).toEqual([]);
    expect(sessionKinds(dbPath)).toEqual([]);
  });

  test("a service tenant without an explicit admission is refused at construction", () => {
    root = mkdtempSync(join(tmpdir(), "service-admission-"));
    expect(() => new TenantIdentityRuntime({
      dbPath: join(root!, "runtime.db"),
      tenants: new Map([[
        "github-poller",
        { kind: "service" as const, continuity: new StaticServiceContinuity("github-poller") },
      ]]),
    })).toThrow("service tenant requires an explicit admission");
  });

  test("its own configured client and installation are admitted and Mesh-enrolled", async () => {
    root = mkdtempSync(join(tmpdir(), "service-admission-"));
    const dbPath = join(root, "runtime.db");
    const enrolls: Array<{ agentId: string; hint: unknown }> = [];
    const runtime = serviceRuntime(dbPath, undefined, {
      enroll: async (agentId, hint) => {
        enrolls.push({ agentId, hint });
        return { status: "enrolled", meshId: "github-poller-poller-1@host", leaseExpiresAt: 9, heartbeatCredential: "hb" };
      },
    });

    const joined = await runtime.join("github-poller", {
      clientId: "poller", surfaceId: "poller", message: "join", mesh: installation, caller,
    });

    expect(joined.writeScopes).toEqual([]);
    expect(joined.kernelVersion).toBe("service-static");
    expect(joined.meshEnrollment).toMatchObject({ status: "enrolled" });
    expect(enrolls).toEqual([{ agentId: "github-poller", hint: installation }]);
    expect(sessionKinds(dbPath)).toEqual(["service"]);
  });
});

describe("service tenant definition", () => {
  test("a service definition needs a client and an installation", () => {
    expect(() => createDefaultTenantDefinitions({
      animaOrigin: "http://127.0.0.1:1",
      agentIds: ["bruno"],
      serviceTenants: [{ agentId: "github-poller" } as never],
      fetcher: async () => new Response("{}"),
    })).toThrow();
  });

  test("a service name may not shadow a roster agent tenant", () => {
    expect(() => createDefaultTenantDefinitions({
      animaOrigin: "http://127.0.0.1:1",
      agentIds: ["bruno", "github-poller"],
      serviceTenants: [{ agentId: "github-poller", principalId, clientId: "poller", surfaceId: "poller", installation }],
      fetcher: async () => new Response("{}"),
    })).toThrow("service tenant may not reuse an agent tenant");
  });

  test("a configured service carries its admission", () => {
    const definitions = createDefaultTenantDefinitions({
      animaOrigin: "http://127.0.0.1:1",
      agentIds: ["bruno", "eli"],
      serviceTenants: [{ agentId: "github-poller", principalId, clientId: "poller", surfaceId: "poller", installation }],
      fetcher: async () => new Response("{}"),
    });

    expect(definitions.get("github-poller")).toMatchObject({
      kind: "service",
      serviceAdmission: { principalId, clientId: "poller", surfaceId: "poller", installation },
    });
  });
});

describe("service admission from operator configuration", () => {
  test("an absent setting admits no service", () => {
    expect(parseServiceTenants(undefined)).toEqual([]);
    expect(parseServiceTenants("  ")).toEqual([]);
  });

  test("a bare name cannot be read as an admission", () => {
    expect(() => parseServiceTenants("github-poller")).toThrow();
    expect(() => parseServiceTenants('["github-poller"]')).toThrow();
    expect(() => parseServiceTenants('[{"agentId":"github-poller"}]')).toThrow();
    // The surface is part of the admission, so omitting it is not an admission either.
    expect(() => parseServiceTenants(JSON.stringify([
      { agentId: "github-poller", principalId, clientId: "poller", installation },
    ]))).toThrow();
  });

  test("the previous comma-separated value fails with a migration step, not a bare JSON error", () => {
    // Operators upgrading from the name-only setting would otherwise see only "must be a JSON
    // array" and no hint about what replaced it.
    expect(() => parseServiceTenants("github-poller")).toThrow("comma-separated");
    expect(() => parseServiceTenants("github-poller,garden-robot")).toThrow("comma-separated");
  });

  test("the operations guide documents the service tenant configuration migration", () => {
    // Source audit only: the listener still fails startup on a malformed value, so an operator
    // upgrading an old setting needs the replacement written down where they read configuration.
    const doc = readFileSync(new URL("../../docs/identity-runtime-operations.md", import.meta.url), "utf8");
    expect(doc).toContain("Migrating service tenant configuration");
    expect(doc).toContain("used to be a comma-separated list of names");
  });

  test("an explicit admission is parsed with its client and installation", () => {
    expect(parseServiceTenants(JSON.stringify([
      { agentId: "github-poller", principalId, clientId: "poller", surfaceId: "poller", installation, platform: "linux" },
    ]))).toEqual([{
      agentId: "github-poller", principalId, clientId: "poller", surfaceId: "poller", installation, platform: "linux",
    }]);
  });
});
