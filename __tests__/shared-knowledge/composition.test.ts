import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSharedKnowledge,
  sharedKnowledgeCatalogForRemoteRecipient,
  sharedKnowledgeReaderForRemoteRecipient,
} from "../../src/shared-knowledge/composition";
import { buildSystemPrompt } from "../../src/agents/prompter";
import type { LoadedAgent } from "../../src/agents/loader";
import type { RoomConfig } from "../../src/config/types";
import { NullMemoryAdapter } from "../../src/memory/null-adapter";
import {
  createDirectRecallPolicy,
  type QueryClassifier,
  type RecallSource,
} from "../../packages/identity-runtime/src/bruno-recall-policy";
import {
  isLoopbackBaseUrl,
  sharedKnowledgeMayReachProvider,
  sharedKnowledgeMayReachRemoteRecipient,
} from "../../src/shared-knowledge/boundary";

let root: string | undefined;

/** The smallest loaded agent the prompter accepts; the prompt is what carries the catalog. */
function promptAgent(): LoadedAgent {
  return {
    name: "bruno",
    label: "Bruno",
    roomDir: "/fixture/bruno",
    config: {
      identity: { name: "bruno", label: "Bruno" },
      provider: { type: "test", model: "test" },
      policy: { allowedRoots: [] },
      session: { defaultMode: "auto", autoModeOptIn: false, compactThreshold: 2_000 },
      boot: { gene: "AGENTS.md", sessionContext: [] },
    } as RoomConfig,
    geneContent: "Keep changes small.",
    soulContent: "## Soul\n\nBruno.",
    sessionContextFiles: [],
    additionalContent: [],
    memoryAdapter: new NullMemoryAdapter(),
  };
}

function sharedTree(): { root: string; index: string } {
  root = mkdtempSync(join(tmpdir(), "shared-knowledge-composition-"));
  mkdirSync(join(root, "notes"), { recursive: true });
  writeFileSync(
    join(root, "notes/decision.md"),
    "---\nauthor: eli\ndate: 2026-02-01\n---\nThe lantern protocol decides tie breaks.\n",
  );
  writeFileSync(join(root, "notes/audit.log"), "lantern protocol audit log");
  return { root, index: join(root, "..", `${root.split("/").pop()}-index.db`) };
}

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe("fresh install bootstrap", () => {
  test("the first refresh creates a missing index parent instead of failing", () => {
    const shared = sharedTree();
    // A fresh home: the index parent does not exist yet.
    const index = join(shared.root, "..", `${shared.root.split("/").pop()}-home`, "shared-knowledge", "index.db");
    expect(existsSync(join(index, ".."))).toBe(false);
    const knowledge = createSharedKnowledge({ root: shared.root, index });
    knowledge.refresh();

    expect(existsSync(index)).toBe(true);
    expect(knowledge.reader({ query: "lantern protocol" }).map((passage) => passage.path)).toEqual(["notes/decision.md"]);
    expect(knowledge.catalog({ localOnly: true })).toContain("notes");
    rmSync(join(shared.root, "..", `${shared.root.split("/").pop()}-home`), { recursive: true, force: true });
    rmSync(shared.index, { force: true });
  });
});

describe("the request-time reader is read-only", () => {
  test("a recall question neither writes the index nor walks the shared directory", () => {
    const shared = sharedTree();
    const knowledge = createSharedKnowledge({ root: shared.root, index: shared.index });
    knowledge.refresh();

    const bytes = () => createHash("sha256").update(readFileSync(shared.index)).digest("hex");
    const indexName = shared.index.split("/").pop()!;
    const sidecars = () => readdirSync(join(shared.index, ".."))
      .filter((entry) => entry.startsWith(indexName) && entry !== indexName);
    // The shared directory disappears: only a reader that never traverses it can still answer.
    rmSync(shared.root, { recursive: true, force: true });
    const before = bytes();
    const answered = knowledge.dispatcher({ query: "lantern protocol", kind: "notes", since: "2026-01-01" });

    expect(answered.content).toContain("notes/decision.md");
    expect(answered.content).toContain("2026-02-01");
    expect(answered.content).toContain("eli");
    expect(bytes()).toBe(before);
    expect(sidecars()).toEqual([]);
    rmSync(shared.index, { force: true });
  });

  test("a refresh never creates the index when the shared directory is absent", () => {
    const shared = sharedTree();
    rmSync(shared.root, { recursive: true, force: true });
    createSharedKnowledge({ root: shared.root, index: shared.index }).refresh();
    expect(existsSync(shared.index)).toBe(false);
  });
});

