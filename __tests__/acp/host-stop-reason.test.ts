import { describe, expect, test } from "bun:test";
import type { StopReason } from "../../src/agents/run-checkpoint";
import { toAcpStopReason } from "../../src/acp/host-stop-reason";
import type { AcpStopReason } from "../../src/acp/stdio-adapter";

/**
 * A host must translate its own stop vocabulary before it reaches the adapter.
 * The adapter cannot tell an ANIMA failure from host text in the stop-reason
 * position, so passing `quota`, `provider_error` or `blocked` through would
 * settle the turn as a clean `end_turn`.
 */
describe("ACP host stop-reason mapping", () => {
  test("every ANIMA stop reason maps onto ACP's closed union", () => {
    const cases: Array<[StopReason, AcpStopReason]> = [
      ["max_reached", "max_turn_requests"],
      ["interrupted", "cancelled"],
      ["quota", "refusal"],
      ["provider_error", "refusal"],
      ["blocked", "refusal"],
      ["tool_fault", "refusal"],
      ["deadline", "max_turn_requests"],
    ];
    for (const [animaReason, acpReason] of cases) {
      expect(toAcpStopReason(animaReason)).toBe(acpReason);
    }
  });

  test("a host failure is never mapped to a clean end_turn", () => {
    for (const reason of ["quota", "provider_error", "blocked"] as const) {
      expect(toAcpStopReason(reason)).toBe("refusal");
      expect(toAcpStopReason(reason)).not.toBe("end_turn");
    }
  });

  test("a value outside the union is never mapped to end_turn", () => {
    const result = toAcpStopReason("budget_exhausted" as StopReason);
    expect(result).not.toBe("end_turn");
    expect(result).toBe("refusal");
  });
});
