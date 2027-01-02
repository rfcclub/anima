/**
 * Pull-based work order execution runner for ANIMA (#917).
 *
 * Implements the agent order loop without in-place resumption or supervisor state machines:
 * 1. Pull and atomically claim the next open order of the worker's lane (`queue.pullAndClaim(agent, lane)`).
 * 2. Provision a lightweight shared-store worktree (`prepareOrderWorkspace`).
 * 3. Run one bounded session in that worktree.
 * 4. Apply deterministic host settlement:
 *    - Completed + verified -> cleanup workspace and mark `done`.
 *    - Unfinished/limit -> run optional host checkpoint commit, compose bounded handoff note,
 *      atomically drop the claimed order and enqueue a child continuation order (stopping at
 *      `maxHandoffDepth`), and clean/archive the finished worktree.
 *    - Hard failure -> drop the order with failure context and clean/archive safely.
 */

import { rmSync } from "node:fs";
import type { OrderActivitySink } from "../mesh-a2a/agent-activity";
import { isKiroRepoAllowed } from "./lane-providers";
import { resolveStallHeld } from "./resolve-stall-rule";
import { DEFAULT_CLAIM_LEASE_MS, DEFAULT_MAX_HANDOFF_DEPTH, REVIEW_RETRY_MAX_ROUND, RESOLVE_STALL_RETRY_DELAY_MS, stallKeyFromNote, type WorkOrder, type WorkOrderCredits, type WorkOrderLane, type WorkOrderQueue } from "./order-queue";
import {
  cleanupFinishedOrderWorktrees,
  orderWorktreeRoot,
  orderTreeContains,
  orderTreeHead,
  prepareOrderWorkspace,
  saveOrderCommit,
  type CleanupWorktreesResult,
  type OrderWorkspace,
} from "./order-workspace";
import { NO_CHANGE_BACKOFF_MS, NO_CHANGE_HOLD_PREFIX, issueBodyDigest, noChangeCountFromNote, withNoChangeCount } from "./no-change-hold";
import { NO_CHANGE_HOLD_AT, countNoChange } from "./no-change-rule";
import { PUSH_REFUSED_MARKER, hasPushRefusal, pushRefusalText } from "./push-refusal";
import { redactSecrets } from "./publish-secrets";
import { HANDOFF_MAX_CHARS } from "./work-order";

export interface OrderExecutionContext {
  title?: string;
  body?: string;
  feedback?: string;
  branch?: string;
  base?: string;
  /** The pull request head read from GitHub for this order; the tree must contain it before a session runs. */
  head?: string;
  /** GitHub reported that the pull request conflicts with its base. */
  conflicting?: boolean;
  /** Check names currently failing on the pull request head. */
  failingChecks?: string[];
}

/** How often an order that stopped only on rate limits is put back before it is dropped. */
export const RATE_LIMIT_REQUEUE_MAX = 3;
const RATE_LIMIT_MIN_WAIT_MS = 30_000;
const RATE_LIMIT_MAX_WAIT_MS = 10 * 60_000;
const RATE_LIMIT_NOTE = /^\[host\] rate-limit-retries=(\d+)\n?/;

/** The wait before a rate-limited order runs again: the endpoint's `Retry-After`, kept between 30 s and 10 min. */
export function rateLimitWaitMs(retryAfterMs: number): number {
  return Math.min(RATE_LIMIT_MAX_WAIT_MS, Math.max(RATE_LIMIT_MIN_WAIT_MS, retryAfterMs));
}

/** How many rate-limit requeues this order's handoff note records. */
export function rateLimitRetriesFromNote(note: string | null | undefined): number {
  const hit = RATE_LIMIT_NOTE.exec(note ?? "");
  return hit ? Number(hit[1]) : 0;
}

export type OrderSessionOutcome =
  | { status: "done"; prNumber?: number; prHead?: string; agentNote?: string; credits?: WorkOrderCredits; promptChars?: number; cancelled?: boolean }
  | { status: "limit"; agentNote?: string; reason?: string; credits?: WorkOrderCredits; promptChars?: number; cancelled?: boolean }
  | { status: "retry"; reason: string; retryAfterMs: number; /** How long the slot that failed rests before it takes another order; default `retryAfterMs`. */ slotRestMs?: number; credits?: WorkOrderCredits; promptChars?: number; cancelled?: boolean }
  | { status: "error"; reason: string; credits?: WorkOrderCredits; promptChars?: number; cancelled?: boolean };

export interface OrderCheckpointResult {
  committed: boolean;
  sha?: string;
  changedFiles?: string[];
}

export type RunNextWorkOrderResult =
  | { status: "empty" }
  /** Another process released or re-claimed the order while this one ran it, so nothing was settled here. */
  | { status: "superseded"; order: WorkOrder }
  | { status: "completed"; order: WorkOrder; cleanup?: CleanupWorktreesResult }
  | { status: "handed-off"; previous: WorkOrder; next: WorkOrder; cleanup?: CleanupWorktreesResult }
  | { status: "dropped"; order: WorkOrder; reason: string; capReached?: boolean; cleanup?: CleanupWorktreesResult };

