/**
 * The `exec` tool (rfcclub/anima#273): one programmable tool that runs a short TypeScript script which calls the
 * host's own tools as typed async functions (`tools.read`, `tools.edit`, `tools.bash`, ...).
 *
 * Three properties hold for every run:
 *
 * - **Nothing runs on a type error.** The script is checked against the signatures of the tools this session grants
 *   before the guest is started, so a mistake costs a tool result, not a side effect.
 * - **Every call is the direct call.** The guest can reach only the granted functions, and the host runs each of them
 *   through the same path a direct tool call takes (same agent, cwd, session, policy and refusals), records it, and
 *   appends it to the returned trace.
 * - **The guest is confined and killable.** The script runs on psychoscript inside a supervised child (see
 *   `exec-child.ts`): no ambient file, network, process, timer or `eval` access, and the host kills the child at the
 *   deadline. The interpreter's own limit fires first with a grace window, so the logs and the calls made so far
 *   survive a timeout instead of being lost with the process.
 */

import { existsSync, lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SANDBOX_BINARY, sandboxCommand, sanitizedEnv } from "../work/sandbox";
import { spawnSession, type SessionHandle } from "../work/supervisor";
import type { ProviderToolDefinition } from "../providers/interface";
import {
  formatTypeErrors,
  guestSource,
  typeCheckScript,
  type GrantedToolSignature,
} from "./typecheck";

export const EXEC_TOOL = "exec";

/** A script is short by design: it replaces a handful of tool rounds, not a program. */
export const MAX_SCRIPT_CHARS = 20_000;
/** Inner calls allowed in one script. */
export const MAX_INNER_CALLS = 50;
/** Characters of the script's returned value kept. */
export const MAX_RESULT_CHARS = 16_000;
/** Characters of console output kept. */
export const MAX_LOG_CHARS = 4_000;
/** Default wall limit of one script. */
export const EXEC_TIMEOUT_MS = 30_000;
/** Time reserved between the interpreter's own deadline and the host's kill, so a timed-out run can still report. */
const TIMEOUT_GRACE_MS = 2_000;

export interface ExecConfig {
  enabled: boolean;
  /** Wall limit of one script; the child is killed past it. Default 30,000 ms. */
  timeoutMs?: number;
  /** Inner tool calls allowed in one script. Default 50. */
  maxInnerCalls?: number;
  /** Characters of the returned value kept. Default 16,000. */
  maxResultChars?: number;
}

/**
 * The operator switch: `ANIMA_WORK_EXEC=1` (or `true`) turns the tool on. Anything else leaves it off, so an absent
 * variable means the tool list is identical to the one before it existed.
 */
export function execConfigFromEnv(env: Record<string, string | undefined>): ExecConfig | undefined {
  const raw = env.ANIMA_WORK_EXEC;
  return raw === "1" || raw === "true" ? { enabled: true } : undefined;
}

/** The tools a script may call: a signature the checker uses, and the direct call the host runs for it. */
export interface ExecToolGrant {
  signature: GrantedToolSignature;
  /** Runs one call exactly like a direct tool call; a refusal is `ok: false` with the direct call's text. */
  call(args: Record<string, unknown>, signal?: AbortSignal): Promise<{ text: string; ok: boolean }>;
}

export interface ExecCallRecord {
  /** 1-based order inside this script. */
  index: number;
  tool: string;
  ok: boolean;
  chars: number;
  /** The refusal text of a failed call, identical to what a direct call returns. */
  error?: string;
}

/** What the model reads back: one structured value, not only text. */
export interface ExecResult {
  ok: boolean;
  /** The script's returned value, serialized, cut at the cap. Absent when the script failed before returning. */
  result?: unknown;
  /** Console output, so a timed-out or failed run still shows what it produced. */
  logs: string;
  /** Every call the script made, in order, including refused ones. */
  calls: ExecCallRecord[];
  /** Set when the script did not finish: `timeout`, `aborted` or `error`. */
  stopped?: "timeout" | "aborted" | "error";
  error?: string;
}

const CHILD = fileURLToPath(new URL("./exec-child.ts", import.meta.url));

