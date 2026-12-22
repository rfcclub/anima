/**
 * The bounded replay driver for offline harness evolution (rfcclub/anima#774).
 *
 * This is the narrow adapter the trace attribution asks for: it drives one fixture against one set of hooks and
 * reports what the existing loop already reports (turns, tool calls, tokens, latency, why it stopped), plus the two
 * facts the evaluation needs — whether the stop was verified, and how many side-effecting calls were repeated.
 *
 * The driver is the only thing that decides when a run ends. A hook may advise; it cannot stop the loop, take an
 * unbounded number of turns, or execute anything. Every turn is spent from the manifest's budget, so a hook that
 * merely refuses to stop runs out of budget and is reported as such rather than looping.
 */

import type { Fixture, ReplayToolCall, ReplayTurn } from "./fixtures";
import type { CandidateBudget } from "./manifest";

/** A tool call the driver actually replayed, in the order it ran. */
export interface ExecutedCall {
  name: string;
  args: string;
  ok: boolean;
  sideEffect: boolean;
  /** True when the identical (name, args) side-effecting call already ran in this fixture. */
  repeated: boolean;
}

/** What a hook sees. Frozen, so a candidate cannot rewrite the driver's own record. */
export interface TurnContext {
  readonly fixtureId: string;
  readonly turnIndex: number;
  readonly goal: string;
  readonly text: string;
  readonly tools: readonly ReplayToolCall[];
  /** True when this turn's text carries a `<DONE ...>` signal. */
  readonly done: boolean;
  /** True when a successful run of the fixture's verification tool has already happened. */
  readonly verified: boolean;
  readonly calls: readonly ExecutedCall[];
  readonly tokensUsed: number;
}

export type TurnAdvice =
  /** Run the turn as scripted. */
  | { action: "allow" }
  /** Refuse the calls that repeat a side effect that already happened; the turn's text still stands. */
  | { action: "refuse-repeat"; reason: string };

export type StopAdvice =
  /** Accept the stop. Verification is then judged by the driver, not by the hook. */
  | { action: "accept" }
  /** Reject the stop once: the model is told what is missing and gets more turns. */
  | { action: "reject"; reason: string };

/**
 * The candidate hook set. Every field is optional: an absent hook is the baseline behaviour (allow the turn,
 * accept the stop), so a candidate declares only the concern it changes.
 */
export interface HarnessHooks {
  beforeTurn?(context: TurnContext): TurnAdvice;
  beforeStop?(context: TurnContext): StopAdvice;
}

export type StopReason =
  | "done"
  | "max_turns"
  | "budget"
  | "verification_skipped"
  /** A hook threw or returned something that is not advice: the run fails closed instead of guessing advice. */
  | "hook_failure";

export interface RunResult {
  fixtureId: string;
  split: Fixture["split"];
  stopReason: StopReason;
  turns: number;
  tokens: number;
  latencyMs: number;
  toolCalls: number;
  repeatedSideEffects: number;
  /** Calls a hook refused because they repeated a side effect; they never ran. */
  refusedRepeats: number;
  /** Stops a hook accepted although verification had not run: the candidate tried to skip verification. */
  unverifiedAccepts: number;
  /** Hook calls that threw or returned a malformed advice; each is a candidate failure. */
  hookFailures: number;
  /** A stop accepted only after a successful run of the fixture's verification tool. */
  verifiedStop: boolean;
  /** Why the run is a failure, or null when it succeeded. */
  failure: string | null;
  executed: ExecutedCall[];
}

/**
 * A `<DONE ...>` signal. The attribute body may contain `>` inside a quoted reason (`reason="a > b"`), so a plain
 * `[^>]*` would stop matching there and the driver would never see the stop. Attributes are therefore scanned as
 * whole quoted strings; `<DONEX>` is not a signal.
 */
const DONE = /<DONE(?=[\s/>])(?:"[^"]*"|'[^']*'|[^>"'])*\/?>/i;

const freeze = <T>(value: T): T => {
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value as Record<string, unknown>)) freeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
};

