/**
 * A bounded, abort-aware retry for a provider query that failed with a typed transient failure before any part of a
 * response was emitted (#1324).
 *
 * Only an HTTP 500, 502, 503 or 504 answer that a provider typed as `SERVER_ERROR` with its status is transient. An
 * untyped failure, an authentication or quota answer, a timeout, the router's own exhausted-chain error (the router
 * already retried its chain) and a cancelled turn are thrown at once. The query is sent again unchanged, so tool calls
 * that already completed in the turn are never replayed: only the one failed model call is.
 */

import { ProviderError } from "./interface";
import { retryProviderQuery } from "./transient-retry-rules";

/** How long the first retry waits; the n-th retry waits n times this. */
export const PROVIDER_RETRY_BACKOFF_MS = 1_000;

/** The longest a rate-limit answer's `Retry-After` is honored for one in-turn wait. */
export const RATE_LIMIT_MAX_WAIT_MS = 30_000;

const TRANSIENT_STATUSES = new Set([500, 502, 503, 504]);

/** True for a rate-limit or concurrency answer (HTTP 429) typed `RATE_LIMITED`, by a provider or by the router. */
export function isRateLimitFailure(error: unknown): boolean {
  return error instanceof ProviderError && error.code === "RATE_LIMITED" && error.status === 429;
}

/** The wait before the next attempt: the endpoint's `Retry-After` (capped) for a rate limit, else linear backoff. */
export function providerRetryWaitMs(error: unknown, attempt: number, backoffMs: number): number {
  if (isRateLimitFailure(error) && typeof (error as ProviderError).retryAfterMs === "number") {
    return Math.min(RATE_LIMIT_MAX_WAIT_MS, Math.max(0, (error as ProviderError).retryAfterMs!));
  }
  return Math.max(0, backoffMs) * (attempt + 1);
}

/** True for a provider failure that is an HTTP server error or a 429 rate limit the provider itself typed (#1324). */
export function isTransientProviderFailure(error: unknown): boolean {
  if (isRateLimitFailure(error)) return true;
  return error instanceof ProviderError
    && error.code === "SERVER_ERROR"
    && typeof error.status === "number"
    && TRANSIENT_STATUSES.has(error.status);
}

/** Waits `ms`, or less when `signal` aborts first. */
export async function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

export interface ProviderRetryOptions {
  signal?: AbortSignal;
  backoffMs?: number;
  /** True once any part of the response reached the caller; checked after each failure. */
  emitted?: () => boolean;
  onRetry?: (attempt: number, error: unknown) => void;
}

/**
 * Runs `query`, sending it again after a transient failure while nothing was emitted, the turn is not cancelled and
 * the retry cap is not spent. The last failure is thrown unchanged, so its code still classifies it.
 */
export async function retryTransientProviderQuery<T>(query: () => Promise<T>, options: ProviderRetryOptions = {}): Promise<T> {
  const backoffMs = Math.max(0, options.backoffMs ?? PROVIDER_RETRY_BACKOFF_MS);
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await query();
    } catch (error) {
      if (!(await shouldRetryProviderQuery(error, attempt, options, backoffMs))) throw error;
    }
  }
}

/**
 * The retry decision for one failure, and the backoff before the next attempt when it is a retry. Shared with the
 * turn runner, which retries a streamed query itself because it must know whether a chunk was already yielded.
 */
export async function shouldRetryProviderQuery(
  error: unknown, attempt: number, options: ProviderRetryOptions, backoffMs = options.backoffMs ?? PROVIDER_RETRY_BACKOFF_MS,
): Promise<boolean> {
  const decide = () => retryProviderQuery(
    isTransientProviderFailure(error) ? 1 : 0,
    options.emitted?.() ? 1 : 0,
    options.signal?.aborted ? 1 : 0,
    attempt,
  ) === 1;
  if (!decide()) return false;
  options.onRetry?.(attempt, error);
  await abortableSleep(providerRetryWaitMs(error, attempt, backoffMs), options.signal);
  // A cancel during the backoff ends the retry: the failure is reported, never a fresh query after the cancel.
  return !options.signal?.aborted;
}
