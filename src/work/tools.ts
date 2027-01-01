/**
 * The tools a work session offers its model (anima #135, WL-10): bash, read, write and edit. Each call runs as its own
 * supervised child under the write boundary (see sandbox.ts), with only the sanitised environment, in the work's
 * tree. Nothing here runs in the host process on the model's behalf, so a path trick or a symlink cannot make the
 * host write outside the work root. A failing call is reported as text; none of these functions throws.
 */

import { lstatSync } from "node:fs";
import type { LoopHostTools } from "../agents/loop";
import type { ProviderToolCall, ProviderToolDefinition } from "../providers/interface";
import { bashCommandRecord, defaultLogCommand, defaultLogViolation, type PolicyViolationRecord, type ToolCommandRecord } from "../tools/executor";
import { checkBroadScan, checkFullSuite, checkKillByName } from "../tools/policy-enforcer";
import { sandboxCommand, sanitizedEnv, SANDBOX_BINARY } from "./sandbox";
import { spawnSession, sweepRoot, type SessionHandle, type StopResult } from "./supervisor";
import { CODE_MAP_DEFINITION, type FoveaAction, type FoveaConfig } from "./fovea";
import { runFoveaLogged, type CodeMapRunRecord } from "./code-map-log";
import { executePluginTool, prepareWorkPlugins, type WorkPluginsConfig } from "../plugins/runner";
import { formatInvalidPathForm, WORK_KEY_ERRORS } from "./tool-errors";
import {
  EXEC_TOOL,
  execDefinition,
  execOffered,
  execRuntimeProblem,
  formatExecResult,
  runExec,
  type ExecCallRecord,
  type ExecConfig,
  type ExecToolGrant,
} from "../codemode/exec";
import { PROGRAM_DEFINITION, programRuntimeProblem, runProgram, type ProgramCall, type ProgramConfig } from "../codemode/program";

export interface WorkToolsInput {
  root: string;
  tree: string;
  tmp: string;
  home: string;
  denyReadRoots: string[];
  /** Wall limit of one tool call. */
  perCallMs: number;
  /** The process environment to filter; only an allow-list reaches the tools. */
  parentEnv: Record<string, string | undefined>;
  binary?: string;
  /** Characters of output kept per call. Default 60,000. */
  maxOutput?: number;
  /** The work's author, named in the command log and in a refusal. */
  agent?: string;
  /** Receives one record per bash call. Defaults to a JSON line on console.info, as in executeTool. */
  logCommand?: (record: ToolCommandRecord) => void;
  /** Receives a refused bash call. Defaults to a JSON line on console.warn, as in executeTool. */
  logViolation?: (record: PolicyViolationRecord) => void;
  /** Receives one record per code_map call. Defaults to a JSON line on console.info. */
  logCodeMap?: (record: CodeMapRunRecord) => void;
  /** The host's remote full-suite step. When set, the full_suite tool is offered; the session never sees its settings. */
  fullSuite?: (commit: string, signal?: AbortSignal) => Promise<string>;
  /** Optional opt-in read-only code_map tool via configured fovea binary. Off by default. */
  codeMap?: FoveaConfig;
  /** Optional opt-in sandboxed plugins loaded once for this work session. Off by default. */
  plugins?: WorkPluginsConfig;
  /** Optional opt-in `exec` tool (rfcclub/anima#273): one script that calls the tools above. Off by default. */
  exec?: ExecConfig;
  /** Receives each inner call of a script, so the caller can record it with its parent script. */
  execStep?: (record: ExecCallRecord) => void;
  /** Optional opt-in program tool (anima #901): one model-written script, each inner call through the tools above. */
  program?: ProgramConfig;
  /** Receives one log line when the program tool is configured but this runtime cannot host it. */
  logLine?: (line: string) => void;
  /** Opens a tool step for each inner call of a program; the returned callback closes it. */
  programStep?: (call: ProgramCall) => (ok: boolean) => void;
}

export interface WorkToolOutcome {
  text: string;
  ok: boolean;
}

export interface WorkTools extends LoopHostTools {
  /** Execute a tool call and return both the model-facing text and the structured execution outcome. */
  executeWithOutcome(call: ProviderToolCall, signal?: AbortSignal): Promise<WorkToolOutcome>;
  /** Stops anything still running from this session's tools and looks for strays in the work root. */
  stopAll(): Promise<StopResult>;
}

