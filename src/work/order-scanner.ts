/**
 * Deterministic work order scanner for ANIMA's pull-based work lane (#917).
 *
 * Designed as the pure scan pass to be invoked periodically (every 5 minutes,
 * `ORDER_SCAN_INTERVAL_MS`) by a follow-up runtime scheduler slice, with zero
 * model calls:
 * - Creates `implement` orders for approved open issues lacking an active order.
 * - Creates `resolve-review` orders for open PRs with standing change requests,
 *   unresolved review comments, or a conflict with the base on the current head,
 *   pre-assigned to the PR author.
 * - Drops open orders whose issue closed or whose assignee no longer exists
 *   (skipping the assignee-removal pass when `knownAgents` is empty, and handing
 *   off claimed orders rather than dropping in-flight work).
 */

import { REVIVE_REVIEW_ROUND, type WorkOrder, type WorkOrderQueue } from "./order-queue";

/** Target cadence (5 minutes) for runtime scheduler wiring in a follow-up slice (#917). */
export const ORDER_SCAN_INTERVAL_MS = 5 * 60_000;
/** Extra buffer above session wall time (covers handoff grace, workspace prep, and host verification). */
export const STALE_CLAIM_GRACE_MS = 25 * 60_000;

/** Computes a stale-claim timeout clearly above `sessionWallMs` + host grace overhead. */
export function computeStaleClaimTimeoutMs(sessionWallMs: number): number {
  return Math.max(sessionWallMs, 0) + STALE_CLAIM_GRACE_MS;
}

export interface ApprovedIssueCandidate {
  repo: string;
  number: number;
  title?: string;
  labels: string[];
  /** Optional assignee pre-resolved from claim/assignment labels or config. */
  assignee?: string | null;
  /** True when an open PR already exists for this issue (no `implement` order needed). */
  hasOpenPr?: boolean;
}

export interface OpenPrCandidate {
  repo: string;
  number: number;
  headSha: string;
  headRefName?: string;
  closingIssues?: number[];
  authorLogin: string;
  state: "open" | "closed";
  merged: boolean;
  labels?: string[];
}

/** How many ended resolve-review attempts a pull request can have before it is left for a person. */
export const MAX_RESOLVE_ROUNDS = 2;

/** How long a pull request head must sit unchanged before an exhausted pull request earns a revive order. */
export const REVIVE_AFTER_MS = 48 * 60 * 60_000;
/** Revive orders a single pull request head can receive after its resolve rounds are used up. */
export const MAX_REVIVE_ROUNDS = 1;

export interface PrFeedbackSummary {
  headSha: string;
  state: "open" | "closed";
  merged: boolean;
  authorLogin: string;
  changeRequests: number;
  unresolvedComments: number;
  /**
   * True only when GitHub reports the pull request as not mergeable (it conflicts with its base). Absent or false
   * covers a clean pull request and one whose mergeability is not computed yet: neither is a reason to act.
   */
  conflicting?: boolean;
  /** Unique names of checks currently failing on the pull request head; absent or empty means none failed. */
  failingChecks?: string[];
  /** When the newest change request or open-thread comment not written by the author was posted. */
  newestFeedbackAt?: string;
  /** Deterministic counter distinguishing separate review rounds on the same head. */
  reviewRound: number;
}

export interface OrderScannerGitHub {
  listApprovedIssues(repo: string): Promise<ApprovedIssueCandidate[]>;
  listOpenPrs(repo: string): Promise<OpenPrCandidate[]>;
  readPrFeedback(repo: string, number: number): Promise<PrFeedbackSummary>;
  /** Commit date (ISO) of a head commit; read only for pull requests that used up their rounds. */
  readHeadCommittedAt?(repo: string, headSha: string): Promise<string | null>;
}

