/**
 * Whether a failed provider query is sent again (#1324), kept alone in this file so gdp-wired can read it. Its laws
 * are checked by `__tests__/providers/transient-retry.test.ts`.
 *
 * `transient`: 1 when the failure is a typed transient provider failure (an HTTP 500, 502, 503 or 504 answer), else 0.
 * `emitted`: 1 when any part of a response already reached the caller (a streamed chunk), else 0.
 * `aborted`: 1 when the turn was cancelled, else 0.
 * `attempt`: how many retries have already been spent, 0 or more.
 * Result: 1 to send the same query again, 0 to give up and throw the failure.
 */
export const MAX_PROVIDER_QUERY_RETRIES = 2;

// gdp: law a failure that is not transient is never retried: transient == 0 implies result == 0
// gdp: law a query that already emitted output is never retried: emitted == 1 implies result == 0
// gdp: law a cancelled turn is never retried: aborted == 1 implies result == 0
// gdp: law a transient failure at the cap is not retried: attempt >= 2 implies result == 0
// gdp: law a transient failure before any output and below the cap is retried: transient == 1 and emitted == 0 and aborted == 0 and attempt >= 0 and attempt < 2 implies result == 1
export function retryProviderQuery(transient: number, emitted: number, aborted: number, attempt: number): number {
  if (transient !== 1 || emitted === 1 || aborted === 1) return 0;
  return attempt >= 0 && attempt < MAX_PROVIDER_QUERY_RETRIES ? 1 : 0;
}
