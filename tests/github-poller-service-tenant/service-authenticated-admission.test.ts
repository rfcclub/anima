import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  RemoteCompileResult,
  RemoteContinuityPort,
} from "../../src/identity-runtime/contract/remote-continuity.ts";
import { StaticServiceContinuity } from "../../packages/identity-runtime/src/service-continuity.ts";
import { tenantIdentityRuntimeFetch } from "../../packages/identity-runtime/src/tenant-http.ts";
import {
  parseServicePrincipals,
  servicePrincipalTenantSecurity,
  type TenantCaller,
} from "../../packages/identity-runtime/src/tenant-security.ts";
import { TenantIdentityRuntime } from "../../packages/identity-runtime/src/tenant-runtime.ts";

let root: string | undefined;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

const installation = { harness: "poller", cwd: "/srv/anima/github-poller", machine: "poller-host" };
/** One authenticated service principal, bound to the poller's admission. */
const principalId = "poller-principal";
const principalToken = "fixture-poller-token";
const admission = { principalId, clientId: "poller", surfaceId: "poller", installation };
const tokens = new Map([[principalId, principalToken]]);

function sessionKinds(dbPath: string): string[] {
  const db = new Database(dbPath);
  try {
    return (db.query("SELECT kind FROM identity_runtime_sessions").all() as Array<{ kind: string }>)
      .map((row) => row.kind);
  } finally {
    db.close();
  }
}

/** Leases the runtime minted: a refused join must never reach lease minting. */
function leaseIds(dbPath: string): string[] {
  const db = new Database(dbPath);
  try {
    return (db.query("SELECT lease_id FROM incarnation_leases").all() as Array<{ lease_id: string }>)
      .map((row) => row.lease_id);
  } finally {
    db.close();
  }
}

function agentContinuity(prompt: string): RemoteContinuityPort {
  return {
    async compile(): Promise<RemoteCompileResult> {
      return {
        projection: {
          prompt,
          promptStaticHash: "static-hash",
          kernelVersion: "kernel",
          cartridgeVersions: {},
          substrateViewVersion: "substrate-view",
          readScopes: [],
          writeScopes: [],
          proposalScopes: [],
          declaredSubstrateScopes: [],
          scopeDeclarationStatus: "none",
        },
        grant: {
          grantId: "grant-1",
          identity: "bruno",
          surfaceId: "claude",
          projectionId: "projection-1",
          stateHash: "state-1",
          writeScopes: [],
          readScopes: [],
          issuedAt: 1_000,
          expiresAt: 1_000_000,
        },
      };
    },
    async remember() {
      throw new Error("not used");
    },
    async recall() {
      throw new Error("not used");
    },
  };
}

function serviceRuntime(dbPath: string, enrolls: string[] = []) {
  return new TenantIdentityRuntime({
    dbPath,
    tenants: new Map([
      ["github-poller", {
        kind: "service" as const,
        continuity: new StaticServiceContinuity("github-poller"),
        serviceAdmission: admission,
      }],
      ["bruno", { continuity: agentContinuity("bruno") }],
    ]),
    meshEnrollment: {
      enroll: async (agentId) => {
        enrolls.push(agentId);
        return { status: "enrolled", meshId: "github-poller-poller-1@host", leaseExpiresAt: 9, heartbeatCredential: "hb" };
      },
      proof: () => "proof",
    },
    now: () => 1_000,
    idGenerator: (() => { let n = 0; return () => `id-${++n}`; })(),
  });
}

/**
 * The production listener's own request handler. It is exercised as Request -> Response because
 * binding a socket is unavailable in this environment; `tenantIdentityRuntimeFetch` is exactly what
 * `startTenantIdentityRuntimeHttp` serves, so the admission path under test is the deployed one.
 */
function handler(
  runtime: TenantIdentityRuntime,
  configured: ReadonlyMap<string, string> = tokens,
) {
  return tenantIdentityRuntimeFetch(runtime, servicePrincipalTenantSecurity(configured));
}

function serviceJoinBody(mesh: unknown = installation) {
  return { clientId: "poller", surfaceId: "poller", message: "join", mesh };
}

function joinRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://127.0.0.1/identity-runtime/github-poller/join", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function agentJoinRequest(agentId: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://127.0.0.1/identity-runtime/" + agentId + "/join", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function bearer(): Record<string, string> {
  return { authorization: "Bearer " + principalToken };
}

