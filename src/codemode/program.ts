/**
 * The `program` work tool (anima #901, part of #414 and #427): one model-written script on psychoscript, run in a
 * supervised child so that the supervisor can kill it at the deadline.
 *
 * The child (`program-child.ts`) is granted the four inner functions and nothing else. Each inner call is one line
 * the child writes on a Unix socket inside the work's temporary directory; the host answers it by running the same
 * code a direct tool call runs, so a script can do nothing a direct call cannot. The host bounds the program's wall
 * time, the number of inner calls and the captured output, and kills the child when any of them is exceeded.
 */

import { existsSync, lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderToolDefinition } from "../providers/interface";
import { SANDBOX_BINARY, sandboxCommand, sanitizedEnv } from "../work/sandbox";
import { spawnSession, type SessionHandle } from "../work/supervisor";


export interface ProgramConfig {
  enabled: boolean;
  /** Wall limit of one program; the child is killed at it. Default 60,000 ms. */
  timeoutMs?: number;
  /** Inner tool calls allowed in one program. Default 50. */
  maxInnerCalls?: number;
  /** Characters of program output kept. Default 20,000. */
  maxOutputChars?: number;
}

export interface ProgramCall { name: string; args: Record<string, unknown>; signal?: AbortSignal }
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
  /** Runs one inner call through the existing direct tool path. */
  callTool: (call: ProgramCall) => Promise<ProgramInnerResult>;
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
const MAX_LINE_CHARS = 1_000_000;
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
  // The child imports psychoscript at load; without the package it would crash on every call.
  try {
    import.meta.resolve("psychoscript");
  } catch {
    return "the program tool needs the psychoscript package, which is not installed";
  }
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

/**
 * The signal one inner call runs under: it aborts with the program, and also when the child exits. `AbortSignal.any`
 * takes signals only, so the exit promise cannot be passed to it; it is bridged through a controller the caller
 * releases once the call settles.
 */
export function innerCallSignal(programSignal: AbortSignal, exited: Promise<unknown>): { signal: AbortSignal; release(): void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (programSignal.aborted) abort();
  else programSignal.addEventListener("abort", abort, { once: true });
  void exited.then(abort, abort);
  return {
    signal: controller.signal,
    release() { programSignal.removeEventListener("abort", abort); },
  };
}

const TRUNCATED = "\n…[output truncated]";
export const bounded = (text: string, cap: number) =>
  (text.length > cap ? `${text.slice(0, Math.max(0, cap - TRUNCATED.length))}${TRUNCATED}`.slice(0, cap) : text);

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

/** Lines from the child, in order, with a bounded buffer; `next` resolves null once the connection is gone. */
export function makeInbox() {
  const decoder = new TextDecoder();
  const lines: string[] = [];
  const waiting: Array<(line: string | null) => void> = [];
  let closed = false;
  let buffer = "";
  const deliver = () => {
    while (waiting.length > 0) {
      if (lines.length > 0) waiting.shift()!(lines.shift()!);
      else if (closed) waiting.shift()!(null);
      else return;
    }
  };
  return {
    feed(chunk: Uint8Array) {
      buffer += decoder.decode(chunk, { stream: true });
      if (buffer.length > MAX_LINE_CHARS) {
        // Keep only what follows the last newline; with none, drop it all so the buffer stays bounded.
        const cut = buffer.lastIndexOf("\n");
        buffer = cut >= 0 ? buffer.slice(cut + 1) : "";
        if (buffer.length > MAX_LINE_CHARS) buffer = "";
      }
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        lines.push(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
      }
      deliver();
    },
    close() { if (buffer) lines.push(buffer); buffer = ""; closed = true; deliver(); },
    next(): Promise<string | null> {
      if (lines.length > 0) return Promise.resolve(lines.shift()!);
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => { waiting.push(resolve); deliver(); });
    },
  };
}

