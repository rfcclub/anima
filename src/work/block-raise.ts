/**
 * Raise every block once (rfcclub/anima#801): a blocked work has no follow-up unless a person is told. One notice
 * names the work, the issue, the reason class and one proposed unblock action, and it is written to a durable outbox
 * before the send, so the same reason on the same head is never raised again once it is delivered. A send that fails,
 * or that a restarted process never made, is resent from that outbox with the same mesh message ID, so an ambiguous
 * answer cannot deliver it twice.
 *
 * Nothing here unblocks a work: it only tells the owner and the work loop's inbox what a person could do.
 */

import { isActorMismatchBlock, isFallbackHeadBlock } from "./evidence";
import { LIMIT_BLOCK_REASON, NO_PROGRESS_BLOCK_REASON, type WorkStore } from "./store";

/** What kind of block a work hit; the proposed unblock action follows from it. */
export type BlockReasonClass =
  | "limit"
  | "no-progress"
  | "start-expired"
  | "approval-changed"
  | "actor-mismatch"
  | "fallback-head"
  | "operator"
  | "other";

const START_EXPIRED = /^start job expired \d+ times without running$/;

/** One class per block reason, in the order the most specific reason wins. */
export function blockReasonClass(reason: string | null | undefined): BlockReasonClass {
  const text = reason ?? "";
  if (LIMIT_BLOCK_REASON.test(text)) return "limit";
  if (NO_PROGRESS_BLOCK_REASON.test(text)) return "no-progress";
  if (START_EXPIRED.test(text)) return "start-expired";
  if (text === "approval changed") return "approval-changed";
  if (isActorMismatchBlock(text)) return "actor-mismatch";
  if (isFallbackHeadBlock(text)) return "fallback-head";
  if (/^operator\b/i.test(text)) return "operator";
  return "other";
}

/** The one unblock action proposed for a class; a person still decides whether to take it. */
export function proposedUnblock(cls: BlockReasonClass): string {
  switch (cls) {
    case "limit":
      return "Continue the work while its root remains and the lane has backlog capacity.";
    case "no-progress":
      return "Retry once with another configured author or provider, within the agent's remaining budget.";
    case "start-expired":
      return "Re-dispatch the start job once, or close the work if it cannot run.";
    case "approval-changed":
      return "Read the edited issue and approve it again, or close the work.";
    case "actor-mismatch":
      return "Check which author opened the pull request and correct the work's author, or close the work.";
    case "fallback-head":
      return "Check that the fallback push became the pull request head, or push the commit again.";
    case "operator":
      return "Decide whether the work continues; the lane does not retry an operator block.";
    case "other":
      return "Read the block reason and decide whether to recover, retry or close the work.";
  }
}

/**
 * Lifecycle events that end the block they follow: the work was queued again, ran a session, continued an allowance
 * or was recovered. A block after one of these is a new episode even when reason and head repeat, so its raise is its
 * own notice (rfcclub/anima#801 review).
 */
const BLOCK_EPISODE_BREAKS: ReadonlySet<string> = new Set([
  "session-reserved", "no-progress-retry", "limit-continuation", "operator-recovery", "re-armed",
  "operator-revise-retry", "actor-mismatch-recovered", "fallback-head-recovered",
]);

/**
 * How many distinct blocks a work has entered, read from its own events: a block that repeats the previous state is
 * the same block seen again on a later poll, while a block after another state, another reason, or any later
 * execution or recovery is new information and is raised on its own.
 */
export function blockNumber(events: ReadonlyArray<{ kind: string; detail: unknown }>): number {
  let blocks = 0;
  let previous: string | null = null;
  for (const event of events) {
    if (event.kind !== "state") {
      // A retry or session after a block closes that episode; it is not the same block seen again.
      if (BLOCK_EPISODE_BREAKS.has(event.kind)) previous = null;
      continue;
    }
    const detail = (event.detail ?? {}) as { state?: unknown; reason?: unknown };
    if (typeof detail.state !== "string") continue;
    if (detail.state === "blocked") {
      const reason = typeof detail.reason === "string" ? detail.reason : "blocked";
      if (previous !== `blocked:${reason}`) blocks += 1;
      previous = `blocked:${reason}`;
    } else {
      previous = detail.state;
    }
  }
  return blocks;
}

