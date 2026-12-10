/**
 * Opt-in Code Mode for agent turns (rfcclub/anima#70): one `anima_exec` call runs a short multi-step
 * program and returns only the derived value, so several tool calls collapse into one provider round.
 *
 * The program is data, never evaluated source: a small deterministic interpreter over a fixed read-only
 * surface. Every tool step goes through `executeTool` with the caller's agent, cwd, session and policy, so
 * `checkPolicy`, `checkSecretsPath`, `checkBroadScan` and the violation log apply exactly as for a direct
 * call. Nothing here claims OS-level isolation.
 */

import type { ProviderToolCall } from "../providers/interface";
import type { ToolPolicy } from "../config/types";
import { executeTool, type ExecuteToolOptions } from "./executor";

/** The only tools a program may call. Read-only by construction; still intersected with `allowedTools`. */
export const CODE_MODE_SURFACE = ["read", "grep", "glob"] as const;
export const CODE_MODE_TOOL = "anima_exec";

/** Bounds: a program is short, its saved values are cut, and the returned value is cut. */
export const MAX_PROGRAM_CHARS = 16_000;
export const MAX_STEPS = 32;
export const MAX_SAVED_CHARS = 8_000;
export const MAX_RESULT_CHARS = 20_000;

export interface CodeModeTraceEntry {
  op: "tool" | "pick" | "join";
  tool?: string;
  /** False when the step's call was refused by the policy layer. */
  allowed: boolean;
  chars: number;
  /** A refused step's error text, identical to what a direct call would have returned. */
  error?: string;
}

export interface CodeModeResult {
  result: string;
  trace: CodeModeTraceEntry[];
}

type Step = Record<string, unknown>;

/** A refusal is text, like every other tool result: the model sees `Error: ...` and nothing ran unbounded. */
class CodeModeError extends Error {}

function fail(message: string): never {
  throw new CodeModeError(message);
}

/** Validate the whole program before any step runs, so an invalid tail cannot leave half a program executed. */
function parseProgram(raw: unknown): { steps: Step[]; result?: string } {
  if (typeof raw === "string") {
    if (raw.length > MAX_PROGRAM_CHARS) fail(`program is longer than ${MAX_PROGRAM_CHARS} characters`);
    try {
      raw = JSON.parse(raw);
    } catch {
      fail("could not parse program arguments");
    }
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail("program must be an object");
  const program = raw as Record<string, unknown>;
  const steps = program.steps;
  if (!Array.isArray(steps) || steps.length === 0) fail("program needs a non-empty steps array");
  if (steps.length > MAX_STEPS) fail(`program has more than ${MAX_STEPS} steps`);
  if (program.result !== undefined && typeof program.result !== "string") fail("result must name a saved value");
  for (const [index, step] of steps.entries()) {
    if (typeof step !== "object" || step === null || Array.isArray(step)) fail(`step ${index + 1} must be an object`);
    const s = step as Step;
    if (typeof s.tool === "string") {
      if (!(CODE_MODE_SURFACE as readonly string[]).includes(s.tool)) {
        fail(`step ${index + 1}: tool ${s.tool} is not in the read-only surface (${CODE_MODE_SURFACE.join(", ")})`);
      }
      if (typeof s.args !== "object" || s.args === null || Array.isArray(s.args)) fail(`step ${index + 1}: args must be an object`);
    } else if (typeof s.pick === "string" || Array.isArray(s.pick)) {
      const inputs = typeof s.pick === "string" ? [s.pick] : s.pick;
      if (inputs.length === 0 || inputs.some((name) => typeof name !== "string")) fail(`step ${index + 1}: pick needs saved names`);
      if (typeof s.where !== "string") fail(`step ${index + 1}: pick needs a where pattern`);
      try {
        new RegExp(s.where);
      } catch {
        fail(`step ${index + 1}: where is not a valid regular expression`);
      }
    } else if (Array.isArray(s.join)) {
      if (s.join.some((name) => typeof name !== "string")) fail(`step ${index + 1}: join needs saved names`);
      if (s.sep !== undefined && typeof s.sep !== "string") fail(`step ${index + 1}: sep must be a string`);
    } else {
      fail(`step ${index + 1}: expected a tool, pick or join step`);
    }
    if (s.save !== undefined && typeof s.save !== "string") fail(`step ${index + 1}: save must be a name`);
  }
  return { steps: steps as Step[], result: program.result as string | undefined };
}

/** Replace `{{name}}` in a string argument with a saved value (bounded, already cut). */
function substitute(value: unknown, saved: Map<string, string>): unknown {
  if (typeof value === "string") {
    return value.replace(/\{\{([A-Za-z0-9_.-]+)\}\}/g, (match, name: string) => saved.get(name) ?? match);
  }
  if (Array.isArray(value)) return value.map((item) => substitute(item, saved));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, saved)]));
  }
  return value;
}

