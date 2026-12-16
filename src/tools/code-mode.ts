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

/** Bounds: a program is short, its saved values are cut, and its total materialized work is capped. The
 *  total budget is what stops a program from amplifying a saved value into a huge scan/filter/join. */
export const MAX_PROGRAM_CHARS = 16_000;
export const MAX_STEPS = 32;
export const MAX_SAVED_CHARS = 8_000;
/** The returned value is always a saved value, so one cap covers both; a larger result cap would be dead. */
export const MAX_RESULT_CHARS = MAX_SAVED_CHARS;
export const MAX_WHERE_CHARS = 256;
export const MAX_TOTAL_CHARS = 500_000;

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
  /** False when any step was refused: the derived value alone would hide a partly-failed program. */
  ok: boolean;
  /** 1-based indices of the refused steps; a refused step saves nothing. */
  refused: number[];
  trace: CodeModeTraceEntry[];
}

type Step = Record<string, unknown>;

/** A refusal is text, like every other tool result: the model sees `Error: ...` and nothing ran unbounded. */
class CodeModeError extends Error {}

function fail(message: string): never {
  throw new CodeModeError(message);
}

/** The caller's actual arguments, serialized so the size bound covers what the provider really sent. */
function programText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  try {
    return JSON.stringify(raw) ?? "";
  } catch {
    fail("could not parse program arguments");
  }
}

