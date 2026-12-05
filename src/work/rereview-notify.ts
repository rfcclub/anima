/**
 * Where a re-review notice leaves the host (rfcclub/anima#730): the reviewer's mesh ID is the target and the text
 * is the whole message, sent from that reviewer's own agent through the mesh presence. It lives beside `src/work`
 * but outside it, so the decisions in `rereview.ts` never reach the mesh themselves.
 */

import type { RereviewNotify, RereviewReviewer } from "./rereview";

/** The part of the server's mesh presence this port needs (rfcclub/anima#103); `send` is optional, as on the server. */
export interface RereviewPresence {
  send?(agent: string, input: { target: string; content: string; messageId?: string }): Promise<{ status: number; body?: unknown }>;
}

/**
 * Whether the mesh accepted the notice for one target. The gateway answers 200 for the request as a whole; each
 * target's own outcome is `body.results[<meshId>].status`, and only `accepted` means that reviewer was told
 * (rfcclub/anima#747). Anything else — `unavailable`, a missing entry, no body at all — is unproven, so the
 * notice stays unsent and is retried rather than being marked delivered.
 */
function targetAccepted(body: unknown, target: string): boolean {
  if (!body || typeof body !== "object") return false;
  const results = (body as { results?: unknown }).results;
  if (!results || typeof results !== "object") return false;
  for (const [meshId, value] of Object.entries(results as Record<string, unknown>)) {
    if (meshId.toLowerCase() !== target.toLowerCase()) continue;
    return !!value && typeof value === "object" && (value as { status?: unknown }).status === "accepted";
  }
  return false;
}

/**
 * The live port, or undefined when there is no presence that can send: a colony without mesh presence sends no
 * notice at all, rather than failing every head change. A target that is neither a configured reviewer nor the
 * owner is refused, so a typo never messages a stranger; a send the mesh did not accept is an error.
 */
export function meshRereviewNotify(input: {
  presence: RereviewPresence | null | undefined;
  reviewers: RereviewReviewer[];
  /** The verified owner of the colony, the only non-reviewer that may be told. */
  ownerMeshId?: string;
  /** The agent that carries an owner notice (the enqueuer); an owner is not a worker of this runtime. */
  from?: string;
}): RereviewNotify | undefined {
  const { reviewers, ownerMeshId, from } = input;
  const presence = input.presence;
  const send = presence?.send;
  if (!send) return undefined;
  const byMeshId = new Map(reviewers.map((reviewer) => [reviewer.meshId.toLowerCase(), reviewer.agent]));
  return async ({ target, text, messageId }) => {
    const key = target.toLowerCase();
    const agent = byMeshId.get(key) ?? (ownerMeshId && key === ownerMeshId.toLowerCase() ? from : undefined);
    if (!agent) throw new Error(`no agent may send a re-review notice to ${target}`);
    // A retry of an unsent notice reuses its ID, so an ambiguous answer cannot deliver the same notice twice.
    const reply = await send.call(presence, agent, { target, content: text, ...(messageId ? { messageId } : {}) });
    if (reply.status !== 200) throw new Error(`mesh presence refused a re-review notice to ${target} (status ${reply.status})`);
    // A 200 is the gateway's answer, not this reviewer's: only an `accepted` result for the target proves delivery
    // (#747), so an offline or unknown reviewer keeps the notice pending for the next poll.
    if (!targetAccepted(reply.body, target)) {
      throw new Error(`mesh presence did not accept a re-review notice to ${target} (target not accepted)`);
    }
  };
}
