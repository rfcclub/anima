// ---------------------------------------------------------------------------
// Hindsight sync sink for the dedicated episodic store
// ---------------------------------------------------------------------------
// The Hindsight sync engine writes neurons and their co-entity synapses through
// a `SyncSink`. This adapts the dedicated backend to that interface so a routed
// agent's Hindsight memories land in its single episodic store, never in a
// per-agent memory.db.
// ---------------------------------------------------------------------------

import { DedicatedEpisodicStore, scopeToMemoryType } from "./dedicated-episodic-store";
import type { NewNeuron, SyncSink } from "./hindsight-neuron-sync";

export interface HindsightDedicatedSink extends SyncSink {
  /** Hindsight ids newly written by this sink, keyed to dedicated memory ids. */
  idByHindsightId(): Map<string, string>;
}

/** Build a SyncSink backed only by the dedicated store. */
export function createDedicatedHindsightSink(
  store: DedicatedEpisodicStore,
): HindsightDedicatedSink {
  const written = new Map<string, string>();
  return {
    existing: () => {
      const prefix = "hindsight:";
      return new Map(
        [...store.sourceIndex(prefix)].map(([source, id]) => [
          source.slice(prefix.length),
          String(id),
        ]),
      );
    },
    addNeuron: (neuron: NewNeuron) => {
      const id = store.insertRecord({
        memoryType: scopeToMemoryType(neuron.scope),
        // Keep the exact scope: memory_type alone is many-to-one, so a `private`
        // memory would come back as `behavior` without this column.
        scope: neuron.scope,
        content: neuron.content,
        source: neuron.source,
        tags: neuron.tags,
        confidence: neuron.confidence,
        createdAt: neuron.createdAt ?? new Date().toISOString(),
      });
      const hindsightId = neuron.source.startsWith("hindsight:")
        ? neuron.source.slice("hindsight:".length)
        : neuron.source;
      written.set(hindsightId, String(id));
      return String(id);
    },
    addSynapse: (sourceId, targetId, type, weight, metadata) => {
      store.insertSynapse({
        sourceId: Number(sourceId),
        targetId: Number(targetId),
        type,
        weight,
        metadata,
      });
    },
    transaction: (fn) => store.transaction(fn),
    flush: async () => {},
    idByHindsightId: () => new Map(written),
  };
}
