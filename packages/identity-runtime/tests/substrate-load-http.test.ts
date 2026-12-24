import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ActiveJoinIntent,
  RemoteContinuityPort,
} from "../../../src/identity-runtime/contract/remote-continuity.ts";
import { mappedSubstrateLoader } from "../../../src/identity-runtime/substrate-load.ts";
import { tenantIdentityRuntimeFetch } from "../src/tenant-http.ts";
import { TenantIdentityRuntime } from "../src/tenant-runtime.ts";
import { createDefaultTenantDefinitions } from "../src/default-tenants.ts";

let root: string | undefined;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

/** A fixture substrate: two declared files, one undeclared file, one symlink out of the root. */
function makeSubstrate(base: string, agentId: string): { root: string; mapContent: string } {
  const substrateRoot = join(base, agentId, "substrate");
  const outside = join(base, agentId, "outside.md");
  mkdirSync(join(base, agentId), { recursive: true });
  writeFileSync(outside, "outside secret\n");
  mkdirSync(join(substrateRoot, "0_SOUL"), { recursive: true });
  mkdirSync(join(substrateRoot, "state"), { recursive: true });
  writeFileSync(join(substrateRoot, "0_SOUL", "axioms.md"), "# Axioms\n");
  writeFileSync(join(substrateRoot, "state", "operational.md"), "# State\n");
  writeFileSync(join(substrateRoot, "secret.md"), "# Secret\n");
  // Declared by the map below, but resolves outside the substrate root: never listed, never served.
  symlinkSync(outside, join(substrateRoot, "0_SOUL", "escape.md"));
  // Declared by the identity_core glob, but its target is undeclared: the
  // symlink must not make the undeclared file readable.
  symlinkSync("../secret.md", join(substrateRoot, "0_SOUL", "private-link.md"));
  // A dangling symlink must not be listed, and its failure must not carry a
  // host path back to the client.
  symlinkSync("missing-target.md", join(substrateRoot, "state", "dangling.md"));
  return {
    root: substrateRoot,
    mapContent: JSON.stringify({
      version: 1,
      agent_id: agentId,
      substrate_type: "substrate",
      root: substrateRoot,
      scopes: {
        identity_core: {
          description: "Stable identity.",
          required: true,
          sources: [{ type: "paths", paths: ["0_SOUL/"], trust: "high", weight: 1, evidence_required: false }],
        },
        current_state: {
          description: "Current state.",
          required: true,
          sources: [{ type: "paths", paths: ["state/"], trust: "medium", weight: 0.8, evidence_required: false }],
        },
        relationship: {
          description: "Relationship.",
          required: false,
          sources: [{ type: "paths", paths: ["0_SOUL/escape.md"], trust: "high", weight: 1, evidence_required: false }],
        },
      },
    }),
  };
}

