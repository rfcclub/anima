/**
 * Process termination helpers for ANIMA Pair mode (rfcclub/anima#275).
 */

export interface KillableChild {
  kill(signal?: NodeJS.Signals | number): void;
  exited: Promise<number>;
}

/**
 * Terminates a child process with SIGTERM and escalates to SIGKILL if it does
 * not exit within `graceMs`. Prevents SIGTERM-trapping children from hanging
 * control commands, aborts, or host verification checks.
 */
export async function killWithEscalation(child: KillableChild, graceMs = 250): Promise<void> {
  try {
    child.kill("SIGTERM");
  } catch {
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
    try {
      child.kill("SIGKILL");
    } catch {
      // Process exited between grace check and SIGKILL.
    }
    await child.exited.catch(() => {});
  }
}