describe("local-only content contract", () => {
  test("a provider that does not declare itself local receives no catalog and no passages", () => {
    const shared = sharedTree();
    const knowledge = createSharedKnowledge({ root: shared.root, index: shared.index });
    knowledge.refresh();
    // The gated catalog and the gated reader are what a remote recipient boundary uses.
    expect(knowledge.catalog(undefined)).toBe("");
    expect(knowledge.catalog({ localOnly: false })).toBe("");
    // Even the ungated reader is only reachable behind the same gate in production.
    expect(sharedKnowledgeReaderForRemoteRecipient({})).toEqual(expect.any(Function));
    expect(sharedKnowledgeReaderForRemoteRecipient({})({ query: "lantern protocol" })).toEqual([]);
    expect(sharedKnowledgeCatalogForRemoteRecipient({})).toBe("");
    rmSync(shared.index, { force: true });
  });

  test("a local provider receives the catalog", () => {
    const shared = sharedTree();
    const knowledge = createSharedKnowledge({ root: shared.root, index: shared.index });
    knowledge.refresh();
    expect(knowledge.catalog({ localOnly: true })).toContain("## Shared Knowledge");
    expect(knowledge.catalog({ localOnly: true })).toContain("notes");
    rmSync(shared.index, { force: true });
  });

  test("the owner's explicit opt-in is the only way across hosts", () => {
    expect(sharedKnowledgeMayReachRemoteRecipient({})).toBe(false);
    expect(sharedKnowledgeMayReachRemoteRecipient({ ANIMA_SHARED_KNOWLEDGE_SHARE: "1" })).toBe(true);
    expect(sharedKnowledgeMayReachProvider({ localOnly: true }, {})).toBe(true);
    expect(sharedKnowledgeMayReachProvider(undefined, {})).toBe(false);
    expect(sharedKnowledgeMayReachProvider({ localOnly: false }, {})).toBe(false);
    expect(sharedKnowledgeMayReachProvider({ localOnly: false }, { ANIMA_SHARED_KNOWLEDGE_SHARE: "1" })).toBe(true);
  });

  test("loopback endpoints are local; anything else fails closed", () => {
    expect(isLoopbackBaseUrl("http://127.0.0.1:11434/v1")).toBe(true);
    expect(isLoopbackBaseUrl("http://localhost:1234/v1")).toBe(true);
    expect(isLoopbackBaseUrl("http://[::1]:1234/v1")).toBe(true);
    expect(isLoopbackBaseUrl("https://api.openai.com/v1")).toBe(false);
    expect(isLoopbackBaseUrl(undefined)).toBe(false);
  });
});

describe("the prompt boundary of a remote recipient", () => {
  test("a fake remote recipient's prompt carries neither catalog nor source metadata by default", () => {
    const shared = sharedTree();
    const knowledge = createSharedKnowledge({ root: shared.root, index: shared.index });
    knowledge.refresh();

    // What a remote joining runtime would receive by default: the gated reader
    // and the gated catalog, both of which fail closed.
    const remoteCatalog = sharedKnowledgeCatalogForRemoteRecipient({});
    const remotePassages = sharedKnowledgeReaderForRemoteRecipient({})({ query: "lantern protocol" });
    expect(remotePassages).toEqual([]);

    const prompt = buildSystemPrompt(promptAgent(), { sharedKnowledgeCatalog: remoteCatalog });
    expect(prompt.full).not.toContain("Shared Knowledge");
    expect(prompt.full).not.toContain("notes");
    expect(prompt.full).not.toContain("lantern");
    rmSync(shared.index, { force: true });
  });
});

class RagOnly implements QueryClassifier {
  async classify(): Promise<RecallSource[]> { return ["rag"]; }
}

describe("the real recall path over the read-only reader", () => {
  test("a recall question through the dispatcher writes nothing and never walks the shared directory", async () => {
    const shared = sharedTree();
    const knowledge = createSharedKnowledge({ root: shared.root, index: shared.index });
    knowledge.refresh();
    const policy = createDirectRecallPolicy({
      classifier: new RagOnly(),
      dispatchers: { rag: knowledge.dispatcher },
    });
    rmSync(shared.root, { recursive: true, force: true });

    const before = createHash("sha256").update(readFileSync(shared.index)).digest("hex");
    const results = await policy.recall("lantern protocol", { kind: "notes", since: "2026-01-01" });
    const after = createHash("sha256").update(readFileSync(shared.index)).digest("hex");

    const rag = results.find((result) => result.source === "rag");
    expect(rag?.content).toContain("notes/decision.md");
    expect(rag?.content).toContain("[notes 2026-02-01 eli]");
    expect(after).toBe(before);
    rmSync(shared.index, { force: true });
  });
});