describe("TenantIdentityRuntime.loadSubstrate", () => {
  test("lists the session's own virtual mapping and refuses another tenant's token", async () => {
    root = mkdtempSync(join(tmpdir(), "substrate-load-runtime-"));
    const eli = makeSubstrate(root, "eli");
    const bruno = makeSubstrate(root, "bruno");
    const runtime = new TenantIdentityRuntime({
      dbPath: join(root, "runtime.db"),
      tenants: new Map([
        ["eli", {
          continuity: continuity("eli"),
          substrateLoader: mappedSubstrateLoader({ mapContent: eli.mapContent, rootOverride: eli.root }),
          substrateReadScopes: ["identity_core", "current_state"],
        }],
        ["bruno", {
          continuity: continuity("bruno"),
          substrateLoader: mappedSubstrateLoader({ mapContent: bruno.mapContent, rootOverride: bruno.root }),
          substrateReadScopes: ["identity_core", "current_state"],
        }],
      ]),
      now: () => 100,
    });
    const eliJoin = await runtime.join("eli", joinInput());
    const brunoJoin = await runtime.join("bruno", joinInput());

    const mapping = await runtime.loadSubstrate({
      agentId: "eli",
      leaseId: eliJoin.leaseId,
      clientId: "cli",
      sessionToken: eliJoin.sessionToken,
      stateHash: eliJoin.stateHash,
    });

    expect(Array.isArray(mapping)).toBe(true);
    const entries = mapping as Array<{ id: string; scope: string; trust: string; size: number }>;
    expect(entries.map((entry) => entry.id)).toEqual([
      "eli/0_SOUL/axioms.md",
      "eli/state/operational.md",
    ]);
    expect(entries[0]).toMatchObject({ scope: "identity_core", trust: "high" });
    // Never a real path, never the substrate root, never an undeclared file.
    expect(JSON.stringify(entries)).not.toContain(eli.root);
    expect(JSON.stringify(entries)).not.toContain("secret.md");

    // Bruno's session against Eli's path is refused, and so is Eli's against Bruno's.
    await expect(runtime.loadSubstrate({
      agentId: "eli",
      leaseId: brunoJoin.leaseId,
      clientId: "cli",
      sessionToken: brunoJoin.sessionToken,
      stateHash: brunoJoin.stateHash,
    })).rejects.toThrow("runtime session is unavailable");
    await expect(runtime.loadSubstrate({
      agentId: "bruno",
      leaseId: eliJoin.leaseId,
      clientId: "cli",
      sessionToken: eliJoin.sessionToken,
      stateHash: eliJoin.stateHash,
    })).rejects.toThrow("runtime session is unavailable");
    runtime.close();
  });

  test("serves one declared file and refuses traversal, escape, undeclared and stale ids", async () => {
    root = mkdtempSync(join(tmpdir(), "substrate-load-runtime-file-"));
    const eli = makeSubstrate(root, "eli");
    const runtime = new TenantIdentityRuntime({
      dbPath: join(root, "runtime.db"),
      tenants: new Map([["eli", {
        continuity: continuity("eli"),
        substrateLoader: mappedSubstrateLoader({ mapContent: eli.mapContent, rootOverride: eli.root }),
        substrateReadScopes: ["identity_core", "current_state"],
      }]]),
      now: () => 100,
    });
    const joined = await runtime.join("eli", joinInput());
    const load = (path: string, stateHash = joined.stateHash) => runtime.loadSubstrate({
      agentId: "eli",
      leaseId: joined.leaseId,
      clientId: "cli",
      sessionToken: joined.sessionToken,
      stateHash,
      path,
    });

    await expect(load("eli/0_SOUL/axioms.md")).resolves.toMatchObject({
      id: "eli/0_SOUL/axioms.md",
      content: "# Axioms\n",
    });
    await expect(load("eli/0_SOUL/../../outside.md")).rejects.toThrow(/not declared/);
    await expect(load("../outside.md")).rejects.toThrow(/not declared/);
    await expect(load("eli/0_SOUL/escape.md")).rejects.toThrow(/substrate root/);
    await expect(load("eli/secret.md")).rejects.toThrow(/not declared/);
    await expect(load("bruno/0_SOUL/axioms.md")).rejects.toThrow(/not declared/);
    // Same guard as recall/remember: the caller must hold the lease's current projection state.
    await expect(load("eli/0_SOUL/axioms.md", "stale")).rejects.toThrow("substrate-load stateHash is stale");
    runtime.close();
  });

  test("grants only the scopes the tenant explicitly opted into", async () => {
    root = mkdtempSync(join(tmpdir(), "substrate-load-runtime-scope-"));
    const eli = makeSubstrate(root, "eli");
    const runtime = new TenantIdentityRuntime({
      dbPath: join(root, "runtime.db"),
      tenants: new Map([["eli", {
        continuity: continuity("eli"),
        substrateLoader: mappedSubstrateLoader({ mapContent: eli.mapContent, rootOverride: eli.root }),
        substrateReadScopes: ["current_state"],
      }]]),
      now: () => 100,
    });
    const joined = await runtime.join("eli", joinInput());

    const mapping = await runtime.loadSubstrate({
      agentId: "eli",
      leaseId: joined.leaseId,
      clientId: "cli",
      sessionToken: joined.sessionToken,
      stateHash: joined.stateHash,
    });
    expect((mapping as Array<{ id: string }>).map((entry) => entry.id)).toEqual([
      "eli/state/operational.md",
    ]);

    // A declared file in a scope the lease did not opt into is not readable.
    await expect(runtime.loadSubstrate({
      agentId: "eli",
      leaseId: joined.leaseId,
      clientId: "cli",
      sessionToken: joined.sessionToken,
      stateHash: joined.stateHash,
      path: "eli/0_SOUL/axioms.md",
    })).rejects.toThrow("substrate read is not granted: eli/0_SOUL/axioms.md");
    runtime.close();
  });

  test("defaults to no substrate access when the tenant has a loader but no explicit grant", async () => {
    root = mkdtempSync(join(tmpdir(), "substrate-load-runtime-default-deny-"));
    const eli = makeSubstrate(root, "eli");
    const runtime = new TenantIdentityRuntime({
      dbPath: join(root, "runtime.db"),
      tenants: new Map([["eli", {
        continuity: continuity("eli"),
        substrateLoader: mappedSubstrateLoader({ mapContent: eli.mapContent, rootOverride: eli.root }),
      }]]),
      now: () => 100,
    });
    const joined = await runtime.join("eli", joinInput());

    const mapping = await runtime.loadSubstrate({
      agentId: "eli",
      leaseId: joined.leaseId,
      clientId: "cli",
      sessionToken: joined.sessionToken,
      stateHash: joined.stateHash,
    });
    expect(mapping).toEqual([]);
    runtime.close();
  });

  test("advertises the loader only when the host enabled it for this join", async () => {
    root = mkdtempSync(join(tmpdir(), "substrate-load-runtime-capability-"));
    const eli = makeSubstrate(root, "eli");
    const compileInputs: ActiveJoinIntent[] = [];
    const runtime = new TenantIdentityRuntime({
      dbPath: join(root, "runtime.db"),
      tenants: new Map([
        ["eli", {
          continuity: continuity("eli", (input) => compileInputs.push(input)),
          substrateLoader: mappedSubstrateLoader({ mapContent: eli.mapContent, rootOverride: eli.root }),
          substrateReadScopes: ["identity_core"],
        }],
        ["bruno", {
          continuity: continuity("bruno", (input) => compileInputs.push(input)),
          substrateLoader: mappedSubstrateLoader({ mapContent: eli.mapContent, rootOverride: eli.root }),
        }],
      ]),
      now: () => 100,
    });

    await runtime.join("eli", joinInput());
    await runtime.join("bruno", joinInput());

    expect(compileInputs.map((input) => input.substrateLoading)).toEqual([true, false]);
    runtime.close();
  });

  test("rewrites host paths in the projection to virtual ids", async () => {
    root = mkdtempSync(join(tmpdir(), "substrate-load-runtime-rewrite-"));
    const eli = makeSubstrate(root, "eli");
    const prompt = `Read ${eli.root}/0_SOUL/axioms.md. Also ${eli.root}/secret.md, then ${eli.root}/state/operational.md.`;
    const runtime = new TenantIdentityRuntime({
      dbPath: join(root, "runtime.db"),
      tenants: new Map([["eli", {
        continuity: continuity("eli", undefined, prompt),
        substrateLoader: mappedSubstrateLoader({ mapContent: eli.mapContent, rootOverride: eli.root }),
        substrateReadScopes: ["identity_core"],
      }]]),
      now: () => 100,
    });
    const joined = await runtime.join("eli", joinInput());
    expect(joined.projection).not.toContain(eli.root);
    expect(joined.projection).toContain("Read eli/0_SOUL/axioms.md.");
    // Declared but outside the lease's granted scopes, and undeclared: both are hidden.
    expect(joined.projection).toContain("Also [undeclared substrate path],");
    expect(joined.projection).toContain("then [undeclared substrate path].");
    runtime.close();
  });

  test("refuses a tenant that declares no substrate loader", async () => {
    root = mkdtempSync(join(tmpdir(), "substrate-load-runtime-none-"));
    const runtime = new TenantIdentityRuntime({
      dbPath: join(root, "runtime.db"),
      tenants: new Map([["eli", { continuity: continuity("eli") }]]),
      now: () => 100,
    });
    const joined = await runtime.join("eli", joinInput());

    await expect(runtime.loadSubstrate({
      agentId: "eli",
      leaseId: joined.leaseId,
      clientId: "cli",
      sessionToken: joined.sessionToken,
      stateHash: joined.stateHash,
    })).rejects.toThrow("tenant substrate loader is unavailable");
    runtime.close();
  });
});

