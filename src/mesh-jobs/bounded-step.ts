/**
 * The bounded next step a blocked work may take without a person (rfcclub/anima#801).
 *
 * A block is followed by an automatic step only when that step is safe and the lane can still take it: a limit block
 * continues when the work root remains and the lane has backlog capacity, a "no progress" block is retried once with
 * another configured author while that author's agent budget can pay for a session and the old execution provably
 * stopped at a verified checkpoint (rfcclub/anima#776 replaced the per-work allowances with the agent budget). The
 * dispatcher takes that step; the status read uses this same decision to say whether a candidate is one the lane can
 * take on its own or one that needs the owner, so the two can never disagree about what is retry-eligible
 * (rfcclub/anima#801 review).
 */

import { existsSync } from "node:fs";

import type { MeshJobsWorkConfig } from "./config";
import { blockNumber } from "../work/block-raise";
import { LIMIT_BLOCK_REASON, NO_PROGRESS_BLOCK_REASON, type WorkRecord, type WorkStore } from "../work/store";
import { checkContinuation, type TreeRead } from "../work/stops";
import { backlogHasCapacity } from "./slots";

/** The work store capabilities a step decision reads; a missing one fails closed (no automatic step). */
export type BoundedStepStore =
  Partial<Pick<WorkStore, "listEvents" | "latestEndedSession" | "getStop" | "listSessions" | "listWorks" | "agentBudget">>;

export interface BoundedStepDeps {
  store: BoundedStepStore;
  /** The author pool, so a retry names another configured author. Absent: no retry is decided. */
  work?: MeshJobsWorkConfig;
  /** Read-only git in a work tree; absent means a transfer cannot be verified, so nothing moves. */
  readTree?: TreeRead;
  /** How often one block's retry may be refused by the gateway before it waits for a person (default 2). */
  maxStartRedispatch?: number;
  /** The instant the slot count is taken at; the same clock the dispatcher polls with (default now). */
  now?: () => number;
  /**
   * How long a revising work without progress holds a slot (default 2 hours). The dispatcher counts its backlog with
   * `work.reviseStallMs`; reading the same bound here keeps a continuation marked `lane` one the dispatcher takes
   * (rfcclub/anima#801 review).
   */
  reviseStallMs?: number;
}

/** The mesh ID of the author a work is pinned to, or null if it cannot be resolved (rfcclub/anima#716). */
export function resolveAuthorMeshId(work: MeshJobsWorkConfig, agent: string): string | null {
  const id = agent === work.author
    ? work.authorMeshId
    : work.extraAuthors?.find((author) => author.agent === agent)?.meshId;
  const trimmed = id?.trim();
  return trimmed ? trimmed : null;
}

/** How many bounded automatic transfers this work already committed; one block is one transfer. */
export function priorRetries(store: BoundedStepStore, workId: string): number {
  return (store.listEvents ? store.listEvents(workId) : []).filter((event) => event.kind === "no-progress-retry").length;
}

/** The event recording one bounded transfer the gateway refused; one block is bounded by these. */
export const RETRY_REFUSED_EVENT = "no-progress-retry-refused";

/**
 * How many times this block's transfer was already enqueued and refused because the gateway answered with the
 * approval's own job, bounded like an expired start job (`maxStartRedispatch`).
 */
export function refusedRetries(store: BoundedStepStore, workId: string, block: number): number {
  return (store.listEvents ? store.listEvents(workId) : []).filter((event) => event.kind === RETRY_REFUSED_EVENT &&
    (event.detail as { block?: unknown } | null)?.block === block).length;
}

/**
 * The author a "no progress" block should be retried with, or null when no bounded automatic retry is safe
 * (rfcclub/anima#801). One retry per work: another configured author with a mesh ID, an agent budget left to run,
 * no recorded pull request (a pull request is verified against the actor of the author that opened it) and no
 * earlier retry.
 *
 * A work carries no per-work session allowance any more (rfcclub/anima#776): what can still refuse the next session
 * is the agent's budget, which is the same balance the dispatcher's reservation spends.
 */
