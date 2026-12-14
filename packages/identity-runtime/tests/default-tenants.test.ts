import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultTenantDefinitions } from "../src/default-tenants.ts";
import { TenantIdentityRuntime } from "../src/tenant-runtime.ts";
import type { RemoteContinuityPort } from "../../../src/identity-runtime/contract/remote-continuity.ts";
import { runKnowledgeRefresh } from "../../../src/shared-knowledge/recall-source.ts";

let fixture: string | undefined;

afterEach(() => {
  if (fixture) rmSync(fixture, { recursive: true, force: true });
  fixture = undefined;
  delete Bun.env.ANIMA_KNOWLEDGE_INDEX;
  delete Bun.env.ANIMA_SHARED_KNOWLEDGE_SHARE;
});

test("builds Eli, Bruno and abel tenants with their own ANIMA continuity paths", async () => {
  const urls: string[] = [];
  const tenants = createDefaultTenantDefinitions({
    animaOrigin: "http://anima",
    fetcher: async (input) => {
      urls.push(input);
      return Response.json({});
    },
  });

  await tenants.get("eli")?.continuity.compile({
    identity: "eli",
    surfaceId: "codex",
    message: "hello",
  });
  await tenants.get("bruno")?.continuity.compile({
    identity: "bruno",
    surfaceId: "claude",
    message: "hello",
  });

  await tenants.get("abel")?.continuity.compile({
    identity: "abel",
    surfaceId: "claude",
    message: "hello",
  });

  expect([...tenants.keys()]).toEqual(["eli", "bruno", "abel"]);
  expect(urls).toEqual([
    "http://anima/internal/continuity/eli/compile",
    "http://anima/internal/continuity/bruno/compile",
    "http://anima/internal/continuity/abel/compile",
  ]);
  expect(tenants.get("bruno")?.recallPolicy).toBeDefined();
  expect(tenants.get("eli")?.recallPolicy).toBeUndefined();
  expect(tenants.get("abel")?.recallPolicy).toBeUndefined();
});

test("registers every roster agent it is given as its own tenant, after eli and bruno", async () => {
  const urls: string[] = [];
  const tenants = createDefaultTenantDefinitions({
    animaOrigin: "http://anima",
    agentIds: ["finn", "lena"],
    agentPlatform: "macos",
    fetcher: async (input) => { urls.push(input); return Response.json({}); },
  });

  expect([...tenants.keys()]).toEqual(["eli", "bruno", "finn", "lena"]);
  await tenants.get("lena")?.continuity.compile({ identity: "lena", surfaceId: "claude", message: "hello" });
  expect(urls).toEqual(["http://anima/internal/continuity/lena/compile"]);
  expect(tenants.get("lena")?.platform).toBe("macos");
  expect(tenants.get("lena")?.recallPolicy).toBeUndefined();
});

function knowledgeFixture(): void {
  fixture = mkdtempSync(join(tmpdir(), "default-tenants-knowledge-"));
  mkdirSync(join(fixture, "notes"), { recursive: true });
  writeFileSync(
    join(fixture, "notes/decision.md"),
    "---\nauthor: eli\ndate: 2026-02-01\n---\nThe lantern protocol decides tie breaks.\n",
  );
  const index = join(fixture, "index.db");
  runKnowledgeRefresh({ root: fixture, index });
  Bun.env.ANIMA_KNOWLEDGE_INDEX = index;
}

/** Bruno's tenant recall policy, reached the way the HTTP listener reaches it. */
async function tenantRecall(): Promise<Array<{ source: string; content: string }>> {
  const tenants = createDefaultTenantDefinitions({
    animaOrigin: "http://anima",
    fetcher: async () => Response.json({}),
  });
  // "wiki" is the heuristic classifier's `rag` trigger, so this asks the real
  // composition dispatcher without any model call.
  return await tenants.get("bruno")!.recallPolicy!.recall("wiki lantern protocol") as Array<{
    source: string;
    content: string;
  }>;
}

test("a tenant bruno gets no shared passages while the cross-host opt-in is unset", async () => {
  knowledgeFixture();
  // The tenant is served over the identity runtime's HTTP listener, which binds
  // every interface: a joined client must not receive indexed passages unless
  // the owner explicitly shares them.
  delete Bun.env.ANIMA_SHARED_KNOWLEDGE_SHARE;

  const results = await tenantRecall();
  expect(results.some((result) => result.source === "rag")).toBe(false);
  expect(JSON.stringify(results)).not.toContain("notes/decision.md");
});

test("a tenant bruno gets no shared passages when the opt-in is explicitly disabled", async () => {
  knowledgeFixture();
  Bun.env.ANIMA_SHARED_KNOWLEDGE_SHARE = "0";

  const results = await tenantRecall();
  expect(results.some((result) => result.source === "rag")).toBe(false);
  expect(JSON.stringify(results)).not.toContain("notes/decision.md");
});

test("the owner's explicit opt-in delivers shared passages to a tenant bruno", async () => {
  knowledgeFixture();
  Bun.env.ANIMA_SHARED_KNOWLEDGE_SHARE = "1";

  const results = await tenantRecall();
  const rag = results.find((result) => result.source === "rag");
  expect(rag?.content).toContain("notes/decision.md");
});

/**
 * The tenant path exactly as a joined client reaches it: join through the
 * tenant runtime, then one authorized direct recall. The socket is not opened
 * here, but the policy, lease, stateHash and authorization are the same ones
 * the HTTP listener drives.
 */
async function joinedClientRecall(): Promise<string> {
  const definitions = createDefaultTenantDefinitions({
    animaOrigin: "http://anima",
    fetcher: async () => Response.json({}),
  });
  const runtime = new TenantIdentityRuntime({
    dbPath: join(fixture!, "runtime.db"),
    tenants: new Map([
      ["bruno", { ...definitions.get("bruno")!, continuity: fakeContinuity("bruno") }],
    ]),
    now: () => 100,
  });
  try {
    const joined = await runtime.join("bruno", {
      clientId: "cli",
      surfaceId: "surface",
      message: "hello",
    });
    const results = await runtime.directRecall({
      leaseId: joined.leaseId,
      clientId: "cli",
      sessionToken: joined.sessionToken,
      stateHash: joined.stateHash,
      query: "wiki lantern protocol",
    });
    return JSON.stringify(results);
  } finally {
    runtime.close();
  }
}

function fakeContinuity(identity: string): RemoteContinuityPort {
  return {
    compile: async (input) => ({
      projection: {
        prompt: identity + " projection",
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
    }),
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

test("a joined client of bruno's tenant receives no shared passages while sharing is unset", async () => {
  knowledgeFixture();
  delete Bun.env.ANIMA_SHARED_KNOWLEDGE_SHARE;

  const recalled = await joinedClientRecall();
  expect(recalled).not.toContain("notes/decision.md");
  expect(recalled).not.toContain("lantern");
});

test("a joined client of bruno's tenant receives no shared passages when sharing is disabled", async () => {
  knowledgeFixture();
  Bun.env.ANIMA_SHARED_KNOWLEDGE_SHARE = "0";

  const recalled = await joinedClientRecall();
  expect(recalled).not.toContain("notes/decision.md");
  expect(recalled).not.toContain("lantern");
});

test("the owner's explicit opt-in delivers shared passages to a joined client", async () => {
  knowledgeFixture();
  Bun.env.ANIMA_SHARED_KNOWLEDGE_SHARE = "1";

  const recalled = await joinedClientRecall();
  expect(recalled).toContain("notes/decision.md");
});