describe("substrate-load route", () => {
  test("lists the mapping and returns one file through POST /identity-runtime/substrate-load/<agent>", async () => {
    root = mkdtempSync(join(tmpdir(), "substrate-load-http-"));
    const eli = makeSubstrate(root, "eli");
    const runtime = new TenantIdentityRuntime({
      dbPath: join(root, "runtime.db"),
      tenants: new Map([["eli", {
        continuity: continuity("eli"),
        substrateLoader: mappedSubstrateLoader({ mapContent: eli.mapContent, rootOverride: eli.root }),
        substrateReadScopes: ["identity_core", "current_state"],
      }]]),
      now: () => 100,
    });
    const joined = await runtime.join("eli", joinInput());
    const call = (body: Record<string, unknown>) => tenantIdentityRuntimeFetch(runtime)(
      new Request("http://runtime/identity-runtime/substrate-load/eli", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    const session = {
      leaseId: joined.leaseId,
      clientId: "cli",
      sessionToken: joined.sessionToken,
      stateHash: joined.stateHash,
    };

    const list = await call(session);
    expect(list.status).toBe(200);
    const mapping = await list.json() as Array<{ id: string }>;
    expect(mapping.map((entry) => entry.id)).toEqual(["eli/0_SOUL/axioms.md", "eli/state/operational.md"]);

    const one = await call({ ...session, path: "eli/0_SOUL/axioms.md" });
    expect(one.status).toBe(200);
    await expect(one.json()).resolves.toMatchObject({ id: "eli/0_SOUL/axioms.md", content: "# Axioms\n" });

    // Containment refusals are HTTP statuses, not a leaked path or an empty body.
    expect((await call({ ...session, path: "eli/0_SOUL/../../outside.md" })).status).toBe(404);
    expect((await call({ ...session, path: "eli/0_SOUL/escape.md" })).status).toBe(403);
    const symlink = await call({ ...session, path: "eli/0_SOUL/private-link.md" });
    expect(symlink.status).toBe(404);
    expect(await symlink.text()).not.toContain(eli.root);
    const dangling = await call({ ...session, path: "eli/state/dangling.md" });
    expect(dangling.status).toBe(404);
    expect(await dangling.text()).not.toContain(eli.root);
    expect((await call({ ...session, path: "eli/secret.md" })).status).toBe(404);
    expect((await call({ ...session, stateHash: "stale" })).status).toBe(409);
    // The agent is named in the path, never the body.
    expect((await call({ ...session, agentId: "bruno" })).status).toBe(400);
    runtime.close();
  });

  test("routes /substrate-load/join to the loader, not a join for an agent named substrate-load", async () => {
    root = mkdtempSync(join(tmpdir(), "substrate-load-http-join-"));
    const join_ = makeSubstrate(root, "join");
    const runtime = new TenantIdentityRuntime({
      dbPath: join(root, "runtime.db"),
      tenants: new Map([["join", {
        continuity: continuity("join"),
        substrateLoader: mappedSubstrateLoader({ mapContent: join_.mapContent, rootOverride: join_.root }),
        substrateReadScopes: ["identity_core"],
      }]]),
      now: () => 100,
    });
    const joined = await runtime.join("join", joinInput());
    const response = await tenantIdentityRuntimeFetch(runtime)(
      new Request("http://runtime/identity-runtime/substrate-load/join", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          leaseId: joined.leaseId, clientId: "cli", sessionToken: joined.sessionToken, stateHash: joined.stateHash,
        }),
      }),
    );
    expect(response.status).toBe(200);
    const mapping = await response.json() as Array<{ id: string }>;
    expect(mapping.map((entry) => entry.id)).toEqual(["join/0_SOUL/axioms.md"]);
    runtime.close();
  });
});