/**
 * The durable key of one raise: the work, its head, the reason class and which block it is. The same block seen on a
 * later poll keeps its key, so it is one notice; a later block for another reason, head or block number is new.
 */
export function blockRaiseKey(input: { workId: string; head: string | null; reasonClass: BlockReasonClass; block: number }): string {
  return `block-raise:${input.workId}@${input.head?.toLowerCase() ?? "no-head"}:${input.reasonClass}:${input.block}`;
}

/** The mesh message ID of one raise, derived from its durable key, so a retry never delivers it twice. */
export function blockRaiseMessageId(key: string): string {
  return key;
}

/**
 * The key of the block a work is in right now, computed exactly as `raiseBlockedWorks` computes it: the raise status
 * a reader reports must be that of the current block, never of an earlier delivered one.
 */
export function currentBlockRaiseKey(work: {
  workId: string; prHead: string | null; blockedReason: string | null;
}, events: ReadonlyArray<{ kind: string; detail: unknown }>): string {
  const reasonClass = blockReasonClass(work.blockedReason ?? "blocked");
  return blockRaiseKey({ workId: work.workId, head: work.prHead, reasonClass, block: blockNumber(events) });
}

/** Whether the raise for this exact block went out, is recorded, or was never raised. */
export function blockRaiseStatus(
  events: ReadonlyArray<{ kind: string; detail: unknown }>, key: string,
): "delivered" | "pending" | "not-yet" {
  if (events.some((event) => event.kind === DELIVERED && detailOf(event).key === key)) return "delivered";
  if (events.some((event) => (event.kind === RAISED || event.kind === UNDELIVERABLE || event.kind === FAILED) && detailOf(event).key === key)) return "pending";
  return "not-yet";
}

/** The one text the owner gets: what is blocked, why it is classed so, and one proposed action. */
export function buildBlockRaiseNotice(input: {
  workId: string;
  repo: string;
  issue: number;
  reasonClass: BlockReasonClass;
  reason: string;
  action: string;
}): string {
  return [
    `Work blocked: ${input.workId} on ${input.repo}#${input.issue} (${input.reasonClass}).`,
    `Reason: ${input.reason}`,
    `Proposed unblock: ${input.action}`,
  ].join("\n");
}

/**
 * How a raise leaves the host: the owner's mesh ID is the target and the text is the whole message, sent as the work
 * loop's own agent (the same port the reconciler uses to tell the owner about a waived change request).
 */
export type BlockRaiseContact = (input: { meshId: string; content: string; messageId: string }) => Promise<void>;

const RAISED = "block-raised";
const DELIVERED = "block-raise-delivered";
const UNDELIVERABLE = "block-raise-undeliverable";
const FAILED = "block-raise-failed";

export interface BlockRaiseDeps {
  store: Pick<WorkStore, "listWorks" | "listEvents" | "appendEvent">;
  /** The mesh ID the owner reads; a function is read at each raise. Absent means nothing can be sent. */
  ownerMeshId?: string | null | (() => string | null | undefined);
  contact?: BlockRaiseContact;
  log?: (level: "info" | "error", message: string, fields?: Record<string, unknown>) => void;
  now?: () => number;
  /** The wait after the first failed send; each further failure doubles it, up to one hour. */
  retryBackoffMs?: number;
}

/** The default wait after the first failed send: one poll of the loop's own cadence. */
const DEFAULT_RETRY_BACKOFF_MS = 60_000;
const MAX_RETRY_BACKOFF_MS = 3_600_000;

/** How long the next attempt waits: the base doubles per failed attempt, so an outage cannot send on every poll. */
function raiseRetryDelayMs(failures: number, baseMs: number = DEFAULT_RETRY_BACKOFF_MS): number {
  if (failures <= 0) return 0;
  return Math.min(baseMs * 2 ** (failures - 1), MAX_RETRY_BACKOFF_MS);
}

type RaisedEvent = { kind: string; detail: unknown; seq?: number };