interface Channel { reply(line: string): void; end(): void }

/**
 * A one-shot Unix socket between host and child, inside the work's temporary directory (the only socket grant a work
 * tool has). Resolves with the channel once the child connects.
 */
function listenOnce(path: string, inbox: ReturnType<typeof makeInbox>): { close(): void; accepted: Promise<Channel> } {
  let settle!: (channel: Channel) => void;
  const accepted = new Promise<Channel>((resolve) => { settle = resolve; });
  let opened = false;
  const server = Bun.listen({
    unix: path,
    socket: {
      data(_socket, chunk) { inbox.feed(chunk); },
      open(socket) {
        opened = true;
        settle({
          reply: (line) => { try { socket.write(`${line}\n`); } catch { /* the child is gone */ } },
          end: () => { try { socket.end(); } catch { /* already closed */ } },
        });
      },
      close() { inbox.close(); if (!opened) settle({ reply: () => {}, end: () => {} }); },
      error() { inbox.close(); if (!opened) settle({ reply: () => {}, end: () => {} }); },
    },
  });
  return { close: () => { try { server.stop(true); } catch { /* already stopped */ } }, accepted };
}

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

  const inbox = makeInbox();
  const { close, accepted } = listenOnce(socketPath, inbox);
  let handle: SessionHandle;
  try {
    handle = spawnSession({
      argv: sandboxCommand(
        { writableRoots: [options.root], denyReadRoots: options.denyReadRoots, unixSocketRoot: options.tmp },
        [process.execPath, CHILD, socketPath],
        options.sandboxBinary ?? SANDBOX_BINARY,
      ),
      cwd: options.tree,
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
  const programAbort = new AbortController();
  const programSignal = programAbort.signal;
  let aborted = false;
  const stopProgram = async (): Promise<boolean> =>
    (await handle.stopAndProve({ graceMs: 200 }).catch(() => null))?.proven === true;
  const onProgramAbort = () => { aborted = true; programAbort.abort(); void stopProgram(); };
  if (options.signal) {
    if (options.signal.aborted) onProgramAbort();
    else options.signal.addEventListener("abort", onProgramAbort, { once: true });
  }

  let calls = 0;
  let done: Request | null = null;
  let overLimit = false;
  try {
    const channel = await Promise.race([accepted, handle.exited.then(() => null)]);
    if (channel) {
      channel.reply(JSON.stringify({ script, timeoutMs: Math.max(1_000, timeoutMs - 2_000), maxOutputBytes: 10_000 }));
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
        // The deadline already bounds the child's wall time; here we bound an in-flight inner call so a tool that
        // ignores its own signal cannot keep writing after the program is reported stopped.
        const inner = innerCallSignal(programSignal, handle.exited);
        let result: ProgramInnerResult;
        try {
          result = await Promise.race([
            options.callTool({ name: request.name, args, signal: inner.signal }),
            handle.exited.then(() => ({ text: "Error: program exited before this inner call completed", ok: false })),
          ]);
        } finally {
          inner.release();
        }
        if (programSignal.aborted) {
          channel.reply(JSON.stringify({ t: "result", id: request.id, text: "Error: program stopped", ok: false }));
          break;
        }
        channel.reply(JSON.stringify({ t: "result", id: request.id, text: bounded(result.text, maxOutput), ok: result.ok }));
      }
    }

    // Over the inner-call limit the child is still waiting for an answer: stop it now, never wait for its deadline.
    if (overLimit) {
      const proven = await stopProgram();
      return `Error: program made more than ${maxCalls} tool calls${proven ? " and was stopped" : "; could not confirm the child stopped"}`;
    }
    const exit = await handle.exited;
    if (exit.timedOut) {
      const proven = await stopProgram();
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
    options.signal?.removeEventListener("abort", onProgramAbort);
    close();
    try { unlinkSync(socketPath); } catch { /* the child or the system already removed it */ }
  }
}
