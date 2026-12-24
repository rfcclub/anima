import type { TalkCompactionDecision } from "./talk-compaction";

/** Numeric features a decision model sees. It gets numbers only: no message text and no summary. */
export interface CompactionFeatures {
  threshold: number;
  preTurnTokens: number;
  predictedPostTurnTokens: number;
}

/** Answers "compact now?" as a probability in [0, 1]. */
export type CompactionDecisionModel = (features: Readonly<CompactionFeatures>) => Promise<number>;

export const DECISION_MODEL_TIMEOUT_MS = 2_000;
/** The model says compact at or above this probability. */
export const DECISION_MODEL_COMPACT_AT = 0.5;

/**
 * Optional decision-model hook for the talk path (rfcclub/anima#689, #1158). With `enabled` false, or no model, the
 * arithmetic decision is returned unchanged. On error, timeout or an answer outside [0, 1] the arithmetic decision
 * stands. A valid answer can only decide when a kept tail exists (`hasEligible`); the hook never sees or writes the
 * summary, and it returns a boolean only.
 *
 * No gdp-wired law: this is a pure function with no state, budget, lease, queue or state machine, and nothing outside
 * tests calls it. A law is required before a caller wires it in or it gains state.
 */
export async function resolveCompactionDecision(input: {
  arithmetic: TalkCompactionDecision;
  hasEligible: boolean;
  enabled: boolean;
  model?: CompactionDecisionModel;
  timeoutMs?: number;
}): Promise<boolean> {
  const { arithmetic } = input;
  if (!input.enabled || !input.model || !input.hasEligible) return arithmetic.compact;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const features: CompactionFeatures = {
      threshold: arithmetic.threshold,
      preTurnTokens: arithmetic.preTurnTokens,
      predictedPostTurnTokens: arithmetic.predictedPostTurnTokens,
    };
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), input.timeoutMs ?? DECISION_MODEL_TIMEOUT_MS);
    });
    const p = await Promise.race([input.model(Object.freeze({ ...features })), timeout]);
    if (typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 1) return arithmetic.compact;
    return p >= DECISION_MODEL_COMPACT_AT;
  } catch {
    return arithmetic.compact;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
