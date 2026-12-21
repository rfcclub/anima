/**
 * The `orca:high-priority` label: an owner marks an issue or a pull request that speeds the pipeline up, and the
 * dispatchers hand it to a free worker before anything else. It only orders the queue; it never preempts a
 * running session and grants no approval.
 */

export const HIGH_PRIORITY_LABEL = "orca:high-priority";

/** Mesh job priority of a labelled item; the queue claims higher values first (see START_WORK_PRIORITY, review 0). */
export const HIGH_PRIORITY = 100;

/** An approved issue older than this many days is handed to a free worker ahead of newer work. */
export const AGED_ISSUE_DAYS = 7;

/** Priority added to an implement order for an issue older than AGED_ISSUE_DAYS: above a resolve-review order, below HIGH_PRIORITY. */
export const AGED_ISSUE_PRIORITY = 50;

/** Extra priority for an approved issue created more than AGED_ISSUE_DAYS before `nowMs`; 0 when the date is unknown or newer. */
export function agedIssuePriority(createdAt: string | undefined, nowMs: number): number {
  if (!createdAt) return 0;
  const createdMs = Date.parse(createdAt);
  if (!Number.isFinite(createdMs)) return 0;
  return nowMs - createdMs > AGED_ISSUE_DAYS * 24 * 60 * 60 * 1000 ? AGED_ISSUE_PRIORITY : 0;
}

/** Mesh job priority of a new work (rfcclub/anima#654): the lowest, so anything already begun is claimed first. */
export const START_WORK_PRIORITY = -10;

/** A reviewer's own change request comes back before any new pull request, labelled or not. */
export const REVIEW_CR_PRIORITY = 200;

/**
 * Mesh job priority of a pinned revise job row created by the updated producer: strictly above HIGH_PRIORITY so a
 * backlog of high-priority start-work issues does not delay an author's open pull request revision on the gateway queue.
 * Limit: a re-enqueue with the same producer and idempotency key returns the original row with its original priority,
 * so rows created before this change keep it (0, or 100 for a high-priority pull request). For those only the bounded
 * lookahead in the job consumer applies, and it does not guarantee that the revise is reached on every tick.
 */
export const PINNED_REVISE_PRIORITY = 200;

/** Priority of a pinned revise whose pull request also carries orca:high-priority (outranks unlabelled revises). */
export const HIGH_PINNED_REVISE_PRIORITY = 300;

type LabelLike = string | { name?: unknown } | null | undefined;

/** Whether a GitHub label list (names or `{ name }` objects) carries the high-priority label. */
export function hasHighPriority(labels: ReadonlyArray<LabelLike> | null | undefined): boolean {
  return Array.isArray(labels) && labels.some((label) =>
    (typeof label === "string" ? label : label?.name) === HIGH_PRIORITY_LABEL);
}
