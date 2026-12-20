/**
 * Supervision of a work session's processes (anima #135, WL-3 and WL-10).
 *
 * - A session runs as its own process group, so one signal reaches the whole tree.
 * - An abort signal or an elapsed grace period is not proof that anything stopped. `stopAndProve`
 *   terminates the group, escalates to SIGKILL, then looks for any process still working inside the
 *   work root (a child that started its own session leaves the group) and only reports `proven`
 *   when nothing is left. If something cannot be removed the answer is `cessation-unproven` and the
 *   caller must block the work instead of starting another writer.
 * - An exclusive lock file and the store's generation number keep a second or stale writer out.
 */

import { closeSync, openSync, readFileSync, realpathSync, unlinkSync, writeSync } from "node:fs";
import { join, sep } from "node:path";
import { makeLineStream } from "../utils/line-stream";
import type { WorkStore } from "./store";

export interface SpawnSessionInput {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  /** The work root; used to find processes that escaped the group. */
  root: string;
  /** Wall limit for the session; when it passes the session is stopped and reported timed out. */
  deadlineMs?: number;
  /** Text written to the child's standard input (then closed). */
  stdin?: string;
  /** Capture stdout and stderr together, keeping at most this many characters (the rest is read and dropped). */
  captureChars?: number;
  /**
   * Speak a line protocol instead of running one-shot: standard input stays open for the host to write whole lines,
   * and standard output is delivered line by line rather than captured. Standard error is still captured up to
   * `captureChars` (every line of it: a line protocol leaves stderr for diagnostics).
   */
  channel?: boolean;
}

/** One line of a channel conversation, or null once the child's standard output has closed. */
export interface LineReader {
  next(): Promise<string | null>;
}

export interface CapturedOutput { text: string; truncated: boolean }

export type Kill = (target: number, signal: "SIGTERM" | "SIGKILL" | 0) => void;

export interface StopOptions {
  /** Time between SIGTERM and SIGKILL. Default 2000. */
  graceMs?: number;
  /** How signals are sent; tests replace it to simulate a process that cannot be killed. */
  signal?: Kill;
}

export interface StopResult {
  proven: boolean;
  reason?: "cessation-unproven";
  /** Pids found still working in the root after the group was gone. */
  swept: number[];
  survivors: number[];
}

export interface SessionExit {
  code: number | null;
  signal: string | null;
  timedOut: boolean;
}

export interface SessionHandle {
  pid: number;
  pgid: number;
  exited: Promise<SessionExit>;
  /** With `channel`: writes one whole line to the child's standard input, once it is ready to read. */
  writeLine(line: string): void;
  /** With `channel`: the child's standard output as whole lines, ending with null once it closes. */
  lines(): LineReader;
  /** With `captureChars`: what the child printed, resolved once it has exited and its pipes have drained (or a short grace). */
  output: Promise<CapturedOutput>;
  stopAndProve(options?: StopOptions): Promise<StopResult>;
}

const defaultKill: Kill = (target, signal) => { process.kill(target, signal); };

function tryKill(kill: Kill, target: number, signal: "SIGTERM" | "SIGKILL" | 0): boolean {
  try {
    kill(target, signal);
    return true;
  } catch (error) {
    // ESRCH: nothing there. EPERM: something there that we may not signal, which still counts as alive.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitUntil(done: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (done()) return true;
    await sleep(20);
  }
  return done();
}

/**
 * Kills whatever is still working inside `root` after a session's group is gone and reports whether anything
 * survived. Used by `stopAndProve` and by a caller that wants a final check after many short children.
 */
export async function sweepRoot(
  root: string,
  kill: Kill = defaultKill,
  timeoutMs = LSOF_SWEEP_TIMEOUT_MS,
): Promise<{ swept: number[]; survivors: number[]; checked: boolean }> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const swept: number[] = [];
  let found = await processesInRoot(root, deadline - Date.now());
  if (found && found.length > 0) {
    for (const pid of found) {
      swept.push(pid);
      tryKill(kill, pid, "SIGKILL");
    }
    const beforeSleep = deadline - Date.now();
    if (beforeSleep > 0) await sleep(Math.min(100, beforeSleep));
    found = await processesInRoot(root, deadline - Date.now());
    if (found) found = found.filter((pid) => tryKill(kill, pid, 0));
  }
  return { swept, survivors: found ?? [], checked: found !== null };
}