describe("authenticated service admission over HTTP", () => {
  test("an unauthenticated caller gets no lease, session or enrollment", async () => {
    root = mkdtempSync(join(tmpdir(), "service-auth-"));
    const dbPath = join(root, "runtime.db");
    const enrolls: string[] = [];
    const runtime = serviceRuntime(dbPath, enrolls);
    const fetch = handler(runtime);

    const denied = await fetch(joinRequest(serviceJoinBody()));
    const forged = await fetch(joinRequest(
      serviceJoinBody(),
      { authorization: "Bearer not-a-configured-service-token" },
    ));

    expect(denied.status).toBe(401);
    expect(forged.status).toBe(401);
    expect(enrolls).toEqual([]);
    expect(leaseIds(dbPath)).toEqual([]);
    expect(sessionKinds(dbPath)).toEqual([]);
    runtime.close();
  });

  test("the default private-network listener admits no service join", async () => {
    root = mkdtempSync(join(tmpdir(), "service-auth-"));
    const dbPath = join(root, "runtime.db");
    const enrolls: string[] = [];
    const runtime = serviceRuntime(dbPath, enrolls);
    // The deployment default: network placement only, so no caller is authenticated.
    const fetchDefault = tenantIdentityRuntimeFetch(runtime);

    const response = await fetchDefault(joinRequest(serviceJoinBody(), bearer()));

    expect(response.status).toBe(401);
    expect(enrolls).toEqual([]);
    expect(leaseIds(dbPath)).toEqual([]);
    expect(sessionKinds(dbPath)).toEqual([]);
    runtime.close();
  });

  test("another service principal cannot enroll as the poller", async () => {
    root = mkdtempSync(join(tmpdir(), "service-auth-"));
    const dbPath = join(root, "runtime.db");
    const enrolls: string[] = [];
    const runtime = serviceRuntime(dbPath, enrolls);
    // A second, fully authenticated service; its principal simply is not the poller's.
    const fetch = handler(runtime, new Map([...tokens, ["garden-principal", "garden-token"]]));

    const response = await fetch(joinRequest(serviceJoinBody(), { authorization: "Bearer garden-token" }));

    expect(response.status).toBe(401);
    expect(enrolls).toEqual([]);
    expect(leaseIds(dbPath)).toEqual([]);
    expect(sessionKinds(dbPath)).toEqual([]);
    runtime.close();
  });

  test("the authenticated service is still bound to its client and installation", async () => {
    root = mkdtempSync(join(tmpdir(), "service-auth-"));
    const dbPath = join(root, "runtime.db");
    const enrolls: string[] = [];
    const runtime = serviceRuntime(dbPath, enrolls);
    const fetch = handler(runtime);

    const wrongClient = await fetch(joinRequest({ ...serviceJoinBody(), clientId: "claude-cli" }, bearer()));
    const wrongInstallation = await fetch(joinRequest(
      serviceJoinBody({ ...installation, cwd: "/srv/anima/other" }),
      bearer(),
    ));
    const noInstallation = await fetch(joinRequest(
      { clientId: "poller", surfaceId: "poller", message: "join" },
      bearer(),
    ));
    // The surface decides the Mesh instance id, so an unbound one would be a second installation
    // under the same service credential.
    const wrongSurface = await fetch(joinRequest({ ...serviceJoinBody(), surfaceId: "poller-2" }, bearer()));

    expect(wrongClient.status).toBe(400);
    expect(wrongInstallation.status).toBe(400);
    expect(noInstallation.status).toBe(400);
    expect(wrongSurface.status).toBe(400);
    expect(enrolls).toEqual([]);
    expect(leaseIds(dbPath)).toEqual([]);
    expect(sessionKinds(dbPath)).toEqual([]);
    runtime.close();
  });

  test("the authenticated service with its configured tuple joins and enrolls as itself", async () => {
    root = mkdtempSync(join(tmpdir(), "service-auth-"));
    const dbPath = join(root, "runtime.db");
    const enrolls: string[] = [];
    const runtime = serviceRuntime(dbPath, enrolls);
    const fetch = handler(runtime);

    const response = await fetch(joinRequest(serviceJoinBody(), bearer()));
    const joined = await response.json() as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(joined.meshEnrollment).toMatchObject({ status: "enrolled" });
    expect(enrolls).toEqual(["github-poller"]);
    expect(leaseIds(dbPath)).toHaveLength(1);
    expect(sessionKinds(dbPath)).toEqual(["service"]);
    runtime.close();
  });

  test("a service principal cannot borrow an agent tenant", async () => {
    root = mkdtempSync(join(tmpdir(), "service-auth-"));
    const dbPath = join(root, "runtime.db");
    const runtime = serviceRuntime(dbPath);
    const fetch = handler(runtime);

    const response = await fetch(agentJoinRequest(
      "bruno",
      { clientId: "poller", surfaceId: "poller", message: "join" },
      bearer(),
    ));

    expect(response.status).toBe(403);
    expect(leaseIds(dbPath)).toEqual([]);
    expect(sessionKinds(dbPath)).toEqual([]);
    runtime.close();
  });

  test("an agent still joins through a listener with service principals configured", async () => {
    root = mkdtempSync(join(tmpdir(), "service-auth-"));
    const dbPath = join(root, "runtime.db");
    const runtime = serviceRuntime(dbPath);
    const fetch = handler(runtime);

    const response = await fetch(agentJoinRequest(
      "bruno",
      { clientId: "bruno-cli", surfaceId: "claude", message: "join" },
    ));

    expect(response.status).toBe(200);
    expect(sessionKinds(dbPath)).toEqual(["agent"]);
    runtime.close();
  });
});

