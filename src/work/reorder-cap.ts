/**
 * When the lane stops ordering an approved issue (#1326). An issue that stays open after its pull request merged, or
 * whose attempts keep ending without a pull request, was ordered again on every scan with no limit.
 */

import { DROP_REASON_HANDOFF_DEPTH_CAP, type WorkOrder } from "./order-queue";
import { countFailedChain, type ChainEvent } from "./reorder-count";

/** How many implement chains in a row may end without a pull request before the issue waits for a person. */
export const IMPLEMENT_CHAIN_CAP = 3;

/** The words a worker's own inability leaves on the order that ends a chain. */
const FAILED_NOTES = ["dropped: blocked", "dropped: needs a person:"];

/** What one finished or dropped implement order says about the issue. */
function orderEvent(order: WorkOrder): ChainEvent {
  if (order.state === "done") return "done";
  if (order.dropReason === DROP_REASON_HANDOFF_DEPTH_CAP) return "failed";
  const note = (order.handoffNote ?? "").trim().toLowerCase();
  return FAILED_NOTES.some((prefix) => note.startsWith(prefix)) ? "failed" : "other";
}

/**
 * The failed chains of one issue since its last finished order or a person's answer, from the issue's settled
 * implement orders and the times people commented on it.
 */
export function failedChains(orders: readonly WorkOrder[], answeredAt: readonly string[]): number {
  const events = [
    ...orders.map((order) => ({ at: Date.parse(order.updatedAt), event: orderEvent(order) })),
    ...answeredAt.map((at) => ({ at: Date.parse(at), event: "answered" as ChainEvent })),
  ].filter((entry) => Number.isFinite(entry.at));
  events.sort((a, b) => a.at - b.at);
  return events.reduce((failed, entry) => countFailedChain(failed, entry.event), 0);
}

/** A count at the cap means no new order until something clears it. */
export function mayOrderImplement(failed: number): boolean {
  return failed < IMPLEMENT_CHAIN_CAP;
}
