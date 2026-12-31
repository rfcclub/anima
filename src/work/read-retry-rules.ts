/**
 * Whether a read-only GitHub call is retried after a failure (#1142, #1296), kept alone in this file so gdp-wired can
 * read it. Its laws are checked by `__tests__/work/read-retry.test.ts`.
 *
 * `transient`: 1 when the failure text is a transport-level outage, else 0.
 * `attempt`: how many retries have already been spent, 0 or more.
 * `elapsedMs`: the time since the first attempt started, plus the backoff the next attempt would wait first.
 * `deadlineMs`: the total time the read may take, retries included.
 * Result: 1 to retry the read, 0 to give up and report the failure.
 */
export const MAX_READ_RETRIES = 2;

// gdp: law a failure that is not transient is never retried: transient == 0 implies result == 0
// gdp: law a transient failure at the cap is not retried: transient == 1 and attempt >= 2 implies result == 0
// gdp: law a transient failure past the deadline is not retried: transient == 1 and elapsedMs >= deadlineMs implies result == 0
// gdp: law a transient failure below the cap and inside the deadline is retried: transient == 1 and attempt >= 0 and attempt < 2 and elapsedMs >= 0 and elapsedMs < deadlineMs implies result == 1
export function retryRead(transient: number, attempt: number, elapsedMs: number, deadlineMs: number): number {
  if (transient !== 1) return 0;
  if (attempt >= MAX_READ_RETRIES) return 0;
  return elapsedMs < deadlineMs ? 1 : 0;
}