export interface RunNextWorkOrderDeps {
  agent: string;
  /** The lane this worker serves (#935). Defaults to `work`: a work worker is never handed a review order. */
  lane?: WorkOrderLane;
  /** Marks the claim as this lane process's, so a later process can tell it from a claim taken by hand. */
  claimSource?: string;
  queue: WorkOrderQueue;
  workRootBase: string;
  resolveRepoSource: (repo: string) => string;
  baseBranch?: string;
  sharedNodeModulesDir?: string;
  maxHandoffDepth?: number;
  /** Optional repository allow-list filter for pulling and executing orders (gateway slots). */
  allowedRepos?: readonly string[];
  /** Optional external cancellation signal forwarded to the running session. */
  signal?: AbortSignal;
  resolveContext?: (order: WorkOrder) => Promise<OrderExecutionContext> | OrderExecutionContext;
  runSession: (input: {
    order: WorkOrder;
    workspace: OrderWorkspace;
    context: OrderExecutionContext;
    signal: AbortSignal;
    markRunning?: () => boolean;
  }) => Promise<OrderSessionOutcome>;
  /** When true, `runSession` invokes `markRunning()` itself at its actual turn/execution boundary (#1255). */
  manualRunningBoundary?: boolean;
  /** Explicit lease duration (ms) for attempt liveness tracking (#1255). */
  claimLeaseMs?: number;
  verifyDone?: (input: {
    order: WorkOrder;
    workspace: OrderWorkspace;
    outcome: Extract<OrderSessionOutcome, { status: "done" }>;
    /** "pre" is the check before a session runs: it records nothing. Absent or "post" is the check after a session. */
    phase?: "pre" | "post";
  }) => Promise<{ ok: true; prNumber?: number; prHead?: string; merged?: boolean; terminal?: boolean; noop?: boolean } | { ok: false; reason: string }>;
  checkpointCommit?: (input: {
    order: WorkOrder;
    workspace: OrderWorkspace;
  }) => Promise<OrderCheckpointResult>;
  /** Reads the commit an order tree is on; defaults to a sandboxed git call. Tests give a plain one. */
  treeHead?: (workspace: OrderWorkspace) => string | null;
  cleanupOnFinish?: boolean;
  archiveUnpushed?: boolean;
  forceCleanupOnDrop?: boolean;
  /** Interval for refreshing `claimed_at` while a session runs (defaults to 30s; <= 0 disables). */
  claimHeartbeatMs?: number;
  /** Told when this agent claims an order and when it lets go or finishes it (#1314). */
  activity?: OrderActivitySink;
  log?: (level: "info" | "error", msg: string, fields?: Record<string, unknown>) => void;
}

/**
 * Delay before the next check order of a no-op check (a clean head with nothing to resolve): the check loop re-queues
 * the pull request at the tail, but a pull request waiting for its reviewer does not burn a session every cycle.
 */
export const CHECK_NOOP_BACKOFF_MS = 5 * 60_000;

/**
 * Resolves the feature branch name for an order.
 * For `implement` handoff chains, derives the branch from the chain's root order so continuations
 * check out the parent's branch automatically even without explicit context overrides.
 */
export function resolveOrderBranch(
  order: WorkOrder,
  explicitBranch?: string,
  queue?: Pick<WorkOrderQueue, "rootOrder">,
): string {
  const custom = explicitBranch?.trim();
  if (custom) return custom;
  if (order.kind === "implement") {
    const root = queue?.rootOrder(order.orderId) ?? order;
    const cleanAgent = (root.assignee ?? order.assignee ?? "work").toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
    return `${cleanAgent}/${root.issue ?? order.issue}-${root.orderId}`;
  }
  if (order.kind === "review") {
    return `review/${order.prNumber ?? "pr"}-${order.orderId}`;
  }
  throw new Error(`${order.kind} order ${order.orderId} requires an explicit PR branch in execution context`);
}

/**
 * Builds a bounded handoff note combining host-verified facts (`reason`, `headSha`,
 * `changedFiles`) with any trailing summary emitted by the agent.
 */
