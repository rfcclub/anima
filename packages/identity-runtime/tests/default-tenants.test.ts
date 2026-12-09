import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultTenantDefinitions } from "../src/default-tenants.ts";
import { runKnowledgeRefresh } from "../../../src/shared-knowledge/recall-source.ts";

let fixture: string | undefined;

afterEach(() => {
  if (fixture) rmSync(fixture, { recursive: true, force: true });
  fixture = undefined;
  delete Bun.env.ANIMA_KNOWLEDGE_INDEX;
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

test("the local bruno agent queries the local shared-knowledge index without any cross-host opt-in", async () => {
  fixture = mkdtempSync(join(tmpdir(), "default-tenants-knowledge-"));
  mkdirSync(join(fixture, "notes"), { recursive: true });
  writeFileSync(
    join(fixture, "notes/decision.md"),
    "---\nauthor: eli\ndate: 2026-02-01\n---\nThe lantern protocol decides tie breaks.\n",
  );
  const index = join(fixture, "index.db");
  runKnowledgeRefresh({ root: fixture, index });
  Bun.env.ANIMA_KNOWLEDGE_INDEX = index;
  // The cross-host opt-in is deliberately absent: local access must not need it.
  delete Bun.env.ANIMA_SHARED_KNOWLEDGE_SHARE;

  const tenants = createDefaultTenantDefinitions({
    animaOrigin: "http://anima",
    fetcher: async () => Response.json({}),
  });
  // "wiki" is the heuristic classifier's `rag` trigger, so this asks the real
  // composition dispatcher without any model call.
  const results = await tenants.get("bruno")!.recallPolicy!.recall("wiki lantern protocol") as Array<{
    source: string;
    content: string;
  }>;
  const rag = results.find((result) => result.source === "rag");
  expect(rag?.content).toContain("notes/decision.md");
});