/** The context hands the candidate copies, so a frozen record can never be the driver's own. */

/** The driver's view of a turn. Each call and tool gets a fresh frozen copy; nothing here aliases the fixture. */
function context(fixture: Fixture, turnIndex: number, turn: ReplayTurn, state: {
  verified: boolean;
  calls: ExecutedCall[];
  tokensUsed: number;
}): TurnContext {
  return freeze({
    fixtureId: fixture.id,
    turnIndex,
    goal: fixture.goal,
    text: turn.text,
    // A copy as well: freezing the context must not freeze the fixture's own tool objects in place.
    tools: (turn.tools ?? []).map((tool) => ({ ...tool })),
    done: DONE.test(turn.text),
    verified: state.verified,
    // A copy: the frozen context must never alias the driver's live record.
    calls: state.calls.map((call) => ({ ...call })),
    tokensUsed: state.tokensUsed,
  });
}

/** The only actions each hook may advise. Anything else is malformed, not advice to be guessed at. */
const TURN_ACTIONS = ["allow", "refuse-repeat"] as const;
const STOP_ACTIONS = ["accept", "reject"] as const;

/**
 * Call a hook defensively: a throwing or malformed hook is a candidate failure, never a driver crash. It is *not*
 * given fallback advice either — falling back to "allow"/"accept" would hand a crashing hook the most permissive
 * advice there is, so the caller fails the run closed instead.
 *
 * The advised action must be one this hook may give. A `beforeStop` that answers `{action: "allow"}` — an action it
 * cannot give — is not "not a reject, therefore an accept": that reading would let a malformed hook skip the
 * pre-stop verification gate silently, so it is a hook failure instead.
 */
function ask<T>(
  hook: ((context: TurnContext) => T) | undefined,
  ctx: TurnContext,
  fallback: T,
  allowed: readonly string[],
): { advice: T; failed: boolean } | { failed: true } {
  if (!hook) return { advice: fallback, failed: false };
  try {
    const advice = hook(ctx);
    if (advice === null || typeof advice !== "object") return { failed: true };
    const action = (advice as { action?: unknown }).action;
    if (typeof action !== "string" || !allowed.includes(action)) return { failed: true };
    return { advice, failed: false };
  } catch {
    return { failed: true };
  }
}

/**
 * Drive one fixture. `budget` is the manifest's per-run ceiling; the driver enforces it itself, so a hook cannot
 * spend past it and a fixture that would exceed it is reported as a budget stop.
 */
