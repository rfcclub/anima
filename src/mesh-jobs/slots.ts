/**
 * How many works the lane may keep in flight (rfcclub/anima#801).
 *
 * The dispatcher continues a blocked backlog work only while the lane has room for it, and the status read offers
 * that continuation only under the same condition, so a candidate the read marks `lane` is one the dispatcher really
 * continues (rfcclub/anima#801 review). Both read the slot predicate here rather than keeping their own copy.
 */

import type { WorkEvent, WorkRecord, WorkStore } from "../work/store";

const DAY_MS = 24 * 3_600_000;

/** A blocked work is continued only while fewer works than this hold a slot. */
export const BACKLOG_IN_FLIGHT_LIMIT = 2;

/**
 * Whether a work counts against the backlog limit: running or revising always; queued or checkpointed only while
 * something touched it within a job's lifetime, so a dead checkpoint the poll never visits cannot hold a slot forever.
 */
export function holdsSlot(store: Partial<Pick<WorkStore, "listEvents">>, record: WorkRecord, now: number): boolean {
  if (record.state === "running" || record.state === "revising") return true;
  if (record.state !== "queued" && record.state !== "checkpointed") return false;
  const events: WorkEvent[] = store.listEvents ? store.listEvents(record.workId) : [];
  const last = Math.max(Date.parse(record.updatedAt) || 0, ...events.map((event) => Date.parse(event.at) || 0));
  return now - last < DAY_MS;
}

/** How many works hold a slot now. */
export function slotsInUse(
  store: Pick<WorkStore, "listWorks"> & Partial<Pick<WorkStore, "listEvents">>,
  now: number,
): number {
  return store.listWorks().filter((record) => holdsSlot(store, record, now)).length;
}

/** Whether the lane has room for one more backlog work; a store that cannot list its works has no proven room. */
export function backlogHasCapacity(
  store: Partial<Pick<WorkStore, "listWorks" | "listEvents">>,
  now: number,
): boolean {
  if (!store.listWorks) return false;
  const listWorks = () => store.listWorks!();
  const events = store.listEvents;
  return slotsInUse(events ? { listWorks, listEvents: (workId) => events(workId) } : { listWorks }, now) <
    BACKLOG_IN_FLIGHT_LIMIT;
}
