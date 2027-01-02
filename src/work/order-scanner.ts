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

import type { ReviewInfo } from "./evidence";
import { resolveStallHeld } from "./resolve-stall-rule";
import { carriedNoChangeNote, heldForNoChange } from "./no-change-hold";
import { EMPTY_DIFF_REASON, type WorkOrder, type WorkOrderQueue } from "./order-queue";
import { agedIssuePriority, REVIEW_CR_PRIORITY } from "./priority";
import { failedChains, infraDropsInARow, mayOrderAfterInfraDrops, mayOrderImplement } from "./reorder-cap";
import { standingOnEarlierHeads } from "./rereview";
import { retryScanRead } from "./scan-retry-rules";
import { isTransientRemoteError } from "./transient-errors";

/** Target cadence (5 minutes) for runtime scheduler wiring in a follow-up slice (#917). */
export const ORDER_SCAN_INTERVAL_MS = 5 * 60_000;
/** Extra buffer above session wall time (covers handoff grace, workspace prep, and host verification). */
export const STALE_CLAIM_GRACE_MS = 25 * 60_000;
/** How long a retried scanner read waits before asking GitHub again (#1129). */
const SCAN_READ_RETRY_BACKOFF_MS = 500;

/**
 * A scanner GitHub read, retried a bounded number of times when it fails with a transport-level outage (#1129).
 * A transient failure (a reset connection, a truncated body, a GitHub 5xx) is an outage, not a verdict on the pull
 * request: retrying it in place keeps one flaky read from being logged as a scan error every cycle. Any other error,
 * and a transient one that outlasts the retries, is thrown to the caller exactly as before.
 */
async function readWithRetry<T>(read: () => Promise<T>, backoffMs: number): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await read();
    } catch (error) {
      const transient = isTransientRemoteError(error instanceof Error ? error.message : String(error)) ? 1 : 0;
      if (retryScanRead(transient, attempt) !== 1) throw error;
      if (backoffMs > 0) await Bun.sleep(backoffMs * (attempt + 1));
    }
  }
}

/** Computes a stale-claim timeout clearly above `sessionWallMs` + host grace overhead. */
export function computeStaleClaimTimeoutMs(sessionWallMs: number): number {
  return Math.max(sessionWallMs, 0) + STALE_CLAIM_GRACE_MS;
}

export interface ApprovedIssueCandidate {
  repo: string;
  number: number;
  title?: string;
  labels: string[];
  /** The issue body; a changed body lifts a hold after a session that changed nothing (#1444). */
  body?: string;
  /** Optional assignee pre-resolved from claim/assignment labels or config. */
  assignee?: string | null;
  /** True when an open PR already exists for this issue (no `implement` order needed). */
  hasOpenPr?: boolean;
  /** When the newest comment on the issue was written; an answer to a worker's question lands here. */
  lastCommentAt?: string;
  /** Who commented on the issue and when; a comment from someone outside the lane lifts the attempt cap (#1326). */
  comments?: Array<{ author: string; createdAt: string }>;
  /** When the issue was opened; an issue older than the aging threshold is ordered ahead of newer work. */
  createdAt?: string;
}

export interface OpenPrCandidate {
  repo: string;
  number: number;
  headSha: string;
  headRefName?: string;
  createdAt?: string;
  assignees?: string[];
  closingIssues?: number[];
  authorLogin: string;
  state: "open" | "closed";
  merged: boolean;
  isDraft?: boolean;
  labels?: string[];
}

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

/** A stable summary of what a pull request's feedback shows, so a change in it can lift a stall hold (#1450). */
export function feedbackFingerprint(f: PrFeedbackSummary): string {
  return JSON.stringify([
    f.headSha.toLowerCase(), f.changeRequests, f.unresolvedComments, f.conflicting === true,
    [...(f.failingChecks ?? [])].sort(), f.newestFeedbackAt ?? null,
  ]);
}