const def = (name: string, description: string, properties: Record<string, unknown>, required: string[]): ProviderToolDefinition => ({
  name, description, parameters: { type: "object", properties, required },
});

const DEFINITIONS: ProviderToolDefinition[] = [
  def("bash", "Run a shell command in the work tree and return its combined output. Writes are limited to this work's directory; Unix sockets are limited to its temporary directory and other network access is denied.", { command: { type: "string", description: "The shell command to run" } }, ["command"]),
  def("read", "Read a file (optionally a window of lines).", {
    path: { type: "string", description: "File path, relative to the work tree or absolute" },
    offset: { type: "number", description: "First line to return (1-based)" },
    limit: { type: "number", description: "Number of lines to return" },
  }, ["path"]),
  def("write", "Write content to a file in the work tree, replacing it.", {
    path: { type: "string", description: "File path, relative to the work tree" },
    content: { type: "string", description: "The full content" },
  }, ["path", "content"]),
  def("edit", "Replace the first occurrence of old_string with new_string in a file.", {
    path: { type: "string", description: "File path, relative to the work tree" },
    old_string: { type: "string", description: "Exact text to find" },
    new_string: { type: "string", description: "Text to put in its place" },
  }, ["path", "old_string", "new_string"]),
];

/** A relative path gets a `./` so a name that starts with a dash can never be read as an option. */
const operand = (path: string) => (path.startsWith("/") ? path : `./${path}`);

/**
 * Run with `bun -e`. Bun can exit 0 after an uncaught native error in `-e` code when it runs under the write
 * boundary (seen with a denied write), so the script never relies on an exit code: it catches everything and
 * prints `OK <n>`, `NOTFOUND` or `ERR <message>`, and the caller accepts only `OK`.
 */
const EDIT_SCRIPT = [
  "try{",
  "const fs=require('node:fs');",
  "const j=JSON.parse(fs.readFileSync(0,'utf8'));",
  "const t=fs.readFileSync(j.path,'utf8');",
  "const i=t.indexOf(j.old);",
  "if(i<0){console.log('NOTFOUND');process.exit(2)}",
  "fs.writeFileSync(j.path,t.slice(0,i)+j.new+t.slice(i+j.old.length));",
  "console.log('OK '+j.old.length)",
  "}catch(e){console.log('ERR '+(e&&e.message?e.message:String(e)));process.exit(3)}",
].join("");

/**
 * The offered tools. `program` is appended only when the operator enabled it and this runtime can host it; when it is
 * enabled but the Bun release is too old, one log line says why and the list is unchanged.
 */
function definitionsFor(
  input: WorkToolsInput,
  plugins: readonly ProviderToolDefinition[],
  execGrants: () => ExecToolGrant[],
): ProviderToolDefinition[] {
  const base = [
    ...DEFINITIONS,
    ...(input.codeMap?.enabled ? [CODE_MAP_DEFINITION] : []),
    ...plugins,
  ];
  const offered = [...base];
  if (input.fullSuite) {
    offered.push(def("full_suite", "Run the whole test suite for a commit on the host's build machine and return pass or fail with the failing test names. Use it instead of a bare bun test, which is refused here.", { commit: { type: "string", description: "Commit hash (7 to 40 hex digits); it must be reachable by the build machine" } }, ["commit"]));
  }
  if (input.program?.enabled) {
    const problem = programRuntimeProblem();
    if (problem !== null) input.logLine?.(`program tool is configured but not offered: ${problem}`);
    else offered.push(PROGRAM_DEFINITION);
  }
  if (input.exec?.enabled) {
    // `execOffered` also runs the runtime gate, so the answer here and the answer in a direct call are the same one.
    const problem = execRuntimeProblem();
    if (problem !== null) input.logLine?.(`exec tool is configured but not offered: ${problem}`);
    else offered.push(execDefinition(execGrants()));
  }
  return offered;
}