export function buildOrderHandoffNote(input: {
  reason: string;
  agentNote?: string | null;
  headSha?: string | null;
  changedFiles?: readonly string[];
  /** Sessions in a row that changed nothing, this one included (#1444). */
  noChange?: number;
  /** Digest of the issue body the session saw (#1444). */
  issueBody?: string;
  maxChars?: number;
}): string {
  const cap = Math.max(128, Math.min(HANDOFF_MAX_CHARS, input.maxChars ?? HANDOFF_MAX_CHARS));
  const facts: string[] = [`stop=${input.reason.trim() || "limit"}`];
  if (input.headSha) facts.push(`head=${input.headSha.trim()}`);
  if (input.changedFiles && input.changedFiles.length > 0) {
    const sample = input.changedFiles.slice(0, 8).join(", ");
    const suffix = input.changedFiles.length > 8 ? ` (+${input.changedFiles.length - 8} more)` : "";
    facts.push(`files=[${sample}${suffix}]`);
  }
  if (input.noChange) facts.push(`no-change=${input.noChange}`);
  if (input.issueBody) facts.push(`issue-body=${input.issueBody}`);
  const header = `[host] ${facts.join(" ")}`;
  const rawAgentNote = redactSecrets(input.agentNote?.trim() ?? "");
  if (!rawAgentNote) return header.slice(0, cap);

  const separator = "\n";
  const remaining = cap - header.length - separator.length;
  if (remaining <= 0) return header.slice(0, cap);
  const clippedAgent =
    rawAgentNote.length > remaining ? `${rawAgentNote.slice(0, Math.max(0, remaining - 3))}...` : rawAgentNote;
  return `${header}${separator}${clippedAgent}`;
}

function runOrderCleanup(
  deps: Pick<RunNextWorkOrderDeps, "queue" | "workRootBase" | "baseBranch" | "archiveUnpushed">,
  force = false,
): CleanupWorktreesResult {
  return cleanupFinishedOrderWorktrees({
    queue: deps.queue,
    workRootBase: deps.workRootBase,
    baseBranch: deps.baseBranch,
    archiveUnpushed: deps.archiveUnpushed !== false,
    force,
  });
}

/**
 * Pulls, claims, and executes at most one open work order assigned to or available for `deps.agent`.
 * Unfinished attempts never resume in place: they become fresh child orders carrying a handoff note.
 */
export async function runNextWorkOrder(deps: RunNextWorkOrderDeps): Promise<RunNextWorkOrderResult> {
  let result: RunNextWorkOrderResult | undefined;
  try {
    result = await runClaimedWorkOrder(deps);
    return result;
  } finally {
    // A completed order is finished; a handed-off order is still carried through its continuation order, so the
    // agent keeps holding work under that order; any other end (empty, dropped, thrown) lets the order go.
    if (result?.status === "completed") deps.activity?.finished(deps.agent);
    else if (result?.status === "handed-off") {
      deps.activity?.handedOff?.(deps.agent, {
        orderId: result.next.orderId,
        kind: result.next.kind,
        repo: result.next.repo,
        issue: result.next.issue,
        prNumber: result.next.prNumber,
        attempt: deps.queue.latestAttempt(result.next.orderId)?.attempt,
      });
    } else if (result?.status !== "empty") deps.activity?.released(deps.agent);
  }
}