/** True when every part of a release number is at least the matching part of `min`, compared as numbers. */
export function atLeast(version: string, min: readonly number[] = [1, 4, 0]): boolean {
  const parts = version.split(".").map((part) => Number.parseInt(part, 10));
  for (let index = 0; index < min.length; index += 1) {
    const have = parts[index] ?? 0;
    const need = min[index] ?? 0;
    if (have !== need) return have > need;
  }
  return true;
}

/**
 * The reason this runtime cannot host the tool, or null when it can. psychoscript needs Bun 1.4, and a bundle must
 * carry the child entry: offering a tool that cannot run is worse than not offering it.
 */
export function execRuntimeProblem(version: string = Bun.version): string | null {
  if (!atLeast(version)) return `the exec tool needs Bun 1.4 or newer (this runtime is ${version})`;
  if (!existsSync(CHILD)) return "the exec tool's guest entry is missing from this build";
  return null;
}
// biome-ignore lint/suspicious/noRedeclare: force recompile probe
export const _execRuntimeProbe = execRuntimeProblem();

/** The tool definition, built from the granted signatures so the model sees the real surface. */
export function execDefinition(grants: readonly ExecToolGrant[]): ProviderToolDefinition {
  const names = grants.map((grant) => grant.signature.name);
  const surface = grants
    .map((grant) => `- tools.${grant.signature.name}(${grant.signature.parameters}) -> ${grant.signature.returns ?? "ToolResult"}: ${grant.signature.description}`)
    .join("\n");
  return {
    name: EXEC_TOOL,
    description:
      "Run one short TypeScript script that calls this session's tools as typed async functions, so several calls " +
      "cost one round instead of one per call. The script is type-checked before anything runs, may use top-level " +
      "await, `Promise.all` and loops, and must end with `return <value to report>`. Each call takes the same " +
      "argument object as the direct tool of that name and runs exactly like it, under the same policy; a refused " +
      "call resolves to `{ ok: false, text }` instead of throwing, so check `ok`. There is no ambient file, network, " +
      "process, timer or eval access: the only way out is the granted functions below. Console output is returned " +
      "with the result, including when the script times out.\n" +
      `Granted functions:\n${surface || "(none)"}`,
    parameters: {
      type: "object",
      properties: {
        script: {
          type: "string",
          description:
            "The script body. Top-level `await` is allowed and it must end with `return <value>`. " +
            `Available: ${names.join(", ") || "(none)"}.`,
        },
      },
      required: ["script"],
    },
  };
}

const bounded = (text: string, cap: number) =>
  text.length > cap ? `${text.slice(0, cap)}\n…[truncated ${text.length - cap} characters]` : text;

const clamp = (value: number, min: number, max: number) =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : min;

const message = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "the script failed";

export interface RunExecOptions {
  script: string;
  grants: readonly ExecToolGrant[];
  config: ExecConfig;
  /** The work tree the child runs in (its cwd), and the root it may write under. */
  root: string;
  tree: string;
  tmp: string;
  home: string;
  denyReadRoots?: string[];
  parentEnv: Record<string, string | undefined>;
  signal?: AbortSignal;
  sandboxBinary?: string;
  /** Receives each tool call before it runs, so the caller can record the call with its parent script. */
  onCall?: (record: ExecCallRecord) => void;
  /** Receives the child handle so the caller can stop it with the rest of the session's processes. */
  onHandle?: (handle: SessionHandle) => void;
  onHandleDone?: (handle: SessionHandle) => void;
  /**
   * How the guest process is started. The default goes through the work write boundary; a caller that already runs
   * under its own boundary (or a test on a host without `sandbox-exec`) supplies the plain argv instead.
   */
  spawnArgv?: (argv: string[]) => string[];
}

interface Request {
  t?: string;
  id?: number;
  name?: string;
  arguments?: string;
  ok?: boolean;
  value?: unknown;
  error?: string;
  kind?: string;
  logs?: string;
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
function makeInbox() {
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
      if (buffer.length > 1_000_000) buffer = buffer.slice(buffer.lastIndexOf("\n") + 1);
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        lines.push(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
      }
      deliver();
    },
    close() {
      if (buffer) lines.push(buffer);
      buffer = "";
      closed = true;
      deliver();
    },
    next(): Promise<string | null> {
      if (lines.length > 0) return Promise.resolve(lines.shift()!);
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => { waiting.push(resolve); deliver(); });
    },
  };
}