/** Validate the whole program before any step runs, so an invalid tail cannot leave half a program executed. */
function parseProgram(raw: unknown): { steps: Step[]; result?: string } {
  // Bound the raw input first, whatever its form: the published schema sends `steps` as a parsed object,
  // so checking only a string program would let an oversized object through to the interpreter.
  if (programText(raw).length > MAX_PROGRAM_CHARS) {
    fail(`program is longer than ${MAX_PROGRAM_CHARS} characters`);
  }
  if (typeof raw === "string") {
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
      if (s.where.length > MAX_WHERE_CHARS) fail(`step ${index + 1}: where is longer than ${MAX_WHERE_CHARS} characters`);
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

/** What substitution will materialize, computed without building it, so the budget is charged first. */
function substitutionCost(value: unknown, saved: Map<string, string>): number {
  if (typeof value === "string") {
    let cost = value.length;
    for (const match of value.matchAll(/\{\{([A-Za-z0-9_.-]+)\}\}/g)) {
      const replacement = saved.get(match[1]!);
      if (replacement !== undefined) cost += replacement.length - match[0].length;
    }
    return cost;
  }
  if (Array.isArray(value)) return value.reduce<number>((sum, item) => sum + substitutionCost(item, saved), 0);
  if (typeof value === "object" && value !== null) {
    return Object.values(value).reduce<number>((sum, item) => sum + substitutionCost(item, saved), 0);
  }
  return 0;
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

/** Cumulative materialization budget: charged before substitution, filtering and joining run. */
class Budget {
  private spent = 0;

  charge(chars: number): void {
    this.spent += chars;
    if (this.spent > MAX_TOTAL_CHARS) fail(`program expanded beyond ${MAX_TOTAL_CHARS} characters`);
  }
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

/**
 * A bounded matcher: the pattern is a literal line match, with optional `^` and `$` anchors and nothing
 * else. No regular-expression engine runs over untrusted input, so matching is linear and a step cannot
 * block the turn's cancellation between steps.
 */
function lineMatcher(where: string): (line: string) => boolean {
  const anchoredStart = where.startsWith("^");
  const rest = anchoredStart ? where.slice(1) : where;
  const anchoredEnd = rest.endsWith("$");
  const literal = anchoredEnd ? rest.slice(0, -1) : rest;
  if (anchoredStart && anchoredEnd) return (line) => line === literal;
  if (anchoredStart) return (line) => line.startsWith(literal);
  if (anchoredEnd) return (line) => line.endsWith(literal);
  return (line) => line.includes(literal);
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
    // The provider's real arguments, so the top-level `result` selector survives alongside `steps`.
    const { steps, result } = parseProgram(args.program ?? args);
    const saved = new Map<string, string>();
    const trace: CodeModeTraceEntry[] = [];
    const budget = new Budget();
    let last = "";

    /** Refused steps, 1-based, so the structured result flags a partial program instead of only the trace. */
    const refused: number[] = [];

    for (const [index, step] of steps.entries()) {
      if (opts.signal?.aborted) fail(`aborted before step ${index + 1}`);
      const save = typeof step.save === "string" ? step.save : undefined;
      if (typeof step.tool === "string") {
        // Policy parity: the surface is intersected with the agent's own list, then the call runs through
        // executeTool with the same policy, agent and cwd as a direct call.
        if (allowed && !allowed.includes(step.tool)) {
          fail(`step ${index + 1}: tool ${step.tool} not in allowedTools for this agent`);
        }
        // Charge the expanded argument size before substitution builds it, then run the step.
        budget.charge(substitutionCost(step.args, saved));
        const stepArgs = substitute(step.args, saved) as Record<string, unknown>;
        const text = await executeTool({ id: `anima_exec-${index + 1}`, name: step.tool, arguments: JSON.stringify(stepArgs) }, {
          cwd: opts.cwd, sessionId: opts.sessionId, signal: opts.signal, agentName: opts.agentName,
          memoryStore: opts.memoryStore, contextEngine: opts.contextEngine, webChatClient: opts.webChatClient,
          policy: opts.policy, logViolation: opts.logViolation, logCommand: opts.logCommand,
          commandTimeoutMs: opts.commandTimeoutMs,
        });
        const wasRefused = text.startsWith("Error:");
        // Materialized tool output counts against the same budget: 32 unbounded reads cannot add up to a
        // multi-megabyte program just because each one is cut on the way into a saved value.
        budget.charge(text.length);
        trace.push({
          op: "tool", tool: step.tool, allowed: !wasRefused, chars: text.length, ...(wasRefused ? { error: text } : {}),
        });
        // A refusal is an error, not data: it stays in the trace and never enters a saved value, so a later
        // `pick`/`join`/`result` cannot return `Error: ...` as if the model had read it from a file.
        if (wasRefused) {
          refused.push(index + 1);
          continue;
        }
        last = savedValue(text);
      } else if (step.pick !== undefined) {
        const matches = lineMatcher(String(step.where));
        const parts = savedNames(step).map((name) => readSaved(saved, name, index));
        // Charging before the split, scan and filter bounds the work, not just its output.
        budget.charge(parts.reduce((sum, part) => sum + part.length, 0) + parts.length);
        // read and grep prefix each line with `N\t`; the derived value is the line's content.
        const lines = parts.flatMap((part) => part.split("\n").map((line) => line.replace(/^\d+\t/, "")));
        const kept: string[] = [];
        for (const [lineIndex, line] of lines.entries()) {
          if (lineIndex % 256 === 0 && opts.signal?.aborted) fail(`aborted during step ${index + 1}`);
          if (matches(line)) kept.push(line);
        }
        last = savedValue(kept.join("\n"));
        trace.push({ op: "pick", allowed: true, chars: last.length });
      } else {
        const sep = typeof step.sep === "string" ? step.sep : "\n";
        const parts = savedNames(step).map((name) => readSaved(saved, name, index));
        budget.charge(parts.reduce((sum, part) => sum + part.length, 0) + sep.length * Math.max(0, parts.length - 1));
        last = savedValue(parts.join(sep));
        trace.push({ op: "join", allowed: true, chars: last.length });
      }
      if (save) saved.set(save, last);
    }

    const lastSave = steps[steps.length - 1]?.save;
    // Fall back to the last step's value only when it was actually saved: a refused final step saves nothing,
    // and an implicit selector must not turn that into a lookup error over a name the program never wrote.
    const key = result ?? (typeof lastSave === "string" && saved.has(lastSave) ? lastSave : undefined);
    if (key !== undefined) last = readSaved(saved, key, steps.length);
    const value: CodeModeResult = {
      result: last.length > MAX_RESULT_CHARS ? `${last.slice(0, MAX_RESULT_CHARS)}\n[truncated ${last.length - MAX_RESULT_CHARS} characters]` : last,
      ok: refused.length === 0,
      refused,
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
  // Bound the raw argument text before parsing it, so an oversized payload is refused without allocating it.
  if (call.arguments.length > MAX_PROGRAM_CHARS) {
    return Promise.resolve(`Error: program is longer than ${MAX_PROGRAM_CHARS} characters`);
  }
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(call.arguments) as Record<string, unknown>;
  } catch {
    return Promise.resolve(`Error: could not parse tool arguments: ${call.arguments}`);
  }
  return runCodeMode(args, opts);
}
