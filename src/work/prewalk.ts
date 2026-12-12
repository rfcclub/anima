/**
 * Native prewalk for work sessions (rfcclub/anima#276).
 *
 * Keeps a single live session and transcript while running exploration on a stronger
 * walker model until a plan is recorded and the first successful mutation lands,
 * then swapping atomically between turns to a cheaper executor model.
 */

import type { ProviderToolCall, ProviderToolDefinition } from "../providers/interface";

export type PrewalkPhase = "walker" | "executor";

export interface PrewalkPlan {
  outcome: string;
  steps: string[];
  verification: string;
}

const MAX_PLAN_TEXT_CHARS = 1_000;
const MAX_PLAN_STEPS = 20;

export const RECORD_PLAN_DEFINITION: ProviderToolDefinition = {
  name: "record_plan",
  description: "Record the execution plan (outcome, ordered steps, verification) before mutating any file or running mutating shell commands.",
  parameters: {
    type: "object",
    properties: {
      outcome: { type: "string", description: "Concrete target behavior to deliver" },
      steps: {
        type: "array",
        items: { type: "string" },
        description: "Ordered implementation steps (1-20 items)",
      },
      verification: { type: "string", description: "Tests and checks to verify the change" },
    },
    required: ["outcome", "steps", "verification"],
  },
};

export function parseRecordedPlan(rawArgs: string): { ok: true; plan: PrewalkPlan } | { ok: false; error: string } {
  let args: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawArgs);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "record_plan arguments must be a JSON object" };
    }
    args = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, error: "record_plan arguments must be valid JSON" };
  }
  const outcome = typeof args.outcome === "string" ? args.outcome.trim().slice(0, MAX_PLAN_TEXT_CHARS) : "";
  if (!outcome) return { ok: false, error: "record_plan requires a non-empty outcome string" };

  if (!Array.isArray(args.steps) || args.steps.length === 0 || args.steps.length > MAX_PLAN_STEPS) {
    return { ok: false, error: `record_plan requires steps as a non-empty array of at most ${MAX_PLAN_STEPS} items` };
  }
  const steps: string[] = [];
  for (const item of args.steps) {
    const step = typeof item === "string" ? item.trim().slice(0, MAX_PLAN_TEXT_CHARS) : "";
    if (!step) return { ok: false, error: "every step in record_plan must be a non-empty string" };
    steps.push(step);
  }

  const verification = typeof args.verification === "string" ? args.verification.trim().slice(0, MAX_PLAN_TEXT_CHARS) : "";
  if (!verification) return { ok: false, error: "record_plan requires a non-empty verification string" };

  return { ok: true, plan: { outcome, steps, verification } };
}

const READ_ONLY_SIMPLE_CMDS = new Set([
  "ls", "pwd", "cat", "head", "tail", "grep", "wc", "stat", "which", "dirname", "basename",
]);
const READ_ONLY_FILE_SHORT_FLAGS = new Set([
  "b", "i", "L", "h", "z", "n", "E", "s", "0",
]);
const READ_ONLY_FILE_LONG_FLAGS = new Set([
  "--brief", "--mime", "--mime-type", "--mime-encoding", "--dereference", "--no-dereference",
  "--uncompress", "--no-pad", "--extension", "--special-files", "--print0",
]);
const READ_ONLY_RG_SHORT_FLAGS = new Set([
  "n", "i", "w", "l", "c", "F", "S", "u", "H", "I", "L", "v", "q", "s", "o", "p", "a", "z",
  "g", "t", "T", "A", "B", "C", "m", "e", "r", "h", "U",
]);
const READ_ONLY_RG_VALUE_SHORT_FLAGS = new Set(["g", "t", "T", "A", "B", "C", "m", "e"]);
const READ_ONLY_RG_LONG_FLAGS = new Set([
  "--line-number", "--ignore-case", "--smart-case", "--word-regexp", "--files-with-matches",
  "--files", "--count", "--fixed-strings", "--hidden", "--no-ignore", "--heading", "--no-heading",
  "--with-filename", "--no-filename", "--json", "--vimgrep", "--stats", "--sort", "--color",
  "--glob", "--type", "--type-not", "--max-count", "--regexp", "--context", "--after-context",
  "--before-context",
]);
const READ_ONLY_RG_VALUE_LONG_FLAGS = new Set([
  "--sort", "--color", "--glob", "--type", "--type-not", "--max-count", "--regexp",
  "--context", "--after-context", "--before-context",
]);
const READ_ONLY_FIND_FLAGS = new Set([
  "-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-regex", "-iregex",
  "-type", "-maxdepth", "-mindepth", "-depth", "-size", "-mtime", "-mmin", "-atime", "-amin",
  "-ctime", "-cmin", "-newer", "-empty", "-readable", "-perm", "-user", "-group", "-links",
  "-samefile", "-inum", "-prune", "-print", "-print0", "-ls", "-not", "-and", "-or", "-a",
  "-o", "-xdev", "-mount", "-L", "-P", "-H", "-E",
]);
const READ_ONLY_GIT_SUBCMDS = new Set([
  "status", "diff", "log", "show", "rev-parse", "ls-files",
]);
const GIT_TEXTCONV_SUBCMDS = new Set(["diff", "log", "show"]);
const READ_ONLY_GIT_BRANCH_FLAGS = new Set([
  "--list", "-l", "--show-current", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "-q", "--quiet", "--no-color",
]);

