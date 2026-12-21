/**
 * Per-turn context breakdown: the sections a turn's prompt was assembled from, sized with the
 * assembler's own estimator (`estimateTokens`). Recording is read-only and never changes the prompt.
 */

export interface ContextSection {
  name: string;
  /** Estimated tokens (characters / 4), not a provider count. */
  tokens: number;
}
