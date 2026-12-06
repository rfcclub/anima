/**
 * A revise job that never reports (rfcclub/anima#781).
 *
 * A work enters `revising` when the reconciler queues a revise job for a standing change request. If that Mesh job
 * is never claimed, or its worker dies, no report arrives and nothing moves the work out of `revising` — and the
 * issue dispatcher defers every new approval for the author meanwhile. Past a bounded time the work is parked; it is
 * never re-queued, because the first job may still be running.
 */

import type { WorkEvent } from "./store";

/** Two hours: the default a revise job may stay silent before its work is parked. */
export const DEFAULT_REVISE_STALL_MS = 7_200_000;

/** Events that show the dispatched job did something for this head, so the stall clock restarts there. */
const JOB_PROGRESS_EVENTS: ReadonlySet<string> = new Set(["session-reserved", "revise-round-counted"]);

export interface ReviseJobProgress {
  jobId: string;
  head: string;
  number: number;
  /** When the job was handed to Mesh. */
  dispatchedAt: number;
  /** The later of the dispatch and the last event that shows the job did something; the stall clock runs from here. */
  lastProgressAt: number;
  /** A report for this very job ended it: silence afterwards is not a stall, whatever the work's state. */
  reported: boolean;
}

/**
 * The latest revise job dispatched for this head, or null when the work has none recorded (its revise may still be
 * waiting in the outbox, which is progress, not a stall). Only the current head counts: a job left over for an older
 * head is history. An event without a readable head or job ID is ignored rather than guessed.
 */
export function reviseJobProgress(events: WorkEvent[], head: string): ReviseJobProgress | null {
  const wanted = head.toLowerCase();
  let dispatch: { seq: number; jobId: string; number: number; at: number } | null = null;
  for (const event of events) {
    if (event.kind !== "revise-dispatched") continue;
    const detail = event.detail as { jobId?: unknown; head?: unknown; number?: unknown } | null;
    if (typeof detail?.jobId !== "string" || !detail.jobId || typeof detail.head !== "string" ||
        detail.head.toLowerCase() !== wanted || typeof detail.number !== "number") continue;
    const at = Date.parse(event.at);
    if (!Number.isFinite(at)) continue;
    if (!dispatch || event.seq > dispatch.seq) dispatch = { seq: event.seq, jobId: detail.jobId, number: detail.number, at };
  }
  if (!dispatch) return null;
  let lastProgressAt = dispatch.at;
  let reported = false;
  for (const event of events) {
    if (event.seq <= dispatch.seq) continue;
    // Only a report for this very job ends it; a report for another job says nothing about this one.
    if (event.kind === "job-reported") {
      if ((event.detail as { jobId?: unknown } | null)?.jobId === dispatch.jobId) reported = true;
      continue;
    }
    if (!JOB_PROGRESS_EVENTS.has(event.kind)) continue;
    const at = Date.parse(event.at);
    if (Number.isFinite(at) && at > lastProgressAt) lastProgressAt = at;
  }
  return { jobId: dispatch.jobId, number: dispatch.number, head, dispatchedAt: dispatch.at, lastProgressAt, reported };
}

/**
 * Whether the job has been silent past the limit. Null while it is still progressing or unknown; otherwise the
 * dispatch, head and the time elapsed since the job was handed to Mesh, for the event that records the stall.
 */
export function stalledRevise(
  events: WorkEvent[], head: string | null, now: number, limitMs: number,
): { jobId: string; head: string; number: number; elapsedMs: number } | null {
  if (!head) return null;
  const progress = reviseJobProgress(events, head);
  if (!progress || progress.reported || now - progress.lastProgressAt < limitMs) return null;
  return { jobId: progress.jobId, head: progress.head, number: progress.number, elapsedMs: now - progress.dispatchedAt };
}
