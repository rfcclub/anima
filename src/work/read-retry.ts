/**
 * A bounded retry for a read-only GitHub call that fails with a transport-level outage (#1142, #1296).
 *
 * A transient failure (a reset connection, a truncated body, a GitHub 5xx, a rate-limit answer) is an outage, not a
 * verdict on the work: retrying it in place keeps one flaky read from failing a whole observation or decision read.
 * Every other failure (a 404, an authentication error, invalid evidence) is thrown at once, and a transient one that
 * outlasts the retry cap or the total deadline is thrown unchanged, so the caller's existing failure handling stands.
 *
 * Only reads go through here. A mutation is never retried by this helper: a retried write could repeat its effect.
 */

import type { GhRunner } from "../mesh-jobs/github";
import { retryRead } from "./read-retry-rules";
import { isTransientRemoteError } from "./transient-errors";

/** How long a retried read waits before its first retry; the n-th retry waits n times this. */
export const READ_RETRY_BACKOFF_MS = 500;
/** The total time a read may take with its retries; a retry that would start later is not made. */
export const READ_RETRY_DEADLINE_MS = 20_000;

export interface ReadRetryOptions {
  backoffMs?: number;
  deadlineMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Runs `read`, retrying it while the failure is transient, under the retry cap and inside the deadline. */
export async function retryTransientRead<T>(read: () => Promise<T>, options: ReadRetryOptions = {}): Promise<T> {
  const backoffMs = Math.max(0, options.backoffMs ?? READ_RETRY_BACKOFF_MS);
  const deadlineMs = options.deadlineMs ?? READ_RETRY_DEADLINE_MS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const started = now();
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await read();
    } catch (error) {
      const transient = isTransientRemoteError(error instanceof Error ? error.message : String(error)) ? 1 : 0;
      const wait = backoffMs * (attempt + 1);
      if (retryRead(transient, attempt, now() - started + wait, deadlineMs) !== 1) throw error;
      if (wait > 0) await sleep(wait);
    }
  }
}

/** A `gh` runner whose every call is a retried read. Hand it only to code that reads; never to a mutation. */
export function retryingGhReads(run: GhRunner, options: ReadRetryOptions = {}): GhRunner {
  return (args) => retryTransientRead(() => run(args), options);
}
