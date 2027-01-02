/**
 * Host helpers and periodic worker loop wiring for the pull-based work order lane (#917).
 *
 * Bridges `runNextWorkOrder` with host git checkpoints, GitHub verification (via injected
 * read adapters), bounded handoff prompt formatting, and non-overlapping worker ticks.
 */

import { dirname } from "node:path";
import type { WorkOrder, WorkOrderLane, WorkOrderQueue } from "./order-queue";
import { createWorkOpaqueId } from "./store";
import {
  runNextWorkOrder,
  type OrderCheckpointResult,
  type OrderExecutionContext,
  type RunNextWorkOrderDeps,
} from "./order-runner";
import type { LaneProvider } from "./lane-providers";
import { laneSlotKey, nextRunning, claimAt, slotsForKey } from "./lane-slots";
import { formatFailingChecksLine } from "./evidence";
import type { OpenPrCandidate, PrFeedbackSummary } from "./order-scanner";
import type { OrderWorkspace } from "./order-workspace";
import { defaultDenyReadRoots, WORK_COMMIT_IDENTITY } from "./sandbox";
import { treeGit } from "./workspace";
import { HANDOFF_MAX_CHARS } from "./work-order";

/** Default worker polling cadence (30 seconds) when `work.orderMode === "active"`. */
export const ORDER_WORKER_TICK_MS = 30_000;

/** The model plan allows four sessions at once (owner, 2026-12-13); the order worker used to run exactly one. */
export const DEFAULT_ORDER_CONCURRENCY = 4;

export function orderConcurrencyFromEnv(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.ANIMA_WORK_ORDER_CONCURRENCY);
  return Number.isSafeInteger(n) && n >= 1 ? n : DEFAULT_ORDER_CONCURRENCY;
}

/**
 * Splits total session concurrency between work and review lanes so running both lanes concurrently
 * stays within the global session plan (`ANIMA_WORK_ORDER_CONCURRENCY`) and caps review slots by reviewer pool size (#935).
 */
export function splitOrderLaneConcurrency(
  total: number,
  bothActive: boolean,
  reviewPoolSize?: number,
): { work: number; review: number } {
  const safeTotal = Math.max(1, Math.floor(total));
  const poolCap = reviewPoolSize === undefined ? safeTotal : Math.max(0, Math.floor(reviewPoolSize));
  if (!bothActive) {
    return { work: safeTotal, review: Math.min(safeTotal, poolCap) };
  }
  // With a single session budget both lanes cannot run concurrently; the caller alternates them via a shared budget.
  const review = safeTotal < 2 ? 0 : Math.min(poolCap, Math.floor(safeTotal / 2));
  const work = safeTotal - review;
  return { work, review };
}

/**
 * Shared concurrency cap across multiple `startWorkOrderWorkerTick` loops so lanes share a tight
 * global session budget without exceeding it or starving one side (#1103).
 */
export interface SharedLaneBudget {
  tryAcquire(onAvailable?: () => void): (() => void) | null;
  unwait(onAvailable: () => void): void;
}

export function createSharedLaneBudget(limit: number): SharedLaneBudget {
  const max = Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 1));
  let active = 0;
  const waiters: Array<() => void> = [];

  const enqueue = (onAvailable: () => void): void => {
    if (!waiters.includes(onAvailable)) waiters.push(onAvailable);
  };

  return {
    tryAcquire(onAvailable) {
      if (active >= max) {
        if (onAvailable) enqueue(onAvailable);
        return null;
      }
      active += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        active -= 1;
        // Keep waking FIFO waiters until the freed slot is claimed or no waiters remain.
        while (active < max && waiters.length > 0) {
          waiters.shift()!();
        }
      };
    },
    unwait(onAvailable) {
      const idx = waiters.indexOf(onAvailable);
      if (idx >= 0) waiters.splice(idx, 1);
    },
  };
}

export type OrderGitRunner = (
  cwd: string,
  home: string,
  args: string[],
) => { ok: boolean; out: string; err: string };

/**
 * The order's tree and its Git configuration belong to the author, so the host runs git there only inside the same
 * write sandbox as the author's tools (see `treeGit`). The commit identity is the work lane's.
 */
export function defaultGitRunner(cwd: string, home: string, args: string[]): { ok: boolean; out: string; err: string } {
  return treeGit(dirname(cwd), home, [
    "-c", `user.name=${WORK_COMMIT_IDENTITY.name}`, "-c", `user.email=${WORK_COMMIT_IDENTITY.email}`, ...args,
  ], defaultDenyReadRoots());
}

/**
 * Commits dirty changes inside an order's worktree on an unfinished/limit stop so
 * committed progress survives worktree cleanup and continuation handoffs.
 */