export interface OrderScannerGitHub {
  listApprovedIssues(repo: string): Promise<ApprovedIssueCandidate[]>;
  listOpenPrs(repo: string): Promise<OpenPrCandidate[]>;
  readPrFeedback(repo: string, number: number): Promise<PrFeedbackSummary>;
  readPrReviews?: (repo: string, number: number) => Promise<ReviewInfo[]>;
}

export interface ReviewScannerAgent {
  agent: string;
  login: string;
}

export interface ScanWorkOrdersDeps {
  queue: WorkOrderQueue;
  github: OrderScannerGitHub;
  repos: readonly string[];
  /** Repositories scanned for `review` orders (#935); defaults to `repos`. */
  reviewRepos?: readonly string[];
  /** Optional creation timestamp cutoff (epoch ms) for `review` orders (#935); mirrors `pipelineConfig.notBefore`. */
  reviewNotBefore?: number;
  /** Optional assignee filter login for `review` orders (#935); mirrors `pipelineConfig.dispatchMode === "assignee"`. */
  reviewAssignee?: string;
  /** Known agent IDs in the colony; orders assigned to removed agents are dropped. */
  knownAgents: ReadonlySet<string>;
  /** Configured reviewers eligible to receive `review` orders (#935); when provided, the scanner maintains review orders per PR head. */
  reviewers?: readonly ReviewScannerAgent[];
  /** Independent reviews required per open non-draft PR head (defaults to `min(2, eligibleReviewers.length)`). */
  requiredReviews?: number;
  /** Agents whose `assigned:`/`claimed:` label does not hold an issue; default `knownAgents`. */
  labelAgents?: Iterable<string>;
  /** Maps GitHub PR author logins (any case) to internal agent assignees. */
  actorToAgent?: Readonly<Record<string, string>>;
  /** Fallback priority for normal orders (high-priority label adds +100). */
  defaultPriority?: number;
  /** Optional custom assignee resolver for approved issues without explicit assignee. */
  resolveIssueAssignee?: (issue: ApprovedIssueCandidate) => string | null;
  /** Skip creating an `implement` order when the legacy `works` table still owns `(repo, issue)`. */
  hasLiveLegacyWork?: (repo: string, issue: number) => boolean;
  /** Reclaim claimed orders inactive past this duration (first timeout requeues; second drops). */
  staleClaimTimeoutMs?: number;
  /** Further accounts whose comments are not a person answering (agent apps outside the lane, external reviewers). */
  automationLogins?: readonly string[];
  /** How long a retried GitHub read waits before asking again (#1129); defaults to `SCAN_READ_RETRY_BACKOFF_MS`. */
  readRetryBackoffMs?: number;
  now?: () => number;
}