describe("service admission needs an authenticated principal", () => {
  test("a direct join with no caller is refused before any lease exists", async () => {
    root = mkdtempSync(join(tmpdir(), "service-auth-"));
    const dbPath = join(root, "runtime.db");
    const runtime = serviceRuntime(dbPath);

    await expect(runtime.join("github-poller", {
      clientId: "poller", surfaceId: "poller", message: "join", mesh: installation,
    })).rejects.toThrow("service admission is not authenticated");
    expect(leaseIds(dbPath)).toEqual([]);
    expect(sessionKinds(dbPath)).toEqual([]);
    runtime.close();
  });

  test("an unauthenticated caller is refused even when it names the right tuple", async () => {
    root = mkdtempSync(join(tmpdir(), "service-auth-"));
    const dbPath = join(root, "runtime.db");
    const runtime = serviceRuntime(dbPath);

    await expect(runtime.join("github-poller", {
      clientId: "poller",
      surfaceId: "poller",
      message: "join",
      mesh: installation,
      caller: { authenticated: false } satisfies TenantCaller,
    })).rejects.toThrow("service admission is not authenticated");
    expect(leaseIds(dbPath)).toEqual([]);
    expect(sessionKinds(dbPath)).toEqual([]);
    runtime.close();
  });

  test("a service without a configured token refuses to start the boundary", () => {
    expect(() => servicePrincipalTenantSecurity(new Map(), { requiredPrincipals: [{ principalId }] }))
      .toThrow("service principal is not configured");
  });

  test("precomputes configured principal digests once at construction without re-reading tokens per request (#1119)", async () => {
    const configured = new Map<string, string>();
    for (let i = 0; i < 200; i++) configured.set(`principal-${i}`, `token-${i}`);

    let iterations = 0;
    const trackedMap = new Proxy(configured, {
      get(target, prop, receiver) {
        if (prop === Symbol.iterator) {
          iterations++;
          return () => target[Symbol.iterator]();
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const security = servicePrincipalTenantSecurity(trackedMap);
    expect(iterations).toBe(1);

    // Caller-side Map mutation after boundary construction cannot add, drop, or alter configured tokens.
    configured.set("injected-later", "later-token");
    configured.delete("principal-0");

    for (let i = 0; i < 50; i++) {
      const denied = await security.caller!(new Request("http://127.0.0.1/join", {
        headers: { authorization: `Bearer wrong-guess-${i}` },
      }));
      expect(denied).toEqual({ authenticated: false });
    }
    expect(await security.caller!(new Request("http://127.0.0.1/join", {
      headers: { authorization: "Bearer later-token" },
    }))).toEqual({ authenticated: false });
    expect(await security.caller!(new Request("http://127.0.0.1/join", {
      headers: { authorization: "Bearer token-0" },
    }))).toEqual({ authenticated: true, kind: "service", principalId: "principal-0" });
    expect(await security.caller!(new Request("http://127.0.0.1/join", {
      headers: { authorization: "Bearer token-199" },
    }))).toEqual({ authenticated: true, kind: "service", principalId: "principal-199" });
    expect(iterations).toBe(1);
  });

  test("rejects duplicate tokens across configured service principals at parse and boundary construction (#1117)", () => {
    expect(() =>
      parseServicePrincipals(JSON.stringify([
        { principalId: "poller", token: "shared-secret" },
        { principalId: "second", token: "shared-secret" },
      ])),
    ).toThrow("IDENTITY_RUNTIME_SERVICE_PRINCIPALS repeats a token");

    const valid = parseServicePrincipals(JSON.stringify([
      { principalId: "poller", token: "poller-secret" },
      { principalId: "second", token: "second-secret" },
    ]));
    expect(valid.size).toBe(2);

    expect(() =>
      servicePrincipalTenantSecurity(new Map([
        ["poller", "shared-secret"],
        ["second", "shared-secret"],
      ])),
    ).toThrow("service principal token must be unique per principal");
  });
});