describe("default tenant wiring", () => {
  test("loads a declared file for a mapped agent and denies an unmapped one", async () => {
    root = mkdtempSync(join(tmpdir(), "substrate-load-default-"));
    const eli = makeSubstrate(root, "eli");
    mkdirSync(join(root, "rooms", "eli"), { recursive: true });
    writeFileSync(join(root, "rooms", "eli", "substrate.map.yaml"), eli.mapContent);
    const defs = createDefaultTenantDefinitions({
      animaOrigin: "http://127.0.0.1:1",
      agentIds: ["eli", "nomap"],
      substrateMapRoot: join(root, "rooms"),
    });
    expect(defs.get("eli")?.substrateReadScopes).toEqual(["identity_core", "current_state"]);
    expect(defs.get("eli")?.substrateLoader).toBeDefined();
    expect(defs.get("nomap")?.substrateReadScopes ?? []).toEqual([]);
    expect(defs.get("nomap")?.substrateLoader).toBeUndefined();

    const compileInputs: ActiveJoinIntent[] = [];
    const prompt = `Read ${eli.root}/0_SOUL/axioms.md.`;
    const tenants = new Map([...defs].map(([id, def]) => [
      id,
      { ...def, continuity: continuity(id, (input) => compileInputs.push(input), prompt) },
    ]));
    const runtime = new TenantIdentityRuntime({ dbPath: join(root, "runtime.db"), tenants, now: () => 100 });
    const joined = await runtime.join("eli", joinInput());
    expect(compileInputs[0]?.substrateLoading).toBe(true);
    expect(joined.projection).toContain("Read eli/0_SOUL/axioms.md.");
    expect(joined.projection).not.toContain(eli.root);

    const response = await tenantIdentityRuntimeFetch(runtime)(
      new Request("http://runtime/identity-runtime/substrate-load/eli", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          leaseId: joined.leaseId, clientId: "cli", sessionToken: joined.sessionToken,
          stateHash: joined.stateHash, path: "eli/0_SOUL/axioms.md",
        }),
      }),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ id: "eli/0_SOUL/axioms.md", content: "# Axioms\n" });

    await runtime.join("nomap", joinInput());
    expect(compileInputs[1]?.substrateLoading).toBe(false);
    runtime.close();
  });
});

