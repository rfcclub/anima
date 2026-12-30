// Negative control for src/work/read-retry-rules.ts: retries past the cap and past the deadline, so gdp-wired must
// refuse both laws.
export const MAX_READ_RETRIES = 2;

// gdp: law a transient failure at the cap is not retried: transient == 1 and attempt >= 2 implies result == 0
// gdp: law a transient failure past the deadline is not retried: transient == 1 and elapsedMs >= deadlineMs implies result == 0
export function retryRead(transient: number, attempt: number, elapsedMs: number, deadlineMs: number): number {
  if (transient !== 1) return 0;
  return attempt >= 0 || elapsedMs >= deadlineMs ? 1 : 0;
}