export interface ScanWorkOrdersDeps {
  queue: WorkOrderQueue;
  github: OrderScannerGitHub;
  repos: readonly string[];
  /** Known agent IDs in the colony; orders assigned to removed agents are dropped. */
  knownAgents: ReadonlySet<string>;
  /** Agents whose `assigned:`/`claimed:` label does not hold an issue; default `knownAgents`. */
  labelAgents?: Iterable<string>;
  /** Maps GitHub PR author logins (any case) to internal agent assignees. */
  actorToAgent?: Readonly<Record<string, string>>;
  /** Head age that earns an exhausted pull request its revive order; default `REVIVE_AFTER_MS`. */
  reviveAfterMs?: number;
  /** Fallback priority for normal orders (high-priority label adds +100). */
  defaultPriority?: number;
  /** Optional custom assignee resolver for approved issues without explicit assignee. */
  resolveIssueAssignee?: (issue: ApprovedIssueCandidate) => string | null;
  /** Skip creating an `implement` order when the legacy `works` table still owns `(repo, issue)`. */
  hasLiveLegacyWork?: (repo: string, issue: number) => boolean;
  /** Reclaim claimed orders inactive past this duration (first timeout requeues; second drops). */
  staleClaimTimeoutMs?: number;
  now?: () => number;
}

export interface ScanWorkOrdersResult {
  created: WorkOrder[];
  skippedDuplicates: number;
  skippedLegacy: number;
  dropped: WorkOrder[];
  requeued: WorkOrder[];
  /** Pull requests whose finished order did not fix them: flagged for a person, no new order is created. */
  blocked: Array<{
    repo: string;
    prNumber: number;
    headSha: string;
    /** Milliseconds since the head commit; absent when the commit date could not be read. */
    ageMs?: number;
  }>;
  errors: string[];
}

const HEAD_DATE_CACHE_MAX = 500;
const headDateCache = new Map<string, string | null>();

async function headCommittedMs(deps: ScanWorkOrdersDeps, repo: string, headSha: string): Promise<number | null> {
  if (!deps.github.readHeadCommittedAt) return null;
  const key = `${repo.toLowerCase()}@${headSha.toLowerCase()}`;
  let iso = headDateCache.get(key);
  if (iso === undefined) {
    try {
      iso = await deps.github.readHeadCommittedAt(repo, headSha);
    } catch {
      return null;
    }
    // A commit date never changes; a failed or empty read is retried on the next scan.
    if (iso !== null) {
      if (headDateCache.size >= HEAD_DATE_CACHE_MAX) {
        const oldest = headDateCache.keys().next().value;
        if (oldest !== undefined) headDateCache.delete(oldest);
      }
      headDateCache.set(key, iso);
    }
  }
  const ms = Date.parse(iso ?? "");
  return Number.isFinite(ms) ? ms : null;
}

function issueAssigneeFromLabels(labels: readonly string[]): string | null {
  for (const prefix of ["assigned:", "claimed:"]) {
    const match = labels.find((l) => l.toLowerCase().startsWith(prefix));
    if (match) {
      const value = match.slice(prefix.length).trim();
      if (value) return value;
    }
  }
  return null;
}

function priorityFromLabels(labels: readonly string[] | undefined, base: number): number {
  if (!labels) return base;
  const lower = labels.map((l) => l.toLowerCase());
  if (lower.includes("orca:high-priority") || lower.includes("priority:high")) {
    return base + 100;
  }
  return base;
}

function normalizeActorMap(actorToAgent: Readonly<Record<string, string>> | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!actorToAgent) return map;
  for (const [login, agent] of Object.entries(actorToAgent)) {
    const trimmedLogin = login.trim().toLowerCase();
    const trimmedAgent = agent.trim();
    if (trimmedLogin && trimmedAgent) map.set(trimmedLogin, trimmedAgent);
  }
  return map;
}

