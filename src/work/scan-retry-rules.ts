/**
 * How many more times a scanner GitHub read is retried after a transient failure (#1129), kept alone in this file so
 * gdp-wired can read it. Its laws are checked by `__tests__/work/order-scanner.test.ts`.
 *
 * `transient`: 1 when the failure text is a transport-level outage, else 0.
 * `attempt`: how many retries have already been spent, 0 or more.
 * Result: 1 to retry the read, 0 to give up and report the failure.
 */
export const MAX_SCAN_READ_RETRIES = 2;

// gdp: law a failure that is not transient is never retried: transient == 0 implies result == 0
// gdp: law a transient failure below the cap is retried: transient == 1 and attempt >= 0 and attempt < 2 implies result == 1
// gdp: law a transient failure at the cap is not retried: transient == 1 and attempt >= 2 implies result == 0
export function retryScanRead(transient: number, attempt: number): number {
  if (transient !== 1) return 0;
  return attempt < MAX_SCAN_READ_RETRIES ? 1 : 0;
}