export function createOrderGitCheckpointCommit(
  git: OrderGitRunner = defaultGitRunner,
): NonNullable<RunNextWorkOrderDeps["checkpointCommit"]> {
  return async ({ order, workspace }): Promise<OrderCheckpointResult> => {
    const status = git(workspace.tree, workspace.home, ["status", "--porcelain"]);
    if (!status.ok) {
      throw new Error(`git status failed in ${order.orderId}: ${status.err || status.out}`);
    }
    const changedFiles = status.out
      .split(/\r?\n/)
      .map((line) => line.slice(3).trim())
      .filter(Boolean);

    if (changedFiles.length === 0) {
      const head = git(workspace.tree, workspace.home, ["rev-parse", "--verify", "HEAD^{commit}"]);
      return { committed: false, ...(head.ok ? { sha: head.out } : {}) };
    }

    const added = git(workspace.tree, workspace.home, ["add", "-A"]);
    if (!added.ok) {
      throw new Error(`git add failed in ${order.orderId}: ${added.err || added.out}`);
    }
    const committed = git(workspace.tree, workspace.home, [
      "commit", "-m", `wip: checkpoint order ${order.orderId}`,
    ]);
    if (!committed.ok) {
      throw new Error(`git commit failed in ${order.orderId}: ${committed.err || committed.out}`);
    }
    const head = git(workspace.tree, workspace.home, ["rev-parse", "--verify", "HEAD^{commit}"]);
    return {
      committed: true,
      ...(head.ok ? { sha: head.out } : {}),
      changedFiles,
    };
  };
}

/**
 * Verifies completion against GitHub state before marking an order `done`:
 * - `implement`: confirms a matching open PR exists AND belongs to this order (author login,
 *   workspace branch or referenced issue number). Never accepts an unrelated PR number.
 * - `resolve-review`: confirms PR author (if mapped) and that the head moved beyond `order.prHead`.
 */
/** Distinct reviewers whose latest review on the current head is an approval (the PR author is never counted). */
export function countHeadApprovals(
  reviews: ReadonlyArray<{ commitId: string; authorLogin: string; state: string }>,
  headSha: string,
  authorLogin: string,
): number {
  const head = headSha.toLowerCase();
  const author = authorLogin.toLowerCase();
  const latest = new Map<string, string>();
  for (const review of reviews) {
    if (review.commitId.toLowerCase() !== head) continue;
    const login = review.authorLogin.toLowerCase();
    if (!login || login === author) continue;
    const state = review.state.toUpperCase();
    // A comment (or pending draft) does not change an approval; a dismissed review clears it.
    if (state === "PENDING" || state === "COMMENTED") continue;
    latest.set(login, state);
  }
  let approvals = 0;
  for (const state of latest.values()) if (state === "APPROVED") approvals += 1;
  return approvals;
}

