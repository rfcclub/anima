/** Pluggable scorer for tool-output lines (rfcclub/anima#1090). Scores only compare inside one call. */
export interface ScoreRequest {
  /** Current intent and bounded task context. */
  intent: string;
  probe: string;
  items: string[];
  signal?: AbortSignal;
}

export interface ToolOutputScorer {
  readonly name: string;
  /** One finite [0,1] score per item, in input order. */
  score(request: ScoreRequest): Promise<number[]>;
}

const STOP = new Set(["the", "a", "an", "of", "to", "in", "is", "and", "or", "which", "what", "that", "this", "for", "on", "it"]);

function words(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9_]{2,}/g) ?? []).filter((t) => !STOP.has(t));
}

/** Rule-only baseline: word overlap with intent and probe. Deterministic; equal lines get equal scores. */
export const lexicalScorer: ToolOutputScorer = {
  name: "lexical",
  async score({ intent, probe, items, signal }) {
    if (signal?.aborted) throw new DOMException("aborted", "AbortError");
    const wanted = new Set(words(`${intent} ${probe}`));
    return items.map((item) => {
      if (wanted.size === 0) return 0;
      let hits = 0;
      for (const word of new Set(words(item))) if (wanted.has(word)) hits += 1;
      return hits === 0 ? 0 : Math.min(1, hits / Math.min(wanted.size, 4));
    });
  },
};