export function retryAuthor(
  record: WorkRecord, work: MeshJobsWorkConfig, retries: number, store: BoundedStepStore = {},
): string | null {
  if (!NO_PROGRESS_BLOCK_REASON.test(record.blockedReason ?? "")) return null;
  if (record.prNumber !== null || retries > 0) return null;
  const other = [work.author, ...(work.extraAuthors ?? []).map((extra) => extra.agent)]
    .find((agent) => agent !== record.author);
  if (!other || !resolveAuthorMeshId(work, other)) return null;
  // A store that cannot report the agent's budget proves no balance left: the step stays for a person. Only the
  // dispatcher's own reservation decides whether the next session may run, so a caller that cannot ask it here would
  // otherwise advertise a step the lane then refuses (rfcclub/anima#801 review).
  if (!store.agentBudget || store.agentBudget(other).remainingMs <= 0) return null;
  return other;
}

/**
 * Whether moving this blocked work to another author is safe (rfcclub/anima#801 review): the old writer must have
 * stopped, and a verified checkpoint must still hold every unfinished edit. Anything unproven leaves the work
 * blocked with its files untouched, for a person.
 */
export function transferIsSafe(deps: Pick<BoundedStepDeps, "store" | "readTree">, record: WorkRecord): boolean {
  const { store, readTree } = deps;
  if (!readTree || !store.latestEndedSession || !store.getStop || !store.listEvents || !store.listSessions) return false;
  // The old execution stopped: the last session ended with a trusted, proven, uninterrupted stop.
  const session = store.latestEndedSession(record.workId);
  if (!session || session.endedAt === null || session.endedUnknown) return false;
  const stop = store.getStop(session.sessionId);
  if (!stop || stop.workId !== record.workId || !stop.trusted || stop.cessation !== "proven" || stop.interrupted ||
      stop.stopCause === "interrupted") return false;
  // No session of this work is still open, so no writer is left running behind the block.
  if (store.listSessions(record.workId).some((candidate) => candidate.endedAt === null)) return false;
  // The checkpoint still describes the tree: the unfinished edits are in it and nothing moved since the stop.
  // The methods are bound: they read the store's database through `this`.
  return checkContinuation(
    {
      latestEndedSession: (workId) => store.latestEndedSession!(workId),
      getStop: (sessionId) => store.getStop!(sessionId),
      listEvents: (workId) => store.listEvents!(workId),
    },
    record, readTree,
  ).ok;
}

/**
 * Cheap, local checks first: only a limit block with a work root may cost remote calls. A work carries no per-work
 * continuation allowance any more (rfcclub/anima#776): the store re-arms it once per trusted limit stop, and the
 * next session is then decided by the agent's budget. This is the condition the dispatcher's continuation branch
 * reads, and the only one.
 */
export function mayContinue(record: WorkRecord): boolean {
  return LIMIT_BLOCK_REASON.test(record.blockedReason ?? "") && existsSync(record.root);
}

/** Which bounded step the lane may take for this blocked work on its own, or null when only a person can unblock it. */
export type BoundedStepKind = "continuation" | "retry";

/**
 * The bounded step the dispatcher would take for this blocked work now, or null. Both branches read the same
 * conditions the dispatch branches read, so a candidate offered as automatic is one the lane actually takes, and a
 * block outside them is offered only as needing the owner.
 */
export function boundedStep(deps: BoundedStepDeps, record: WorkRecord): BoundedStepKind | null {
  // A continuation is the dispatcher's *backlog* step: it is taken only while the lane has room for one more work
  // (`BACKLOG_IN_FLIGHT_LIMIT`). Reading the same capacity here keeps a candidate marked `lane` one the dispatcher
  // really continues, instead of one it defers while other works hold the slots (rfcclub/anima#801 review).
  if (record.sessionsUsed > 0 && record.prNumber === null && mayContinue(record) &&
      backlogHasCapacity(deps.store, (deps.now ?? Date.now)(), deps.reviseStallMs)) return "continuation";
  const { work } = deps;
  if (!work) return null;
  const author = retryAuthor(record, work, priorRetries(deps.store, record.workId), deps.store);
  if (!author) return null;
  // A block whose transfer the gateway already refused the allowed number of times waits for a person.
  const block = deps.store.listEvents ? blockNumber(deps.store.listEvents(record.workId)) : 0;
  if (refusedRetries(deps.store, record.workId, block) >= (deps.maxStartRedispatch ?? 2)) return null;
  return transferIsSafe(deps, record) ? "retry" : null;
}