function savedValue(value: string): string {
  return value.length > MAX_SAVED_CHARS ? `${value.slice(0, MAX_SAVED_CHARS)}\n[truncated ${value.length - MAX_SAVED_CHARS} characters]` : value;
}

function savedNames(step: Step): string[] {
  if (typeof step.pick === "string") return [step.pick];
  if (Array.isArray(step.pick)) return step.pick as string[];
  return Array.isArray(step.join) ? (step.join as string[]) : [];
}

function readSaved(saved: Map<string, string>, name: string, index: number): string {
  const value = saved.get(name);
  if (value === undefined) fail(`step ${index + 1}: no saved value named ${name}`);
  return value;
}

export interface CodeModeOptions {
  cwd?: string;
  sessionId?: string;
  signal?: AbortSignal;
  agentName?: string;
  memoryStore?: ExecuteToolOptions["memoryStore"];
  contextEngine?: ExecuteToolOptions["contextEngine"];
  webChatClient?: ExecuteToolOptions["webChatClient"];
  policy: ToolPolicy | null;
  logViolation?: ExecuteToolOptions["logViolation"];
  logCommand?: ExecuteToolOptions["logCommand"];
  commandTimeoutMs?: number;
}

/** Run one program. Returns the model-facing text; a refusal is `Error: ...` rather than a throw. */
export async function runCodeMode(args: Record<string, unknown>, opts: CodeModeOptions): Promise<string> {
  try {
    // Off by default: the tool only runs when the agent lists it, exactly like the auto guard's check.
    const allowed = opts.policy?.allowedTools;
    if (!allowed?.includes(CODE_MODE_TOOL)) {
      fail(`tool ${CODE_MODE_TOOL} not in allowedTools for this agent`);
    }
    const { steps, result } = parseProgram(args.program ?? { steps: args.steps });
    const saved = new Map<string, string>();
    const trace: CodeModeTraceEntry[] = [];
    let last = "";

    for (const [index, step] of steps.entries()) {
      if (opts.signal?.aborted) fail(`aborted before step ${index + 1}`);
      const save = typeof step.save === "string" ? step.save : undefined;
      if (typeof step.tool === "string") {
        // Policy parity: the surface is intersected with the agent's own list, then the call runs through
        // executeTool with the same policy, agent and cwd as a direct call.
        if (allowed && !allowed.includes(step.tool)) {
          fail(`step ${index + 1}: tool ${step.tool} not in allowedTools for this agent`);
        }
        const stepArgs = substitute(step.args, saved) as Record<string, unknown>;
        const text = await executeTool({ id: `anima_exec-${index + 1}`, name: step.tool, arguments: JSON.stringify(stepArgs) }, {
          cwd: opts.cwd, sessionId: opts.sessionId, signal: opts.signal, agentName: opts.agentName,
          memoryStore: opts.memoryStore, contextEngine: opts.contextEngine, webChatClient: opts.webChatClient,
          policy: opts.policy, logViolation: opts.logViolation, logCommand: opts.logCommand,
          commandTimeoutMs: opts.commandTimeoutMs,
        });
        const refused = text.startsWith("Error:");
        trace.push({
          op: "tool", tool: step.tool, allowed: !refused, chars: text.length, ...(refused ? { error: text } : {}),
        });
        last = savedValue(text);
      } else if (step.pick !== undefined) {
        const pattern = new RegExp(String(step.where));
        // read and grep prefix each line with `N\t`; the derived value is the line's content.
        const lines = savedNames(step).flatMap((name) => readSaved(saved, name, index).split("\n")
          .map((line) => line.replace(/^\d+\t/, "")));
        last = savedValue(lines.filter((line) => pattern.test(line)).join("\n"));
        trace.push({ op: "pick", allowed: true, chars: last.length });
      } else {
        const sep = typeof step.sep === "string" ? step.sep : "\n";
        last = savedValue(savedNames(step).map((name) => readSaved(saved, name, index)).join(sep));
        trace.push({ op: "join", allowed: true, chars: last.length });
      }
      if (save) saved.set(save, last);
    }

    const key = result ?? (typeof steps[steps.length - 1]?.save === "string" ? steps[steps.length - 1]!.save as string : undefined);
    if (key !== undefined) last = readSaved(saved, key, steps.length);
    const value: CodeModeResult = {
      result: last.length > MAX_RESULT_CHARS ? `${last.slice(0, MAX_RESULT_CHARS)}\n[truncated ${last.length - MAX_RESULT_CHARS} characters]` : last,
      trace,
    };
    return JSON.stringify(value);
  } catch (error) {
    if (error instanceof CodeModeError) return `Error: ${error.message}`;
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Route an `anima_exec` call; kept here so the executor switch stays one line. */
export function codeModeCall(call: ProviderToolCall, opts: CodeModeOptions): Promise<string> {
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(call.arguments) as Record<string, unknown>;
  } catch {
    return Promise.resolve(`Error: could not parse tool arguments: ${call.arguments}`);
  }
  return runCodeMode(args, opts);
}
