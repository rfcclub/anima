/**
 * One shutdown path for the process.
 *
 * Shutdown used to be a set of independent signal handlers: each stopped its
 * own producer and the memory drain ran on its own. Between them, an
 * in-flight gateway message or a periodic timer could start a brand new write
 * after the drain had looked and before the process exited — the write was
 * lost while the exit status still said success.
 *
 * `beginShutdown()` closes admission first, then runs every registered hook
 * (timers, sockets, gateways) in registration order, and only then does the
 * caller drain the writes. Once admission is closed, `isShuttingDown()` tells
 * producers not to start new work.
 */

type ShutdownHook = () => void | Promise<void>;

const hooks: ShutdownHook[] = [];
let shuttingDown = false;
let inFlight: Promise<void> | null = null;

/** Register work that must stop before the process exits. */
export function onShutdown(hook: ShutdownHook): void {
  // Registered after shutdown began (a late dynamic import): run it now, so a
  // producer that came up during the drain is still stopped.
  if (shuttingDown) {
    void Promise.resolve()
      .then(hook)
      .catch(() => {});
    return;
  }
  hooks.push(hook);
}

/** True once admission is closed: producers must not start new work. */
export function isShuttingDown(): boolean {
  return shuttingDown;
}

/**
 * Close admission and stop every registered producer. Idempotent: concurrent
 * and repeated calls share one pass. A throwing hook never stops the rest.
 */
export function beginShutdown(): Promise<void> {
  if (inFlight) return inFlight;
  shuttingDown = true;
  inFlight = (async () => {
    for (const hook of hooks.splice(0)) {
      try {
        await hook();
      } catch {
        // A producer that fails to stop must not keep the others running.
      }
    }
  })();
  return inFlight;
}

/**
 * Stop several producers without letting one failure skip the rest.
 *
 * A shutdown hook that stops more than one producer must give each its own
 * error boundary: a throwing `start()`-owning socket or inbox would otherwise
 * leave the remaining producers running past the drain, and their in-flight
 * writes would be lost after the exit status said success. `onError` reports
 * the failed name and its error; it must not throw.
 */
export async function stopIndependently(
  stops: ReadonlyArray<{ name: string; stop: () => void | Promise<void> }>,
  onError: (name: string, error: unknown) => void,
): Promise<void> {
  for (const { name, stop } of stops) {
    try {
      await stop();
    } catch (error) {
      onError(name, error);
    }
  }
}

/** Tests only: reopen admission and forget hooks. */
export function resetShutdown(): void {
  hooks.length = 0;
  shuttingDown = false;
  inFlight = null;
}
