import type { AgentMemoryStore } from "../memory/contract";
import type { RemoteDirectRecallResult } from "./contract/remote-continuity.ts";
import type { KnowledgePassage } from "../shared-knowledge/knowledge-index.ts";
import { formatKnowledgePassages } from "../shared-knowledge/recall-source.ts";

/** One recall question plus the optional shared-knowledge filters. */
export interface KnowledgeRecallRequest {
  query: string;
  /** Restrict shared-knowledge results to one source kind (a top-level directory). */
  kind?: string;
  /** Keep shared-knowledge documents dated on or after this `YYYY-MM-DD` day. */
  since?: string;
}

/** Direct (free-text) recall over an identity's own canonical store, in the runtime's `{source, content}` shape. */
export function storeDirectRecall(
  store: Pick<AgentMemoryStore, "recall">,
  source: string,
  topK = 5,
): (request: KnowledgeRecallRequest) => Promise<RemoteDirectRecallResult> {
  return async ({ query }) => {
    const entries = await store.recall(query, { topK });
    return entries.map((entry) => ({ source, content: entry.content }));
  };
}

/**
 * The identity's own memory plus the colony's shared knowledge, from one
 * read-only question. A missing or broken index never costs the identity its
 * own memory: that failure degrades to the store's result alone. The filters the
 * question carried (`kind`, `since`) reach the shared-knowledge reader unchanged.
 */
export function combineDirectRecall(
  own: (request: KnowledgeRecallRequest) => Promise<RemoteDirectRecallResult>,
  passages: (request: KnowledgeRecallRequest) => KnowledgePassage[],
): (request: KnowledgeRecallRequest) => Promise<RemoteDirectRecallResult> {
  return async (request) => {
    const memory = await own(request);
    let shared: RemoteDirectRecallResult = [];
    try {
      const found = passages(request);
      if (found.length > 0) {
        shared = [{ source: "shared_knowledge", content: formatKnowledgePassages(found) }];
      }
    } catch {
      shared = [];
    }
    return [...shared, ...memory];
  };
}