function detailOf(event: RaisedEvent): {
  key?: unknown; head?: unknown; reasonClass?: unknown; reason?: unknown; at?: unknown;
  meshId?: unknown; content?: unknown;
} {
  return (event.detail ?? {}) as {
    key?: unknown; head?: unknown; reasonClass?: unknown; reason?: unknown; at?: unknown;
    meshId?: unknown; content?: unknown;
  };
}

/**
 * The notice this raise will send, as it is kept in the outbox. The text is written before the send, so a process that
 * stops between the two leaves the exact message the owner was owed, not a later rewrite of it (rfcclub/anima#801
 * review).
 */
function outboxNotice(work: { workId: string; repo: string; issue: number }, input: {
  reasonClass: BlockReasonClass; reason: string; meshId: string;
}): { meshId: string; content: string } {
  return {
    meshId: input.meshId,
    content: buildBlockRaiseNotice({
      workId: work.workId, repo: work.repo, issue: work.issue, reasonClass: input.reasonClass, reason: input.reason,
      action: proposedUnblock(input.reasonClass),
    }),
  };
}

/** The sendable notice kept in an outbox entry, or null when the entry does not hold one this lane can send. */
function outboxEntry(event: RaisedEvent): { meshId: string; content: string } | null {
  const { meshId, content } = detailOf(event);
  if (typeof meshId !== "string" || !meshId || typeof content !== "string" || !content) return null;
  return { meshId, content };
}

/**
 * Raise every blocked work that has not been raised for this head and reason class yet. Returns the number of
 * notices delivered. A raise that was recorded but not delivered is retried with the same message ID after a growing
 * wait, so a prolonged mesh outage is not one send per poll; a work with no owner inbox is recorded once as
 * undeliverable, so the next poll stays quiet and the log is not repeated.
 */