async function runClaimedWorkOrder(deps: RunNextWorkOrderDeps): Promise<RunNextWorkOrderResult> {
  const heartbeatMs = deps.claimHeartbeatMs === undefined ? 30_000 : deps.claimHeartbeatMs;
  const leaseMs =
    deps.claimLeaseMs ??
    (heartbeatMs > 0 ? Math.max(heartbeatMs * 3, DEFAULT_CLAIM_LEASE_MS) : DEFAULT_CLAIM_LEASE_MS);
  const order = deps.queue.pullAndClaim(
    deps.agent,
    deps.lane ?? "work",
    deps.claimSource,
    {
      ...(deps.allowedRepos !== undefined ? { repos: deps.allowedRepos } : {}),
      leaseMs,
    },
  );
  if (!order) return { status: "empty" };
  const attempt = deps.queue.latestAttempt(order.orderId)?.attempt;
  deps.activity?.claimed(deps.agent, {
    orderId: order.orderId, kind: order.kind, repo: order.repo, issue: order.issue, prNumber: order.prNumber, attempt,
  });

  const cancelController = new AbortController();
  const onExternalAbort = (): void => {
    cancelController.abort();
  };
  if (deps.signal) {
    if (deps.signal.aborted) cancelController.abort();
    else deps.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const takenOver = (): boolean =>
    deps.claimSource !== undefined && deps.queue.claimSource(order.orderId) !== deps.claimSource;
  const superseded = (): RunNextWorkOrderResult => {
    deps.log?.("info", "work order claim taken over; nothing settled", { orderId: order.orderId, agent: deps.agent });
    return { status: "superseded", order: deps.queue.get(order.orderId) ?? order };
  };
  const renew = (): void => {
    try {
      const cur = deps.queue.get(order.orderId);
      if (!cur || cur.state !== "claimed") {
        cancelController.abort();
        return;
      }
      const ok = deps.queue.renewClaim(order.orderId, deps.agent, deps.claimSource, { attempt, leaseMs });
      if (!ok) cancelController.abort();
    } catch {
      // Best-effort heartbeat; runner still settles cleanly if queue closed.
    }
  };
  let startedRunning = false;
  const startRunning = (): boolean => {
    if (startedRunning) return true;
    if (attempt === undefined) {
      startedRunning = true;
      return true;
    }
    const ok = deps.queue.markAttemptRunning(order.orderId, deps.agent, attempt, {
      source: deps.claimSource,
      leaseMs,
    });
    if (ok) startedRunning = true;
    return ok;
  };
  // Started before preparation: an unrenewed claim is taken for one whose process is gone.
  const heartbeatTimer = heartbeatMs > 0 ? setInterval(renew, heartbeatMs) : null;
  const stopHeartbeat = (): void => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (deps.signal) deps.signal.removeEventListener("abort", onExternalAbort);
  };

  let workspace: OrderWorkspace | null = null;
  let context: OrderExecutionContext = {};
  // The commit the tree started on: a session that ends on it with a clean tree changed nothing (#1444).
  let startHead: string | null = null;
  try {
    context = deps.resolveContext ? await deps.resolveContext(order) : {};
    const branch = resolveOrderBranch(order, context.branch, deps.queue);
    // Cloning blocks the event loop, so no timer fires while it runs.
    renew();
    workspace = prepareOrderWorkspace({
      workRootBase: deps.workRootBase,
      orderId: order.orderId,
      repo: order.repo,
      source: deps.resolveRepoSource(order.repo),
      branch,
      base: context.base ?? deps.baseBranch,
      resumeBranch: order.kind === "resolve-review",
      sharedNodeModulesDir: deps.sharedNodeModulesDir,
    });
    // A refresh from GitHub can fail without a trace, leaving the tree behind. Work on it would undo newer commits.
    // The drop is a preparation failure, so it spends no resolve-review round and the next scan orders it again.
    if (context.head && !orderTreeContains(workspace, context.head)) {
      throw new Error(`pull request head ${context.head} is not in the work tree`);
    }
    renew();
    startHead = (deps.treeHead ?? orderTreeHead)(workspace);
  } catch (error) {
    stopHeartbeat();
    if (takenOver()) return superseded();
    const reason = error instanceof Error ? error.message : String(error);
    const dropped = deps.queue.drop(order.orderId, `dropped: workspace preparation failed: ${reason}`, {
      attempt,
      source: deps.claimSource,
      reasonCode: "preparation_failed",
    });
    if (!dropped.ok && dropped.reason === "stale-attempt") return superseded();
    const cleanup =
      deps.cleanupOnFinish !== false
        ? runOrderCleanup(deps, Boolean(deps.forceCleanupOnDrop))
        : undefined;
    if (deps.cleanupOnFinish !== false) {
      rmSync(orderWorktreeRoot(deps.workRootBase, order.orderId), { recursive: true, force: true });
    }
    deps.log?.("error", "work order preparation failed", { orderId: order.orderId, error: reason });
    return {
      status: "dropped",
      order: dropped.ok ? (dropped.order ?? order) : order,
      reason,
      ...(cleanup ? { cleanup } : {}),
    };
  }

  try {
    if (deps.allowedRepos !== undefined && !isKiroRepoAllowed(order.repo, deps.allowedRepos)) {
      if (takenOver()) return superseded();
      const reason = "repository is not in gateway allow-list";
      const dropped = deps.queue.drop(order.orderId, `dropped: ${reason}`, {
        attempt,
        source: deps.claimSource,
        reasonCode: "preparation_failed",
      });
      if (!dropped.ok && dropped.reason === "stale-attempt") return superseded();
      const cleanup =
        deps.cleanupOnFinish !== false ? runOrderCleanup(deps, Boolean(deps.forceCleanupOnDrop)) : undefined;
      deps.log?.("error", "work order blocked by repository allow-list", { orderId: order.orderId, repo: order.repo });
      return {
        status: "dropped",
        order: dropped.ok ? (dropped.order ?? order) : order,
        reason,
        ...(cleanup ? { cleanup } : {}),
      };
    }

    if (!deps.manualRunningBoundary) {
      if (!startRunning() && takenOver()) return superseded();
    }

    // A check order whose pull request needs nothing (no change request to answer, thread, conflict or failing check)
    // is settled by the host check alone: no model session runs (#1495). A merge, a closed pull request or a hold
    // settle the same way. Anything else still runs the session.
    let preVerified: Awaited<ReturnType<NonNullable<typeof deps.verifyDone>>> | null = null;
    if (order.kind === "resolve-review" && order.prNumber !== null && deps.verifyDone) {
      try {
        const pre = await deps.verifyDone({ order, workspace, outcome: { status: "done" }, phase: "pre" });
        if (pre.ok && (pre.noop === true || pre.merged === true || pre.terminal === true)) preVerified = pre;
      } catch {
        preVerified = null;
      }
    }

    let outcome: OrderSessionOutcome;
    try {
      outcome = preVerified ? { status: "done" } : await deps.runSession({
        order,
        workspace,
        context,
        signal: cancelController.signal,
        markRunning: startRunning,
      });
    } catch (error) {
      outcome = { status: "error", reason: error instanceof Error ? error.message : String(error) };
    }

    const credits = outcome.credits;
    if (outcome.promptChars !== undefined) deps.queue.recordPromptChars(order.orderId, outcome.promptChars);

    if (outcome.cancelled || (cancelController.signal.aborted && outcome.status !== "done")) {
      if (takenOver()) return superseded();
      const reason = "reason" in outcome && outcome.reason ? outcome.reason : "order cancelled";
      const current = deps.queue.get(order.orderId);
      let settledOrder = current ?? order;
      if (current?.state === "claimed") {
        const dropped = deps.queue.drop(
          order.orderId,
          "dropped: order cancelled",
          {
            ...(credits !== undefined ? { credits } : {}),
            attempt,
            source: deps.claimSource,
            reasonCode: "cancelled",
          },
        );
        if (!dropped.ok && dropped.reason === "stale-attempt") return superseded();
        settledOrder = dropped.ok ? dropped.order : (deps.queue.get(order.orderId) ?? settledOrder);
      } else if (credits !== undefined) {
        settledOrder = deps.queue.recordCredits(order.orderId, credits) ?? settledOrder;
      }
      const cleanup =
        deps.cleanupOnFinish !== false ? runOrderCleanup(deps, Boolean(deps.forceCleanupOnDrop)) : undefined;
      deps.log?.("info", "work order cancelled", { orderId: order.orderId, reason });
      return {
        status: "dropped",
        order: settledOrder,
        reason,
        ...(cleanup ? { cleanup } : {}),
      };
    }

    if (outcome.status === "done") {
      let prNumber = outcome.prNumber;
      let prHead = outcome.prHead;
      // True when the pull request is merged, closed or held: the check loop ends there and no next check is queued.
      let terminal = false;
      // True when the check passed with nothing to resolve: the next check is queued with a short backoff.
      let noop = false;
      if (deps.verifyDone) {
        try {
          const verified = preVerified ?? await deps.verifyDone({ order, workspace, outcome });
          if (!verified.ok) {
            outcome = {
              status: "limit",
              reason: `done verification failed: ${verified.reason}`,
              ...(outcome.agentNote ? { agentNote: outcome.agentNote } : {}),
              ...(credits !== undefined ? { credits } : {}),
            };
          } else {
            prNumber = verified.prNumber ?? prNumber;
            prHead = verified.prHead ?? prHead;
            terminal = verified.merged === true || verified.terminal === true;
            noop = verified.noop === true;
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          outcome = {
            status: "limit",
            reason: `done verification threw: ${msg}`,
            ...(credits !== undefined ? { credits } : {}),
          };
        }
      }
      if (outcome.status === "done") {
        if (takenOver()) return superseded();
        const doneRes = deps.queue.complete(order.orderId, deps.agent, {
          prNumber,
          prHead,
          ...(credits !== undefined ? { credits } : {}),
          attempt,
          source: deps.claimSource,
        });
        if (!doneRes.ok && doneRes.reason === "stale-attempt") return superseded();
        const cleanup = deps.cleanupOnFinish !== false ? runOrderCleanup(deps, false) : undefined;
        if (!doneRes.ok) {
          let latest = doneRes.order ?? order;
          if (credits !== undefined && latest.state === "dropped") {
            latest = deps.queue.recordCredits(order.orderId, credits) ?? latest;
          }
          return {
            status: "dropped",
            order: latest,
            reason: `complete refused (${doneRes.reason})`,
            ...(cleanup ? { cleanup } : {}),
          };
        }
        deps.log?.("info", "work order completed", { orderId: order.orderId, agent: deps.agent, prNumber, prHead });
        if (order.kind === "resolve-review" && order.prNumber !== null && !terminal) {
          // PR check loop (#1135, owner 2026-12-20): every check is followed by the next check at the tail of the
          // queue until the pull request merges. A check with nothing to resolve re-enqueues too.
          const nextHead = prHead ?? order.prHead;
          if (nextHead) {
            deps.queue.enqueue({
              kind: "resolve-review",
              repo: order.repo,
              prNumber: order.prNumber,
              prHead: nextHead,
              reviewRound: deps.queue.nextResolveRound({ repo: order.repo, prNumber: order.prNumber }),
              assignee: order.assignee,
              priority: order.priority,
              ...(noop ? { notBefore: new Date(Date.now() + CHECK_NOOP_BACKOFF_MS).toISOString() } : {}),
            });
          }
        }
        return { status: "completed", order: doneRes.order, ...(cleanup ? { cleanup } : {}) };
      }
    }

    if (takenOver()) return superseded();

    // A transient provider failure leaves the review undone: put a fresh order for the same reviewer and head at the
    // queue with a short back-off instead of waiting for the next scan (bounded retries per head).
    // A work order that stopped only on rate limits goes back to the queue with a delay, a bounded number of times;
    // past the bound it is dropped like any other failure.
    if (outcome.status === "retry" && order.kind !== "review") {
      const tries = rateLimitRetriesFromNote(order.handoffNote);
      if (tries < RATE_LIMIT_REQUEUE_MAX) {
        if (takenOver()) return superseded();
        const prior = (order.handoffNote ?? "").replace(RATE_LIMIT_NOTE, "");
        const note = `[host] rate-limit-retries=${tries + 1}\n${prior}`.slice(0, HANDOFF_MAX_CHARS);
        const handed = deps.queue.handoff(order.orderId, deps.agent, note, {
          notBefore: new Date(Date.now() + rateLimitWaitMs(outcome.retryAfterMs)).toISOString(),
          maxDepth: order.kind === "resolve-review" ? Infinity : (deps.maxHandoffDepth ?? DEFAULT_MAX_HANDOFF_DEPTH),
          ...(credits !== undefined ? { credits } : {}),
          attempt,
          source: deps.claimSource,
          reasonCode: "released",
        });
        if (!handed.ok && handed.reason === "stale-attempt") return superseded();
        if (handed.ok) {
          const cleanup =
            deps.cleanupOnFinish !== false ? runOrderCleanup(deps, Boolean(deps.forceCleanupOnDrop)) : undefined;
          deps.log?.("info", "work order requeued after a rate limit", {
            orderId: order.orderId, nextOrderId: handed.next.orderId, retries: tries + 1, agent: deps.agent,
          });
          return { status: "handed-off", previous: handed.previous, next: handed.next, ...(cleanup ? { cleanup } : {}) };
        }
      }
      // Cap spent or the queue refused the handoff: the order ends like any other failure.
    } else if (outcome.status === "retry") {
      if (takenOver()) return superseded();
      const reason = outcome.reason?.trim() || "transient failure";
      const dropped = deps.queue.drop(
        order.orderId,
        withNoChangeCount(`dropped: retry after ${reason}`, order.kind === "implement" ? noChangeCountFromNote(order.handoffNote) : 0),
        {
          ...(credits !== undefined ? { credits } : {}),
          attempt,
          source: deps.claimSource,
          reasonCode: "released",
        },
      );
      if (!dropped.ok && dropped.reason === "stale-attempt") return superseded();
      const retryCapSpent = order.kind === "review"
        && order.assignee !== null
        && order.prHead !== null
        && order.prNumber !== null
        && deps.queue.reviewRetriesExhaustedByAgent({
          repo: order.repo,
          prNumber: order.prNumber,
          prHead: order.prHead,
        }).has(order.assignee.toLowerCase());
      let deferred: WorkOrder | null = null;
      if (dropped.ok && !retryCapSpent && order.kind === "review" && order.prHead && order.prNumber !== null && order.reviewRound < REVIEW_RETRY_MAX_ROUND) {
        const notBefore = new Date(Date.now() + Math.max(1_000, outcome.retryAfterMs)).toISOString();
        const enq = deps.queue.enqueue({
          kind: "review",
          repo: order.repo,
          prNumber: order.prNumber,
          prHead: order.prHead,
          reviewRound: order.reviewRound + 1,
          assignee: order.assignee,
          priority: order.priority,
          notBefore,
        });
        if (enq.created) deferred = enq.order;
      }
      const cleanup =
        deps.cleanupOnFinish !== false ? runOrderCleanup(deps, Boolean(deps.forceCleanupOnDrop)) : undefined;
      deps.log?.("info", "review order deferred after transient failure", {
        orderId: order.orderId,
        nextOrderId: deferred?.orderId ?? null,
        reason,
        agent: deps.agent,
        retryAfterMs: outcome.retryAfterMs,
      });
      return {
        status: "dropped",
        order: dropped.ok ? (dropped.order ?? order) : order,
        reason,
        ...(cleanup ? { cleanup } : {}),
      };
    }

    if (outcome.status === "limit") {
      // Read-only review orders produce no branch progress; drop on limit instead of looping un-checkpointed retries.
      if (order.kind === "review") {
        if (takenOver()) return superseded();
        const reason = outcome.reason?.trim() || "session limit reached";
        const dropped = deps.queue.drop(
          order.orderId,
          `dropped: review ${reason}`,
          {
            ...(credits !== undefined ? { credits } : {}),
            attempt,
            source: deps.claimSource,
            reasonCode: startedRunning ? "runner_failed" : "preparation_failed",
          },
        );
        if (!dropped.ok && dropped.reason === "stale-attempt") return superseded();
        const cleanup =
          deps.cleanupOnFinish !== false ? runOrderCleanup(deps, Boolean(deps.forceCleanupOnDrop)) : undefined;
        deps.log?.("error", "review order dropped on limit", { orderId: order.orderId, reason, agent: deps.agent });
        return {
          status: "dropped",
          order: dropped.ok ? (dropped.order ?? order) : order,
          reason,
          ...(cleanup ? { cleanup } : {}),
        };
      }
      let checkpoint: OrderCheckpointResult = { committed: false };
      let checkpointError: string | undefined;
      let checkpointThrew = false;
      if (deps.checkpointCommit) {
        try {
          checkpoint = await deps.checkpointCommit({ order, workspace });
        } catch (error) {
          checkpointError = error instanceof Error ? error.message : String(error);
          checkpointThrew = true;
        }
      }
      // The continuation order makes a repository of its own, so this one's commits have to reach the shared store.
      const kept = saveOrderCommit({
        sharedObjectStore: workspace.sharedObjectStore,
        root: workspace.root,
        home: workspace.home,
        ref: `refs/heads/${workspace.branch}`,
      });
      if (!kept.ok) checkpointError = [checkpointError, `progress not kept: ${kept.err}`].filter(Boolean).join("; ");
      const reasonParts = [outcome.reason?.trim() || "session limit reached"];
      if (checkpointError) reasonParts.push(`checkpoint error: ${checkpointError}`);
      // A worker that claimed it was done but left no pull request, with a clean tree on the head it started on, changed
      // nothing. Running it again at once only repeats its answer: retry once after a backoff, then hold (#1444).
      const headNow = checkpoint.sha?.trim().toLowerCase() ?? (deps.treeHead ?? orderTreeHead)(workspace);
      const pushRefused = hasPushRefusal(outcome.agentNote) || hasPushRefusal(outcome.reason);
      const noChangeCandidate = order.kind === "implement"
        && !pushRefused
        && (outcome.reason ?? "").includes("no verified open PR")
        && !checkpoint.committed
        && !checkpointThrew;
      // A head git could not give us says nothing either way: keep the count (#1455).
      const headUnreadable = startHead === null || headNow === null;
      const changedNothing = noChangeCandidate && !headUnreadable && headNow === startHead;
      const noChangeCount = order.kind === "implement"
        ? countNoChange(
          noChangeCountFromNote(order.handoffNote),
          changedNothing ? "unchanged" : headUnreadable && noChangeCandidate ? "unknown" : "changed",
        )
        : 0;
      const noteInput = {
        reason: reasonParts.join("; "),
        agentNote: outcome.agentNote,
        headSha: checkpoint.sha,
        changedFiles: checkpoint.changedFiles,
        ...(noChangeCount > 0 ? {
          noChange: noChangeCount,
          ...(context.body !== undefined ? { issueBody: issueBodyDigest(context.body) } : {}),
        } : {}),
      };
      const note = buildOrderHandoffNote(noteInput);
      if (takenOver()) return superseded();
      if (pushRefused) {
        const refusal = pushRefusalText(outcome.agentNote) ?? pushRefusalText(outcome.reason) ?? PUSH_REFUSED_MARKER;
        const blocked = deps.queue.drop(order.orderId, `blocked: ${refusal}`, {
          ...(credits !== undefined ? { credits } : {}),
          attempt,
          source: deps.claimSource,
          reasonCode: "released",
        });
        if (!blocked.ok && blocked.reason === "stale-attempt") return superseded();
        const cleanup =
          deps.cleanupOnFinish !== false ? runOrderCleanup(deps, Boolean(deps.forceCleanupOnDrop)) : undefined;
        deps.log?.("error", "work order blocked: the push was refused for a missing permission", { orderId: order.orderId, repo: order.repo, issue: order.issue });
        return {
          status: "dropped",
          order: blocked.ok ? (blocked.order ?? order) : (blocked.order ?? order),
          reason: `blocked: ${refusal}`,
          ...(cleanup ? { cleanup } : {}),
        };
      }
      if (noChangeCount >= NO_CHANGE_HOLD_AT) {
        const held = deps.queue.drop(
          order.orderId,
          `${NO_CHANGE_HOLD_PREFIX} ${buildOrderHandoffNote({ ...noteInput, maxChars: HANDOFF_MAX_CHARS - NO_CHANGE_HOLD_PREFIX.length - 1 })}`,
          {
            ...(credits !== undefined ? { credits } : {}),
            attempt,
            source: deps.claimSource,
            reasonCode: "released",
          },
        );
        if (!held.ok && held.reason === "stale-attempt") return superseded();
        const cleanup =
          deps.cleanupOnFinish !== false ? runOrderCleanup(deps, Boolean(deps.forceCleanupOnDrop)) : undefined;
        deps.log?.("info", "work order held: two sessions in a row changed nothing, waiting for the issue to change", {
          orderId: order.orderId, repo: order.repo, issue: order.issue,
        });
        return {
          status: "dropped",
          order: held.ok ? (held.order ?? order) : (held.order ?? order),
          reason: "held: two sessions in a row changed nothing",
          ...(cleanup ? { cleanup } : {}),
        };
      }
      // The same failed verification on the same head, again and again, will not fix itself: stop the chain and leave
      // the pull request flagged for a person instead of making another order (#1380).
      let retryNotBefore: string | null = null;
      const stallKey = order.kind === "resolve-review" && order.prNumber !== null ? stallKeyFromNote(note) : null;
      if (stallKey !== null && order.prNumber !== null) {
        const prior = deps.queue.resolveReviewStall({ repo: order.repo, prNumber: order.prNumber, prHead: order.prHead });
        if (prior.key === stallKey && resolveStallHeld(prior.count + 1)) {
          const stopped = deps.queue.drop(order.orderId, note, {
            ...(credits !== undefined ? { credits } : {}),
            attempt,
            source: deps.claimSource,
            reasonCode: "released",
          });
          if (!stopped.ok && stopped.reason === "stale-attempt") return superseded();
          const cleanup =
            deps.cleanupOnFinish !== false ? runOrderCleanup(deps, Boolean(deps.forceCleanupOnDrop)) : undefined;
          deps.log?.("error", "work order stopped: the same verification failure repeated on this head, a person must look", {
            orderId: order.orderId, prNumber: order.prNumber, head: order.prHead, reason: stallKey,
          });
          return {
            status: "dropped",
            order: stopped.ok ? (stopped.order ?? order) : (stopped.order ?? order),
            reason: stallKey,
            ...(cleanup ? { cleanup } : {}),
          };
        }
        // A retry of the same failure waits, and carries this session's answer in the handoff note.
        retryNotBefore = new Date(Date.now() + RESOLVE_STALL_RETRY_DELAY_MS).toISOString();
      }
      const handed = deps.queue.handoff(order.orderId, deps.agent, note, {
        ...(retryNotBefore !== null ? { notBefore: retryNotBefore } : {}),
        // The check loop continues through a HANDOFF until the pull request merges (#1135); only implement chains
        // keep the depth cap.
        maxDepth: order.kind === "resolve-review" ? Infinity : (deps.maxHandoffDepth ?? DEFAULT_MAX_HANDOFF_DEPTH),
        ...(noChangeCount > 0 ? { notBefore: new Date(Date.now() + NO_CHANGE_BACKOFF_MS).toISOString() } : {}),
        ...(credits !== undefined ? { credits } : {}),
        attempt,
        source: deps.claimSource,
        reasonCode: "released",
      });
      if (!handed.ok && handed.reason === "stale-attempt") return superseded();
      const cleanup =
        deps.cleanupOnFinish !== false ? runOrderCleanup(deps, Boolean(deps.forceCleanupOnDrop)) : undefined;
      if (!handed.ok) {
        let latest = handed.order ?? order;
        if (credits !== undefined && handed.reason !== "depth-cap-reached" && latest.state === "dropped") {
          latest = deps.queue.recordCredits(order.orderId, credits) ?? latest;
        }
        deps.log?.("error", "work order handoff stopped", {
          orderId: order.orderId,
          reason: handed.reason,
          agent: deps.agent,
        });
        return {
          status: "dropped",
          order: latest,
          reason: handed.reason,
          capReached: handed.reason === "depth-cap-reached",
          ...(cleanup ? { cleanup } : {}),
        };
      }
      deps.log?.("info", "work order handed off", {
        previousOrderId: handed.previous.orderId,
        nextOrderId: handed.next.orderId,
        agent: deps.agent,
      });
      return {
        status: "handed-off",
        previous: handed.previous,
        next: handed.next,
        ...(cleanup ? { cleanup } : {}),
      };
    }

    const dropped = deps.queue.drop(
      order.orderId,
      withNoChangeCount(`dropped: ${outcome.reason}`, order.kind === "implement" ? noChangeCountFromNote(order.handoffNote) : 0),
      {
        ...(credits !== undefined ? { credits } : {}),
        attempt,
        source: deps.claimSource,
        reasonCode: startedRunning ? "runner_failed" : "preparation_failed",
      },
    );
    if (!dropped.ok && dropped.reason === "stale-attempt") return superseded();
    let finalOrder = dropped.ok ? (dropped.order ?? order) : (dropped.order ?? order);
    if (!dropped.ok && dropped.reason === "already-terminal" && credits !== undefined) {
      finalOrder = deps.queue.recordCredits(order.orderId, credits) ?? finalOrder;
    }
    const cleanup =
      deps.cleanupOnFinish !== false ? runOrderCleanup(deps, Boolean(deps.forceCleanupOnDrop)) : undefined;
    deps.log?.("error", "work order dropped on failure", { orderId: order.orderId, reason: outcome.reason });
    return {
      status: "dropped",
      order: finalOrder,
      reason: outcome.reason,
      ...(cleanup ? { cleanup } : {}),
    };
  } finally {
    stopHeartbeat();
  }
}
