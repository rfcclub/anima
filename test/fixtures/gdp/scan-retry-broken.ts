// Negative control for src/work/scan-retry-rules.ts: retries a failure that is not transient and never gives up
// past the cap, so gdp-wired must refuse both laws.
export const MAX_SCAN_READ_RETRIES = 2;

// gdp: law a failure that is not transient is never retried: transient == 0 implies result == 0
// gdp: law a transient failure at the cap is not retried: transient == 1 and attempt >= 2 implies result == 0
export function retryScanRead(transient: number, attempt: number): number {
  if (transient !== 1) return 1;
  return 1;
}
