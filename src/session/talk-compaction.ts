import type { TurnRecord } from "../memory/session-store";
import { estimateTokens } from "../utils/tokens";
import { keptTailStart } from "./castle-compaction";

/**
 * Talk-path compaction trigger. A talk turn compacts when the context before the turn and the context predicted
 * after it both exceed T = 50% of min(W, 256,000): 128,000 for any model whose window is 256K or larger, and half
 * of its own window for a smaller one. W is the room's `session.contextWindow` when it names one. A room may
 * replace T through `session.compactThreshold`.
 *
 * This arithmetic rule is the whole trigger (rfcclub/anima#689, #1158). The optional decision-model hook that #689
 * listed as a second item was dropped: no talk call site supplied a model and there was no configuration flag, so
 * the hook was a test-only branch production never took. A model that answers "compact now?" belongs behind a real
 * flag, and it must keep the both-crossing gate and the arithmetic answer as its fallback.
 */
export const TALK_WINDOW_CAP = 256_000;
/** Assumed window when the room does not name one (256K, so T is 128,000). */
export const TALK_DEFAULT_WINDOW = TALK_WINDOW_CAP;
/** Reply estimate used when the session has no assistant turn to average yet. */
export const TALK_DEFAULT_REPLY_TOKENS = 500;
/** How many recent assistant turns the reply estimate averages. */
export const TALK_REPLY_SAMPLE = 5;

/** T = 50% of min(window, 256,000); a room's own `session.compactThreshold` replaces it. */
export function talkCompactThreshold(input: { contextWindow?: number; override?: number }): number {
  if (typeof input.override === "number" && Number.isFinite(input.override) && input.override > 0) {
    return Math.floor(input.override);
  }
  const window = typeof input.contextWindow === "number" && Number.isFinite(input.contextWindow) && input.contextWindow > 0
    ? input.contextWindow
    : TALK_DEFAULT_WINDOW;
  return Math.floor(0.5 * Math.min(window, TALK_WINDOW_CAP));
}

/** Pinned summary + live history + system content, in estimated tokens (`systemTokens` when the caller knows it). */
export function estimatePreTurnTokens(input: { summary?: string; turns: TurnRecord[]; systemTokens?: number }): number {
  return estimateTokens(input.summary ?? "")
    + input.turns.reduce((sum, turn) => sum + estimateTokens(turn.content), 0)
    + Math.max(0, input.systemTokens ?? 0);
}

/** The session's recent average reply size, or TALK_DEFAULT_REPLY_TOKENS when there is nothing to average. */
export function estimateReplyTokens(turns: TurnRecord[]): number {
  const replies = turns.filter((turn) => turn.role === "assistant").slice(-TALK_REPLY_SAMPLE);
  if (replies.length === 0) return TALK_DEFAULT_REPLY_TOKENS;
  const total = replies.reduce((sum, turn) => sum + estimateTokens(turn.content), 0);
  return Math.ceil(total / replies.length);
}

/** Pre-turn size plus the incoming message and the reply estimate for this turn. */
export function predictPostTurnTokens(input: { preTurnTokens: number; incomingMessage: string; replyTokens: number }): number {
  return input.preTurnTokens + estimateTokens(input.incomingMessage) + Math.max(0, input.replyTokens);
}

export interface TalkCompactionDecision {
  compact: boolean;
  threshold: number;
  preTurnTokens: number;
  predictedPostTurnTokens: number;
}

/**
 * Reference form for tests of the size rule only: both the pre-turn and the predicted post-turn size must exceed
 * T (`>`), and the kept tail must be non-empty. This function takes no clock and does not model idle compaction.
 * Production decides in `decideCompaction` (castle-compaction.ts), which applies this same size rule
 * (`sizeCrossed`) when fed `preTurnTokens` and `replyEstimateTokens`, and also evaluates a clock-based `idle`
 * trigger (`COMPACT_IDLE_MS`) outside `decideTalkCompaction`. Keep the size rule in both functions in step.
 */
export function decideTalkCompaction(input: {
  turns: TurnRecord[];
  summary?: string;
  incomingMessage: string;
  threshold: number;
  systemTokens?: number;
}): TalkCompactionDecision {
  const preTurnTokens = estimatePreTurnTokens(input);
  const predictedPostTurnTokens = predictPostTurnTokens({
    preTurnTokens,
    incomingMessage: input.incomingMessage,
    replyTokens: estimateReplyTokens(input.turns),
  });
  return {
    compact: preTurnTokens > input.threshold && predictedPostTurnTokens > input.threshold && keptTailStart(input.turns) > 0,
    threshold: input.threshold,
    preTurnTokens,
    predictedPostTurnTokens,
  };
}

/**
 * Everything a talk turn needs from the trigger, for one call site: T, the reply estimate for the predicted
 * post-turn size, and the prior-history budget to send when no compaction starts (T, so a prompt is always
 * bounded even if compaction is skipped or fails).
 */
export function talkCompactionPlan(input: {
  turns: TurnRecord[];
  summary?: string;
  incomingMessage: string;
  /** The model's context window, when the room names one (never the response cap, `session.maxTokens`). */
  contextWindow?: number;
  /** `session.compactThreshold` — only when config.yaml actually named it (see `compactThresholdExplicit`). */
  override?: number;
  /** The system prompt's own token estimate; #689 defines pre-turn as pinned summary + live history + system. */
  systemTokens?: number;
}): { threshold: number; preTurnTokens: number; replyEstimateTokens: number; budget: number } {
  const threshold = talkCompactThreshold({ contextWindow: input.contextWindow, override: input.override });
  return {
    threshold,
    preTurnTokens: estimatePreTurnTokens({ summary: input.summary, turns: input.turns, systemTokens: input.systemTokens }),
    replyEstimateTokens: estimateReplyTokens(input.turns),
    budget: threshold,
  };
}
