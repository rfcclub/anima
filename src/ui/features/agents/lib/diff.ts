/** Pure line-diff and config validation error extraction helpers (browser-safe). */

import type { AgentConfigValidationError, DiffLine } from "./types";

/** Computes a line-level LCS diff between two YAML strings. */
export function computeLineDiff(before: string, after: string): DiffLine[] {
  const a = before.length === 0 ? [] : before.replace(/\r\n/g, "\n").split("\n");
  const b = after.length === 0 ? [] : after.replace(/\r\n/g, "\n").split("\n");
  const m = a.length;
  const n = b.length;

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = n - 1; j >= 0; j--) {
      row[j] = a[i] === b[j] ? nextRow[j + 1]! + 1 : Math.max(nextRow[j]!, row[j + 1]!);
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ kind: "context", lineNumberBefore: i + 1, lineNumberAfter: j + 1, text: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ kind: "remove", lineNumberBefore: i + 1, lineNumberAfter: null, text: a[i]! });
      i++;
    } else {
      out.push({ kind: "add", lineNumberBefore: null, lineNumberAfter: j + 1, text: b[j]! });
      j++;
    }
  }
  while (i < m) {
    out.push({ kind: "remove", lineNumberBefore: i + 1, lineNumberAfter: null, text: a[i]! });
    i++;
  }
  while (j < n) {
    out.push({ kind: "add", lineNumberBefore: null, lineNumberAfter: j + 1, text: b[j]! });
    j++;
  }
  return out;
}

/** Extracts a structured `{ field, message }` entry from a YAML or RoomConfig validation error. */
export function extractValidationError(err: unknown): AgentConfigValidationError {
  const message = err instanceof Error ? err.message : String(err);
  const fieldMatch = /(?:missing required field|invalid field|invalid|expected)\s*[:\s]+([a-zA-Z0-9_.-]+)/i.exec(message);
  const dottedMatch = /\b([a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+)+)\b/.exec(message);
  const field = dottedMatch?.[1] ?? fieldMatch?.[1] ?? "config";
  return { field, message };
}
