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

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SANDBOX_BINARY, sandboxCommand, sanitizedEnv } from "../work/sandbox";
import { spawnSession, type SessionHandle } from "../work/supervisor";
import type { ProviderToolDefinition } from "../providers/interface";
import {
  formatTypeErrors,
  guestSource,
  typeCheckScript,
  compilerResolvable,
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

/**
 * The guest entry, next to this module. From source that is `exec-child.ts`; in the deployed bundle it is the
 * `exec-child.js` the build emits beside `server.js`, because a bundle carries no TypeScript sources. The first
 * entry that exists wins, so the same code works from `src/` and from `~/.anima/dist/`.
 */
const CHILD_CANDIDATES = ["./exec-child.ts", "./exec-child.js"].map(
  (relative) => fileURLToPath(new URL(relative, import.meta.url)),
);

/** The guest entry that exists in this build, or the source path when none does (so the reason names it). */
function childEntry(): string {
  return CHILD_CANDIDATES.find((path) => existsSync(path)) ?? CHILD_CANDIDATES[0]!;
}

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
  if (!existsSync(childEntry())) return "the exec tool's guest entry is missing from this build";
  // The checker is the kernel: without the compiler a script could not be checked before it runs, which is the one
  // property the tool exists for. Offering it anyway would run unchecked model code.
  if (!compilerResolvable()) return "the exec tool needs the TypeScript compiler, which this build does not carry";
  return null;
}

/**
 * Whether this session offers the tool: the operator turned it on *and* this runtime can host it. Every gate uses this
 * one answer, so a direct `exec` call is refused exactly where the tool is absent from the model's list, and the
 * policy never names a tool this host cannot run.
 */
export function execOffered(config: ExecConfig | undefined): boolean {
  return config?.enabled === true && execRuntimeProblem() === null;
}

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
  /** One streamed console line (`t: "log"`), kept by the host so a hard kill cannot lose it. */
  text?: string;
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
 * Run one script. Never throws: a refusal, a type error, a timeout and a failing script all come back as a structured
 * `ExecResult` with `ok: false`, so the model reads one shape whatever happened.
 */
