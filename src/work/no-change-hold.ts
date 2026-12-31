/**
 * Helpers around the no-change rule (#1444): the marks a handoff note carries, the issue body digest, and the check
 * the scanner uses to keep a held issue from being ordered again until the issue changes.
 */

import { createHash } from "node:crypto";
import type { WorkOrder } from "./order-queue";

/** How long the one retry waits before the next session may start. */
export const NO_CHANGE_BACKOFF_MS = 10 * 60_000;

/** Start of the note of an order dropped because its session changed nothing twice. */
export const NO_CHANGE_HOLD_PREFIX = "dropped: held, no change:";

/** A short digest of an issue body; a changed body gives another digest. */
export function issueBodyDigest(body: string | undefined | null): string {
  return createHash("sha256").update((body ?? "").replace(/\r\n/g, "\n").trim()).digest("hex").slice(0, 12);
}

/** The count of sessions in a row that changed nothing, as the note of the previous order recorded it. */
export function noChangeCountFromNote(note: string | null | undefined): number {
  const match = /\bno-change=(\d+)\b/.exec((note ?? "").split("\n", 1)[0] ?? "");
  return match ? Math.min(Number(match[1]), 2) : 0;
}

function noteBodyDigest(note: string): string | null {
  const match = /\bissue-body=([0-9a-f]{12})\b/.exec(note.split("\n", 1)[0] ?? "");
  return match ? match[1]! : null;
}

/**
 * True when the newest dropped implement order of the issue was a hold, the issue body is the one the hold saw, and
 * no person commented after the hold. A new body or a later comment makes the issue eligible again.
 */
export function heldForNoChange(
  dropped: readonly WorkOrder[],
  issue: number,
  state: { body?: string; personCommentTimes: readonly string[] },
): boolean {
  const mine = dropped.filter((order) => order.issue === issue);
  if (mine.length === 0) return false;
  const newest = mine.reduce((a, b) => (b.updatedAt >= a.updatedAt ? b : a));
  const note = (newest.handoffNote ?? "").trim();
  if (!note.startsWith(NO_CHANGE_HOLD_PREFIX)) return false;
  const heldAt = Date.parse(newest.updatedAt);
  // An unparseable hold time cannot be compared, so any person comment counts as later; the body check still runs.
  const later = state.personCommentTimes.some((at) => {
    const time = Date.parse(at);
    return !Number.isNaN(time) && (Number.isNaN(heldAt) || time > heldAt);
  });
  if (later) return false;
  const seen = noteBodyDigest(note.slice(NO_CHANGE_HOLD_PREFIX.length).trim());
  if (seen !== null && state.body !== undefined && issueBodyDigest(state.body) !== seen) return false;
  return true;
}
