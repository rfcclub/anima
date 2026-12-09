/**
 * Strict `YYYY-MM-DD` validation for the shared-knowledge `since` filter.
 *
 * The shape alone is not enough: `2026-13-01` and `2026-02-30` both match
 * `\d{4}-\d{2}-\d{2}`. Every public boundary (the reader, the recall policy,
 * the tenant HTTP route and the remote continuity contract) uses this, so an
 * invalid day is rejected instead of quietly dropped.
 */

const DAY_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

/** True when `value` is a real calendar day written as `YYYY-MM-DD`. */
export function isCalendarDay(value: unknown): value is string {
  if (typeof value !== "string" || !DAY_SHAPE.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}