export async function runExec(options: RunExecOptions): Promise<ExecResult> {
  const script = options.script;
  const failed = (error: string, extra: Partial<ExecResult> = {}): ExecResult =>
    ({ ok: false, logs: "", calls: [], error, ...extra });

  if (typeof script !== "string") return failed("script must be a string");
  if (script.length > MAX_SCRIPT_CHARS) return failed(`script is longer than ${MAX_SCRIPT_CHARS} characters`);
  if (script.trim() === "") return failed("script is empty");

  // A type error is reported before the guest is started, so no tool runs on a script that cannot work.
  const check = await typeCheckScript(script, options.grants.map((grant) => grant.signature));
  if (!check.ok) {
    // A missing compiler is a limitation of this build, not a mistake in the script: say which, so the model does
    // not rewrite a correct script to fix a tool that cannot run here.
    if (!check.unavailable) return failed(`the script has a type error and nothing ran:\n${formatTypeErrors(check.errors)}`);
    return failed(`exec cannot run here: ${check.errors[0]?.message ?? "the TypeScript compiler is not available"}`);
  }

  const timeoutMs = clamp(options.config.timeoutMs ?? EXEC_TIMEOUT_MS, 1_000, 300_000);
  const maxCalls = clamp(options.config.maxInnerCalls ?? MAX_INNER_CALLS, 1, 500);
  const maxResult = clamp(options.config.maxResultChars ?? MAX_RESULT_CHARS, 256, 64_000);

  const grants = new Map(options.grants.map((grant) => [grant.signature.name, grant]));
  const calls: ExecCallRecord[] = [];
  // A line over the bound is dropped, not buffered: the host must not hold what one child can make it hold.

  let handle: SessionHandle;
  const argv = [process.execPath, childEntry()];
  try {
    handle = spawnSession({
      argv: options.spawnArgv
        ? options.spawnArgv(argv)
        : sandboxCommand(
            {
              writableRoots: [options.root],
              ...(options.denyReadRoots ? { denyReadRoots: options.denyReadRoots } : {}),
              unixSocketRoot: options.tmp,
            },
            argv,
            options.sandboxBinary ?? SANDBOX_BINARY,
          ),
      cwd: options.tree,
      env: sanitizedEnv(options.parentEnv, { home: options.home, tmp: options.tmp }),
      root: options.root,
      deadlineMs: timeoutMs,
      captureChars: MAX_LOG_CHARS,
      // The guest speaks newline-delimited JSON over the standard streams: no socket, so nothing else in the
      // sandbox can reach the channel, and these are the streams a supervised child already carries.
      channel: true,
    });
  } catch (error) {
    return failed(`exec could not start: ${message(error)}`);
  }

  options.onHandle?.(handle);
  let aborted = false;
  // The abort handler is installed only after the handle exists, so an already-aborted session signal cannot reach an
  // unassigned handle. The child was spawned just above, so the stop always has something to stop here.
  const onAbort = () => {
    aborted = true;
    // A rejecting stop is only a failure to prove cessation, which the result reports; it is never an unhandled one.
    void handle.stopAndProve({ graceMs: 200 }).catch(() => null);
  };
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  }
  const stop = async (): Promise<boolean> =>
    (await handle.stopAndProve({ graceMs: 200 }).catch(() => null))?.proven === true;

  let overLimit = false;
  let done: Request | null = null;
  // A function read of `done`, so a narrowed local view cannot hide a later assignment made by `drain`.
  const doneRequest = (): Request | null => done;
  // Resolves when the child is gone or the deadline passes, whatever stopped it, so an outstanding tool call can be
  // abandoned: the interpreter's own limit can fire while the host still waits on that call, and the child then exits
  // cleanly having sent nothing on the channel, so a clean exit is not a reason to wait for the tool.
  const deadlineAt = Date.now() + timeoutMs;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    deadlineTimer = setTimeout(() => resolve(null), Math.max(0, deadlineAt - Date.now()));
  });
  const gone = Promise.race([handle.exited.then(() => null), expired]);
  // The channel is opened before anything is written, so the drain below and the main loop read the same stream.
  const reader = handle.lines();
  // Console output arrives one `log` line per call as well as in the final `done`, so a run the host kills outright
  // still leaves behind everything it printed before the kill. The bound is the same one the result carries.
  let streamedLogs = "";
  /** Appends one streamed log line, keeping the total inside the console bound. */
  const keepLog = (text: string): void => {
    if (streamedLogs.length >= MAX_LOG_CHARS) return;
    const kept = text.length > MAX_LOG_CHARS - streamedLogs.length ? text.slice(0, MAX_LOG_CHARS - streamedLogs.length) : text;
    streamedLogs = streamedLogs === "" ? kept : `${streamedLogs}\n${kept}`;
  };
  /** Reads the rest of the channel, keeping a final `done` line and any output if the child sent them before it stopped. */
  const drain = async (): Promise<void> => {
    for (;;) {
      const line = await reader.next();
      if (line === null) return;
      const request = parseRequest(line);
      if (request === null) continue;
      if (request.t === "log" && typeof request.text === "string") keepLog(request.text);
      if (request.t === "done") done = request;
    }
  };
  // Console output survives every host-side stop: the lines streamed so far, or the `done` line the child sent before it
  // stopped, and the calls made so far are always in the trace, so a timed-out or limited run still shows its work.
  const partial = (): ExecResult => {
    const answer = doneRequest();
    const logs = bounded(
      streamedLogs !== "" ? streamedLogs : typeof answer?.logs === "string" ? answer.logs : "",
      MAX_LOG_CHARS,
    );
    return { ok: false, logs, calls: [...calls], ...(answer?.error !== undefined ? { error: answer.error } : {}) };
  };

  try {
    const config = JSON.stringify({
      source: await guestSource(script),
      toolNames: [...grants.keys()],
      timeoutMs: Math.max(1_000, timeoutMs - TIMEOUT_GRACE_MS),
      maxOutputBytes: Math.min(maxResult, MAX_RESULT_CHARS),
      maxLogChars: MAX_LOG_CHARS,
    });
    // The child waits for one configuration line, then its reads resolve one per line.
    const write = (line: string) => { handle.writeLine(line); };
    write(config);
    for (;;) {
      const line = await reader.next();
      if (line === null) break;
      const request = parseRequest(line);
      if (request === null) continue;
      if (request.t === "log") { if (typeof request.text === "string") keepLog(request.text); continue; }
      if (request.t === "done") { done = request; break; }
      if (request.t !== "call" || typeof request.id !== "number" || typeof request.name !== "string") continue;
      const grant = grants.get(request.name);
      if (!grant) {
        // The checker already refused an unknown name; this is the runtime belt to that brace.
        write(JSON.stringify({ t: "result", id: request.id, text: `Error: unknown tool ${request.name}`, ok: false }));
        continue;
      }
      if (calls.length >= maxCalls) { overLimit = true; break; }
      let args: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(request.arguments ?? "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
      } catch { /* the direct call reports invalid arguments itself */ }
      // A grant that never answers must not outlive the deadline: the child is killed at it, and this call is
      // abandoned as soon as the child is gone, so the host reports the timeout instead of waiting for the tool. The
      // call gets its own signal, linked to the session's, so abandoning it cancels the work it started instead of
      // letting its side effect land after the model was told the run had stopped.
      const callController = new AbortController();
      const linkOuter = () => callController.abort();
      if (options.signal?.aborted) callController.abort();
      else options.signal?.addEventListener("abort", linkOuter, { once: true });
      let text: { text: string; ok: boolean } | null;
      try {
        text = await Promise.race([grant.call(args, callController.signal), gone]);
      } finally {
        options.signal?.removeEventListener("abort", linkOuter);
      }
      if (text === null) {
        // The call is abandoned, not answered: cancel it, and record it before answering so the trace and the audit
        // show the call whose result the run never got, rather than an empty list a retry would apply twice. The
        // wording does not assume a deadline: the same path serves an abort and a child that exited early.
        callController.abort();
        const abandoned: ExecCallRecord = {
          index: calls.length + 1,
          tool: request.name,
          ok: false,
          chars: 0,
          error: "abandoned: the run stopped before this call answered, so it may have run",
        };
        calls.push(abandoned);
        options.onCall?.(abandoned);
        // The child is gone (or the deadline passed) while this call was outstanding. Whatever it managed to send
        // before it stopped is still on the channel, and it is what tells a deadline from a crash, so read to the
        // end before answering.
        await drain();
        const exit = await handle.exited;
        if (aborted) return { ...partial(), stopped: "aborted", error: "the script was aborted and stopped" };
        if (doneRequest()?.kind === "TimeoutExceeded" || exit.timedOut || Date.now() >= deadlineAt) {
          const proven = await stop();
          return {
            ...partial(),
            stopped: "timeout",
            error: `the script timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s while a tool call was running${proven ? " and was stopped" : "; could not confirm the guest stopped"}`,
          };
        }
        return { ...partial(), stopped: "error", error: `the script exited (code ${exit.code}) while a tool call was running` };
      }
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
      write(JSON.stringify({ t: "result", id: request.id, text: bounded(text.text, maxResult), ok: text.ok }));
    }

    if (overLimit) {
      // The guest is blocked on the unanswered call, so reading to the end first would wait for its deadline. Stop it,
      // then read what it had already sent from the closed channel.
      const proven = await stop();
      await drain();
      return {
        ...partial(),
        stopped: "error",
        error: `the script reached the limit of ${maxCalls} tool calls${proven ? " and was stopped" : "; could not confirm the guest stopped"}`,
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
    // The guest sends its value as JSON text, so the model reads a structured value rather than a string that
    // happens to hold JSON. A truncated or non-JSON value stays text.
    let result: unknown = done.value ?? null;
    if (typeof result === "string") {
      try {
        result = JSON.parse(result);
      } catch {
        /* a truncated or non-JSON value is reported as the text it is */
      }
    }
    return { ok: true, result, logs, calls: [...calls] };
  } catch (error) {
    return { ...partial(), stopped: "error", error: message(error) };
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    options.onHandleDone?.(handle);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

/** The model-facing text: the structured result as JSON, so a caller reads fields instead of parsing prose. */
export function formatExecResult(result: ExecResult): string {
  return JSON.stringify(result);
}
