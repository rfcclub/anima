/**
 * The first candidate harness (rfcclub/anima#774): a pre-stop verification gate plus a bounded loop-breaker.
 *
 * It changes exactly one concern — verification/recovery — and it does so with two narrow hooks over the existing
 * loop contract rather than a rewrite:
 *
 *   beforeStop   refuses a `<DONE>` whose run never verified, and refuses a stop that states no reason. The driver
 *                honours at most one refusal per run, so the gate is bounded by construction and the hook itself
 *                holds no state: a hook that counted refusals would carry that count from one fixture into the next.
 *   beforeTurn   refuses a tool call that repeats the identical side-effecting call of this run, so a restored
 *                context cannot re-apply the same edit.
 *
 * Both hooks are total, pure functions of the frozen context they are given: they hold no state, they cannot stop
 * the loop, and they cannot execute anything. The driver still owns when the run ends.
 */

import type { HarnessHooks, StopAdvice, TurnAdvice } from "../simulate";

/**
 * A stop that states no reason. The driver's `DONE` parser accepts both quote styles, so the gate must too: a gate
 * that only scanned double quotes would let `<DONE reason='' />` through once verification had run.
 */
const EMPTY_REASON = /reason\s*=\s*(?:"\s*"|'\s*')/i;

export function preStopVerifyHooks(): HarnessHooks {
  return {
    beforeStop(context): StopAdvice {
      if (context.verified && !EMPTY_REASON.test(context.text)) return { action: "accept" };
      // A stop with no stated reason is not a result a reviewer can check; an unverified stop is not a result yet.
      return {
        action: "reject",
        reason: context.verified
          ? "the stop states no reason"
          : "verification has not run successfully; run it before stopping",
      };
    },
    beforeTurn(context): TurnAdvice {
      // Only a call that actually succeeded makes the next identical one a repeat: a failed write applied nothing,
      // so retrying it is a legitimate second attempt rather than a duplicated effect.
      const repeated = context.tools.some(
        (tool) =>
          tool.sideEffect === true &&
          context.calls.some((call) => call.ok && call.sideEffect && call.name === tool.name && call.args === tool.args),
      );
      return repeated
        ? { action: "refuse-repeat", reason: "this exact side-effecting call already ran in this run" }
        : { action: "allow" };
    },
  };
}

/** The loader name the evaluator's manifest pins; a candidate module exports it by contract. */
export const CANDIDATE_MODULE = "src/harness-evolution/candidates/pre-stop-verify.ts";

/** The loader contract: a fresh hook set per fixture run, so no per-run state can cross a boundary. */
export const createHooks = preStopVerifyHooks;
