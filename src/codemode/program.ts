/**
 * The `program` work tool (anima #901, part of #414 and #427): one model-written script on psychoscript, run in a
 * supervised child so that the supervisor can kill it at the deadline.
 *
 * The child (`program-child.ts`) is granted the four inner functions and nothing else. Each inner call is one line
 * the child writes on a Unix socket inside the work's temporary directory; the host answers it by running the same
 * code a direct tool call runs, so a script can do nothing a direct call cannot. The host bounds the program's wall
 * time, the number of inner calls and the captured output, and kills the child when any of them is exceeded.
 */

import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderToolDefinition } from "../providers/interface";
import { SANDBOX_BINARY, sandboxCommand, sanitizedEnv } from "../work/sandbox";
import { spawnSession, type SessionHandle } from "../work/supervisor";
import { listenProgramSocket, makeLineStream } from "./socket-lines";

export interface ProgramConfig {
  enabled: boolean;
  /** Wall limit of one program; the child is killed at it. Default 60,000 ms. */
  timeoutMs?: number;
  /** Inner tool calls allowed in one program. Default 50. */
  maxInnerCalls?: number;
  /** Characters of program output kept. Default 20,000. */
  maxOutputChars?: number;
}

export interface ProgramCall { name: string; args: Record<string, unknown> }
export interface ProgramInnerResult { text: string; ok: boolean }

export interface RunProgramOptions {
  script: string;
  config: ProgramConfig;
  root: string;
  tree: string;
  tmp: string;
  home: string;
  denyReadRoots: string[];
  parentEnv: Record<string, string | undefined>;
  /**
   * Runs one inner call through the existing direct tool path. The signal is aborted when the program deadline expires
   * while the call is still running, so the direct tool stops its own child instead of outliving the program.
   */
  callTool: (call: ProgramCall, signal?: AbortSignal) => Promise<ProgramInnerResult>;
  sandboxBinary?: string;
  signal?: AbortSignal;
  /** Receives the child handle so the caller can stop it with the rest of the session's processes. */
  onHandle?: (handle: SessionHandle) => void;
  onHandleDone?: (handle: SessionHandle) => void;
}

export const PROGRAM_TIMEOUT_MS = 60_000;
export const PROGRAM_MAX_INNER_CALLS = 50;
export const PROGRAM_MAX_OUTPUT_CHARS = 20_000;
const MAX_SCRIPT_CHARS = 20_000;
/**
 * The longest request line the host accepts from the child. A `write` of a large string is a legitimate call and one
 * JSON-escaped character can cost six on the wire, so the bound has to sit well above the largest content a script is
 * likely to build; it still caps what one child can make the host hold, whole line by whole line, never byte by byte.
 */
const MAX_REQUEST_CHARS = 8_000_000;
/**
 * How long the host waits for an aborted inner call to settle before it reports the timeout. The call's own sandboxed
 * child is signalled first; the program's `stop()` then sweeps the work root, so a survivor is still proven.
 */
const CALL_STOP_GRACE_MS = 2_000;
const INNER_TOOLS = new Set(["bash", "read", "write", "edit"]);
const CHILD = fileURLToPath(new URL("./program-child.ts", import.meta.url));

export const PROGRAM_DEFINITION: ProviderToolDefinition = {
  name: "program",
  description:
    "Run one short script on the confined interpreter psychoscript. The script may await bash({command}), " +
    "read({path, offset?, limit?}), write({path, content}) and edit({path, old_string, new_string}); each call takes " +
    "the same argument object as the direct tool of that name, runs exactly like it and returns the same text. Use " +
    "loops and conditions to save rounds. There " +
    "is no ambient file, network, process, timer or eval access. Numeric sort() is numeric; very long or nested " +
    "regular expressions may answer false. End the script with `return <value to report>`.",
  parameters: {
    type: "object",
    properties: {
      script: { type: "string", description: "The program body; it may use top-level await and must end with `return <value>`" },
    },
    required: ["script"],
  },
};

/**
 * True when a release number is at least `min`, compared as numbers rather than as strings. Kept here instead of
 * importing the qualification module, whose top-level psychoscript import would then reach every work tool.
 */
export function atLeast(version: string, min: readonly number[] = [1, 4, 0]): boolean {
  const parts = version.split(".").map((part) => Number.parseInt(part, 10));
  for (let index = 0; index < min.length; index += 1) {
    const have = parts[index] ?? 0;
    const need = min[index] ?? 0;
    if (have !== need) return have > need;
  }
  return true;
}

/** The reason this runtime cannot host the tool, or null when it can. */
export function programRuntimeProblem(version: string = Bun.version): string | null {
  if (!atLeast(version)) return `the program tool needs Bun 1.4 or newer (this runtime is ${version})`;
  // The child is a source file next to this module. A bundle without it must not offer a tool that cannot run.
  if (!existsSync(CHILD)) return "the program tool's child entry is missing from this build";
  return null;
}