function joinInput() {
  return { clientId: "cli", surfaceId: "remote-harness", message: "hello" };
}

function continuity(
  identity: string,
  onCompile?: (input: ActiveJoinIntent) => void,
  prompt: string = identity + " projection",
): RemoteContinuityPort {
  return {
    compile: async (input) => {
      onCompile?.(input);
      return {
        projection: {
          prompt,
          promptStaticHash: "static",
          kernelVersion: "kernel",
          cartridgeVersions: {},
          substrateViewVersion: "view",
          readScopes: ["episode", "observation"],
          writeScopes: ["scent"],
          proposalScopes: [],
          declaredSubstrateScopes: ["episodic_memory"],
          scopeDeclarationStatus: "implemented" as const,
        },
        grant: {
          grantId: identity + "-grant",
          identity,
          surfaceId: input.surfaceId,
          projectionId: identity + "-projection",
          stateHash: identity + "-state",
          writeScopes: ["scent"],
          readScopes: ["episode", "observation"],
          declaredSubstrateScopes: ["episodic_memory"],
          scopeDeclarationStatus: "implemented" as const,
          issuedAt: 1,
          expiresAt: 1_000_000,
        },
      };
    },
    remember: async () => ({ id: "memory", createdAt: "now" }),
    recall: async () => ({
      resolution: {
        ok: true as const,
        requestedScope: "episodic_memory",
        memoryScopes: ["episode", "observation"],
      },
      results: [],
    }),
  };
}