export interface ScanWorkOrdersResult {
  created: WorkOrder[];
  skippedDuplicates: number;
  skippedLegacy: number;
  dropped: WorkOrder[];
  requeued: WorkOrder[];
  /** Pull requests whose finished order did not fix them: flagged for a person, no new order is created. */
  blocked: Array<{ repo: string; prNumber: number; headSha: string }>;
  /** Issues whose last two implement orders were dropped with the same worker question: no new order, flagged for a person (#1130). */
  stalledIssues: Array<{ repo: string; issue: number; question: string }>;
  /** Issues whose implement attempts kept ending without a pull request: no new order until a person comments (#1326). */
  cappedIssues: Array<{ repo: string; issue: number }>;
  /** Issues held after two sessions that changed nothing: no new order until the issue body or a person's comment changes (#1444). */
  heldIssues: Array<{ repo: string; issue: number }>;
  /** Issues the lane stopped ordering after too many infrastructure drops in a row (#1529). */
  infraStoppedIssues: Array<{ repo: string; issue: number }>;
  errors: string[];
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

const NEEDS_PERSON_PREFIX = "dropped: needs a person:";

/**
 * The question when the two newest dropped orders of an issue were both dropped because the worker asked for human
 * approval with the same question; otherwise null. A fresh order would only ask again (#1130).
 */
export function repeatedWorkerQuestion(dropped: readonly WorkOrder[], issue: number, answeredAt?: string): string | null {
  const answeredMs = answeredAt === undefined ? Number.NaN : Date.parse(answeredAt);
  const mine = dropped
    .map((order, index) => ({ order, index }))
    .filter(({ order }) => order.issue === issue)
    // A comment newer than a dropped order may answer its question, so that order no longer counts.
    .filter(({ order }) => !(Number.isFinite(answeredMs) && Date.parse(order.updatedAt) <= answeredMs))
    .sort((a, b) => (a.order.updatedAt < b.order.updatedAt ? -1 : a.order.updatedAt > b.order.updatedAt ? 1 : a.index - b.index))
    .map(({ order }) => order)
    .slice(-2);
  if (mine.length < 2) return null;
  const questions = mine.map((order) => {
    const note = (order.handoffNote ?? "").trim();
    return note.toLowerCase().startsWith(NEEDS_PERSON_PREFIX) ? note.slice(NEEDS_PERSON_PREFIX.length).trim().toLowerCase() : null;
  });
  if (questions[0] === null || questions[0] !== questions[1]) return null;
  return (mine[1]!.handoffNote ?? "").trim().slice(NEEDS_PERSON_PREFIX.length).trim();
}

/** Runs one deterministic scan pass over all configured repositories with zero model calls. */
export async function scanWorkOrders(deps: ScanWorkOrdersDeps): Promise<ScanWorkOrdersResult> {
  const basePriority = deps.defaultPriority ?? 0;
  const readBackoffMs = deps.readRetryBackoffMs ?? SCAN_READ_RETRY_BACKOFF_MS;
  const nowMs = (deps.now ?? Date.now)();
  const knownAgents = new Set(Array.from(deps.knownAgents, (a) => a.trim().toLowerCase()).filter(Boolean));
  const actorMap = normalizeActorMap(deps.actorToAgent);
  const configuredReviewers = (deps.reviewers ?? [])
    .map((r) => ({ agent: r.agent.trim(), login: r.login.trim() }))
    .filter((r) => r.agent.length > 0 && r.login.length > 0);
  const knownReviewers = new Set(configuredReviewers.map((r) => r.agent.toLowerCase()));
  const reviewerLoginToAgent = new Map(configuredReviewers.map((r) => [r.login.toLowerCase(), r.agent]));
  const reviewerLogins = configuredReviewers.map((r) => r.login);
  const labelAgents = deps.labelAgents
    ? new Set(Array.from(deps.labelAgents, (a) => a.trim().toLowerCase()).filter(Boolean))
    : knownAgents;

  const created: WorkOrder[] = [];
  const dropped: WorkOrder[] = [];
  const requeued: WorkOrder[] = [];
  const errors: string[] = [];
  let skippedDuplicates = 0;
  const blocked: ScanWorkOrdersResult["blocked"] = [];
  const stalledIssues: ScanWorkOrdersResult["stalledIssues"] = [];
  const cappedIssues: ScanWorkOrdersResult["cappedIssues"] = [];
  const heldIssues: ScanWorkOrdersResult["heldIssues"] = [];
  const infraStoppedIssues: ScanWorkOrdersResult["infraStoppedIssues"] = [];
  // Logins that are not a person answering: the lane's authors and reviewers, every agent app and the automation accounts.
  const actorLogin = (login: string): string => login.trim().toLowerCase().replace(/^app\//, "").replace(/\[bot\]$/, "");
  const automatedLogins = new Set(
    [...actorMap.keys(), ...reviewerLogins, ...(deps.automationLogins ?? []), "github-actions", "agora-colony-bot"].map(actorLogin),
  );
  let skippedLegacy = 0;
  const openPrsByRepo = new Map<string, OpenPrCandidate[]>();

  // Fail closed when roster could not be loaded (empty knownAgents): never wipe active orders.
  // When populated, drop unstarted open orders for removed assignees and hand off claimed ones.
  const droppedIds = new Set<string>();
  if (knownAgents.size > 0 || knownReviewers.size > 0) {
    const activeOrders = deps.queue.list({ state: ["open", "claimed"] });
    for (const order of activeOrders) {
      if (order.assignee === null) continue;
      const roster = order.kind === "review" && knownReviewers.size > 0 ? knownReviewers : knownAgents;
      if (roster.size === 0 || roster.has(order.assignee.toLowerCase())) continue;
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
      approvedIssues = await readWithRetry(() => deps.github.listApprovedIssues(repo), readBackoffMs);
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
        const stalled = repeatedWorkerQuestion(deps.queue.list({ state: "dropped", kind: "implement", repo }), issue.number, issue.lastCommentAt);
        if (stalled !== null) {
          if (!stalledIssues.some((s) => s.repo === repo && s.issue === issue.number)) {
            stalledIssues.push({ repo, issue: issue.number, question: stalled });
          }
          continue;
        }
        const settled = deps.queue
          .list({ state: ["done", "dropped"], kind: "implement", repo })
          .filter((order) => order.issue === issue.number);
        // The repository owner always counts as a person, even when a lane author also works through that account.
        const owner = actorLogin(repo.split("/")[0]!);
        const answeredAt = (issue.comments ?? [])
          .filter((comment) => actorLogin(comment.author) === owner || !automatedLogins.has(actorLogin(comment.author)))
          .map((comment) => comment.createdAt);
        if (heldForNoChange(settled.filter((order) => order.state === "dropped"), issue.number, { body: issue.body, personCommentTimes: answeredAt })) {
          heldIssues.push({ repo, issue: issue.number });
          continue;
        }
        if (!mayOrderImplement(failedChains(settled, answeredAt))) {
          cappedIssues.push({ repo, issue: issue.number });
          continue;
        }
        if (!mayOrderAfterInfraDrops(infraDropsInARow(settled, answeredAt))) {
          infraStoppedIssues.push({ repo, issue: issue.number });
          continue;
        }
        const carriedNote = carriedNoChangeNote(settled, answeredAt);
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
          priority: priorityFromLabels(issue.labels, basePriority) + agedIssuePriority(issue.createdAt, nowMs),
          reviewRound: 0,
          ...(carriedNote !== null ? { handoffNote: carriedNote } : {}),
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

    // 2. Scan open PRs for check / resolve-review orders (#1135, owner 2026-12-20).
    //    Every open pull request keeps exactly one check order. Each check ends by putting the next check order at the
    //    tail of the queue (order-runner), until the pull request is merged. There is no "something new" gate and no
    //    per-agent round cap: a check with nothing to resolve still re-queues, and no pull request is flagged for a
    //    person by this scanner.
    let openPrs: OpenPrCandidate[] | null = null;
    try {
      openPrs = await readWithRetry(() => deps.github.listOpenPrs(repo), readBackoffMs);
    } catch (error) {
      errors.push(`listOpenPrs(${repo}): ${error instanceof Error ? error.message : String(error)}`);
    }

    if (openPrs !== null) {
      openPrsByRepo.set(repo, openPrs);
      const openPrSet = new Set<number>();
      for (const pr of openPrs) {
        if (pr.state !== "open" || pr.merged) continue;
        openPrSet.add(pr.number);
        // A pull request the owner holds is left alone: no order, no flag, and an open check order for it is withdrawn.
        if ((pr.labels ?? []).some((label) => label.toLowerCase() === "hold")) {
          for (const order of deps.queue.list({ state: ["open"], kind: "resolve-review", repo })) {
            if (order.prNumber !== pr.number) continue;
            const res = deps.queue.drop(order.orderId, "dropped: pull request is held");
            if (res.ok) {
              dropped.push(res.order);
              droppedIds.add(order.orderId);
            }
          }
          continue;
        }
        let feedback: PrFeedbackSummary;
        try {
          feedback = await readWithRetry(() => deps.github.readPrFeedback(repo, pr.number), readBackoffMs);
        } catch (error) {
          errors.push(`readPrFeedback(${repo}#${pr.number}): ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        if (feedback.state !== "open" || feedback.merged) continue;

        const assignee = actorMap.get(feedback.authorLogin.toLowerCase()) ?? null;
        if (!assignee || !knownAgents.has(assignee.toLowerCase())) continue;

        // Exactly one active check order per pull request, whatever head it names. The runner enqueues the next one
        // when a check settles; the scan fills the gap for a pull request with no active order (first check, or after
        // a crashed or dropped order).
        if (deps.queue.hasActiveOrder({ kind: "resolve-review", repo, prNumber: pr.number })) {
          skippedDuplicates += 1;
          continue;
        }

        // The same failed verification on this head, over and over: no further order, flag the pull request (#1380).
        const feedbackFp = feedbackFingerprint(feedback);
        const stall = deps.queue.resolveReviewStall({ repo, prNumber: pr.number, prHead: feedback.headSha, feedbackFp });
        if (resolveStallHeld(stall.count)) {
          blocked.push({ repo, prNumber: pr.number, headSha: feedback.headSha });
          continue;
        }

        const enq = deps.queue.enqueue({
          kind: "resolve-review",
          repo,
          prNumber: pr.number,
          prHead: feedback.headSha,
          reviewRound: deps.queue.nextResolveRound({ repo, prNumber: pr.number }),
          assignee,
          feedbackFp,
          priority: priorityFromLabels(pr.labels, basePriority + 10),
        });
        if (enq.created) created.push(enq.order);
        else skippedDuplicates += 1;
      }

      // Drop active resolve-review orders whose pull request is no longer open.
      for (const order of deps.queue.list({ state: ["open", "claimed"], kind: "resolve-review", repo })) {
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

  // 3. Scan `reviewRepos` (defaulting to `repos`) for review orders (#935).
  // Active review orders per reviewer across the whole lane, so new assignments go to the least-loaded reviewer.
  const laneReviewLoad = new Map<string, number>();
  if (configuredReviewers.length > 0) {
    for (const o of deps.queue.list({ state: ["open", "claimed"], kind: "review" })) {
      if (o.assignee) laneReviewLoad.set(o.assignee.toLowerCase(), (laneReviewLoad.get(o.assignee.toLowerCase()) ?? 0) + 1);
    }
  }
  const adjustReviewLoad = (agent: string, delta: number): void => {
    const key = agent.toLowerCase();
    laneReviewLoad.set(key, Math.max(0, (laneReviewLoad.get(key) ?? 0) + delta));
  };
  const reviewReposList = [...new Set(deps.reviewRepos ?? deps.repos)];
  for (const repo of reviewReposList) {
    let openPrs = openPrsByRepo.get(repo) ?? null;
    if (openPrs === null) {
      try {
        openPrs = await readWithRetry(() => deps.github.listOpenPrs(repo), readBackoffMs);
      } catch (error) {
        errors.push(`listOpenPrs(${repo}): ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (openPrs === null) continue;

    const openPrSet = new Set<number>();
    for (const pr of openPrs) {
      if (pr.state === "open" && !pr.merged) openPrSet.add(pr.number);
    }

    if (configuredReviewers.length > 0) {
      const activeReviews = deps.queue.list({ state: ["open", "claimed"], kind: "review", repo });
      for (const pr of openPrs) {
        if (pr.state !== "open" || pr.merged) continue;
        const headLower = pr.headSha.toLowerCase();
        const prOrders = activeReviews.filter((o) => o.prNumber === pr.number && !droppedIds.has(o.orderId));
        const dropOrder = (order: WorkOrder, note: string): void => {
          const res = deps.queue.drop(order.orderId, note);
          if (res.ok) {
            dropped.push(res.order);
            droppedIds.add(order.orderId);
            if (order.assignee) adjustReviewLoad(order.assignee, -1);
          }
        };
        if (pr.isDraft === true) {
          for (const o of prOrders) if (!droppedIds.has(o.orderId)) dropOrder(o, "dropped: pull request is draft");
          continue;
        }
        for (const o of prOrders) {
          if (droppedIds.has(o.orderId)) continue;
          if (!o.prHead || o.prHead.toLowerCase() !== headLower) dropOrder(o, "dropped: pull request head changed");
        }
        const beforeCutoff =
          deps.reviewNotBefore !== undefined &&
          (!pr.createdAt || !Number.isFinite(Date.parse(pr.createdAt)) || Date.parse(pr.createdAt) < deps.reviewNotBefore);
        const wrongAssignee =
          deps.reviewAssignee !== undefined &&
          (!Array.isArray(pr.assignees) ||
            !pr.assignees.some((a) => a.toLowerCase() === deps.reviewAssignee!.toLowerCase()));
        if (beforeCutoff || wrongAssignee) {
          for (const o of prOrders) if (!droppedIds.has(o.orderId)) dropOrder(o, "dropped: pull request outside review scope");
          continue;
        }

        // A head with no changed files was already ended once: no new review order for it (#1535).
        if (deps.queue.reviewEmptyDiffHeld({ repo, prNumber: pr.number, prHead: pr.headSha })) {
          for (const o of prOrders) if (!droppedIds.has(o.orderId) && o.state === "open") dropOrder(o, "dropped: review " + EMPTY_DIFF_REASON);
          continue;
        }

        const authorLoginLower = pr.authorLogin.trim().toLowerCase();
        const authorFromActor = actorMap.get(authorLoginLower);
        // Never assign the author's own login. Also prefer reviewers that are a different agent than the author's
        // actor mapping, unless that would leave no reviewer at all (shared-agent logins still cover the PR).
        const notAuthor = configuredReviewers.filter((r) => r.login.toLowerCase() !== authorLoginLower);
        const distinctAgent = authorFromActor
          ? notAuthor.filter((r) => r.agent.toLowerCase() !== authorFromActor.toLowerCase())
          : notAuthor;
        const eligible = distinctAgent.length > 0 ? distinctAgent : notAuthor;
        const eligibleByAgent = new Map(eligible.map((r) => [r.agent.toLowerCase(), r]));
        if (eligible.length === 0) {
          for (const o of prOrders) if (!droppedIds.has(o.orderId)) dropOrder(o, "dropped: assignee is not an eligible reviewer on this pull request");
          continue;
        }

        let reviews: ReviewInfo[] = [];
        if (deps.github.readPrReviews) {
          try {
            reviews = await readWithRetry(() => deps.github.readPrReviews!(repo, pr.number), readBackoffMs);
          } catch (error) {
            errors.push(`readPrReviews(${repo}#${pr.number}): ${error instanceof Error ? error.message : String(error)}`);
            continue;
          }
        }

        // Reviewers who already submitted a counted review on this head (matches the verifier, which also accepts COMMENTED).
        const reviewedAgents = new Set<string>();
        for (const rev of reviews) {
          if (rev.commitId.toLowerCase() !== headLower) continue;
          const revState = rev.state.toUpperCase();
          if (revState === "PENDING" || revState === "DISMISSED") continue;
          const loginLower = rev.authorLogin.trim().toLowerCase();
          if (!loginLower || loginLower === authorLoginLower) continue;
          const agent = reviewerLoginToAgent.get(loginLower);
          if (agent) reviewedAgents.add(agent.toLowerCase());
        }
        for (const o of prOrders) {
          if (droppedIds.has(o.orderId)) continue;
          if (typeof o.assignee !== "string" || o.assignee.trim() === "" || !eligibleByAgent.has(o.assignee.toLowerCase())) {
            dropOrder(o, "dropped: assignee is not an eligible reviewer on this pull request");
          }
        }
        for (const o of prOrders) {
          if (droppedIds.has(o.orderId)) continue;
          if (typeof o.assignee === "string" && reviewedAgents.has(o.assignee.toLowerCase())) {
            dropOrder(o, "dropped: reviewer already reviewed current head");
          }
        }
        const remaining = prOrders.filter((o) => !droppedIds.has(o.orderId));
        // A reviewer whose transient-failure retries on this head already hit the cap is not assigned again here.
        const exhaustedAgents = deps.queue.reviewRetriesExhaustedByAgent({
          repo,
          prNumber: pr.number,
          prHead: pr.headSha,
        });
        const activeAgents = new Set<string>();
        for (const o of remaining) {
          const key = o.assignee?.toLowerCase();
          if (key && eligibleByAgent.has(key) && !exhaustedAgents.has(key)) activeAgents.add(key);
        }
        const reviewedCount = () => [...reviewedAgents].filter((a) => eligibleByAgent.has(a)).length;
        const coveredCount = () => {
          let n = reviewedCount();
          for (const a of activeAgents) if (!reviewedAgents.has(a)) n += 1;
          return n;
        };
        const targetTotal = Math.min(
          Math.max(0, deps.requiredReviews ?? Math.min(2, eligible.length)),
          eligible.length,
        );
        let excess = coveredCount() - targetTotal;
        if (excess > 0) {
          const droppable = remaining
            .filter((o) => o.state === "open" && typeof o.assignee === "string" && eligibleByAgent.has(o.assignee.toLowerCase()) && !reviewedAgents.has(o.assignee.toLowerCase()))
            // Withdraw the newest open slots first (never a claimed one), after any open retry orders.
            .sort((a, b) => b.reviewRound - a.reviewRound || (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
          for (const extra of droppable) {
            if (excess <= 0) break;
            const res = deps.queue.drop(extra.orderId, "dropped: review slot no longer needed");
            if (res.ok) {
              dropped.push(res.order);
              droppedIds.add(extra.orderId);
              activeAgents.delete(extra.assignee!.toLowerCase());
              adjustReviewLoad(extra.assignee!, -1);
              excess -= 1;
            }
          }
        }
        let need = targetTotal - coveredCount();
        if (need <= 0) {
          if (remaining.length > 0) skippedDuplicates += Math.min(remaining.length, Math.max(0, targetTotal - reviewedCount()));
          continue;
        }
        const assignOrder = (reviewer: { agent: string; login: string }, priority: number): boolean => {
          const enq = deps.queue.enqueue({
            kind: "review",
            repo,
            prNumber: pr.number,
            prHead: pr.headSha,
            reviewRound: 0,
            assignee: reviewer.agent,
            priority,
          });
          if (!enq.created) {
            skippedDuplicates += 1;
            return false;
          }
          created.push(enq.order);
          activeAgents.add(reviewer.agent.toLowerCase());
          adjustReviewLoad(reviewer.agent, 1);
          need -= 1;
          return true;
        };
        // Reviewers who asked for changes on an earlier head still hold the pull request: their re-review is assigned first.
        const standingCr = standingOnEarlierHeads(reviews, {
          head: pr.headSha,
          authorActor: pr.authorLogin,
          reviewerLogins,
        }).filter((entry) => entry.state.toUpperCase() === "CHANGES_REQUESTED");
        for (const cr of standingCr) {
          if (need <= 0) break;
          const agent = reviewerLoginToAgent.get(cr.login.trim().toLowerCase());
          if (!agent) continue;
          const key = agent.toLowerCase();
          if (!eligibleByAgent.has(key) || reviewedAgents.has(key) || activeAgents.has(key) || exhaustedAgents.has(key)) continue;
          assignOrder(eligibleByAgent.get(key)!, REVIEW_CR_PRIORITY);
        }
        // Every remaining slot goes to a named reviewer: the least-loaded eligible one, ties rotated by PR number.
        const rotation = pr.number % Math.max(1, eligible.length);
        while (need > 0) {
          const candidates = eligible
            .map((reviewer, index) => ({ reviewer, index, key: reviewer.agent.toLowerCase() }))
            .filter((c) => !reviewedAgents.has(c.key) && !activeAgents.has(c.key) && !exhaustedAgents.has(c.key));
          if (candidates.length === 0) break;
          candidates.sort((a, b) => {
            const la = laneReviewLoad.get(a.key) ?? 0;
            const lb = laneReviewLoad.get(b.key) ?? 0;
            if (la !== lb) return la - lb;
            return ((a.index - rotation + eligible.length) % eligible.length)
              - ((b.index - rotation + eligible.length) % eligible.length);
          });
          const priority = priorityFromLabels(pr.labels, basePriority);
          let assigned = false;
          for (const candidate of candidates) {
            if (assignOrder(candidate.reviewer, priority)) {
              assigned = true;
              break;
            }
          }
          if (!assigned) break;
        }
      }
    }

    // Drop active review orders whose pull request is no longer open.
    for (const order of deps.queue.list({ state: ["open", "claimed"], kind: "review", repo })) {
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

  // Repos scanned for resolve-review but outside `reviewRepos` get no new review orders, yet orders created while
  // they were in scope must still be dropped once their pull request closes (#935).
  const reviewScanned = new Set(reviewReposList);
  for (const repo of new Set(deps.repos)) {
    if (reviewScanned.has(repo)) continue;
    let openPrs = openPrsByRepo.get(repo) ?? null;
    if (openPrs === null) {
      try {
        openPrs = await readWithRetry(() => deps.github.listOpenPrs(repo), readBackoffMs);
      } catch (error) {
        errors.push(`listOpenPrs(${repo}): ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
    }
    const openNumbers = new Set(openPrs.filter((pr) => pr.state === "open" && !pr.merged).map((pr) => pr.number));
    for (const order of deps.queue.list({ state: ["open", "claimed"], kind: "review", repo })) {
      if (droppedIds.has(order.orderId)) continue;
      if (order.prNumber === null || !openNumbers.has(order.prNumber)) {
        const res = deps.queue.drop(order.orderId, "dropped: pull request closed or merged");
        if (res.ok) {
          dropped.push(res.order);
          droppedIds.add(order.orderId);
        }
      } else if (order.state === "open") {
        const res = deps.queue.drop(order.orderId, "dropped: repository excluded from reviewRepos");
        if (res.ok) {
          dropped.push(res.order);
          droppedIds.add(order.orderId);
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
    stalledIssues,
    cappedIssues,
    heldIssues,
    infraStoppedIssues,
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
          });
        }
        for (const item of res.stalledIssues) {
          const key = `${item.repo}#issue${item.issue}:${item.question}`;
          if (reportedBlocked.has(key)) continue;
          reportedBlocked.add(key);
          options.log?.("error", "work order stopped: two orders for this issue were dropped with the same worker question, a person must answer it", {
            repo: item.repo, issue: item.issue, question: item.question,
          });
        }
        for (const item of res.heldIssues) {
          const key = `${item.repo}#held${item.issue}`;
          if (reportedBlocked.has(key)) continue;
          reportedBlocked.add(key);
          options.log?.("info", "work order held: two sessions on this issue changed nothing, no new order until the issue body or a comment changes", {
            repo: item.repo, issue: item.issue,
          });
        }
        for (const item of res.infraStoppedIssues) {
          const key = `${item.repo}#infra${item.issue}`;
          if (reportedBlocked.has(key)) continue;
          reportedBlocked.add(key);
          options.log?.("error", "work order stopped: orders for this issue kept failing for infrastructure causes, a person must look and comment to start it again", {
            repo: item.repo, issue: item.issue,
          });
        }
        for (const item of res.cappedIssues) {
          const key = `${item.repo}#capped${item.issue}`;
          if (reportedBlocked.has(key)) continue;
          reportedBlocked.add(key);
          options.log?.("error", "work order stopped: attempts on this issue kept ending without a pull request, a person must comment to start it again", {
            repo: item.repo, issue: item.issue,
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
