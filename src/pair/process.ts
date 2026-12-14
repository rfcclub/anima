/**
 * Process termination helpers for ANIMA Pair mode (rfcclub/anima#275).
 */

export interface KillableChild {
  pid?: number;
  kill(signal?: NodeJS.Signals | number): void;
  exited: Promise<number>;
}

export interface KillWithEscalationOptions {
  /** Time in ms to wait after SIGTERM before escalating to SIGKILL. Defaults to 250. */
  graceMs?: number;
  /**
   * When true (for children spawned with `detached: true` on POSIX), signal the
   * entire process group (`-pid`) with fallback to `child.kill(...)`.
   */
  processGroup?: boolean;
}

function sendSignal(
  child: KillableChild,
  signal: NodeJS.Signals,
  processGroup: boolean,
): boolean {
  if (
    processGroup &&
    typeof child.pid === "number" &&
    child.pid > 0 &&
    process.platform !== "win32"
  ) {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch {
      // Fall back to signaling the direct child if process-group signaling fails.
    }
  }
  try {
    child.kill(signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Terminates a child process (or its process group when `processGroup: true`)
 * with SIGTERM and escalates to SIGKILL if it does not exit within `graceMs`.
 * Prevents SIGTERM-trapping children or grandchildren from hanging control
 * commands, aborts, or host verification checks.
 */
export async function killWithEscalation(
  child: KillableChild,
  graceMsOrOptions: number | KillWithEscalationOptions = 250,
): Promise<void> {
  const graceMs =
    typeof graceMsOrOptions === "number"
      ? graceMsOrOptions
      : (graceMsOrOptions.graceMs ?? 250);
  const processGroup =
    typeof graceMsOrOptions === "number"
      ? false
      : Boolean(graceMsOrOptions.processGroup);

  if (!sendSignal(child, "SIGTERM", processGroup)) {
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const exitedInGrace = await Promise.race([
    child.exited.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), graceMs);
    }),
  ]);
  if (timer) clearTimeout(timer);

  if (!exitedInGrace) {
    sendSignal(child, "SIGKILL", processGroup);
    await child.exited.catch(() => {});
  } else if (
    processGroup &&
    typeof child.pid === "number" &&
    child.pid > 0 &&
    process.platform !== "win32"
  ) {
    // Even if the group leader exited, surviving grandchildren in the same
    // process group may still hold pipes open or ignore SIGTERM.
    try {
      process.kill(-child.pid, 0);
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // Process group already gone (ESRCH).
    }
  }
}