export async function raiseBlockedWorks(deps: BlockRaiseDeps): Promise<number> {
  const { store } = deps;
  const now = deps.now ?? Date.now;
  const retryBackoffMs = deps.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
  const owner = typeof deps.ownerMeshId === "function" ? deps.ownerMeshId() : deps.ownerMeshId;
  let delivered = 0;
  for (const work of store.listWorks()) {
    if (work.state !== "blocked") continue;
    const reason = work.blockedReason ?? "blocked";
    const reasonClass = blockReasonClass(reason);
    const head = work.prHead;
    const events = store.listEvents(work.workId);
    const key = blockRaiseKey({ workId: work.workId, head, reasonClass, block: blockNumber(events) });
    if (events.some((event) => event.kind === DELIVERED && detailOf(event).key === key)) continue;
    if (!owner || !deps.contact) {
      // A block seen while no inbox exists is reported once, not on every poll; the work is raised once an inbox is
      // registered (the loop's inbox may register after the runtime is built, rfcclub/anima#734).
      if (events.some((event) => event.kind === UNDELIVERABLE && detailOf(event).key === key)) continue;
      store.appendEvent(work.workId, UNDELIVERABLE, { key, head, reasonClass, reason });
      deps.log?.("error", "a work is blocked and there is no owner inbox to raise it to", {
        workId: work.workId, repo: work.repo, issue: work.issue, reasonClass,
      });
      continue;
    }
    // The notice already left this host on an earlier poll: only its receipt is missing. Healing that receipt is
    // this poll's whole job, so a store that will not persist the receipt cannot make the owner hear the block
    // again on every poll (rfcclub/anima#801 review).
    if (sentNotices(deps).has(key)) {
      if (recordDelivery(deps, { workId: work.workId, key, head, reasonClass, reason })) sentNotices(deps).delete(key);
      continue;
    }
    // A send that failed is retried with the same message ID, but only after a wait that doubles per failure: a mesh
    // outage must not put one notice on the wire on every poll for as long as it lasts (rfcclub/anima#801 review). The
    // failure is recorded, so the work stays pending and the status read says so; the wait is measured from it.
    const failures = events.filter((event) => event.kind === FAILED && detailOf(event).key === key);
    const failedAt = failures.map((event) => detailOf(event).at)
      .filter((at): at is number => typeof at === "number" && Number.isFinite(at)).at(-1);
    if (failedAt !== undefined && now() < failedAt + raiseRetryDelayMs(failures.length, retryBackoffMs)) continue;
    // The outbox entry of this raise, if it was already written. It holds the exact notice the owner is owed, so a
    // restarted process resends that message and not a later rewrite of it (rfcclub/anima#801 review).
    const outbox = events.filter((event) => event.kind === RAISED && detailOf(event).key === key).at(-1);
    const kept = outbox ? outboxEntry(outbox) : null;
    // A raise the outbox recorded is not proof the owner was told: only a delivery receipt below is. A process that
    // stopped after writing the entry and before the mesh took the notice leaves the entry behind, so the entry is
    // sent here with the same message ID, which is what makes the resend the same notice rather than a new one
    // (rfcclub/anima#801 review).
    const notice = kept ?? outboxNotice(work, { reasonClass, reason, meshId: owner });
    if (!outbox) {
      // Written before the send, so a process that stops between the two leaves a sendable record behind.
      store.appendEvent(work.workId, RAISED, {
        key, head, reasonClass, reason, meshId: notice.meshId, content: notice.content,
      });
    }
    try {
      await deps.contact({ meshId: notice.meshId, content: notice.content, messageId: blockRaiseMessageId(key) });
    } catch (error) {
      // Record the failure, so the next poll waits instead of repeating the send, and the status read can say the
      // notice is pending rather than never raised (rfcclub/anima#801 review).
      try {
        store.appendEvent(work.workId, FAILED, { key, head, reasonClass, reason, at: now() });
      } catch (recordError) {
        deps.log?.("error", "block raise failure could not be recorded", {
          workId: work.workId, reasonClass, error: recordError instanceof Error ? recordError.message : String(recordError),
        });
      }
      deps.log?.("error", "block raise could not be delivered; will retry after a backoff", {
        workId: work.workId, reasonClass, error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    // The send returned, so the owner was told. Recording that receipt is a local write that must not be lost: a
    // failed write once must not send the same notice again on the next poll (rfcclub/anima#801 review), so it is
    // retried here before the raise is counted.
    if (recordDelivery(deps, { workId: work.workId, key, head, reasonClass, reason })) delivered += 1;
    else sentNotices(deps).add(key);
  }
  return delivered;
}

/**
 * How many times the delivery receipt is written before the raise is left pending for the next poll.
 */
const RECEIPT_WRITE_ATTEMPTS = 2;

/**
 * Notices this process has already sent whose receipt could not be written, per store. The send returned, so the owner
 * was told; the key stays here until the receipt heals, so a store that refuses the receipt write cannot turn one
 * raise into one notice per poll. A restart loses the set, and the retry then carries the original mesh message ID, so
 * the notice still has the identity of the first send rather than looking like a new one.
 */
const sentWithoutReceipt = new WeakMap<object, Set<string>>();

function sentNotices(deps: BlockRaiseDeps): Set<string> {
  const existing = sentWithoutReceipt.get(deps.store);
  if (existing) return existing;
  const created = new Set<string>();
  sentWithoutReceipt.set(deps.store, created);
  return created;
}

/**
 * Record that the notice for this block was sent. A receipt that cannot be written on every attempt is logged and the
 * key is remembered as sent: the next poll writes the receipt (in this process) instead of sending the notice again.
 * After a restart the same mesh message ID is used, so a repeat carries the identity of the original notice.
 */
function recordDelivery(
  deps: BlockRaiseDeps,
  input: { workId: string; key: string; head: string | null; reasonClass: BlockReasonClass; reason: string },
): boolean {
  const detail = { key: input.key, head: input.head, reasonClass: input.reasonClass, reason: input.reason };
  for (let attempt = 1; attempt <= RECEIPT_WRITE_ATTEMPTS; attempt += 1) {
    try {
      deps.store.appendEvent(input.workId, DELIVERED, detail);
      return true;
    } catch (error) {
      if (attempt === RECEIPT_WRITE_ATTEMPTS) {
        deps.log?.("error", "block raise was sent but its receipt could not be recorded; the next poll only heals the receipt", {
          workId: input.workId, reasonClass: input.reasonClass, error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return false;
}
