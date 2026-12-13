/**
 * The `orca:high-priority` label: an owner marks an issue or a pull request that speeds the pipeline up, and the
 * dispatchers hand it to a free worker before anything else. It only orders the queue; it never preempts a
 * running session and grants no approval.
 */

export const HIGH_PRIORITY_LABEL = "orca:high-priority";

/** Mesh job priority of a labelled item; the queue claims higher values first (start-work -10, review 0). */
export const HIGH_PRIORITY = 100;

type LabelLike = string | { name?: unknown } | null | undefined;

/** Whether a GitHub label list (names or `{ name }` objects) carries the high-priority label. */
export function hasHighPriority(labels: ReadonlyArray<LabelLike> | null | undefined): boolean {
  return Array.isArray(labels) && labels.some((label) =>
    (typeof label === "string" ? label : label?.name) === HIGH_PRIORITY_LABEL);
}