/** Hard timeout for lsof cwd sweep so a hung lsof cannot block stopAndProve indefinitely. */
export const LSOF_SWEEP_TIMEOUT_MS = 1_000;

function parseLsofCwdOutput(stdout: string, base: string): number[] {
  const pids: number[] = [];
  let pid = 0;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== process.pid) {
      const path = line.slice(1);
      if (path === base || path.startsWith(base + sep)) pids.push(pid);
    }
  }
  return [...new Set(pids)];
}

/** Hard cap on lsof stdout bytes; exceeding it fails closed (unproven) rather than silently truncating. */
export const LSOF_MAX_STDOUT_BYTES = 16 * 1024 * 1024;

/** Reads a stream up to `maxBytes`; returns null on overflow or read error so callers fail closed. */
export async function readBoundedStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes = LSOF_MAX_STDOUT_BYTES,
  onOverflow?: () => void,
): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          onOverflow?.();
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch {
    return null;
  }
}

/** Pids whose working directory is inside `root`, or null when the check could not be made. */
export async function processesInRoot(root: string, timeoutMs = LSOF_SWEEP_TIMEOUT_MS): Promise<number[] | null> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return null;
  let base: string;
  try {
    base = realpathSync(root);
  } catch {
    return null;
  }
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(["lsof", "-nP", "-d", "cwd", "-Fpn"], {
      stdout: "pipe",
      stderr: "ignore",
      env: process.env,
    });
  } catch {
    return null;
  }
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch { /* ignore */ }
      void reader.cancel().catch(() => {});
      resolve("timeout");
    }, timeoutMs);
  });
  try {
    const raced = await Promise.race([
      Promise.all([
        readBoundedStream(reader, LSOF_MAX_STDOUT_BYTES, () => {
          try { proc.kill("SIGKILL"); } catch { /* ignore */ }
        }),
        proc.exited.catch(() => -1),
      ]),
      timeoutPromise,
    ]);
    if (raced === "timeout") return null;
    const [text, code] = raced;
    if (text === null || proc.signalCode !== null || code === null || (code !== 0 && text.length === 0)) return null;
    return parseLsofCwdOutput(text, base);
  } finally {
    if (timer) clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
}

