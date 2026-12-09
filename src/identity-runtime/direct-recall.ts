import type { AgentMemoryStore } from "../memory/contract";
import type { RemoteDirectRecallResult } from "./contract/remote-continuity.ts";
import type { KnowledgePassage } from "../shared-knowledge/knowledge-index.ts";
import { formatKnowledgePassages } from "../shared-knowledge/recall-source.ts";

/** Direct (free-text) recall over an identity's own canonical store, in the runtime's `{source, content}` shape. */
export function storeDirectRecall(
  store: Pick<AgentMemoryStore, "recall">,
  source: string,
  topK = 5,
): (request: { query: string }) => Promise<RemoteDirectRecallResult> {
  return async ({ query }) => {
    const entries = await store.recall(query, { topK });
    return entries.map((entry) => ({ source, content: entry.content }));
  };
}

/**
 * The identity's own memory plus the colony's shared knowledge, from one
 * read-only question. A missing or broken index never costs the identity its
 * own memory: that failure degrades to the store's result alone.
 */
export function combineDirectRecall(
  own: (request: { query: string }) => Promise<RemoteDirectRecallResult>,
  passages: (query: string) => KnowledgePassage[],
): (request: { query: string }) => Promise<RemoteDirectRecallResult> {
  return async (request) => {
    const memory = await own(request);
    let shared: RemoteDirectRecallResult = [];
    try {
      const found = passages(request.query);
      if (found.length > 0) {
        shared = [{ source: "shared_knowledge", content: formatKnowledgePassages(found) }];
      }
    } catch {
      shared = [];
    }
    return [...shared, ...memory];
  };
}
