/**
 * Shapes an oversized tool result to a character budget (rfcclub/anima#1090).
 * Tool text is data: it is only split into lines and scored, never interpreted as instructions.
 * Lines that carry failure evidence, exit status, source locations or enclosing declarations are always kept.
 */
import type { ToolOutputScorer } from "./scorer";

export const MAX_SHAPE_LINES = 20_000;
export const MAX_SHAPE_CHARS = 2 * 1024 * 1024;

const FAILURE = /\b(error|errors|fail|failed|failure|failing|fatal|panic|exception|traceback|assert(?:ion)?(?:error)?|denied|timed out|timeout|segfault|cannot|unable)\b/i;
const EXIT_STATUS = /\[(?:exit code [^\]]*|timed out[^\]]*|aborted:[^\]]*)\]|\bexit(?:ed)?(?: with)?(?: code| status)?[ :=]+-?\d+/i;
const SOURCE_LOCATION = /^\s*(?:[\w./\\-]+\.\w+[:(]\d+|\d+[:|-]\s)/;
const DECLARATION = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\b|class\b|interface\b|type\s+\w+\s*=|def\b|fn\b|func\b|impl\b|struct\b|enum\b|(?:public|private|protected)\b[^=;]*\()/;

export type FallbackReason = "oversized" | "scorer_error" | "invalid_scores" | "timeout" | "aborted" | "within_budget";

export interface ShapeResult {
  /** The shaped text, or the original text when `fallback` is set. */
  text: string;
  fallback?: FallbackReason;
  /** Visible detail for a fallback caused by a failure. Never contains tool output. */
  detail?: string;
  totalLines: number;
  keptLines: number;
  protectedLines: number;
  originalChars: number;
  shapedChars: number;
  scorer: string;
}

export interface ShapeOptions {
  text: string;
  intent: string;
  probe: string;
  /** Character budget for the ranked part; protected lines may exceed it and are reported. */
  budgetChars: number;
  scorer: ToolOutputScorer;
  signal?: AbortSignal;
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/** Indexes that must survive shaping. */
export function protectedIndexes(lines: string[]): Set<number> {
  const keep = new Set<number>();
  lines.forEach((line, index) => {
    if (FAILURE.test(line) || EXIT_STATUS.test(line) || SOURCE_LOCATION.test(line)) keep.add(index);
  });
  return keep;
}

function enclosingDeclaration(lines: string[], index: number): number | undefined {
  const indent = indentOf(lines[index]!);
  if (indent === 0) return undefined;
  for (let i = index - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    if (indentOf(line) < indent && DECLARATION.test(line)) return i;
  }
  return undefined;
}

function fallback(text: string, lines: number, scorer: string, reason: FallbackReason, detail?: string): ShapeResult {
  return {
    text,
    fallback: reason,
    ...(detail ? { detail } : {}),
    totalLines: lines,
    keptLines: lines,
    protectedLines: 0,
    originalChars: text.length,
    shapedChars: text.length,
    scorer,
  };
}

export async function shapeToolOutput(options: ShapeOptions): Promise<ShapeResult> {
  const { text, scorer } = options;
  const lines = text.split("\n");
  if (lines.length > MAX_SHAPE_LINES || text.length > MAX_SHAPE_CHARS) {
    return fallback(text, lines.length, scorer.name, "oversized");
  }
  if (text.length <= options.budgetChars) return fallback(text, lines.length, scorer.name, "within_budget");
  let scores: number[];
  try {
    scores = await scorer.score({ intent: options.intent, probe: options.probe, items: lines, signal: options.signal });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    const reason: FallbackReason = options.signal?.aborted ? "aborted" : name === "TimeoutError" ? "timeout" : "scorer_error";
    return fallback(text, lines.length, scorer.name, reason, name || "Error");
  }
  if (scores.length !== lines.length || !scores.every((s) => Number.isFinite(s) && s >= 0 && s <= 1)) {
    return fallback(text, lines.length, scorer.name, "invalid_scores", "scores do not match the lines");
  }

  const keep = protectedIndexes(lines);
  const protectedCount = keep.size;
  let used = 0;
  for (const index of keep) used += lines[index]!.length + 1;
  const ranked = lines
    .map((_, index) => index)
    .filter((index) => !keep.has(index) && lines[index]!.trim() !== "")
    .sort((a, b) => scores[b]! - scores[a]! || a - b);
  for (const index of ranked) {
    const cost = lines[index]!.length + 1;
    if (scores[index]! <= 0 || used + cost > options.budgetChars) continue;
    keep.add(index);
    used += cost;
    const declaration = enclosingDeclaration(lines, index);
    if (declaration !== undefined && !keep.has(declaration)) {
      keep.add(declaration);
      used += lines[declaration]!.length + 1;
    }
  }

  const out: string[] = [];
  let omittedFrom = -1;
  const flush = (end: number) => {
    if (omittedFrom >= 0) out.push(`[... lines ${omittedFrom + 1}-${end} omitted ...]`);
    omittedFrom = -1;
  };
  lines.forEach((line, index) => {
    if (keep.has(index)) {
      flush(index);
      out.push(line);
    } else if (omittedFrom < 0) {
      omittedFrom = index;
    }
  });
  flush(lines.length);
  const shaped = out.join("\n");
  return {
    text: shaped,
    totalLines: lines.length,
    keptLines: keep.size,
    protectedLines: protectedCount,
    originalChars: text.length,
    shapedChars: shaped.length,
    scorer: scorer.name,
  };
}