export function createOrderDoneVerifier(deps: {
  listOpenPrs: (repo: string) => Promise<OpenPrCandidate[]>;
  readPrFeedback: (repo: string, number: number) => Promise<PrFeedbackSummary>;
  readPrReviews?: (repo: string, number: number) => Promise<Array<{ commitId: string; authorLogin: string; state: string }>>;
  authorActorByAgent?: Readonly<Record<string, string>>;
  /** Reads the order's own staged HEAD. When set, a pushed commit GitHub has not shown yet is awaited, not judged. */
  git?: OrderGitRunner;
  /** Bounded wait for GitHub to show the pushed commit (default 30s, polled every 5s). */
  headWaitMs?: number;
  headPollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Unresolved threads the host knowingly left open for the reviewer (a declined reply, #1130); they do not fail the order. */
  leftOpenThreads?: (orderId: string) => number;
  /**
   * The unresolved threads an order started with (their ids) and when it started. With this and `unresolvedThreads`,
   * an order whose threads need no commit finishes once the pull request author has replied to every one of them
   * after that moment (#1380). Absent means a pushed head is always required for unresolved threads.
   */
  threadSnapshot?: (orderId: string) => { ids: readonly string[]; at: string } | undefined;
  /** Reads the unresolved threads of a pull request now, with their latest comments. */
  unresolvedThreads?: (repo: string, number: number) => Promise<import("./order-threads").UnresolvedThread[]>;
  /** Merges the pull request under the merge rule once the head is approved and clean; returns whether it merged. */
  mergePullRequest?: (repo: string, number: number, headSha: string) => Promise<{ merged: boolean; reason?: string }>;
  /** True only when every check on the head is green (pending and unreadable checks are not green). */
  checksGreen?: (repo: string, number: number) => Promise<boolean>;
  /** True when the pull request carries the `hold` label: the host does not merge and the loop ends. */
  isPullRequestHeld?: (repo: string, number: number) => Promise<boolean>;
}): NonNullable<RunNextWorkOrderDeps["verifyDone"]> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const expectedActorFor = (agent: string | null): string | null => {
    if (!agent || !deps.authorActorByAgent) return null;
    const direct = deps.authorActorByAgent[agent];
    if (direct) return direct.toLowerCase();
    const key = Object.keys(deps.authorActorByAgent).find((k) => k.toLowerCase() === agent.toLowerCase());
    return key ? deps.authorActorByAgent[key]!.toLowerCase() : null;
  };

  // Feedback fingerprint of the last standing change request a session answered, per pull request (#1509).
  // Not persisted, on purpose (#1514): after a host restart the map is empty, so each standing body-only change request
  // gets one extra session before it is recorded again. That is duplicate work only; nothing is merged or lost.
  const answeredChangeRequests = new Map<string, string>();
  // Fingerprint the pre-check read for an order, recorded as answered once its session ends: feedback posted while the
  // session ran was never seen by it and must still run a session.
  // Also lost on restart: a restart while a session runs makes the same change request run a session again.
  const pendingChangeRequests = new Map<string, string>();

  return async ({ order, workspace, outcome, phase }) => {
    const expectedActor = expectedActorFor(order.assignee);
    if (order.kind === "implement") {
      const prs = await deps.listOpenPrs(order.repo);
      const matchesTarget = (p: OpenPrCandidate): boolean => {
        if (p.state !== "open" || p.merged) return false;
        if (expectedActor && p.authorLogin.toLowerCase() !== expectedActor) return false;
        const branchOk = Boolean(p.headRefName && p.headRefName === workspace.branch);
        const issueOk = order.issue !== null && Boolean(p.closingIssues?.includes(order.issue));
        return branchOk || issueOk;
      };
      const candidates = prs.filter(matchesTarget);
      const match = outcome.prNumber !== undefined
        ? candidates.find((p) => p.number === outcome.prNumber)
        : outcome.prHead
          ? candidates.find((p) => p.headSha.toLowerCase() === outcome.prHead!.toLowerCase()) ?? candidates[0]
          : candidates[0];
      if (!match) {
        return {
          ok: false,
          reason: `no verified open PR matching ${order.repo}#${order.issue} on branch ${workspace.branch}`,
        };
      }
      return { ok: true, prNumber: match.number, prHead: match.headSha };
    }

    if (order.kind === "resolve-review" && order.prNumber !== null) {
      let fb = await deps.readPrFeedback(order.repo, order.prNumber);
      let staged = "";
      if (deps.git && order.prHead && fb.headSha.toLowerCase() === order.prHead.toLowerCase()) {
        const local = deps.git(workspace.tree, workspace.home, ["rev-parse", "--verify", "HEAD^{commit}"]);
        staged = local.ok ? local.out.trim().toLowerCase() : "";
        if (staged && staged !== order.prHead.toLowerCase()) {
          const pollMs = Math.max(1, deps.headPollMs ?? 5_000);
          const attempts = Math.floor((deps.headWaitMs ?? 30_000) / pollMs);
          for (let i = 0; i < attempts && fb.headSha.toLowerCase() !== staged; i++) {
            await sleep(pollMs);
            fb = await deps.readPrFeedback(order.repo, order.prNumber);
          }
        }
      }
      if (staged && staged !== fb.headSha.toLowerCase()) {
        return { ok: false, reason: `PR #${order.prNumber} head unchanged (${fb.headSha}); push a new commit` };
      }
      if (fb.merged || fb.state !== "open") answeredChangeRequests.delete(`${order.repo}#${order.prNumber}`);
      if (fb.merged) {
        // Merged ends the check loop and is reported as merged: the agent takes new work.
        return { ok: true, prNumber: order.prNumber, prHead: fb.headSha, merged: true };
      }
      if (fb.state !== "open") {
        // Closed without merging also ends the check loop, but it is not a merge.
        return { ok: true, prNumber: order.prNumber, prHead: fb.headSha, terminal: true };
      }
      // A pull request the owner held ends the check loop too: no merge, no next check order.
      if (deps.isPullRequestHeld && await deps.isPullRequestHeld(order.repo, order.prNumber)) {
        return { ok: true, prNumber: order.prNumber, prHead: fb.headSha, terminal: true };
      }
      // An order handed to a different agent works on a pull request that is not that agent's own: it excludes the
      // agent the pull request's author belongs to, because that agent used up its rounds. (A claimed order carries its
      // claimant as assignee, so the assignee alone cannot tell.)
      const authorAgent = Object.entries(deps.authorActorByAgent ?? {})
        .find(([, actor]) => actor.toLowerCase() === fb.authorLogin.toLowerCase())?.[0]?.toLowerCase();
      const handedOver = authorAgent !== undefined
        && (order.excludedAgents ?? []).some((agent) => agent.toLowerCase() === authorAgent);
      if (expectedActor && !handedOver && fb.authorLogin.toLowerCase() !== expectedActor) {
        return { ok: false, reason: `PR #${order.prNumber} author "${fb.authorLogin}" does not match order assignee` };
      }
      const unresolved = fb.unresolvedComments > (deps.leftOpenThreads?.(order.orderId) ?? 0);
      const failingChecks = fb.failingChecks ?? [];
      const hasReviewToResolve = fb.changeRequests > 0 || unresolved || fb.conflicting === true || failingChecks.length > 0;
      // A check with nothing to resolve passes on the current head (the check loop re-queues it with a backoff); a
      // review that needs an answer still requires a pushed head. A standing change request on its own (no unresolved
      // thread, no conflict, no failing check) does not: the worker changed nothing because there is nothing it can
      // change, and the loop keeps polling (the change request still blocks the merge) instead of handing off forever
      // (#1138).
      // Threads that need no commit end with a reply: every thread of the order's snapshot that is still open must
      // carry a reply from the pull request author written after the order began. An older reply does not count, and a
      // conflict or a failing check still needs a pushed head, so this never hides them.
      let threadsAnswered = false;
      const snapshot = unresolved ? deps.threadSnapshot?.(order.orderId) : undefined;
      if (unresolved && snapshot && deps.unresolvedThreads) {
        const sinceMs = Date.parse(snapshot.at);
        const normalize = (login: string): string => login.trim().toLowerCase().replace(/^app\//, "").replace(/\[bot\]$/, "");
        const authorNow = normalize(fb.authorLogin);
        try {
          const open = await deps.unresolvedThreads(order.repo, order.prNumber);
          const mine = open.filter((t) => t.id !== undefined && snapshot.ids.includes(t.id));
          threadsAnswered = Number.isFinite(sinceMs) && snapshot.ids.length > 0 && mine.every((t) =>
            (t.latest ?? []).some((c) => normalize(c.author) === authorNow && Date.parse(c.createdAt) > sinceMs));
        } catch {
          threadsAnswered = false;
        }
      }
      const needsPushedHead = (unresolved && !threadsAnswered) || fb.conflicting === true || failingChecks.length > 0;
      if (needsPushedHead && order.prHead && fb.headSha.toLowerCase() === order.prHead.toLowerCase()) {
        return { ok: false, reason: `PR #${order.prNumber} head unchanged (${fb.headSha}); push a new commit` };
      }
      if (unresolved && !threadsAnswered) {
        return {
          ok: false,
          reason: `PR #${order.prNumber} still has ${fb.unresolvedComments} unresolved review thread(s); reply to each one and resolve it`,
        };
      }
      if (fb.conflicting === true) {
        return { ok: false, reason: `PR #${order.prNumber} still conflicts with its base; merge or rebase the base and push` };
      }
      if (failingChecks.length > 0) {
        return {
          ok: false,
          reason: `PR #${order.prNumber} still has failing check(s): ${failingChecks.join(", ")}`,
        };
      }
      // Clean on the head. With an approval on that head the host merges under the merge rule; otherwise the check
      // passes with nothing to change and the runner queues the next check order. A standing change request never
      // merges, even when another reviewer approved the head.
      const approvals = deps.readPrReviews
        ? countHeadApprovals(await deps.readPrReviews(order.repo, order.prNumber), fb.headSha, fb.authorLogin)
        : 0;
      if (!hasReviewToResolve && approvals > 0 && deps.mergePullRequest) {
        // Merge only when every check on the head is green: pending checks or a failed check read are not green
        // (the next check order is queued instead).
        const green = deps.checksGreen ? await deps.checksGreen(order.repo, order.prNumber).catch(() => false) : false;
        if (green) {
          const merged = await deps.mergePullRequest(order.repo, order.prNumber, fb.headSha);
          if (merged.merged) return { ok: true, prNumber: order.prNumber, prHead: fb.headSha, merged: true };
        }
      }
      // A standing change request that no session has answered yet (for this head and this feedback) must reach the
      // author: the pre-check does not settle it, so a session runs (#1509). The check after that session records it,
      // and the same feedback is then a no-op again (#1138).
      const onlyChangeRequest = fb.changeRequests > 0 && !unresolved;
      if (onlyChangeRequest) {
        const key = `${order.repo}#${order.prNumber}`;
        const fingerprint = `${fb.headSha.toLowerCase()}|${fb.changeRequests}|${fb.newestFeedbackAt ?? ""}`;
        if (phase === "pre") {
          if (answeredChangeRequests.get(key) !== fingerprint) {
            pendingChangeRequests.set(order.orderId, fingerprint);
            return { ok: true, prNumber: order.prNumber, prHead: fb.headSha };
          }
        } else {
          answeredChangeRequests.set(key, pendingChangeRequests.get(order.orderId) ?? fingerprint);
          pendingChangeRequests.delete(order.orderId);
        }
      }
      // Nothing to resolve and nothing merged: a no-op check. The runner queues the next check with a backoff.
      return { ok: true, prNumber: order.prNumber, prHead: fb.headSha, noop: true };
    }

    if (order.kind === "review" && order.prNumber !== null) {
      const fb = await deps.readPrFeedback(order.repo, order.prNumber);
      if (fb.state !== "open" || fb.merged) {
        return { ok: false, reason: `PR #${order.prNumber} is no longer open` };
      }
      if (order.prHead && fb.headSha.toLowerCase() !== order.prHead.toLowerCase()) {
        return { ok: false, reason: `PR #${order.prNumber} head moved to ${fb.headSha}` };
      }
      if (!deps.readPrReviews || !expectedActor || !order.prHead) {
        return { ok: false, reason: `cannot verify a submitted review on PR #${order.prNumber}: reviewer identity, review reader or order head is missing` };
      }
      const reviews = await deps.readPrReviews(order.repo, order.prNumber);
      const targetHead = order.prHead.toLowerCase();
      const expectedLower = expectedActor.toLowerCase();
      const found = reviews.some(
        (r) => {
          const state = r.state.toUpperCase();
          return (
            r.commitId.toLowerCase() === targetHead &&
            r.authorLogin.toLowerCase() === expectedLower &&
            state !== "PENDING" &&
            state !== "DISMISSED"
          );
        },
      );
      if (!found) {
        return { ok: false, reason: `no submitted review by ${expectedActor} on PR #${order.prNumber} head ${order.prHead}` };
      }
      return { ok: true, prNumber: order.prNumber, prHead: fb.headSha };
    }

    return { ok: false, reason: `unsupported order kind ${order.kind} for verification` };
  };
}

/** Formats an isolated order prompt treating issue body, feedback, and handoff note as untrusted data. */
export function buildPullOrderPrompt(
  order: WorkOrder,
  context: OrderExecutionContext,
  workspace: OrderWorkspace,
): string {
  const lines = [
    `Order ${order.orderId} (${order.kind}) on ${order.repo}`,
    `Workspace: ${workspace.tree} (branch ${workspace.branch})`,
  ];
  if (order.issue !== null) {
    lines.push(`Target issue: #${order.issue}${context.title ? ` — ${context.title}` : ""}`);
  }
  if (order.prNumber !== null) {
    lines.push(`Target PR: #${order.prNumber} (head ${order.prHead ?? "unknown"})`);
  }
  if (context.body?.trim()) {
    lines.push("<issue>", context.body.trim(), "</issue>");
  }
  if (context.feedback?.trim()) {
    lines.push("<review>", context.feedback.trim(), "</review>");
  }
  if (order.kind === "resolve-review") {
    // The order exists because the pull request cannot merge as it stands: answering a review is only one cause.
    lines.push(
      "Goal: leave this pull request mergeable. Fix every unresolved review thread, push, then list them with publish review_threads, reply to each with review_reply and close it with review_resolve. If it conflicts with the base branch, merge the base into it and resolve the conflict (do not rebase: a force push is refused). Push the result as a new head.",
    );
    if (context.conflicting) {
      const base = context.base ?? "master";
      lines.push(
        `This pull request currently conflicts with ${base}. \`origin/${base}\` in this tree was refreshed for this order: run \`git merge origin/${base}\`, resolve every conflict, commit and push. The order is not done while the conflict remains.`,
      );
    }
    const failingLine = formatFailingChecksLine(context.failingChecks);
    if (failingLine) lines.push(failingLine);
  }
  if (order.handoffNote && order.handoffNote.length <= HANDOFF_MAX_CHARS) {
    const safe = JSON.stringify({ text: order.handoffNote, trust: "untrusted" })
      .replace(/</g, "\\u003c")
      .replace(/>/g, "\\u003e");
    lines.push(`<handoff>${safe}</handoff>`);
  }
  return lines.join("\n");
}

export interface StartWorkOrderWorkerTickOptions {
  queue: WorkOrderQueue;
  agents: readonly string[];
  /** Order lane this worker consumes (#935). Defaults to `work`. */
  lane?: WorkOrderLane;
  workRootBase: string;
  resolveRepoSource: (repo: string) => string;
  baseBranch?: string;
  maxHandoffDepth?: number;
  intervalMs?: number;
  /**
   * How many agents may run an order at the same time (#935). Default 1, the old sequential behavior; a value
   * below 1 or not a number is treated as 1. An agent never runs two orders at once.
   */
  concurrency?: number;
  /** Optional shared concurrency budget across multiple worker ticks so lanes take turns without exceeding total (#1103). */
  sharedBudget?: SharedLaneBudget;
  /**
   * Provider slots (#969). When given, `concurrency` is ignored: the lane runs at most the sum of the slots, each
   * running order holds one and its session is told which, so no provider gets more orders than it has slots.
   * Entries are filled in the order listed. The list may be replaced at run time (#1334) through the returned
   * handle's `setLaneProviders`.
   */
  lanes?: readonly LaneProvider[];
  /**
   * Orders a text-only `kiro` slot can never run (#1528). A `kiro` slot is not offered them, and a lane made only of
   * `kiro` slots runs them with no slot, so the session falls back to the reviewer's own provider chain.
   */
  kiroUnfit?: (order: WorkOrder) => boolean;
  /** How long a claim of another lane process may go unrenewed before it is taken back. Default 90 s (three heartbeats). */
  orphanClaimMs?: number;
  /** When true, `runSession` invokes `markRunning()` itself at its actual turn/execution boundary (#1255). */
  manualRunningBoundary?: boolean;
  /** Explicit lease duration (ms) for attempt liveness tracking (#1255). */
  claimLeaseMs?: number;
  runOnStart?: boolean;
  /** Optional external cancellation signal forwarded to running order sessions. */
  signal?: AbortSignal;
  resolveContext?: RunNextWorkOrderDeps["resolveContext"];
  runSession: (input: Parameters<RunNextWorkOrderDeps["runSession"]>[0] & { lane?: LaneProvider }) => ReturnType<RunNextWorkOrderDeps["runSession"]>;
  verifyDone?: RunNextWorkOrderDeps["verifyDone"];
  checkpointCommit?: RunNextWorkOrderDeps["checkpointCommit"];
  /** Told when an agent claims, releases or finishes an order (#1314). */
  activity?: RunNextWorkOrderDeps["activity"];
  log?: (level: "info" | "error", msg: string, fields?: Record<string, unknown>) => void;
}

/** The running worker: stops it, or replaces its provider slot list without restarting (#1334). */
export interface WorkOrderWorkerHandle {
  (): Promise<void>;
  /**
   * Replaces the provider slot list at run time (#1334). Orders already running keep the slot they started on and
   * finish there; the next claim reads the new list. `undefined` returns to the plain `concurrency` limit.
   */
  setLaneProviders(next: readonly LaneProvider[] | undefined): void;
}

/**
 * Starts the worker poll loop for the configured author agents and returns a stop function that waits for every
 * order still running. Up to `concurrency` agents run an order at the same time, each agent at most one; a slot freed
 * by a finished order is refilled at once instead of waiting for the next interval (#935). With the default
 * concurrency of 1 the loop is sequential, as before.
 *
 * The provider slot list may be replaced while the lane runs (#1334) through the returned handle's
 * `setLaneProviders`: the next claim uses the new slots, while orders already running finish on the slot they
 * started on.
 */
export function startWorkOrderWorkerTick(options: StartWorkOrderWorkerTickOptions): WorkOrderWorkerHandle {
  const intervalMs = Math.max(100, options.intervalMs ?? ORDER_WORKER_TICK_MS);
  const orderLane: WorkOrderLane = options.lane ?? "work";
  const agents = [...new Set(options.agents.map((a) => a.trim()).filter(Boolean))];
  const requested = Math.floor(Number(options.concurrency ?? 1));
  // The slot list may be replaced while the lane runs (#1334); `lanes` is read at every claim, never captured.
  let lanes = options.lanes?.length ? options.lanes : undefined;
  const isSlotEligible = (lane: LaneProvider): boolean =>
    lane.kind !== "kiro" || lane.anyRepo === true || (lane.repos?.length ?? 0) > 0;
  const maxConcurrent = (): number =>
    lanes
      ? lanes.reduce((sum, lane) => sum + (isSlotEligible(lane) ? lane.slots : 0), 0)
      : Number.isFinite(requested) && requested >= 1 ? requested : 1;
  const sharedBudget = options.sharedBudget;
  // Counted per slot identity, not per list position: a slot-list change moves the entries and keeps the counts of
  // every slot it still names, so a session running on a slot is never forgotten by an edit to the list (#1334).
  const busy = new Map<string, number>();
  const busyFor = (lane: LaneProvider): number => busy.get(laneSlotKey(lane)) ?? 0;
  // Both transitions go through the proven slot rule in `lane-slots.ts`: a claim takes a slot only below the cap and
  // a finish frees one and never goes below zero.
  const setBusy = (key: string, count: number): void => {
    if (count === 0) busy.delete(key);
    else busy.set(key, count);
  };
  const holdSlot = (lane: LaneProvider): void => {
    const key = laneSlotKey(lane);
    setBusy(key, nextRunning(busyFor(lane), slotsForKey(key, lanes ?? []), "claim"));
  };
  const releaseSlot = (lane: LaneProvider): void => {
    const key = laneSlotKey(lane);
    setBusy(key, nextRunning(busyFor(lane), 0, "finish"));
  };
  const kiroRestUntil = new Map<string, number>();
  const running = new Map<string, Promise<void>>();
  const laneId = createWorkOpaqueId("lane_");
  let stopped = false;
  let cursor = 0;
  const wakeFromBudget = (): void => {
    if (!stopped) fill();
  };

  const unfit = (o: WorkOrder): boolean => options.kiroUnfit?.(o) === true;
  const hasKiroCandidate = (agent: string, repos: readonly string[], anyRepo = false): boolean => {
    if (anyRepo) return hasOpenCandidate(agent, true);
    if (repos.length === 0) return false;
    const allowed = new Set(repos.map((r) => r.trim().toLowerCase()).filter(Boolean));
    if (allowed.size === 0) return false;
    const agentLower = agent.toLowerCase();
    return options.queue
      .list({ state: "open", lane: orderLane })
      .some(
        (o) =>
          allowed.has(o.repo.toLowerCase()) &&
          !unfit(o) &&
          (o.assignee === null || o.assignee.toLowerCase() === agentLower),
      );
  };

  const hasOpenCandidate = (agent: string, forKiro = false): boolean => {
    const agentLower = agent.toLowerCase();
    return options.queue
      .list({ state: "open", lane: orderLane })
      .some((o) => (o.assignee === null || o.assignee.toLowerCase() === agentLower) && !(forKiro && unfit(o)));
  };
  // A lane of `kiro` slots only has no slot for an order they cannot run; that order runs with no slot (#1528).
  const hasUnfitCandidate = (agent: string): boolean => {
    if (!options.kiroUnfit || !lanes || !lanes.every((lane) => lane.kind === "kiro")) return false;
    const agentLower = agent.toLowerCase();
    return options.queue
      .list({ state: "open", lane: orderLane })
      .some((o) => (o.assignee === null || o.assignee.toLowerCase() === agentLower) && unfit(o));
  };

  const findEligibleSlot = (agent: string, exclude: ReadonlySet<number>, skipProvider: boolean): number => {
    const list = lanes;
    if (!list) return -1;
    // A provider slot is only offered to an agent that has an open order to claim: handing the first provider slots
    // to idle agents in rotation made an agent with work land on a later (kiro) slot, leaving the provider lanes empty.
    return list.findIndex((lane, i) => {
      if (exclude.has(i)) return false;
      // Two entries naming one provider and model share one cap, so the cap is the sum over those entries. The slot
      // rule decides whether a claim would take the slot; at or above the cap it would not.
      const key = laneSlotKey(lane);
      if (nextRunning(busyFor(lane), slotsForKey(key, list), "claim") === busyFor(lane)) return false;
      if (claimAt(busyFor(lane), slotsForKey(key, list), kiroRestUntil.get(key) ?? 0, Date.now()) === busyFor(lane)) return false;
      if (!isSlotEligible(lane)) return false;
      if (lane.kind === "kiro") {
        return hasKiroCandidate(agent, lane.repos ?? [], lane.anyRepo === true);
      }
      return !skipProvider && hasOpenCandidate(agent);
    });
  };

  // `tried` holds the agents that had nothing to pull in this pass, so the slot goes to the next one at once instead
  // of waiting a tick for each; the pass ends when every agent has been asked.
  const startAgent = (agent: string, tried: Set<string>): boolean => {
    const firstSlot = lanes ? findEligibleSlot(agent, new Set(), false) : -1;
    if (lanes && firstSlot < 0 && !hasUnfitCandidate(agent)) return true;
    const releaseBudget = sharedBudget ? sharedBudget.tryAcquire(wakeFromBudget) : null;
    if (sharedBudget && !releaseBudget) return false;
    // The slot is held by the lane entry that started this run, whatever later changes do to the list (#1334).
    const firstLane = firstSlot >= 0 ? lanes![firstSlot]! : undefined;
    if (firstLane) holdSlot(firstLane);
    const run = (async (): Promise<boolean> => {
      let currentSlot = firstSlot;
      let currentLane = firstLane;
      let triedProvider = false;
      const triedSlots = new Set<number>();
      try {
        while (true) {
          const lane = currentLane;
          if (currentSlot >= 0) triedSlots.add(currentSlot);
          let resStatus: string = "error";
          try {
            const res = await runNextWorkOrder({
              agent,
              lane: orderLane,
              claimSource: laneId,
              queue: options.queue,
              workRootBase: options.workRootBase,
              resolveRepoSource: options.resolveRepoSource,
              ...(options.baseBranch !== undefined ? { baseBranch: options.baseBranch } : {}),
              ...(options.maxHandoffDepth !== undefined ? { maxHandoffDepth: options.maxHandoffDepth } : {}),
              ...(options.resolveContext ? { resolveContext: options.resolveContext } : {}),
              ...(lane?.kind === "kiro" && lane.anyRepo !== true ? { allowedRepos: lane.repos ?? [] } : {}),
              ...(options.signal ? { signal: options.signal } : {}),
              ...(options.manualRunningBoundary !== undefined ? { manualRunningBoundary: options.manualRunningBoundary } : {}),
              ...(options.claimLeaseMs !== undefined ? { claimLeaseMs: options.claimLeaseMs } : {}),
              runSession: async (input) => {
                const outcome = await options.runSession({ ...input, ...(lane ? { lane } : {}) });
                if (lane?.kind === "kiro" && outcome.status === "retry") {
                  kiroRestUntil.set(laneSlotKey(lane), Date.now() + Math.max(1_000, outcome.slotRestMs ?? outcome.retryAfterMs));
                }
                return outcome;
              },
              ...(options.verifyDone ? { verifyDone: options.verifyDone } : {}),
              ...(options.checkpointCommit ? { checkpointCommit: options.checkpointCommit } : {}),
              ...(options.activity ? { activity: options.activity } : {}),
              ...(options.log ? { log: options.log } : {}),
            });
            resStatus = res.status;
          } catch (error) {
            if (!stopped) {
              options.log?.("error", "work order worker tick failed", {
                agent,
                error: error instanceof Error ? error.message : String(error),
              });
            }
            return true;
          } finally {
            if (lane) releaseSlot(lane);
          }

          if (resStatus !== "empty") return true;
          if (!lanes || !lane) return false;
          if (lane.kind !== "kiro") {
            triedProvider = true;
            return false;
          }

          const nextSlot = findEligibleSlot(agent, triedSlots, triedProvider);
          if (nextSlot < 0) return false;
          currentLane = lanes[nextSlot]!;
          holdSlot(currentLane);
          currentSlot = nextSlot;
        }
      } finally {
        releaseBudget?.();
      }
    })().then((didWork) => {
      running.delete(agent);
      if (stopped) return;
      // An agent that found nothing is not asked again in this pass, so the queue is never polled in a tight loop.
      const refill = (): void => {
        if (stopped) return;
        if (didWork) fill();
        else fill(tried.add(agent));
      };
      // Yield one microtask when sharing a budget so a woken peer waiter acquires before this lane re-acquires.
      if (sharedBudget) queueMicrotask(refill);
      else refill();
    });
    running.set(agent, run);
    return true;
  };

  const fill = (tried: Set<string> = new Set()): void => {
    if (stopped || agents.length === 0) return;
    const first = cursor;
    cursor = (cursor + 1) % agents.length;
    const limit = maxConcurrent();
    for (let i = 0; i < agents.length && running.size < limit; i++) {
      const agent = agents[(first + i) % agents.length]!;
      if (!running.has(agent) && !tried.has(agent) && !startAgent(agent, tried)) break;
    }
  };

  // A restart leaves the previous process's claims "claimed" with nobody running them; take them back each pass.
  const releaseOrphans = (): void => {
    try {
      const count = options.queue.releaseOrphanedLaneClaims(laneId, options.orphanClaimMs ?? 90_000);
      if (count > 0) options.log?.("info", "work order claims of an earlier lane process released", { count });
    } catch (error) {
      options.log?.("error", "work order orphaned claim release failed", { error: error instanceof Error ? error.message : String(error) });
    }
  };
  const pass = (): void => {
    releaseOrphans();
    fill();
  };

  if (options.runOnStart) pass();
  const timer = setInterval(pass, intervalMs);
  const stop = async (): Promise<void> => {
    stopped = true;
    clearInterval(timer);
    sharedBudget?.unwait(wakeFromBudget);
    while (running.size > 0) await Promise.all([...running.values()]);
  };
  return Object.assign(stop, {
    setLaneProviders(next: readonly LaneProvider[] | undefined): void {
      lanes = next?.length ? next : undefined;
      // Orders already running keep their slot; the next claim reads the new list.
      if (!stopped) fill();
    },
  });
}