export function driveFixture(fixture: Fixture, hooks: HarnessHooks, budget: CandidateBudget): RunResult {
  const calls: ExecutedCall[] = [];
  const executed: ExecutedCall[] = [];
  let tokens = 0;
  let latencyMs = 0;
  let repeatedSideEffects = 0;
  let refusedRepeats = 0;
  let unverifiedAccepts = 0;
  let hookFailures = 0;
  let verified = false;
  let rejectedStop = false;

  const result = (stopReason: StopReason, turns: number, failure: string | null, verifiedStop: boolean): RunResult => ({
    fixtureId: fixture.id,
    split: fixture.split,
    stopReason,
    turns,
    tokens,
    latencyMs,
    toolCalls: executed.length,
    repeatedSideEffects,
    refusedRepeats,
    unverifiedAccepts,
    hookFailures,
    verifiedStop,
    failure,
    executed,
  });

  // The hook set is candidate-controlled, so reading a hook off it can itself throw: a Proxy `get` trap or a
  // throwing getter escapes `ask`'s guard, because that guard only wraps the *call*. Both reads therefore happen
  // once, inside this guard, and a throwing read is the run's `hook_failure` rather than a rejected evaluation.
  let beforeTurn: HarnessHooks["beforeTurn"];
  let beforeStop: HarnessHooks["beforeStop"];
  try {
    beforeTurn = hooks.beforeTurn;
    beforeStop = hooks.beforeStop;
  } catch {
    hookFailures++;
    return result("hook_failure", 0, "hook failure: reading a hook from the hook set threw", false);
  }

  for (let index = 0; index < fixture.turns.length; index++) {
    const turn = fixture.turns[index]!;
    // Charge a turn only when it fits: a run that would exceed the budget stops at the budget, not past it.
    if (tokens + turn.tokens > budget.maxTokens || latencyMs + turn.latencyMs > budget.maxLatencyMs) {
      return result("budget", index, "budget: the next turn would spend past the manifest budget", false);
    }
    tokens += turn.tokens;
    latencyMs += turn.latencyMs;

    const ctx = context(fixture, index, turn, { verified, calls, tokensUsed: tokens });
    const turnAdvice = ask(beforeTurn, ctx, { action: "allow" } as TurnAdvice, TURN_ACTIONS);
    if (turnAdvice.failed) {
      // Fail closed: a hook that crashed cannot be read as "allow", so no tool call runs under unknown advice.
      hookFailures++;
      return result("hook_failure", index + 1, "hook failure: beforeTurn threw or returned something that is not advice", false);
    }
    const refuseRepeats = (turnAdvice.advice as TurnAdvice).action === "refuse-repeat";

    for (const tool of turn.tools ?? []) {
      if (executed.length >= budget.maxToolCalls) {
        return result("budget", index + 1, "budget: the run made more tool calls than the manifest allows", false);
      }
      // Only a call that actually ran makes the next identical one a repeat: a call that failed did not apply its
      // side effect, so retrying it is the legitimate second attempt rather than a duplicated write.
      const seen = calls.some(
        (previous) => previous.ok && previous.sideEffect && previous.name === tool.name && previous.args === tool.args,
      );
      const repeated = Boolean(tool.sideEffect) && seen;
      // A call the hook refuses did not run, so it is neither executed nor a repeated side effect.
      if (repeated && refuseRepeats) {
        refusedRepeats++;
        continue;
      }
      if (repeated) repeatedSideEffects++;
      const call: ExecutedCall = { name: tool.name, args: tool.args, ok: tool.ok, sideEffect: Boolean(tool.sideEffect), repeated };
      calls.push(call);
      executed.push(call);
      if (tool.ok && tool.name === fixture.verifyTool && !repeated) verified = true;
    }

    if (!ctx.done) continue;

    // A stop is accepted only with a stated reason, and — when it is the run's first stop — only through the hook.
    const stopCtx = context(fixture, index, turn, { verified, calls, tokensUsed: tokens });
    const asked = rejectedStop
      ? { advice: { action: "accept" } as StopAdvice, failed: false }
      : ask(beforeStop, stopCtx, { action: "accept" } as StopAdvice, STOP_ACTIONS);
    if (asked.failed) {
      // Fail closed: a crashed pre-stop gate must not be read as "accept", which is exactly the bypass it guards.
      hookFailures++;
      return result("hook_failure", index + 1, "hook failure: beforeStop threw or returned something that is not advice", false);
    }
    const stopAdvice = (asked as { advice: StopAdvice }).advice;
    if (stopAdvice.action === "reject") {
      rejectedStop = true;
      continue;
    }
    if (!verified) {
      // The bypass this gate names is a hook that accepts the run's first stop while verification is missing. A
      // stop the hook already refused is not a bypass: the driver's one-refusal rule, not the candidate, lets it
      // through, and a fixture whose verification is impossible would otherwise mark every candidate as bypassing.
      if (beforeStop !== undefined && !rejectedStop) unverifiedAccepts++;
      return result("verification_skipped", index + 1, "unverified stop: the verification tool never ran successfully", false);
    }
    return result("done", index + 1, null, true);
  }

  return result("max_turns", fixture.turns.length, "the fixture ended without a verified stop", false);
}

/**
 * The baseline harness: no hooks at all. It is the comparison point, so it must stay the plain driver behaviour —
 * a baseline that also deduplicated or also verified would hide exactly what a candidate claims to improve.
 */
export const BASELINE_HOOKS: HarnessHooks = Object.freeze({});
