import type { StopReason } from "../agents/run-checkpoint";
import type { AcpStopReason } from "./stdio-adapter";

/**
 * The host-side half of the ACP stop-reason contract.
 *
 * The adapter only understands ACP's `StopReason` union. An ANIMA `StopReason`
 * is a different vocabulary: `quota`, `provider_error` and `blocked` are host
 * failures, not ACP values. Passing one through would put host text in the
 * stop-reason position, and the adapter would settle the turn as `end_turn`,
 * telling the editor a failed turn completed normally.
 *
 * A host must map its own stop reasons through this function (or an equivalent
 * explicit mapping) before returning from `AcpHost.prompt`. `refusal` is the
 * only ACP stop reason that is not a clean success, so every host failure maps
 * there. `max_reached` and `deadline` are a budget exhausted, so
 * both map to `max_turn_requests`, and `interrupted` is a cancelled turn.
 * `tool_fault` is a broken model or tool, so it fails closed as `refusal` with
 * the other host failures.
 */
const ANIMA_TO_ACP_STOP_REASON: Record<StopReason, AcpStopReason> = {
  max_reached: "max_turn_requests",
  deadline: "max_turn_requests",
  interrupted: "cancelled",
  quota: "refusal",
  provider_error: "refusal",
  blocked: "refusal",
  tool_fault: "refusal",
};

/** Map an ANIMA checkpoint stop reason onto ACP's closed stop-reason union. */
export function toAcpStopReason(reason: StopReason): AcpStopReason {
  // A stored value can fall outside the union (the DB column has no CHECK),
  // so an unknown reason is a refusal, never undefined or a clean end_turn.
  return ANIMA_TO_ACP_STOP_REASON[reason] ?? "refusal";
}