/**
 * Process-wide tracker for writes a request starts but does not wait for:
 * session-end summaries, LightNap beams and embedding backfills.
 *
 * `SessionManager` instances live for a single request in most call sites, so
 * a per-instance drain never sees the handler once the request returns. The
 * tracker is the process-wide handle a shutdown path can await, so a restart
 * immediately after a session closes cannot drop the summary or the beam.
 */

const pending = new Set<Promise<unknown>>();

/** Register `promise` and return it, so callers can still await it directly. */
export function trackBackgroundWrite<T>(promise: Promise<T>): Promise<T> {
  pending.add(promise);
  const settle = () => pending.delete(promise);
  promise.then(settle, settle);
  return promise;
}

/** Number of tracked writes that have not settled yet. */
export function pendingBackgroundWrites(): number {
  return pending.size;
}

/**
 * Await every tracked write. A write started while draining is awaited too,
 * so a chain of handlers drains completely. Never throws: one failed write
 * must not stop the rest of the shutdown.
 *
 * @param timeoutMs give up after this long; a hung provider call must not
 *   block process exit forever. Settles with `false` when it timed out.
 */
export async function drainBackgroundWrites(timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (pending.size > 0) {
    const wait = Promise.allSettled([...pending]).then(() => true);
    if (Date.now() >= deadline) return false;
    const remaining = deadline - Date.now();
    const settled = await Promise.race([
      wait,
      Bun.sleep(remaining).then(() => false),
    ]);
    if (!settled) return false;
  }
  return true;
}

/** Drop every tracked write. Tests only: a drained tracker is empty anyway. */
export function resetBackgroundWrites(): void {
  pending.clear();
}