/**
 * The operator switch: `ANIMA_WORK_PROGRAM=1` (or `true`) turns the tool on; anything else leaves it off, so an
 * absent variable means identical behaviour to before the tool existed.
 */
export function programConfigFromEnv(env: Record<string, string | undefined>): ProgramConfig | undefined {
  const raw = env.ANIMA_WORK_PROGRAM;
  return raw === "1" || raw === "true" ? { enabled: true } : undefined;
}

const bounded = (text: string, cap: number) => (text.length > cap ? `${text.slice(0, cap)}\n…[output truncated]` : text);

const clamp = (value: number, min: number, max: number) =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : min;

interface Request {
  t?: string;
  id?: number;
  name?: string;
  arguments?: string;
  ok?: boolean;
  value?: string;
  error?: string;
}

function parseRequest(line: string): Request | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed && typeof parsed === "object" ? (parsed as Request) : null;
  } catch {
    return null;
  }
}

/**
 * Runs one inner call under the program deadline. At the deadline the call is aborted, not merely abandoned: the
 * direct tool receives the abort and stops its own sandboxed child, so no child process outlives the program.
 *
 * Exported for its own test: it needs no psychoscript, only that the abort reaches the call and that the answer does
 * not wait on a call that ignores it.
 */
export function callBeforeDeadline<T>(
  start: (signal: AbortSignal) => Promise<T>,
  deadline: number,
  onLate: () => void,
): Promise<T | null> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) { onLate(); return Promise.resolve(null); }
  const controller = new AbortController();
  const work = start(controller.signal);
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const atDeadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      onLate();
      // Abort before giving up on the promise: the tool stops its own sandboxed child, and only then does this
      // resolve, so "timed out and stopped" is reported after that child is gone rather than while it still runs.
      controller.abort();
      void settleWithin(work, CALL_STOP_GRACE_MS).then(() => resolve(null));
    }, remaining);
  });
  // A call that answers while it is being stopped still counts as expired: the deadline passed, and its text is not a
  // result the program asked for in time.
  return Promise.race([work.then((value) => (expired ? null : value)), atDeadline])
    .finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * Waits for an aborted call to settle, but never longer than `ms`: a child that ignores its abort must not keep the
 * program's answer waiting. The program's own stop sweeps the work root afterwards, so a survivor is still proven.
 */
const settleWithin = (work: Promise<unknown>, ms: number): Promise<void> =>
  Promise.race([
    work.then(() => {}, () => {}),
    new Promise<void>((resolve) => { setTimeout(resolve, ms); }),
  ]);

