import type { AgentMemoryStore } from "./contract";

/** A store that can repair neurons whose write-time embedding failed. */
export interface EmbeddingBackfillStore {
  backfillEmbeddings(): Promise<string[]>;
}

export interface EmbeddingBackfillTarget {
  agentId: string;
  store: AgentMemoryStore;
}

export interface EmbeddingBackfillResult {
  /** Stores that were asked to backfill. */
  agents: number;
  /** Neurons that received an embedding in this pass. */
  filled: number;
}

function supportsBackfill(store: AgentMemoryStore): store is AgentMemoryStore & EmbeddingBackfillStore {
  return typeof (store as Partial<EmbeddingBackfillStore>).backfillEmbeddings === "function";
}

/**
 * Run the embedding backfill across every registered memory store.
 *
 * A neuron whose embedding call failed at write time (rate limit, provider
 * outage) is invisible to vector search forever unless something retries; this
 * job is that retry. Stores that cannot embed at all are skipped. One failing
 * store never stops the others, and the pass never throws — it is background
 * maintenance, not a request.
 */
export async function runEmbeddingBackfill(
  targets: EmbeddingBackfillTarget[],
  onError: (agentId: string, error: Error) => void = () => {},
): Promise<EmbeddingBackfillResult> {
  const result: EmbeddingBackfillResult = { agents: 0, filled: 0 };
  for (const { agentId, store } of targets) {
    if (!supportsBackfill(store)) continue;
    try {
      const filled = await store.backfillEmbeddings();
      result.agents++;
      result.filled += filled.length;
    } catch (error) {
      onError(agentId, error instanceof Error ? error : new Error(String(error)));
    }
  }
  return result;
}
