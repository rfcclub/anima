/**
 * Shadow mode (rfcclub/anima#1090): shape a tool result and report what would have been saved, but hand back the
 * original text unchanged. The report carries counts only, never tool output.
 */
import { shapeToolOutput, type FallbackReason } from "./shape";
import type { ToolOutputScorer } from "./scorer";

export interface ShadowReport {
  toolName: string;
  scorer: string;
  fallback?: FallbackReason;
  detail?: string;
  totalLines: number;
  keptLines: number;
  protectedLines: number;
  originalChars: number;
  shapedChars: number;
  latencyMs: number;
}

export interface ShadowConfig {
  scorer: ToolOutputScorer;
  /** Current intent, bounded by the caller. */
  intent: () => string;
  probe?: string;
  budgetChars?: number;
  onReport: (report: ShadowReport) => void;
}

const DEFAULT_PROBE = "Which lines explain the failure or answer the current task?";
const DEFAULT_BUDGET = 8000;
const MAX_INTENT_CHARS = 1000;

/** Never throws and never alters the text the model sees. */
export async function observeToolOutput(config: ShadowConfig, toolName: string, text: string, signal?: AbortSignal): Promise<void> {
  const started = performance.now();
  try {
    const result = await shapeToolOutput({
      text,
      intent: config.intent().slice(0, MAX_INTENT_CHARS),
      probe: config.probe ?? DEFAULT_PROBE,
      budgetChars: config.budgetChars ?? DEFAULT_BUDGET,
      scorer: config.scorer,
      signal,
    });
    config.onReport({
      toolName,
      scorer: result.scorer,
      ...(result.fallback ? { fallback: result.fallback } : {}),
      ...(result.detail ? { detail: result.detail } : {}),
      totalLines: result.totalLines,
      keptLines: result.keptLines,
      protectedLines: result.protectedLines,
      originalChars: result.originalChars,
      shapedChars: result.shapedChars,
      latencyMs: Math.round(performance.now() - started),
    });
  } catch (error) {
    // Shadow telemetry is advisory and must not change the run, but a failed shaping must not look valid.
    const aborted = signal?.aborted === true;
    try {
      config.onReport({
        toolName,
        scorer: config.scorer.name,
        fallback: aborted ? "aborted" : "scorer_error",
        detail: error instanceof Error ? error.name : "unknown",
        totalLines: 0,
        keptLines: 0,
        protectedLines: 0,
        originalChars: text.length,
        shapedChars: text.length,
        latencyMs: Math.round(performance.now() - started),
      });
    } catch {
      // The report sink failed too; nothing more to do.
    }
  }
}