function tokenizeShellWords(input: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let atWordStart = true;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      atWordStart = false;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      atWordStart = true;
      continue;
    }
    // Unquoted pathname expansion and tilde expansion happen in the shell
    // after classification, so a glob/tilde token can expand into a
    // different argv (e.g. a file named `-delete`). Reject fail-closed;
    // quoted metacharacters stay literal and are consumed above.
    if (ch === "*" || ch === "?" || ch === "[") return null;
    if (atWordStart && ch === "~") return null;
    current += ch;
    inToken = true;
    atWordStart = false;
  }
  if (quote !== null) return null;
  if (inToken) tokens.push(current);
  return tokens;
}

function isAllowedFileArgs(args: string[]): boolean {
  let endOfOpts = false;
  for (const tok of args) {
    if (endOfOpts || !tok.startsWith("-") || tok === "-") continue;
    if (tok === "--") {
      endOfOpts = true;
      continue;
    }
    if (tok.startsWith("--")) {
      if (!READ_ONLY_FILE_LONG_FLAGS.has(tok)) return false;
      continue;
    }
    for (const ch of tok.slice(1)) {
      if (!READ_ONLY_FILE_SHORT_FLAGS.has(ch)) return false;
    }
  }
  return true;
}

function isAllowedRgArgs(args: string[]): boolean {
  let endOfOpts = false;
  for (const tok of args) {
    if (endOfOpts || !tok.startsWith("-") || tok === "-") continue;
    if (tok === "--") {
      endOfOpts = true;
      continue;
    }
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq !== -1) {
        if (!READ_ONLY_RG_VALUE_LONG_FLAGS.has(tok.slice(0, eq))) return false;
      } else if (!READ_ONLY_RG_LONG_FLAGS.has(tok)) {
        return false;
      }
      continue;
    }
    if (tok.length >= 3 && tok[2] === "=") {
      if (!READ_ONLY_RG_VALUE_SHORT_FLAGS.has(tok[1]!)) return false;
      continue;
    }
    for (const ch of tok.slice(1)) {
      if (!READ_ONLY_RG_SHORT_FLAGS.has(ch)) return false;
    }
  }
  return true;
}

function isAllowedGitArgs(sub: string, args: string[]): boolean {
  if (sub === "branch") {
    return args.every((tok) => READ_ONLY_GIT_BRANCH_FLAGS.has(tok));
  }
  if (!READ_ONLY_GIT_SUBCMDS.has(sub)) return false;
  let endOfOpts = false;
  let hasNoTextconv = false;
  for (const tok of args) {
    if (
      tok === "--output" || tok.startsWith("--output=")
      || tok === "--ext-diff" || tok.startsWith("--ext-diff=")
      || tok === "--textconv" || tok.startsWith("--textconv=")
    ) {
      return false;
    }
    if (!endOfOpts) {
      if (tok === "--") endOfOpts = true;
      else if (tok === "--no-textconv") hasNoTextconv = true;
    }
  }
  if (GIT_TEXTCONV_SUBCMDS.has(sub) && !hasNoTextconv) return false;
  return true;
}

/** Fail-closed check: true only when `command` is unambiguously a single read-only exploration command. */
export function isReadOnlyShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || /[\0\r\n;|&><`$\{\}\(\)\\]/.test(trimmed)) return false;
  const tokens = tokenizeShellWords(trimmed);
  if (!tokens || tokens.length === 0) return false;
  const cmd = tokens[0] ?? "";
  const rest = tokens.slice(1);
  if (READ_ONLY_SIMPLE_CMDS.has(cmd)) return true;
  if (cmd === "file") return isAllowedFileArgs(rest);
  if (cmd === "rg") return isAllowedRgArgs(rest);
  if (cmd === "find") {
    return rest.every((tok) => !tok.startsWith("-") || READ_ONLY_FIND_FLAGS.has(tok));
  }
  if (cmd === "git") {
    return isAllowedGitArgs(tokens[1] ?? "", tokens.slice(2));
  }
  return false;
}

/** True for tool calls that mutate the workspace or publish state; non-read-only bash fails closed. */
export function isMutationToolCall(call: ProviderToolCall): boolean {
  if (call.name === "read" || call.name === "code_map" || call.name === "record_plan") return false;
  if (call.name === "write" || call.name === "edit" || call.name === "publish") return true;
  if (call.name === "bash") {
    try {
      const args = JSON.parse(call.arguments) as { command?: unknown };
      return typeof args?.command !== "string" || !isReadOnlyShellCommand(args.command);
    } catch {
      return true;
    }
  }
  return true;
}

/** True when review feedback explicitly asks the revise session to re-plan from scratch. */
export function needsRewalkFromFeedback(feedback?: string): boolean {
  if (!feedback) return false;
  return /\b(re-?plan|new plan|redo the plan|revise the plan|update the plan)\b/i.test(feedback);
}

/** Compact steering text handed to the executor model right after swapping at the first mutation. */
export function formatPlanSteering(plan: PrewalkPlan): string {
  const lines = [
    "[prewalk] Handed over to executor after first mutation. Follow the recorded plan and run verification before finishing:",
    `Outcome: ${plan.outcome}`,
    "Steps:",
    ...plan.steps.map((step, i) => `${i + 1}. ${step}`),
    `Verification: ${plan.verification}`,
  ];
  return lines.join("\n");
}
