/**
 * How many works the lane may keep in flight (rfcclub/anima#801).
 *
 * The dispatcher continues a blocked backlog work only while the lane has room for it, and the status read offers
 * that continuation only under the same condition, so a candidate the read marks `lane` is one the dispatcher really
 * continues (rfcclub/anima#801 review). Both read the slot predicate here rather than keeping their own copy.
 */

import type { MeshJobsWorkConfig } from "./config";
import {
  DEFAULT_REVISE_STALL_MS, latestReviseProgressMs, type WorkEvent, type WorkRecord, type WorkState, type WorkStore,
} from "../work/store";

const DAY_MS = 24 * 3_600_000;

/**
 * The states that make a work "open" for its issue: the dispatcher skips a start while any work for the same issue
 * number is in one of them, whatever its approval digest. The status read applies the same set, so an edited,
 * re-approved issue with a live work behind it is offered as the owner's, never as a start the dispatcher refuses
 * (rfcclub/anima#801 review). Shared here rather than copied, so the two can never drift apart.
 */
export const ACTIVE_WORK_STATES: ReadonlySet<WorkState> = new Set(["queued", "running", "checkpointed", "in-review", "revising"]);

/**
 * A blocked work is continued only while fewer *continued* works than this hold a slot. Only works that already
 * continued from a limit block count: new work keeps the lane busy all day, and counting it starved the backlog
 * (rfcclub/anima#844).
 */
export const BACKLOG_IN_FLIGHT_LIMIT = 2;

/**
 * Whether a revising work has had job progress within `reviseStallMs` (rfcclub/anima#781). A stalled revision does
 * not hold its author or a backlog slot forever.
 */
export function reviseWithinLimit(
  store: Partial<Pick<WorkStore, "listEvents">>,
  record: WorkRecord,
  now: number,
  limitMs = DEFAULT_REVISE_STALL_MS,
): boolean {
  if (record.state !== "revising") return true;
  const events = store.listEvents ? store.listEvents(record.workId) : [];
  const progress = latestReviseProgressMs(events, record.prHead);
  const lastAt = progress ? progress.lastProgressAt : (Date.parse(record.updatedAt) || 0);
  return now - lastAt < limitMs;
}

/**
 * Whether a work counts against the backlog limit: running always; revising only while progress is within
 * reviseStallMs; queued or checkpointed only while something touched it within a job's lifetime, so a dead checkpoint
 * the poll never visits cannot hold a slot forever.
 */
export function holdsSlot(
  store: Partial<Pick<WorkStore, "listEvents">>,
  record: WorkRecord,
  now: number,
  reviseStallMs = DEFAULT_REVISE_STALL_MS,
): boolean {
  if (record.state === "running") return true;
  if (record.state === "revising") return reviseWithinLimit(store, record, now, reviseStallMs);
  if (record.state !== "queued" && record.state !== "checkpointed") return false;
  const events: WorkEvent[] = store.listEvents ? store.listEvents(record.workId) : [];
  const last = Math.max(Date.parse(record.updatedAt) || 0, ...events.map((event) => Date.parse(event.at) || 0));
  return now - last < DAY_MS;
}

/** True once the work was continued after an execution limit, so it belongs to the draining backlog (rfcclub/anima#844). */
export function hasContinuedAfterLimit(store: Partial<Pick<WorkStore, "listEvents">>, record: WorkRecord): boolean {
  return store.listEvents ? store.listEvents(record.workId).some((event) => event.kind === "limit-continuation") : false;
}

/** How many works hold a slot now. */
export function slotsInUse(
  store: Partial<Pick<WorkStore, "listWorks" | "listEvents">>,
  now: number,
  reviseStallMs = DEFAULT_REVISE_STALL_MS,
): number {
  if (!store.listWorks) return 0;
  return store.listWorks().filter((record) => holdsSlot(store, record, now, reviseStallMs)).length;
}

/** How many *continued* works hold a slot now: the ones the backlog limit is about (rfcclub/anima#844). */
export function continuedInFlight(
  store: Partial<Pick<WorkStore, "listWorks" | "listEvents">>,
  now: number,
  reviseStallMs = DEFAULT_REVISE_STALL_MS,
): number {
  if (!store.listWorks) return 0;
  return store.listWorks()
    .filter((record) => holdsSlot(store, record, now, reviseStallMs) && hasContinuedAfterLimit(store, record)).length;
}

/**
 * Whether the lane has room for one more backlog work, by the same count the dispatcher's continuation branch reads.
 * A store that cannot list its works has no proven room.
 */
export function backlogHasCapacity(
  store: Partial<Pick<WorkStore, "listWorks" | "listEvents">>,
  now: number,
  reviseStallMs = DEFAULT_REVISE_STALL_MS,
): boolean {
  if (!store.listWorks) return false;
  return continuedInFlight(store, now, reviseStallMs) < BACKLOG_IN_FLIGHT_LIMIT;
}

/**
 * Configured authors that currently have no open PR waiting for or running a revision (rfcclub/anima#712, #716, #781).
 * Reserving a revision changes the work to running, so that author keeps priority while the session executes,
 * while other idle authors in the pool remain eligible for newly approved issues.
 * A revising work whose last progress event is past reviseStallMs does not hold the author busy.
 *
 * The dispatcher and the status read both call this, with the same `reviseStallMs`, so a candidate the read offers as
 * a start the lane will make is one the dispatcher's own author check lets through (rfcclub/anima#801 review).
 */
export function freeAuthorsForNewWork(
  store: Partial<Pick<WorkStore, "listWorks" | "listEvents">>,
  work: MeshJobsWorkConfig,
  now: number,
  reviseStallMs = DEFAULT_REVISE_STALL_MS,
): Array<{ agent: string; meshId: string }> {
  const busy = new Set(
    (store.listWorks ? store.listWorks() : [])
      .filter((record) =>
        record.prNumber !== null &&
        (record.state === "running" || (record.state === "revising" && reviseWithinLimit(store, record, now, reviseStallMs))))
      .map((record) => record.author),
  );
  const configured = [
    { agent: work.author, meshId: work.authorMeshId },
    ...(work.extraAuthors ?? []).map((extra) => ({ agent: extra.agent, meshId: extra.meshId })),
  ];
  return configured.filter((entry) => !busy.has(entry.agent));
}