/** Runs one deterministic scan pass over all configured repositories with zero model calls. */
export async function scanWorkOrders(deps: ScanWorkOrdersDeps): Promise<ScanWorkOrdersResult> {
  const basePriority = deps.defaultPriority ?? 0;
  const knownAgents = new Set(Array.from(deps.knownAgents, (a) => a.trim().toLowerCase()).filter(Boolean));
  const actorMap = normalizeActorMap(deps.actorToAgent);
  const labelAgents = deps.labelAgents
    ? new Set(Array.from(deps.labelAgents, (a) => a.trim().toLowerCase()).filter(Boolean))
    : knownAgents;

  const created: WorkOrder[] = [];
  const dropped: WorkOrder[] = [];
  const requeued: WorkOrder[] = [];
  const errors: string[] = [];
  let skippedDuplicates = 0;
  const blocked: ScanWorkOrdersResult["blocked"] = [];
  let skippedLegacy = 0;

  // Fail closed when roster could not be loaded (empty knownAgents): never wipe active orders.
  // When populated, drop unstarted open orders for removed assignees and hand off claimed ones.
  const droppedIds = new Set<string>();
  if (knownAgents.size > 0) {
    const activeOrders = deps.queue.list({ state: ["open", "claimed"] });
    for (const order of activeOrders) {
      if (order.assignee === null || knownAgents.has(order.assignee.toLowerCase())) continue;
      if (order.state === "claimed") {
        const handed = deps.queue.handoff(
          order.orderId,
          order.assignee,
          `handoff: assignee "${order.assignee}" no longer in roster`,
          { nextAssignee: null, maxDepth: Infinity },
        );
        if (handed.ok) {
          dropped.push(handed.previous);
          created.push(handed.next);
          droppedIds.add(order.orderId);
        }
      } else {
        const res = deps.queue.drop(order.orderId, `dropped: assignee "${order.assignee}" no longer exists`);
        if (res.ok) {
          dropped.push(res.order);
          droppedIds.add(order.orderId);
        }
      }
    }
  }

  // Reclaim stale claims older than staleClaimTimeoutMs: first timeout requeues once, second drops.
  if (deps.staleClaimTimeoutMs !== undefined && deps.staleClaimTimeoutMs > 0) {
    const nowMs = (deps.now ?? Date.now)();
    for (const order of deps.queue.list({ state: "claimed" })) {
      if (droppedIds.has(order.orderId)) continue;
      const anchor = Date.parse(order.claimedAt ?? order.updatedAt);
      if (!Number.isFinite(anchor) || nowMs - anchor < deps.staleClaimTimeoutMs) continue;
      const released = deps.queue.releaseStaleClaim(order.orderId, "stale claim timed out without completion");
      if (!released.ok) continue;
      if (released.action === "requeued") {
        requeued.push(released.order);
      } else {
        dropped.push(released.order);
        droppedIds.add(order.orderId);
      }
    }
  }

  for (const repo of deps.repos) {
    // 1. Scan open approved issues for implement orders.
    let approvedIssues: ApprovedIssueCandidate[] | null = null;
    try {
      approvedIssues = await deps.github.listApprovedIssues(repo);
    } catch (error) {
      errors.push(`listApprovedIssues(${repo}): ${error instanceof Error ? error.message : String(error)}`);
    }

    if (approvedIssues !== null) {
      const openIssueSet = new Set<number>();
      const liveLegacyCheck = deps.hasLiveLegacyWork ?? ((r: string, n: number) => deps.queue.hasLiveLegacyWork(r, n));
      for (const issue of approvedIssues) {
        openIssueSet.add(issue.number);
        // An `assigned:` or `claimed:` label naming someone outside the lane means the issue is theirs: no order, and
        // one nobody has taken yet is withdrawn.
        const holder = issueAssigneeFromLabels(issue.labels);
        if (holder !== null && labelAgents.size > 0 && !labelAgents.has(holder.toLowerCase())) {
          for (const order of deps.queue.list({ state: ["open"], kind: "implement", repo })) {
            if (order.issue !== issue.number) continue;
            const res = deps.queue.drop(order.orderId, `dropped: issue held by ${holder}`);
            if (res.ok) {
              dropped.push(res.order);
              droppedIds.add(order.orderId);
            }
          }
          continue;
        }
        if (issue.hasOpenPr) continue;
        if (liveLegacyCheck(repo, issue.number)) {
          skippedLegacy += 1;
          continue;
        }
        if (deps.queue.hasActiveOrder({ kind: "implement", repo, issue: issue.number })) {
          skippedDuplicates += 1;
          continue;
        }
        const rawAssignee =
          issue.assignee ??
          issueAssigneeFromLabels(issue.labels) ??
          deps.resolveIssueAssignee?.(issue) ??
          null;
        const assignee = rawAssignee && knownAgents.has(rawAssignee.toLowerCase()) ? rawAssignee : null;
        const enq = deps.queue.enqueue({
          kind: "implement",
          repo,
          issue: issue.number,
          assignee,
          priority: priorityFromLabels(issue.labels, basePriority),
          reviewRound: 0,
        });
        if (enq.created) created.push(enq.order);
        else skippedDuplicates += 1;
      }

      // Drop active implement orders whose issue closed or lost approval.
      for (const order of deps.queue.list({ state: ["open", "claimed"], kind: "implement", repo })) {
        if (droppedIds.has(order.orderId)) continue;
        if (order.issue === null || !openIssueSet.has(order.issue)) {
          const res = deps.queue.drop(order.orderId, "dropped: issue closed or no longer approved");
          if (res.ok) {
            dropped.push(res.order);
            droppedIds.add(order.orderId);
          }
        }
      }
    }

    // 2. Scan open PRs for resolve-review orders.
    let openPrs: OpenPrCandidate[] | null = null;
    try {
      openPrs = await deps.github.listOpenPrs(repo);
    } catch (error) {
      errors.push(`listOpenPrs(${repo}): ${error instanceof Error ? error.message : String(error)}`);
    }

    if (openPrs !== null) {
      const openPrSet = new Set<number>();
      for (const pr of openPrs) {
        if (pr.state !== "open" || pr.merged) continue;
        openPrSet.add(pr.number);
        let feedback: PrFeedbackSummary;
        try {
          feedback = await deps.github.readPrFeedback(repo, pr.number);
        } catch (error) {
          errors.push(`readPrFeedback(${repo}#${pr.number}): ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        if (feedback.state !== "open" || feedback.merged) continue;
        const failingChecks = feedback.failingChecks ?? [];
        // A pull request that cannot merge needs its author as much as one with a review to answer: without this,
        // an approved pull request that conflicts with its base or has a failing check would sit with no order forever.
        if (
          feedback.changeRequests <= 0
          && feedback.unresolvedComments <= 0
          && feedback.conflicting !== true
          && failingChecks.length === 0
        ) continue;

        const assignee = actorMap.get(feedback.authorLogin.toLowerCase()) ?? null;
        if (!assignee || !knownAgents.has(assignee.toLowerCase())) continue;

        if (deps.queue.hasActiveOrder({
          kind: "resolve-review",
          repo,
          prNumber: pr.number,
          prHead: feedback.headSha,
        })) {
          skippedDuplicates += 1;
          continue;
        }

        // An order is a working prompt, and a pull request gets at most MAX_RESOLVE_ROUNDS of them. After one has
        // ended, only something new earns the next: feedback written since, or a conflict or failing check on a head
        // that has not already exhausted an order. Feedback without a timestamp counts as old.
        const rounds = deps.queue.resolveReviewRounds({ repo, prNumber: pr.number, prHead: feedback.headSha });
        const hasNewWrittenFeedback = Date.parse(feedback.newestFeedbackAt ?? "") > Date.parse(rounds.latestAt ?? "");
        const somethingNew = hasNewWrittenFeedback
          || (!rounds.droppedOnHead && (feedback.conflicting === true || failingChecks.length > 0));
        if (rounds.count >= MAX_RESOLVE_ROUNDS || (rounds.count > 0 && !somethingNew)) {
          // A pull request that used up its rounds and whose head has not moved for a while earns one revive order
          // per head; after that it stays blocked, with its age, for a person to decide.
          const committedMs = rounds.count >= MAX_RESOLVE_ROUNDS
            ? await headCommittedMs(deps, repo, feedback.headSha)
            : null;
          const nowMs = (deps.now ?? Date.now)();
          const ageMs = committedMs === null ? undefined : Math.max(0, nowMs - committedMs);
          const revivable = ageMs !== undefined
            && ageMs >= (deps.reviveAfterMs ?? REVIVE_AFTER_MS)
            && deps.queue.reviveRounds({ repo, prNumber: pr.number, prHead: feedback.headSha }) < MAX_REVIVE_ROUNDS;
          if (!revivable) {
            blocked.push({ repo, prNumber: pr.number, headSha: feedback.headSha, ...(ageMs !== undefined ? { ageMs } : {}) });
            continue;
          }
          const revive = deps.queue.enqueue({
            kind: "resolve-review",
            repo,
            prNumber: pr.number,
            prHead: feedback.headSha,
            reviewRound: REVIVE_REVIEW_ROUND,
            assignee,
            priority: priorityFromLabels(pr.labels, basePriority + 10),
          });
          if (revive.created) created.push(revive.order);
          else skippedDuplicates += 1;
          continue;
        }

        const enq = deps.queue.enqueue({
          kind: "resolve-review",
          repo,
          prNumber: pr.number,
          prHead: feedback.headSha,
          reviewRound: Math.max(0, feedback.reviewRound),
          assignee,
          priority: priorityFromLabels(pr.labels, basePriority + 10),
        });
        if (enq.created) created.push(enq.order);
        else skippedDuplicates += 1;
      }

      // Drop active PR orders whose pull request is no longer open.
      for (const kind of ["resolve-review", "review"] as const) {
        for (const order of deps.queue.list({ state: ["open", "claimed"], kind, repo })) {
          if (droppedIds.has(order.orderId)) continue;
          if (order.prNumber === null || !openPrSet.has(order.prNumber)) {
            const res = deps.queue.drop(order.orderId, "dropped: pull request closed or merged");
            if (res.ok) {
              dropped.push(res.order);
              droppedIds.add(order.orderId);
            }
          }
        }
      }
    }
  }

  return {
    created: created.filter((order) => !droppedIds.has(order.orderId)),
    skippedDuplicates,
    skippedLegacy,
    dropped,
    requeued,
    blocked,
    errors,
  };
}

export interface StartWorkOrderScannerOptions extends ScanWorkOrdersDeps {
  intervalMs?: number;
  log?: (level: "info" | "error", msg: string, fields?: Record<string, unknown>) => void;
  /** Runs an initial scan immediately on start when true (default true). */
  runOnStart?: boolean;
}

/**
 * Starts the non-overlapping periodic work order scanner (`ORDER_SCAN_INTERVAL_MS` = 5 min default).
 * Returns an async stop callback that clears the timer and waits for any in-flight scan to settle
 * before callers close the underlying `WorkOrderQueue`.
 */
export function startWorkOrderScanner(options: StartWorkOrderScannerOptions): () => Promise<void> {
  const intervalMs = Math.max(100, options.intervalMs ?? ORDER_SCAN_INTERVAL_MS);
  let inFlight: Promise<void> | null = null;
  let stopped = false;
  const reportedBlocked = new Set<string>();

  const runOnce = (): Promise<void> => {
    if (inFlight || stopped) return inFlight ?? Promise.resolve();
    const task = (async () => {
      try {
        const res = await scanWorkOrders(options);
        if (stopped) return;
        for (const item of res.blocked) {
          const key = item.repo + "#" + item.prNumber + "@" + item.headSha;
          if (reportedBlocked.has(key)) continue;
          reportedBlocked.add(key);
          options.log?.("error", "work order blocked: a finished order did not fix the pull request, a person must look", {
            repo: item.repo, prNumber: item.prNumber, head: item.headSha,
            ...(item.ageMs !== undefined ? { ageDays: Math.floor(item.ageMs / 86_400_000) } : {}),
          });
        }
        if (res.blocked.length > 0) {
          options.log?.("info", "work order scan blocked pull requests", {
            blocked: res.blocked.map((b) => ({
              pr: `${b.repo}#${b.prNumber}`,
              ...(b.ageMs !== undefined ? { ageDays: Math.floor(b.ageMs / 86_400_000) } : {}),
            })),
          });
        }
        if (res.created.length > 0 || res.dropped.length > 0 || res.requeued.length > 0 || res.skippedLegacy > 0) {
          options.log?.("info", "work order scan completed", {
            created: res.created.length,
            dropped: res.dropped.length,
            requeued: res.requeued.length,
            skippedDuplicates: res.skippedDuplicates,
            skippedLegacy: res.skippedLegacy,
          });
        }
        if (res.errors.length > 0) {
          options.log?.("error", "work order scan encountered errors", {
            errors: res.errors,
          });
        }
      } catch (error) {
        if (!stopped) {
          options.log?.("error", "work order scan failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        inFlight = null;
      }
    })();
    inFlight = task;
    return task;
  };

  if (options.runOnStart !== false) void runOnce();
  const timer = setInterval(() => { void runOnce(); }, intervalMs);
  return async () => {
    stopped = true;
    clearInterval(timer);
    if (inFlight) await inFlight;
  };
}