export async function runProgram(options: RunProgramOptions): Promise<string> {
  const script = options.script;
  if (script.length > MAX_SCRIPT_CHARS) return `Error: program script is longer than ${MAX_SCRIPT_CHARS} characters`;
  const timeoutMs = clamp(options.config.timeoutMs ?? PROGRAM_TIMEOUT_MS, 1_000, 120_000);
  const maxCalls = clamp(options.config.maxInnerCalls ?? PROGRAM_MAX_INNER_CALLS, 1, 200);
  const maxOutput = clamp(options.config.maxOutputChars ?? PROGRAM_MAX_OUTPUT_CHARS, 256, 60_000);

  // The temporary directory is the only writable root a socket may live in; a symlink is never accepted as a grant.
  try {
    const tmp = lstatSync(options.tmp);
    if (tmp.isSymbolicLink() || !tmp.isDirectory()) return "Error: program needs the work temporary directory as a real directory";
  } catch {
    return "Error: program needs the work temporary directory";
  }
  const socketPath = join(options.tmp, `program-${process.pid}-${Math.random().toString(36).slice(2, 10)}.sock`);

  // A dropped request line still gets an answer when its id can be read, so the child is not left waiting. Only a
  // line whose call cannot be named is a protocol fault that ends the program.
  let unansweredOverflow = false;
  let replyOverflow: (head: string) => void = () => { unansweredOverflow = true; };
  const inbox = makeLineStream({ maxChars: MAX_REQUEST_CHARS, onOverflow: (head) => replyOverflow(head) });
  // Only the connection carrying this nonce is read; anything else that reaches the socket is refused and closed.
  const nonce = randomBytes(12).toString("hex");
  const { close, accepted, flushed } = listenProgramSocket(socketPath, inbox, nonce);
  let handle: SessionHandle;
  try {
    handle = spawnSession({
      argv: sandboxCommand(
        { writableRoots: [options.root], denyReadRoots: options.denyReadRoots, unixSocketRoot: options.tmp },
        [process.execPath, CHILD, socketPath],
        options.sandboxBinary ?? SANDBOX_BINARY,
      ),
      cwd: options.tree,
      // The nonce proves which connection is the program's own child. It travels on the child's standard input, not on
      // its command line, because any process in the sandbox can read another's argument list but not its pipes.
      stdin: nonce,
      env: sanitizedEnv(options.parentEnv, { home: options.home, tmp: options.tmp }),
      root: options.root,
      deadlineMs: timeoutMs,
      captureChars: maxOutput,
    });
  } catch (error) {
    close();
    return `Error: program could not start: ${error instanceof Error ? error.message : String(error)}`;
  }

  options.onHandle?.(handle);
  let aborted = false;
  const onAbort = () => { aborted = true; void handle.stopAndProve({ graceMs: 200 }); };
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  }
  const stop = async (): Promise<boolean> =>
    (await handle.stopAndProve({ graceMs: 200 }).catch(() => null))?.proven === true;

  let calls = 0;
  let done: Request | null = null;
  let overLimit = false;
  let timedOut = false;
  const deadline = Date.now() + timeoutMs;
  try {
    const channel = await Promise.race([accepted, handle.exited.then(() => null)]);
    if (channel) {
      channel.reply(JSON.stringify({ script, timeoutMs: Math.max(1_000, timeoutMs - 2_000), maxOutputBytes: 10_000 }));
      replyOverflow = (head) => {
        const id = /"id"\s*:\s*(\d+)/.exec(head)?.[1];
        if (id === undefined) { unansweredOverflow = true; return; }
        channel.reply(JSON.stringify({
          t: "result", id: Number(id), ok: false,
          text: `Error: the call was longer than ${MAX_REQUEST_CHARS} characters and was not run`,
        }));
      };
      for (;;) {
        const line = await inbox.next();
        if (line === null) break;
        const request = parseRequest(line);
        if (request === null) continue;
        if (request.t === "done") { done = request; channel.end(); break; }
        if (request.t !== "call" || typeof request.id !== "number" || typeof request.name !== "string") continue;
        if (!INNER_TOOLS.has(request.name)) {
          channel.reply(JSON.stringify({ t: "result", id: request.id, text: `Error: unknown tool ${request.name}`, ok: false }));
          continue;
        }
        calls += 1;
        if (calls > maxCalls) {
          overLimit = true;
          channel.end();
          break;
        }
        let args: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(request.arguments ?? "{}");
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
        } catch { /* the direct path reports invalid arguments itself */ }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          timedOut = true;
          channel.reply(JSON.stringify({ t: "result", id: request.id, text: "Error: program timed out", ok: false }));
          channel.end();
          break;
        }
        const result = await callBeforeDeadline(
          (inner) => options.callTool({ name: request.name, args }, inner),
          deadline,
          () => { timedOut = true; },
        );
        if (result === null) {
          channel.reply(JSON.stringify({ t: "result", id: request.id, text: "Error: program timed out", ok: false }));
          channel.end();
          break;
        }
        channel.reply(JSON.stringify({ t: "result", id: request.id, text: bounded(result.text, maxOutput), ok: result.ok }));
      }
    }

    // Over the inner-call limit the child is still waiting for an answer: stop it now, never wait for its deadline.
    if (overLimit) {
      const proven = await stop();
      return `Error: program made more than ${maxCalls} tool calls${proven ? " and was stopped" : "; could not confirm the child stopped"}`;
    }
    if (timedOut) {
      const proven = await stop();
      return `Error: program timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s${proven ? " and stopped" : "; could not confirm the child stopped"}`;
    }
    if (unansweredOverflow) {
      const proven = await stop();
      return `Error: program sent a line longer than ${MAX_REQUEST_CHARS} characters${proven ? " and was stopped" : "; could not confirm the child stopped"}`;
    }
    const exit = await handle.exited;
    if (exit.timedOut) {
      const proven = await stop();
      return `Error: program timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s${proven ? " and stopped" : "; could not confirm the child stopped"}`;
    }
    if (aborted) return "Error: program aborted and stopped";
    const out = await handle.output;
    if (done === null) {
      const text = bounded(out.text.trim(), maxOutput);
      return `Error: program exited without a result (exit code ${exit.code})${text ? `\n${text}` : ""}`;
    }
    if (done.ok !== true) return `Error: program failed: ${typeof done.error === "string" ? done.error : "unknown error"}`;
    const note = calls > 0 ? `\n[${calls} tool call${calls === 1 ? "" : "s"}]` : "";
    return bounded(`${done.value ?? "null"}${note}${out.truncated ? "\n…[output truncated]" : ""}`, maxOutput);
  } finally {
    options.onHandleDone?.(handle);
    options.signal?.removeEventListener("abort", onAbort);
    await flushed(1_000);
    close();
    try { unlinkSync(socketPath); } catch { /* the child or the system already removed it */ }
  }
}