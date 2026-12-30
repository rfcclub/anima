// Negative control for src/providers/transient-retry-rules.ts: retries after output was emitted and past the cap,
// so gdp-wired must refuse both laws.
export const MAX_PROVIDER_QUERY_RETRIES = 2;

// gdp: law a query that already emitted output is never retried: emitted == 1 implies result == 0
// gdp: law a transient failure at the cap is not retried: attempt >= 2 implies result == 0
export function retryProviderQuery(transient: number, emitted: number, aborted: number, attempt: number): number {
  if (transient !== 1 || aborted === 1) return 0;
  return emitted >= 0 || attempt >= 0 ? 1 : 0;
}
