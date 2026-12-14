/**
 * Process termination and bounded stream-drain helpers for ANIMA Pair mode (rfcclub/anima#275).
 */

export const POST_KILL_STREAM_GRACE_MS = 200;
export const USE_PROCESS_GROUP = process.platform !== "win32";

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

export interface BoundedProcessChild extends KillableChild {
  stdout: ReadableStream<Uint8Array> | number | null | undefined;
  stderr: ReadableStream<Uint8Array> | number | null | undefined;
}

export interface AwaitBoundedProcessOptions {
  child: BoundedProcessChild;
  timeoutMs?: number;
  signal?: AbortSignal;
  processGroup?: boolean;
  graceMs?: number;
  postKillStreamGraceMs?: number;
  onStdoutChunk?: (text: string) => void;
  onStderrChunk?: (text: string) => void;
}

export interface BoundedProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
  completed: boolean;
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
    USE_PROCESS_GROUP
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
    USE_PROCESS_GROUP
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

/**
 * Drains a ReadableStream into UTF-8 text while listening for `signal` abort
 * to cancel the reader cleanly so orphaned pipe holders cannot wedge callers.
 */
export async function drainStreamWithAbort(
  stream: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
  onChunk?: (text: string) => void,
): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let output = "";

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal.aborted) {
    onAbort();
    reader.releaseLock();
    return "";
  }
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      output += text;
      if (text.length > 0) onChunk?.(text);
    }
    const tail = decoder.decode();
    if (tail.length > 0) {
      output += tail;
      onChunk?.(tail);
    }
  } catch {
    // Stream cancelled or closed on timeout/abort.
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  return output;
}

/**
 * Awaits a spawned child's exit and stdout/stderr streams with optional timeout
 * and AbortSignal termination. After escalating kill (optionally across the
 * child's process group), aborts stream readers and caps post-kill draining at
 * `postKillStreamGraceMs` so grandchildren keeping pipes open cannot hang.
 */
export async function awaitBoundedProcess(
  options: AwaitBoundedProcessOptions,
): Promise<BoundedProcessResult> {
  const {
    child,
    timeoutMs,
    signal,
    processGroup = false,
    postKillStreamGraceMs = POST_KILL_STREAM_GRACE_MS,
    onStdoutChunk,
    onStderrChunk,
  } = options;
  const graceMs =
    options.graceMs ??
    (timeoutMs !== undefined && timeoutMs > 0
      ? Math.min(250, Math.max(50, timeoutMs))
      : 250);

  const streamAbort = new AbortController();
  let stdoutBuf = "";
  let stderrBuf = "";
  const stdoutStream =
    child.stdout && typeof child.stdout !== "number" ? child.stdout : null;
  const stderrStream =
    child.stderr && typeof child.stderr !== "number" ? child.stderr : null;

  const stdoutPromise = drainStreamWithAbort(stdoutStream, streamAbort.signal, (chunk) => {
    stdoutBuf += chunk;
    onStdoutChunk?.(chunk);
  });
  const stderrPromise = drainStreamWithAbort(stderrStream, streamAbort.signal, (chunk) => {
    stderrBuf += chunk;
    onStderrChunk?.(chunk);
  });

  let timedOut = false;
  let aborted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let capTimer: ReturnType<typeof setTimeout> | undefined;
  let killPromise: Promise<void> | undefined;
  let resolveCap: (() => void) | undefined;
  const capPromise = new Promise<void>((resolve) => {
    resolveCap = resolve;
  });

  const triggerKill = (reason: "timeout" | "abort") => {
    if (reason === "timeout") timedOut = true;
    else aborted = true;
    if (killPromise) return;
    killPromise = killWithEscalation(child, {
      graceMs,
      processGroup,
    }).finally(() => {
      streamAbort.abort();
      capTimer = setTimeout(() => resolveCap?.(), postKillStreamGraceMs);
    });
  };

  const onAbort = () => triggerKill("abort");
  if (signal) {
    if (signal.aborted) {
      triggerKill("abort");
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  if (timeoutMs !== undefined && timeoutMs > 0) {
    timer = setTimeout(() => triggerKill("timeout"), timeoutMs);
  }

  try {
    const completion = Promise.all([stdoutPromise, stderrPromise, child.exited]);
    const outcome = await Promise.race([
      completion.then(([stdout, stderr, exitCode]) => ({
        completed: true as const,
        stdout,
        stderr,
        exitCode,
      })),
      capPromise.then(() => ({
        completed: false as const,
        stdout: stdoutBuf,
        stderr: stderrBuf,
        exitCode: timedOut ? 124 : 143,
      })),
    ]);
    if (killPromise) await killPromise;
    return {
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      exitCode: outcome.exitCode,
      timedOut,
      aborted,
      completed: outcome.completed,
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (capTimer) clearTimeout(capTimer);
    if (signal) signal.removeEventListener("abort", onAbort);
    streamAbort.abort();
  }
}
