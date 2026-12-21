/**
 * Per-turn context breakdown: the sections a turn's prompt was assembled from, sized with the
 * assembler's own estimator (`estimateTokens`). Recording is read-only and never changes the prompt.
 */

export interface ContextSection {
  name: string;
  /** Estimated tokens (characters / 4), not a provider count. */
  tokens: number;
}

/**
 * Maximum context window per model, matched by model id prefix (longest prefix wins).
 * A model with no entry has an unknown limit and the panel shows no percentage for it.
 * Add an entry here when a model is switched in; `session.compactThreshold` is a compaction
 * budget, not a window, and is never a source.
 */
const CONTEXT_WINDOWS: ReadonlyArray<readonly [prefix: string, tokens: number]> = [
  ["claude-", 200_000],
  ["gpt-4o", 128_000],
];

export function contextWindowFor(model: string | null | undefined): number | null {
  if (!model) return null;
  let best: readonly [string, number] | null = null;
  for (const entry of CONTEXT_WINDOWS) {
    if (model.startsWith(entry[0]) && (!best || entry[0].length > best[0].length)) best = entry;
  }
  return best ? best[1] : null;
}
