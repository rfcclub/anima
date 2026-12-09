import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDirectRecallPolicy,
  recall,
  type QueryClassifier,
  type RecallSource,
} from "../src/bruno-recall-policy.ts";
import {
  createKnowledgeDispatcher,
  createKnowledgeReader,
  runKnowledgeRefresh,
} from "../../../src/shared-knowledge/recall-source.ts";

class FixedClassifier implements QueryClassifier {
  constructor(private readonly sources: RecallSource[]) {}
  async classify(): Promise<RecallSource[]> { return this.sources; }
}

function fixture(): { root: string; index: string } {
  const root = mkdtempSync(join(tmpdir(), "knowledge-recall-"));
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs/decision.md"), "---\nauthor: eli\ndate: 2026-02-01\n---\nThe lantern protocol decides tie breaks.\n");
  writeFileSync(join(root, "docs/audit.log"), "lantern protocol audit log");
  return { root, index: join(root, "..", `${root.split("/").pop()}-index.db`) };
}

describe("shared knowledge through the recall path", () => {
  test("a rag query returns ranked cited passages from the local index", async () => {
    const { root, index } = fixture();
    try {
      runKnowledgeRefresh({ root, index });
      const reader = createKnowledgeReader({ index });
      const results = await recall("lantern protocol", {
        classifier: new FixedClassifier(["rag"]),
        dispatchers: { rag: createKnowledgeDispatcher(reader) },
      });
      expect(results).toHaveLength(1);
      expect(results[0]!.source).toBe("rag");
      expect(results[0]!.content).toContain("docs/decision.md");
      expect(results[0]!.content).toContain("2026-02-01");
      expect(results[0]!.content).toContain("eli");
      expect(results[0]!.content).not.toContain("audit.log");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(index, { force: true });
    }
  });

  test("without a reader the rag placeholder is unchanged", async () => {
    const results = await recall("search the wiki for X", { classifier: new FixedClassifier(["rag"]) });
    expect(results).toEqual([{ source: "rag", content: "RAG over wiki/project sources is not yet implemented." }]);
  });

  test("direct recall keeps real shared knowledge and still drops the placeholder", async () => {
    const { root, index } = fixture();
    try {
      runKnowledgeRefresh({ root, index });
      const reader = createKnowledgeReader({ index });
      const withKnowledge = createDirectRecallPolicy({
        classifier: new FixedClassifier(["rag"]),
        dispatchers: { rag: createKnowledgeDispatcher(reader), bruno_entity: async () => ({ source: "bruno_entity", content: "own memory" }) },
      });
      const results = await withKnowledge.recall("lantern protocol");
      expect(results.map((r) => r.source)).toEqual(["rag", "bruno_entity"]);
      expect(results[0]!.content).toContain("docs/decision.md");

      const withoutKnowledge = createDirectRecallPolicy({
        classifier: new FixedClassifier(["rag"]),
        dispatchers: { bruno_entity: async () => ({ source: "bruno_entity", content: "own memory" }) },
      });
      expect((await withoutKnowledge.recall("lantern protocol")).map((r) => r.source)).toEqual(["bruno_entity"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(index, { force: true });
    }
  });

  test("a configured reader that finds no passage leaves no empty rag result in direct recall", async () => {
    const { root, index } = fixture();
    try {
      runKnowledgeRefresh({ root, index });
      const reader = createKnowledgeReader({ index });
      const policy = createDirectRecallPolicy({
        classifier: new FixedClassifier(["rag"]),
        dispatchers: {
          rag: createKnowledgeDispatcher(reader),
          bruno_entity: async () => ({ source: "bruno_entity", content: "own memory" }),
        },
      });
      const results = await policy.recall("nothing-matches-this");
      expect(results.map((result) => result.source)).toEqual(["bruno_entity"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(index, { force: true });
    }
  });

  test("the reader answers one question with no matches as an empty, honest result", async () => {
    const { root, index } = fixture();
    try {
      runKnowledgeRefresh({ root, index });
      const reader = createKnowledgeReader({ index });
      expect(reader({ query: "nothing-matches-this" })).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(index, { force: true });
    }
  });
});

describe("the optional filters cross the public recall boundary", () => {
  test("an agent's source kind and since date reach the shared-knowledge reader unchanged", async () => {
    const { root, index } = fixture();
    writeFileSync(join(root, "docs/old.md"), "---\nauthor: eli\ndate: 2025-01-01\n---\nThe lantern protocol, older decision.\n");
    try {
      runKnowledgeRefresh({ root, index });
      const asked: Array<{ query: string; kind?: string; since?: string }> = [];
      const policy = createDirectRecallPolicy({
        classifier: new FixedClassifier(["rag"]),
        dispatchers: {
          rag: (request) => {
            asked.push(request);
            return createKnowledgeDispatcher(createKnowledgeReader({ index }))(request);
          },
        },
      });

      const filtered = await policy.recall("lantern protocol", { kind: "docs", since: "2026-01-01" });
      expect(asked).toEqual([{ query: "lantern protocol", kind: "docs", since: "2026-01-01" }]);
      expect(filtered.map((result) => result.source)).toEqual(["rag", "bruno_entity"]);
      expect(filtered[0]!.content).toContain("docs/decision.md");
      expect(filtered[0]!.content).not.toContain("docs/old.md");

      const plain = await policy.recall("lantern protocol");
      expect(asked[1]).toEqual({ query: "lantern protocol" });
      expect(plain[0]!.content).toContain("docs/old.md");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(index, { force: true });
    }
  });
});