export function createWorkTools(input: WorkToolsInput): WorkTools {
  const binary = input.binary ?? SANDBOX_BINARY;
  const maxOutput = input.maxOutput ?? 60_000;
  const active = new Set<SessionHandle>();
  const plugins = prepareWorkPlugins(input.plugins);

  const run = async (argv: string[], opts: { stdin?: string; signal?: AbortSignal } = {}) => {
    // A prior tool may have removed tmp or replaced it with a file. Let a later tool repair it
    // under the default no-network profile; a symlink is never accepted as a socket grant.
    let unixSocketRoot: string | undefined;
    try {
      const tmp = lstatSync(input.tmp);
      if (tmp.isSymbolicLink()) throw new RangeError("work temporary directory must not be a symlink");
      if (tmp.isDirectory()) unixSocketRoot = input.tmp;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const handle = spawnSession({
      argv: sandboxCommand({ writableRoots: [input.root], denyReadRoots: input.denyReadRoots, unixSocketRoot }, argv, binary),
      cwd: input.tree,
      env: sanitizedEnv(input.parentEnv, { home: input.home, tmp: input.tmp }),
      root: input.root,
      deadlineMs: input.perCallMs,
      captureChars: maxOutput,
      ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
    });
    active.add(handle);
    let aborted = false;
    const onAbort = () => { aborted = true; void handle.stopAndProve({ graceMs: 200 }); };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      const exit = await handle.exited;
      const out = await handle.output;
      return { text: out.text, truncated: out.truncated, code: exit.code, timedOut: exit.timedOut, aborted };
    } finally {
      opts.signal?.removeEventListener("abort", onAbort);
      active.delete(handle);
    }
  };

  const describe = (r: Awaited<ReturnType<typeof run>>): string => {
    let text = r.text;
    if (r.truncated) text += "\n…[output truncated]";
    if (r.timedOut) text += `\n[timed out after ${Math.round(input.perCallMs / 1000)}s and stopped]`;
    else if (r.aborted) text += "\n[aborted: stopped by the host]";
    else if (r.code !== 0) text += `\n[exit code ${r.code}]`;
    return text;
  };

  const failed = (r: Awaited<ReturnType<typeof run>>) => r.code !== 0 || r.timedOut || r.aborted;

  /**
   * The functions the `exec` guest is granted: the four work tools, each dispatching through the same
   * `executeWithOutcome` path a direct call takes, so a script can do nothing a direct call cannot. The checked
   * signatures mirror the tool definitions above, so a script that reaches for anything else is a type error.
   */
  const execGrants = (): ExecToolGrant[] => [
    {
      signature: { name: "bash", description: "Run a shell command in the work tree.", parameters: "{ command: string }" },
      call: (a, s) => dispatch({ id: "exec-bash", name: "bash", arguments: JSON.stringify(a) }, s),
    },
    {
      signature: {
        name: "read", description: "Read a file (optionally a window of lines).",
        parameters: "{ path: string; offset?: number; limit?: number }",
      },
      call: (a, s) => dispatch({ id: "exec-read", name: "read", arguments: JSON.stringify(a) }, s),
    },
    {
      signature: {
        name: "write", description: "Write content to a file in the work tree.",
        parameters: "{ path: string; content: string }",
      },
      call: (a, s) => dispatch({ id: "exec-write", name: "write", arguments: JSON.stringify(a) }, s),
    },
    {
      signature: {
        name: "edit", description: "Replace the first occurrence of old_string with new_string.",
        parameters: "{ path: string; old_string: string; new_string: string }",
      },
      call: (a, s) => dispatch({ id: "exec-edit", name: "edit", arguments: JSON.stringify(a) }, s),
    },
  ];

  /** One inner call, through the same path a direct call takes; a refusal keeps the direct call's text. */
  const dispatch = async (call: ProviderToolCall, signal?: AbortSignal): Promise<{ text: string; ok: boolean }> => {
    const outcome = await executeWithOutcome(call, signal);
    return { text: outcome.text, ok: outcome.ok };
  };

  const runExecTool = async (args: Record<string, unknown>, signal?: AbortSignal): Promise<WorkToolOutcome> => {
    const script = typeof args.script === "string" ? args.script : "";
    const record = (entry: ExecCallRecord) => {
      // One audit line per inner call names its parent script, so a call inside `exec` is as visible as a direct one.
      (input.logCommand ?? defaultLogCommand)(bashCommandRecord(
        input.agent, input.tree,
        `exec:${entry.index} ${entry.tool} ${entry.ok ? "ok" : "refused"} ${entry.chars}ch`,
      ));
      input.execStep?.(entry);
    };
    const result = await runExec({
      script,
      grants: execGrants(),
      config: input.exec!,
      root: input.root, tree: input.tree, tmp: input.tmp, home: input.home,
      denyReadRoots: input.denyReadRoots, parentEnv: input.parentEnv, signal,
      sandboxBinary: binary,
      onCall: record,
      onHandle: (h) => active.add(h),
      onHandleDone: (h) => active.delete(h),
    });
    return { text: formatExecResult(result), ok: result.ok };
  };

  const executeWithOutcome = async (call: ProviderToolCall, signal?: AbortSignal): Promise<WorkToolOutcome> => {
    let args: Record<string, unknown>;
    try {
      const parsed = JSON.parse(call.arguments);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      args = parsed as Record<string, unknown>;
    } catch {
      return { text: `Error: invalid arguments for ${call.name}: expected a JSON object`, ok: false };
    }
    const str = (name: string): string | null => (typeof args[name] === "string" ? (args[name] as string) : null);
    try {
      switch (call.name) {
        case "bash": {
          const command = str("command");
          if (command === null) return { text: WORK_KEY_ERRORS.bash, ok: false };
          (input.logCommand ?? defaultLogCommand)(bashCommandRecord(input.agent, input.tree, command));
          // The sandbox confines writes, not reads: a scan of / or the owner's Library still makes macOS ask the
          // owner for access on behalf of the server. ~ here is the session's own home, so it is not a broad root.
          const scan = checkBroadScan({ tool: "bash", args: { command }, cwd: input.tree, shellHome: input.home });
          // It does not confine signals either: killing by name would reach the runtime and the other workers.
          const killed = scan.allowed ? checkKillByName({ tool: "bash", args: { command } }) : scan;
          // Nor may it run the whole suite here: that is the host's remote step (full_suite).
          const refused = killed.allowed ? checkFullSuite({ tool: "bash", args: { command } }) : killed;
          if (!refused.allowed) {
            (input.logViolation ?? defaultLogViolation)({
              event: "policy_violation", agent: input.agent, tool: "bash", target: refused.target, rule: refused.rule, reason: refused.reason, mode: "block",
            });
            return { text: `Error: policy violation (${refused.rule}): ${refused.reason}`, ok: false };
          }
          const r = await run(["bash", "-c", command], { signal });
          return { text: describe(r), ok: !failed(r) };
        }
        case "read": {
          const path = str("path");
          if (!path) return { text: WORK_KEY_ERRORS.read, ok: false };
          if (path.startsWith("file://")) return { text: formatInvalidPathForm("read", path), ok: false };
          const offset = typeof args.offset === "number" && args.offset > 0 ? Math.floor(args.offset) : 0;
          const limit = typeof args.limit === "number" && args.limit > 0 ? Math.floor(args.limit) : 100_000;
          const script = offset > 0 ? 'sed -n "${2},$(( $2 + $3 - 1 ))p" "$1"' : 'head -c 200000 "$1"';
          const r = await run(["sh", "-c", script, "sh", operand(path), String(offset), String(limit)], { signal });
          return failed(r)
            ? { text: `Error: ${describe(r).trim()}`, ok: false }
            : { text: r.text + (r.truncated ? "\n…[output truncated]" : ""), ok: true };
        }
        case "write": {
          const path = str("path");
          const content = str("content");
          if (!path) return { text: WORK_KEY_ERRORS.writePath, ok: false };
          if (path.startsWith("file://")) return { text: formatInvalidPathForm("write", path), ok: false };
          if (content === null) return { text: WORK_KEY_ERRORS.writeContent, ok: false };
          const r = await run(["sh", "-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "sh", operand(path)], { stdin: content, signal });
          return failed(r)
            ? { text: `Error: ${describe(r).trim()}`, ok: false }
            : { text: `wrote ${Buffer.byteLength(content)} bytes to ${path}`, ok: true };
        }
        case "edit": {
          const path = str("path");
          const oldString = str("old_string");
          const newString = str("new_string");
          if (!path || oldString === null || newString === null) return { text: WORK_KEY_ERRORS.edit, ok: false };
          if (path.startsWith("file://")) return { text: formatInvalidPathForm("edit", path), ok: false };
          const r = await run([process.execPath, "-e", EDIT_SCRIPT], { stdin: JSON.stringify({ path, old: oldString, new: newString }), signal });
          if (r.text.includes("NOTFOUND")) return { text: `Error: old_string not found in ${path}`, ok: false };
          // only an explicit OK is success; an exit code alone is not trusted here
          if (!/^OK \d+/m.test(r.text)) return { text: `Error: ${(describe(r).trim() || "edit did not complete").replace(/^ERR /, "")}`, ok: false };
          return { text: `edited ${path}: replaced ${oldString.length} characters`, ok: true };
        }
        case "full_suite": {
          if (!input.fullSuite) return { text: `Error: unknown tool ${call.name}`, ok: false };
          const commit = str("commit");
          if (commit === null) return { text: "Error: full_suite needs a commit string", ok: false };
          const text = await input.fullSuite(commit, signal);
          return { text, ok: text.startsWith("PASS") };
        }
        case "code_map": {
          if (!input.codeMap?.enabled) return { text: `Error: unknown tool ${call.name}`, ok: false };
          const text = await runFoveaLogged(
            {
              action: args.action as FoveaAction,
              query: args.query as string | undefined,
              base: args.base as string | undefined,
              tokens: args.tokens as number | undefined,
            },
            {
              config: input.codeMap, root: input.root, tree: input.tree, tmp: input.tmp, home: input.home,
              denyReadRoots: input.denyReadRoots, parentEnv: input.parentEnv, perCallMs: input.perCallMs,
              sandboxBinary: binary, signal,
              onHandle: (h) => active.add(h),
              onHandleDone: (h) => active.delete(h),
            },
            { caller: input.agent ?? "work", ...(input.logCodeMap ? { log: input.logCodeMap } : {}) },
          );
          return { text, ok: !text.startsWith("Error:") };
        }
        case EXEC_TOOL: {
          // The same gate the tool list uses: a runtime that cannot host the tool does not run it either, so a direct
          // call is refused wherever `exec` is absent from the model's surface.
          if (!execOffered(input.exec)) return { text: `Error: unknown tool ${call.name}`, ok: false };
          return await runExecTool(args, signal);
        }
        case "program": {
          const script = str("script");
          if (script === null) return { text: "Error: program needs a script string", ok: false };
          if (!input.program?.enabled) return { text: `Error: unknown tool ${call.name}`, ok: false };
          const text = await runProgram({
            script,
            config: input.program,
            root: input.root, tree: input.tree, tmp: input.tmp, home: input.home,
            denyReadRoots: input.denyReadRoots, parentEnv: input.parentEnv, sandboxBinary: binary,
            onHandle: (h) => active.add(h),
            onHandleDone: (h) => active.delete(h),
            callTool: async (inner) => {
              const close = input.programStep?.(inner);
              const outcome = await executeWithOutcome({ id: `${call.id}:${inner.name}`, name: inner.name, arguments: JSON.stringify(inner.args) }, inner.signal ?? signal);
              close?.(outcome.ok);
              return outcome;
            },
            ...(signal ? { signal } : {}),
          });
          return { text, ok: !text.startsWith("Error:") };
        }
        default: {
          const pluginEntry = plugins.tools.get(call.name);
          if (pluginEntry && input.plugins) {
            return await executePluginTool(pluginEntry, args, {
              config: input.plugins, root: input.root, tree: input.tree, tmp: input.tmp, home: input.home,
              denyReadRoots: input.denyReadRoots, parentEnv: input.parentEnv, perCallMs: input.perCallMs,
              maxOutput, agent: input.agent, sandboxBinary: binary, signal,
              onHandle: (h) => active.add(h),
              onHandleDone: (h) => active.delete(h),
            });
          }
          return { text: `Error: unknown tool ${call.name}`, ok: false };
        }
      }
    } catch (error) {
      return { text: `Error: ${call.name} could not run: ${error instanceof Error ? error.message : String(error)}`, ok: false };
    }
  };

  const execute = async (call: ProviderToolCall, signal?: AbortSignal): Promise<string> =>
    (await executeWithOutcome(call, signal)).text;

  return {
    definitions: definitionsFor(input, plugins.definitions, execGrants),
    execute,
    executeWithOutcome,
    async stopAll(): Promise<StopResult> {
      const results = await Promise.all([...active].map((handle) => handle.stopAndProve({ graceMs: 200 })));
      const sweep = await sweepRoot(input.root);
      const swept = [...results.flatMap((r) => r.swept), ...sweep.swept];
      const survivors = [...results.flatMap((r) => r.survivors), ...sweep.survivors];
      const proven = results.every((r) => r.proven) && sweep.checked && sweep.survivors.length === 0;
      return proven ? { proven, swept, survivors } : { proven, reason: "cessation-unproven", swept, survivors };
    },
  };
}