export function spawnSession(input: SpawnSessionInput): SessionHandle {
  const channel = input.channel === true;
  const captureStdout = !channel && input.captureChars !== undefined;
  const captureStderr = input.captureChars !== undefined;
  const proc = Bun.spawn(input.argv, {
    cwd: input.cwd,
    env: input.env,
    detached: true, // its own session and process group
    stdin: channel ? "pipe" : input.stdin !== undefined ? new Blob([input.stdin]) : "ignore",
    stdout: channel ? "pipe" : captureStdout ? "pipe" : "ignore",
    stderr: captureStderr ? "pipe" : "ignore",
  });
  let captured = "";
  let truncated = false;
  const cap = input.captureChars ?? 0;
  const readers: Promise<void>[] = [];
  // In a channel conversation stdout is the protocol, so only stderr is captured into the bounded text.
  const captureStreams: ReadableStream<Uint8Array>[] = [];
  if (captureStderr) {
    const streams = channel ? [proc.stderr] : [proc.stdout, proc.stderr];
    for (const stream of streams) {
      if (stream instanceof ReadableStream) captureStreams.push(stream as ReadableStream<Uint8Array>);
    }
  }
  for (const stream of captureStreams) {
    const decoder = new TextDecoder();
    readers.push((async () => {
      const reader = stream.getReader();
      for (;;) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        const text = decoder.decode(chunk, { stream: true });
        if (captured.length < cap) {
          captured += text.slice(0, cap - captured.length);
          if (text.length > cap) truncated = true;
        } else truncated = true; // keep reading so the child never blocks on a full pipe
      }
    })().catch(() => {}));
  }

  const protocol = channel && proc.stdout instanceof ReadableStream ? makeChannelReader(proc.stdout) : null;
  const pgid = proc.pid;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stopAndProve = async (options: StopOptions = {}): Promise<StopResult> => {
    const kill = options.signal ?? defaultKill;
    const grace = options.graceMs ?? 2000;
    const groupGone = () => !tryKill(kill, -pgid, 0);

    tryKill(kill, -pgid, "SIGTERM");
    if (!(await waitUntil(groupGone, grace))) tryKill(kill, -pgid, "SIGKILL");
    await waitUntil(groupGone, 2000);

    const { swept, survivors, checked } = await sweepRoot(input.root, kill);
    const proven = groupGone() && checked && survivors.length === 0;
    return proven ? { proven, swept, survivors } : { proven, reason: "cessation-unproven", swept, survivors };
  };

  const output: Promise<CapturedOutput> = proc.exited.then(async () => {
    await Promise.race([Promise.all(readers), sleep(150)]); // a descendant holding the pipe open must not hold us
    return { text: captured, truncated };
  });

  const exited = proc.exited.then((code) => {
    if (timer) clearTimeout(timer);
    return { code, signal: proc.signalCode ?? null, timedOut } as SessionExit;
  });

  if (input.deadlineMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true;
      void stopAndProve();
    }, input.deadlineMs);
  }

  const writeLine = (line: string): void => {
    const sink = proc.stdin;
    if (!sink || typeof sink === "number") return;
    try {
      if (typeof sink.write === "function" && typeof sink.flush === "function") {
        // A broken pipe rejects asynchronously, so each promise is caught here; the closed channel is reported by `lines()`.
        void Promise.resolve(sink.write(`${line}\n`)).catch(() => {});
        // An interactive guest waits for the line: without a flush it can sit in the sink's buffer.
        void Promise.resolve(sink.flush()).catch(() => {});
      } else if (typeof (sink as unknown as WritableStream).getWriter === "function") {
        const writer = (sink as unknown as WritableStream<Uint8Array | string>).getWriter();
        void writer.write(`${line}\n`).catch(() => {}).finally(() => { try { writer.releaseLock(); } catch { /* already released */ } });
      }
    } catch {
      // The child is gone; `lines()` reports the closed channel and the caller reports the failure.
    }
  };

  return {
    pid: proc.pid, pgid, exited, output, stopAndProve, writeLine,
    // A caller that never asked for a channel gets an empty reader rather than an error: the type is on the handle.
    lines: () => protocol ?? { next: async () => null },
  };
}

/** Reads a child's standard output as whole lines, bounded so one line cannot make the host buffer without limit. */
function makeChannelReader(stream: ReadableStream<Uint8Array>): LineReader {
  const lines = makeLineStream({ maxChars: MAX_CHANNEL_LINE_CHARS });
  void (async () => {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) lines.feed(value);
      }
    } catch {
      // A read error ends the conversation the same way a closed stream does.
    } finally {
      lines.end();
    }
  })();
  return { next: () => lines.next() };
}

/**
 * The longest line a child may send on a channel. A tool call's arguments can be large, so this leaves room for one;
 * a longer line is dropped and reported to the caller rather than buffered.
 */
export const MAX_CHANNEL_LINE_CHARS = 1_000_000;

// ---- exclusive workspace lock ------------------------------------------------------------

export interface WorkLock {
  release(): void;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** One local supervisor per work root. Returns null while another live process holds it. */
export function acquireWorkLock(root: string): WorkLock | null {
  const path = join(root, ".work.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, `${process.pid}\n`);
      closeSync(fd);
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          try {
            if (readFileSync(path, "utf-8").trim() === String(process.pid)) unlinkSync(path);
          } catch {
            // already gone
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let holder = NaN;
      try { holder = Number(readFileSync(path, "utf-8").trim()); } catch { continue; }
      if (Number.isInteger(holder) && holder > 0 && pidAlive(holder)) return null;
      try { unlinkSync(path); } catch { /* another process took it over first */ }
    }
  }
  return null;
}

// ---- generation fence ----------------------------------------------------------------------

export class StaleGenerationError extends Error {
  constructor(workId: string, expected: number, actual: number | null) {
    super(`stale writer for work ${workId}: generation ${expected}, current ${actual ?? "unknown"}`);
    this.name = "StaleGenerationError";
  }
}

/** Throws unless `generation` is the work's current one. Called before any host write or publication. */
export function assertCurrentGeneration(store: WorkStore, workId: string, generation: number): void {
  const work = store.getWork(workId);
  if (!work || work.generation !== generation) throw new StaleGenerationError(workId, generation, work?.generation ?? null);
}
