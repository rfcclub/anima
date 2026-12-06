/**
 * A revise job that never reports (rfcclub/anima#781).
 *
 * A work enters `revising` when the reconciler queues a revise job for a standing change request. If that Mesh job
 * is never claimed, or its worker dies, no report arrives and nothing moves the work out of `revising` — and the
 * issue dispatcher defers every new approval for the author meanwhile. Past a bounded time the work is parked; it is
 * never re-queued, because the first job may still be running.
 *
 * A claimed revise moves the work to `running` when the store reserves its session. A writer that dies after the
 * reservation is the same stall one phase later, and the open-session charge at startup does not run in this process,
 * so both phases are judged here. Only the job's own open reservation can stall a `running` work: a session inside its
 * own wall holds its author's priority and is never parked under it.
 */

import type { SessionRecord, WorkEvent, WorkState } from "./store";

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
 * Whether a progress event belongs to the dispatched job. `session-reserved` names the job itself; a counted round
 * names its session instead, so the session's job ID is what correlates it (rfcclub/anima#781 review). Without the
 * session list a counted round cannot be attributed, so it does not restart the clock.
 */
function progressBelongsTo(
  event: WorkEvent, jobId: string, sessionsById: ReadonlyMap<string, SessionRecord> | undefined,
): boolean {
  const detail = event.detail as { jobId?: unknown; sessionId?: unknown } | null;
  if (event.kind === "session-reserved") return detail?.jobId === jobId;
  if (event.kind === "revise-round-counted") {
    if (typeof detail?.sessionId !== "string" || !detail.sessionId) return false;
    return sessionsById?.get(detail.sessionId)?.jobId === jobId;
  }
  return false;
}

/**
 * The latest revise job dispatched for this head, or null when the work has none recorded (its revise may still be
 * waiting in the outbox, which is progress, not a stall). Only the current head counts: a job left over for an older
 * head is history. An event without a readable head or job ID is ignored rather than guessed.
 *
 * `sessions` correlates a counted round to the job that ran it; without it only the job's own reserved session counts,
 * so a round is never credited to a job it does not belong to.
 */
export function reviseJobProgress(
  events: WorkEvent[], head: string, sessions?: SessionRecord[],
): ReviseJobProgress | null {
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
  const sessionsById = sessions ? new Map(sessions.map((session) => [session.sessionId, session])) : undefined;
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
    if (!progressBelongsTo(event, dispatch.jobId, sessionsById)) continue;
    const at = Date.parse(event.at);
    if (Number.isFinite(at) && at > lastProgressAt) lastProgressAt = at;
  }
  return { jobId: dispatch.jobId, number: dispatch.number, head, dispatchedAt: dispatch.at, lastProgressAt, reported };
}

/** What a park records: the job and head that went silent, and how long the work waited on them. */
export interface ReviseStall {
  jobId: string;
  head: string;
  number: number;
  elapsedMs: number;
  /** The open reservation of a claimed job that stopped making progress; absent for an unclaimed job. */
  sessionId?: string;
}

/**
 * Whether the dispatched job has been silent past the limit. Null while it is still progressing or unknown; otherwise
 * the dispatch, head and the time elapsed since the job was handed to Mesh, for the event that records the stall.
 */
export function stalledRevise(
  events: WorkEvent[], head: string | null, now: number, limitMs: number, sessions?: SessionRecord[],
): ReviseStall | null {
  if (!head) return null;
  const progress = reviseJobProgress(events, head, sessions);
  if (!progress || progress.reported || now - progress.lastProgressAt < limitMs) return null;
  return { jobId: progress.jobId, head: progress.head, number: progress.number, elapsedMs: now - progress.dispatchedAt };
}

/**
 * The open reservation of a claimed revision once it has outlived both its own deadline and the stall limit
 * (rfcclub/anima#781). A session still inside its deadline is a live claim, not a stall, whatever the host clock says;
 * a closed one already moved the work on. The reservation must belong to the dispatched job when that job is readable:
 * a start-work session, or a session of another job, is never called a stalled revision. With no readable dispatch the
 * work's own open session is the only writer there is, so it is judged on its own — the same work the startup recovery
 * would charge in full, just handled on this process's clock instead of needing a restart.
 */
export function staleReservation(
  record: { number: number; head: string | null }, events: WorkEvent[], sessions: SessionRecord[] | undefined,
  now: number, limitMs: number,
): (ReviseStall & { sessionId: string }) | null {
  if (!record.head || !sessions) return null;
  const progress = reviseJobProgress(events, record.head, sessions);
  const open = sessions
    .filter((session) => session.endedAt === null && (progress ? session.jobId === progress.jobId : true))
    .at(-1);
  if (!open) return null;
  const startedAt = Date.parse(open.startedAt);
  if (!Number.isFinite(startedAt)) return null;
  const elapsedMs = now - startedAt;
  if (elapsedMs < open.deadlineMs) return null;
  // Silence runs from the job's last progress, or from the reservation itself when there is none to compare.
  const silentSince = progress && progress.lastProgressAt > startedAt ? progress.lastProgressAt : startedAt;
  if (now - silentSince < limitMs) return null;
  return {
    jobId: progress?.jobId ?? open.jobId, head: record.head, number: progress?.number ?? record.number,
    elapsedMs, sessionId: open.sessionId,
  };
}

/**
 * Whether a work still counts as an active revision for its author: something is running that may still report. A
 * work parked, or one whose job is past the limit, does not. Unknown history fails closed, because deferring an
 * approval is recoverable and starting a second writer on the same head is not.
 */
export function reviseInProgress(
  record: { state: WorkState; prHead: string | null; prNumber: number | null }, events: WorkEvent[],
  sessions: SessionRecord[] | undefined, now: number, limitMs: number,
): boolean {
  if (record.state === "revising") return stalledRevise(events, record.prHead, now, limitMs, sessions) === null;
  if (record.state !== "running") return false;
  return staleReservation({ number: record.prNumber, head: record.prHead }, events, sessions, now, limitMs) === null;
}

/** The stall of a work in either phase, or null while it is still progressing (or its history is unreadable). */
export function stalledWork(
  record: { workId: string; state: WorkState; prHead: string | null; prNumber: number | null }, events: WorkEvent[],
  sessions: SessionRecord[] | undefined, now: number, limitMs: number,
): ReviseStall | null {
  if (record.state === "revising") return stalledRevise(events, record.prHead, now, limitMs, sessions);
  if (record.state !== "running" || record.prNumber === null) return null;
  return staleReservation({ number: record.prNumber, head: record.prHead }, events, sessions, now, limitMs);
}