interface Channel { reply(line: string): void; end(): void }

/**
 * A one-shot Unix socket between host and guest, inside the work's temporary directory (the only socket grant a work
 * tool has). Resolves with the channel once the guest connects.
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
          reply: (line) => { try { socket.write(`${line}\n`); } catch { /* the guest is gone */ } },
          end: () => { try { socket.end(); } catch { /* already closed */ } },
        });
      },
      close() { inbox.close(); if (!opened) settle({ reply: () => {}, end: () => {} }); },
      error() { inbox.close(); if (!opened) settle({ reply: () => {}, end: () => {} }); },
    },
  });
  return { close: () => { try { server.stop(true); } catch { /* already stopped */ } }, accepted };
}

/**
 * Run one script. Never throws: a refusal, a type error, a timeout and a failing script all come back as a structured
 * `ExecResult` with `ok: false`, so the model reads one shape whatever happened.
 */
export async function runExec(options: RunExecOptions): Promise<ExecResult> {
  process.stderr.write("DBG-runExec-start\n");
  const script = options.script;
  const failed = (error: string, extra: Partial<ExecResult> = {}): ExecResult =>
    ({ ok: false, logs: "", calls: [], error, ...extra });

  if (typeof script !== "string") return failed("script must be a string");
  if (script.length > MAX_SCRIPT_CHARS) return failed(`script is longer than ${MAX_SCRIPT_CHARS} characters`);
  if (script.trim() === "") return failed("script is empty");

  // A type error is reported before the guest is started, so no tool runs on a script that cannot work.
  const check = typeCheckScript(script, options.grants.map((grant) => grant.signature));
  if (!check.ok) return failed(`the script has a type error and nothing ran:\n${formatTypeErrors(check.errors)}`);

  const timeoutMs = clamp(options.config.timeoutMs ?? EXEC_TIMEOUT_MS, 1_000, 300_000);
  const maxCalls = clamp(options.config.maxInnerCalls ?? MAX_INNER_CALLS, 1, 500);
  const maxResult = clamp(options.config.maxResultChars ?? MAX_RESULT_CHARS, 256, 64_000);

  // The temporary directory is the only writable root a socket may live in; a symlink is never accepted as a grant.
  try {
    const tmp = lstatSync(options.tmp);
    if (tmp.isSymbolicLink() || !tmp.isDirectory()) return failed("exec needs the work temporary directory as a real directory");
  } catch {
    return failed("exec needs the work temporary directory");
  }
  const socketPath = join(options.tmp, `exec-${process.pid}-${Math.random().toString(36).slice(2, 10)}.sock`);

  const grants = new Map(options.grants.map((grant) => [grant.signature.name, grant]));
  const calls: ExecCallRecord[] = [];
  const inbox = makeInbox();
  const { close, accepted } = listenOnce(socketPath, inbox);

  const argv = [process.execPath, CHILD, socketPath];
  const spawnArgv = options.spawnArgv
    ? options.spawnArgv(argv)
    : sandboxCommand(
        {
          writableRoots: [options.root],
          ...(options.denyReadRoots ? { denyReadRoots: options.denyReadRoots } : {}),
          unixSocketRoot: options.tmp,
        },
        argv,
        options.sandboxBinary ?? SANDBOX_BINARY,
      );

  let handle: SessionHandle;
  try {
    handle = spawnSession({
      argv: spawnArgv,
      cwd: options.tree,
      env: sanitizedEnv(options.parentEnv, { home: options.home, tmp: options.tmp }),
      root: options.root,
      deadlineMs: timeoutMs,
      captureChars: MAX_LOG_CHARS,
    });
  } catch (error) {
    close();
    return failed(`exec could not start: ${message(error)}`);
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

  let overLimit = false;
  let done: Request | null = null;
  const partial = (): ExecResult => ({
    ok: false, logs: "", calls: [...calls],
    ...(done?.error !== undefined ? { error: done.error } : {}),
  });

  try {
    const channel = await Promise.race([accepted, handle.exited.then(() => null)]);
    if (channel) {
      // The interpreter's own limit fires before the host's kill, so a timed-out run still reports its logs and calls.
      channel.reply(JSON.stringify({
        source: guestSource(script),
        toolNames: [...grants.keys()],
        timeoutMs: Math.max(1_000, timeoutMs - TIMEOUT_GRACE_MS),
        maxOutputBytes: Math.min(maxResult, MAX_RESULT_CHARS),
      }));
      for (;;) {
        const line = await inbox.next();
        if (line === null) break;
        const request = parseRequest(line);
        if (request === null) continue;
        if (request.t === "done") { done = request; channel.end(); break; }
        if (request.t !== "call" || typeof request.id !== "number" || typeof request.name !== "string") continue;
        const grant = grants.get(request.name);
        if (!grant) {
          // The checker already refused an unknown name; this is the runtime belt to that brace.
          channel.reply(JSON.stringify({ t: "result", id: request.id, text: `Error: unknown tool ${request.name}`, ok: false }));
          continue;
        }
        if (calls.length >= maxCalls) { overLimit = true; channel.end(); break; }
        let args: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(request.arguments ?? "{}");
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
        } catch { /* the direct call reports invalid arguments itself */ }
        const text = await grant.call(args, options.signal);
        const record: ExecCallRecord = {
          index: calls.length + 1,
          tool: request.name,
          ok: text.ok,
          chars: text.text.length,
          ...(text.ok ? {} : { error: text.text }),
        };
        calls.push(record);
        // Recorded with the parent script before the guest sees the answer, so the audit cannot miss a call.
        options.onCall?.(record);
        channel.reply(JSON.stringify({
          t: "result", id: request.id, text: bounded(text.text, maxResult), ok: text.ok,
        }));
      }
    }

    if (overLimit) {
      const proven = await stop();
      return {
        ...partial(),
        stopped: "error",
        error: `the script made more than ${maxCalls} tool calls${proven ? " and was stopped" : "; could not confirm the guest stopped"}`,
      };
    }

    const exit = await handle.exited;
    if (exit.timedOut) {
      const proven = await stop();
      return {
        ...partial(),
        stopped: "timeout",
        error: `the script timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s${proven ? " and was stopped" : "; could not confirm the guest stopped"}`,
      };
    }
    if (aborted) return { ...partial(), stopped: "aborted", error: "the script was aborted and stopped" };
    const out = await handle.output;
    process.stderr.write("DBG exit=" + JSON.stringify(exit) + " done=" + JSON.stringify(done) + " out=" + JSON.stringify(out.text.slice(0,300)) + "\n");
    if (done === null) {
      const text = bounded(out.text.trim(), MAX_LOG_CHARS);
      return {
        ...partial(),
        stopped: "error",
        error: `the script exited without a result (exit code ${exit.code})${text ? `\n${text}` : ""}`,
      };
    }
    const logs = bounded(typeof done.logs === "string" ? done.logs : "", MAX_LOG_CHARS);
    if (done.ok !== true) {
      const kind = typeof done.kind === "string" ? done.kind : "";
      const timedOut = kind === "TimeoutExceeded";
      return {
        ok: false,
        logs,
        calls: [...calls],
        stopped: timedOut ? "timeout" : kind === "AbortError" ? "aborted" : "error",
        error: typeof done.error === "string" ? done.error : "the script failed",
      };
    }
    return { ok: true, result: done.value ?? null, logs, calls: [...calls] };
  } catch (error) {
    return { ...partial(), stopped: "error", error: message(error) };
  } finally {
    options.onHandleDone?.(handle);
    options.signal?.removeEventListener("abort", onAbort);
    close();
    try { unlinkSync(socketPath); } catch { /* the guest or the system already removed it */ }
  }
}

/** The model-facing text: the structured result as JSON, so a caller reads fields instead of parsing prose. */
export function formatExecResult(result: ExecResult): string {
  return JSON.stringify(result);
}
