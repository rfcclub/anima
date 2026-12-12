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
  "ls", "pwd", "cat", "head", "tail", "grep", "wc", "stat", "file", "which", "dirname", "basename",
]);
const READ_ONLY_GIT_SUBCMDS = new Set([
  "status", "diff", "log", "show", "rev-parse", "ls-files",
]);
const READ_ONLY_GIT_BRANCH_FLAGS = new Set([
  "--list", "-l", "--show-current", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "-q", "--quiet", "--no-color",
]);

function normalizeShellToken(token: string): string {
  return token.replace(/['"\\]/g, "");
}

/** Fail-closed check: true only when `command` is unambiguously a single read-only exploration command. */
export function isReadOnlyShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || /[\0\r\n;|&><`]|\$\(/.test(trimmed)) return false;
  const tokens = trimmed.split(/\s+/).map(normalizeShellToken);
  const cmd = tokens[0] ?? "";
  if (READ_ONLY_SIMPLE_CMDS.has(cmd)) return true;
  if (cmd === "rg") {
    return !tokens.slice(1).some((tok) =>
      tok === "--pre" || tok.startsWith("--pre=") || tok === "--pre-glob" || tok.startsWith("--pre-glob="),
    );
  }
  if (cmd === "find") {
    return !tokens.slice(1).some((tok) =>
      tok === "-delete" || tok.startsWith("-exec") || tok.startsWith("-ok") || tok.startsWith("-f"),
    );
  }
  if (cmd === "git") {
    const sub = tokens[1] ?? "";
    const args = tokens.slice(2);
    if (READ_ONLY_GIT_SUBCMDS.has(sub)) {
      return !args.some((tok) =>
        tok === "--output" || tok.startsWith("--output=") || tok === "--ext-diff" || tok.startsWith("--ext-diff="),
      );
    }
    if (sub === "branch") {
      return args.every((tok) => READ_ONLY_GIT_BRANCH_FLAGS.has(tok));
    }
    return false;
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
