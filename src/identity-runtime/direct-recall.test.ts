import { expect, test } from "bun:test";
import { storeDirectRecall } from "./direct-recall";

test("maps the store's entries to {source, content} and asks for the top few", async () => {
  const asked: Array<{ query: string; options: unknown }> = [];
  const recall = storeDirectRecall({
    recall: async (query, options) => {
      asked.push({ query, options });
      return [{ id: "1", content: "decided X", scope: "decision", tags: [], confidence: 1, source: "t", createdAt: "now" }];
    },
  }, "abel_memory");

  await expect(recall({ query: "what did I decide?" })).resolves.toEqual([{ source: "abel_memory", content: "decided X" }]);
  expect(asked).toEqual([{ query: "what did I decide?", options: { topK: 5 } }]);
});

// The colony's shared knowledge is a second read source of the same one
// read-only question: an agent asking its own memory also gets ranked, cited
// passages from the local shared-knowledge index, when one exists.
import { combineDirectRecall } from "./direct-recall";

test("combines the identity's own memory with the shared-knowledge passages", async () => {
  const combined = combineDirectRecall(
    storeDirectRecall({ recall: async () => [] }, "abel_memory"),
    () => [
      { source: "notes", path: "notes/decision.md", date: "2026-02-01", author: "eli", snippet: "lantern protocol" },
    ],
  );

  expect(await combined({ query: "lantern" })).toEqual([
    { source: "shared_knowledge", content: "[notes 2026-02-01 eli] notes/decision.md\nlantern protocol" },
  ]);
});

test("a failing shared-knowledge reader never costs the identity its own memory", async () => {
  const combined = combineDirectRecall(
    storeDirectRecall({ recall: async () => [{ id: "1", content: "own", scope: "fact", tags: [], confidence: 1, source: "t", createdAt: "now" }] }, "abel_memory"),
    () => { throw new Error("index unavailable"); },
  );

  expect(await combined({ query: "q" })).toEqual([{ source: "abel_memory", content: "own" }]);
});
