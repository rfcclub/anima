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
import type { WorkOrder, WorkOrderQueue } from "./order-queue";
import { REVIEW_CR_PRIORITY } from "./priority";
import { standingOnEarlierHeads } from "./rereview";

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
  /** When the newest comment on the issue was written; an answer to a worker's question lands here. */
  lastCommentAt?: string;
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

/**
 * How many finished resolve-review rounds one agent gets on a pull request. After that the pull request is handed to a
 * different agent, and only when none is left is it flagged for a person. An order that ran out of time is continued
 * by the same agent and is not a round.
 */
export const MAX_RESOLVE_ROUNDS = 5;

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
        const stalled = repeatedWorkerQuestion(deps.queue.list({ state: "dropped", kind: "implement", repo }), issue.number, issue.lastCommentAt);
        if (stalled !== null) {
          if (!stalledIssues.some((s) => s.repo === repo && s.issue === issue.number)) {
            stalledIssues.push({ repo, issue: issue.number, question: stalled });
          }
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
      openPrsByRepo.set(repo, openPrs);
      const openPrSet = new Set<number>();
      for (const pr of openPrs) {
        if (pr.state !== "open" || pr.merged) continue;
        openPrSet.add(pr.number);
        // A pull request the owner holds is left alone: no order, and it is not flagged either.
        if ((pr.labels ?? []).some((label) => label.toLowerCase() === "hold")) continue;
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

        // Something new is feedback written since the last order, or a conflict or failing check on a head that has not
        // already exhausted an order. Feedback without a timestamp counts as old.
        const rounds = deps.queue.resolveReviewRounds({ repo, prNumber: pr.number, prHead: feedback.headSha });
        const hasNewWrittenFeedback = Date.parse(feedback.newestFeedbackAt ?? "") > Date.parse(rounds.latestAt ?? "");
        const somethingNew = hasNewWrittenFeedback
          || (!rounds.droppedOnHead && (feedback.conflicting === true || failingChecks.length > 0));

        // An agent gets MAX_RESOLVE_ROUNDS rounds on a pull request. When the author's agent has used them, the next
        // order is open to any agent that has not (it excludes the ones that have); only with none left is the pull
        // request flagged for a person, and that holds whether or not the reviewer has written again, because no order
        // can ever be made for it.
        const spent = Object.entries(deps.queue.resolveReviewRoundsByAgent({ repo, prNumber: pr.number }))
          .filter(([, count]) => count >= MAX_RESOLVE_ROUNDS)
          .map(([agent]) => agent);
        let orderAssignee: string | null = assignee;
        let excludedAgents: string[] = [];
        if (spent.includes(assignee.toLowerCase())) {
          const left = [...knownAgents].filter((agent) => !spent.includes(agent.toLowerCase()));
          if (left.length === 0) {
            blocked.push({ repo, prNumber: pr.number, headSha: feedback.headSha });
            continue;
          }
          orderAssignee = null;
          excludedAgents = spent;
        }

        // After a finished order only something new earns the next: until then the pull request waits for its
        // re-review and is not flagged.
        if (rounds.count > 0 && !somethingNew) continue;

        const enq = deps.queue.enqueue({
          kind: "resolve-review",
          repo,
          prNumber: pr.number,
          prHead: feedback.headSha,
          reviewRound: Math.max(0, feedback.reviewRound),
          assignee: orderAssignee,
          ...(excludedAgents.length > 0 ? { excludedAgents } : {}),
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
  const reviewReposList = [...new Set(deps.reviewRepos ?? deps.repos)];
  for (const repo of reviewReposList) {
    let openPrs = openPrsByRepo.get(repo) ?? null;
    if (openPrs === null) {
      try {
        openPrs = await deps.github.listOpenPrs(repo);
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
        const headLower = pr.headSha.toLowerCase();
        const beforeCutoff =
          deps.reviewNotBefore !== undefined &&
          (!pr.createdAt || !Number.isFinite(Date.parse(pr.createdAt)) || Date.parse(pr.createdAt) < deps.reviewNotBefore);
        const wrongAssignee =
          deps.reviewAssignee !== undefined &&
          (!Array.isArray(pr.assignees) ||
            !pr.assignees.some((a) => a.toLowerCase() === deps.reviewAssignee!.toLowerCase()));
        for (const order of activeReviews) {
          if (droppedIds.has(order.orderId) || order.prNumber !== pr.number) continue;
          const staleHead = !order.prHead || order.prHead.toLowerCase() !== headLower;
          const outOfScopeOpen = (beforeCutoff || wrongAssignee) && order.state === "open";
          if (pr.isDraft === true || staleHead || outOfScopeOpen) {
            const reason = pr.isDraft
              ? "dropped: pull request is draft"
              : staleHead
                ? "dropped: pull request head changed"
                : "dropped: pull request outside review scope";
            const res = deps.queue.drop(order.orderId, reason);
            if (res.ok) {
              dropped.push(res.order);
              droppedIds.add(order.orderId);
            }
          }
        }
        if (pr.state !== "open" || pr.merged || pr.isDraft === true || beforeCutoff || wrongAssignee) continue;

          const authorLoginLower = pr.authorLogin.trim().toLowerCase();
          const excludedSet = new Set<string>();
          const authorFromActor = actorMap.get(authorLoginLower);
          if (authorFromActor) excludedSet.add(authorFromActor);
          for (const r of configuredReviewers) {
            if (r.login.toLowerCase() === authorLoginLower) excludedSet.add(r.agent);
          }
          const excludedAgents = [...excludedSet];
          const eligibleReviewers = configuredReviewers.filter((r) => r.login.toLowerCase() !== authorLoginLower);
          if (eligibleReviewers.length === 0) continue;

          let reviews: ReviewInfo[] = [];
          if (deps.github.readPrReviews) {
            try {
              reviews = await deps.github.readPrReviews(repo, pr.number);
            } catch (error) {
              errors.push(`readPrReviews(${repo}#${pr.number}): ${error instanceof Error ? error.message : String(error)}`);
              continue;
            }
          }

          // Reviewers who already submitted a counted review on this head (matches the verifier, which also accepts COMMENTED).
          const reviewedOnHead = new Set<string>();
          for (const rev of reviews) {
            if (rev.commitId.toLowerCase() !== headLower) continue;
            const revState = rev.state.toUpperCase();
            if (revState === "PENDING" || revState === "DISMISSED") continue;
            const loginLower = rev.authorLogin.toLowerCase();
            if (!reviewerLoginToAgent.has(loginLower) || loginLower === authorLoginLower) continue;
            reviewedOnHead.add(loginLower);
          }
          const reviewedAgents = new Set<string>();
          for (const login of reviewedOnHead) {
            const agent = reviewerLoginToAgent.get(login);
            if (agent) reviewedAgents.add(agent.toLowerCase());
          }

          const headOrders = deps.queue
            .list({ kind: "review", repo })
            .filter(
              (o) =>
                o.prNumber === pr.number &&
                o.prHead?.toLowerCase() === headLower &&
                o.state !== "dropped",
            );

          // Pre-assign standing CHANGES_REQUESTED holders on earlier heads before general review slots (#935).
          const standingCr = standingOnEarlierHeads(reviews, {
            head: pr.headSha,
            authorActor: pr.authorLogin,
            reviewerLogins,
          }).filter((entry) => entry.state.toUpperCase() === "CHANGES_REQUESTED");
          const isTargetedOrder = (o: WorkOrder): boolean => o.uniqueKey.includes(":assignee:");
          for (const o of headOrders) {
            if (
              !droppedIds.has(o.orderId) &&
              isTargetedOrder(o) &&
              o.state === "open" &&
              o.assignee !== null &&
              reviewedAgents.has(o.assignee.toLowerCase())
            ) {
              const res = deps.queue.drop(o.orderId, "dropped: reviewer already reviewed current head");
              if (res.ok) {
                dropped.push(res.order);
                droppedIds.add(o.orderId);
              }
            }
          }
          const activeHeadOrders = headOrders.filter((o) => !droppedIds.has(o.orderId));
          const targetedAgents = new Set<string>();
          for (const o of activeHeadOrders) {
            if (isTargetedOrder(o) && o.assignee !== null) targetedAgents.add(o.assignee.toLowerCase());
          }
          for (const cr of standingCr) {
            const crAgent = reviewerLoginToAgent.get(cr.login.toLowerCase());
            if (!crAgent || excludedSet.has(crAgent) || reviewedAgents.has(crAgent.toLowerCase())) continue;
            if (targetedAgents.has(crAgent.toLowerCase())) {
              skippedDuplicates += 1;
              continue;
            }
            const enq = deps.queue.enqueue({
              kind: "review",
              repo,
              prNumber: pr.number,
              prHead: pr.headSha,
              reviewRound: 0,
              assignee: crAgent,
              excludedAgents,
              priority: REVIEW_CR_PRIORITY,
            });
            if (enq.created) {
              created.push(enq.order);
              activeHeadOrders.push(enq.order);
              targetedAgents.add(crAgent.toLowerCase());
            } else {
              skippedDuplicates += 1;
            }
          }

          const targetTotal = Math.min(
            Math.max(0, deps.requiredReviews ?? Math.min(2, eligibleReviewers.length)),
            eligibleReviewers.length,
          );
          // Only unfinished targeted orders count, and never for an agent whose review is already counted.
          const targetedOnHead = activeHeadOrders.filter(
            (o) =>
              isTargetedOrder(o) &&
              o.assignee !== null &&
              (o.state === "open" || o.state === "claimed") &&
              !reviewedAgents.has(o.assignee.toLowerCase()),
          ).length;
          // Identify general slots by key (`!isTargetedOrder`); only open/claimed slots hold active uniqueness.
          const existingGeneral = activeHeadOrders.filter(
            (o) => !isTargetedOrder(o) && (o.state === "open" || o.state === "claimed"),
          );
          const neededGeneral = Math.max(0, targetTotal - reviewedOnHead.size - targetedOnHead);
          let activeGeneralCount = existingGeneral.length;
          if (activeGeneralCount > neededGeneral) {
            const excessOpen = existingGeneral
              .filter((o) => o.state === "open" && o.assignee === null)
              .sort((a, b) => b.reviewRound - a.reviewRound);
            for (const extra of excessOpen) {
              if (activeGeneralCount <= neededGeneral) break;
              const res = deps.queue.drop(extra.orderId, "dropped: review slot no longer needed");
              if (res.ok) {
                dropped.push(res.order);
                droppedIds.add(extra.orderId);
                activeGeneralCount -= 1;
              }
            }
          }
          const remainingGeneral = existingGeneral.filter((o) => !droppedIds.has(o.orderId));
          const generalExcluded = [...new Set([...excludedAgents, ...reviewedAgents])];
          // Refresh exclusions on still-open general slots so already-counted reviewers cannot claim another slot.
          for (const openSlot of remainingGeneral) {
            if (openSlot.state === "open" && openSlot.assignee === null) {
              deps.queue.setExcludedAgents(openSlot.orderId, generalExcluded);
            }
          }
          const usedGeneralRounds = new Set(remainingGeneral.map((o) => o.reviewRound));
          let nextSlot = 0;
          for (let i = remainingGeneral.length; i < neededGeneral; i++) {
            while (usedGeneralRounds.has(nextSlot)) nextSlot += 1;
            usedGeneralRounds.add(nextSlot);
            const enq = deps.queue.enqueue({
              kind: "review",
              repo,
              prNumber: pr.number,
              prHead: pr.headSha,
              reviewRound: nextSlot,
              assignee: null,
              excludedAgents: generalExcluded,
              priority: priorityFromLabels(pr.labels, basePriority),
            });
            if (enq.created) {
              created.push(enq.order);
            } else {
              skippedDuplicates += 1;
            }
          }
          if (neededGeneral > 0 && remainingGeneral.length > 0) {
            skippedDuplicates += Math.min(remainingGeneral.length, neededGeneral);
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
        openPrs = await deps.github.listOpenPrs(repo);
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
