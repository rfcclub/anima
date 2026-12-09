/**
 * Review load limits (rfcclub/anima#823): reviews are spread evenly instead of clustering on a few reviewers and on
 * the same pull request. A reviewer in the pool holds at most `maxOpenReviewsPerReviewer` open pull requests at once
 * and takes no new one until one of those closes; one pull request carries at most `maxReviewersPerPr` pool
 * reviewers (a review on its current head, or a live claim). Reviewers outside the pool — external reviewers and
 * the reviewers run on other hosts — are never counted and never refused.
 *
 * The decision is pure: the caller supplies the facts it already has (the work store and the review jobs), so no
 * claim costs a GitHub call. Both limits are unset by default, which keeps the old behavior exactly.
 */

/** The two caps and who is outside the pool. Each cap is absent unless the operator configured it. */
export interface ReviewLimits {
  /** Open pull requests one pool reviewer may hold at once. */
  maxOpenReviewsPerReviewer?: number;
  /** Pool reviewers one pull request may carry at once. */
  maxReviewersPerPr?: number;
  /** Agent names that are outside the pool: never counted against either limit, never refused. */
  outsidePoolReviewers?: string[];
}

/** What the caller knows about one claim it is about to make, all from data the service already has. */
export interface ReviewClaimFacts {
  /** The agent that holds the claim. */
  reviewer: string;
  /** Whether this reviewer belongs to the pool (a configured reviewer that is not listed as outside it). */
  poolReviewer: boolean;
  /** Open pull requests this reviewer already holds a review on. */
  openReviews: number;
  /** Pool reviewers already on the job's pull request head (a review on it, or a live claim). */
  reviewersOnHead: number;
  limits?: ReviewLimits;
}

/** Why a claim was refused: the limit that applied, and one line an operator can read. */
export interface ReviewClaimRefusal {
  limit: "open-reviews" | "reviewers-per-pr";
  reason: string;
}

/**
 * Null when the claim may go ahead. A refusal fails closed: the caller hands the claim back, so the job stays on the
 * queue and is offered again on the next poll. Only a pool reviewer can be refused, and only by a limit that is set.
 */
export function reviewClaimRefusal(facts: ReviewClaimFacts): ReviewClaimRefusal | null {
  if (!facts.poolReviewer) return null;
  const limits = facts.limits ?? {};
  const open = limits.maxOpenReviewsPerReviewer;
  if (open !== undefined && facts.openReviews >= open) {
    return {
      limit: "open-reviews",
      reason: `${facts.reviewer} already holds ${facts.openReviews} open review(s); the pool limit is ${open}`,
    };
  }
  const perPr = limits.maxReviewersPerPr;
  if (perPr !== undefined && facts.reviewersOnHead >= perPr) {
    return {
      limit: "reviewers-per-pr",
      reason: `this pull request already has ${facts.reviewersOnHead} pool reviewers; the limit is ${perPr}`,
    };
  }
  return null;
}

/** Whether a reviewer is outside the pool: matched by agent name or Mesh ID, without case. */
export function isOutsidePool(reviewer: { agent: string; meshId?: string }, outside: readonly string[] = []): boolean {
  const names = new Set(outside.map((entry) => entry.trim().toLowerCase()).filter((entry) => entry !== ""));
  return names.has(reviewer.agent.toLowerCase()) || (reviewer.meshId !== undefined && names.has(reviewer.meshId.toLowerCase()));
}

/**
 * The store the guard counts from (rfcclub/anima#823): the work store's review claims. Typed structurally so the
 * guard is testable without a database and so nothing here reaches GitHub: the count is already-known data.
 */
export interface ReviewLoadStore {
  /** Open pull requests one reviewer holds a review or a live claim on right now (distinct pull requests). */
  openReviewCountForReviewer(reviewerMeshId: string): number;
  /** Reviewers already counted on one pull request head: a review written on it, or a live claim for it. */
  reviewersOnHead(input: { repo: string; number: number; head: string }): number;
  /** Records a reviewer's claim on a pull request; false when it was already recorded. */
  recordReviewClaim(input: { claimId: string; reviewerMeshId: string; repo: string; number: number; head: string }): boolean;
  /** The review was posted: the pull request stays counted until it closes or merges. */
  completeReviewClaim(claimId: string): void;
  /** The claim ended without a review (released, lost, failed): it never counted and is removed. */
  dropReviewClaim(claimId: string): void;
}

/** The job a claim is made for: its pull request and the head it reviews. */
export interface ReviewLoadJob {
  target: { repo: string; number: number; headSha?: string };
}

/** What the claim path calls around one review job. */
export interface ReviewLoadGuard {
  /** Null when this worker may claim the job; otherwise the limit that refused it (hand the claim back, retry). */
  refusal(agent: string, job: ReviewLoadJob): ReviewClaimRefusal | null;
  /** The worker took the job: record the claim so the load counts it. */
  record(input: { agent: string; claimId: string; job: ReviewLoadJob }): void;
  /** The review was posted: the pull request stays held until it closes or merges. */
  complete(input: { claimId: string }): void;
  /** The claim ended without a review: free the slot at once. */
  drop(input: { claimId: string }): void;
}

/** The configured reviewers as the guard needs them: agent name, Mesh ID and whether each is outside the pool. */
export interface ReviewLoadReviewer {
  agent: string;
  meshId: string;
}

/**
 * Builds the guard from the configured pool and the store. A reviewer is in the pool when it is a configured
 * reviewer that is not named as outside it; every other worker (an external reviewer, one run on another host) is
 * never counted and never refused.
 */
export function reviewLoadGuard(input: {
  store: ReviewLoadStore;
  reviewers: readonly ReviewLoadReviewer[];
  limits?: ReviewLimits;
}): ReviewLoadGuard {
  const limits = input.limits ?? {};
  const configured = new Map<string, string>();
  for (const reviewer of input.reviewers) {
    if (isOutsidePool(reviewer, limits.outsidePoolReviewers)) continue;
    configured.set(reviewer.agent.toLowerCase(), reviewer.meshId.toLowerCase());
    configured.set(reviewer.meshId.toLowerCase(), reviewer.meshId.toLowerCase());
  }
  /** The pool Mesh ID for a worker, or null when the worker is outside the pool. */
  const poolMeshId = (agent: string): string | null => configured.get(agent.toLowerCase()) ?? null;
  return {
    refusal(agent, job) {
      const reviewer = poolMeshId(agent);
      if (!reviewer) return null;
      if (limits.maxOpenReviewsPerReviewer === undefined && limits.maxReviewersPerPr === undefined) return null;
      if (!job.target.headSha) return null; // no head to count against; the job is refused as unrunnable elsewhere
      return reviewClaimRefusal({
        reviewer,
        poolReviewer: true,
        openReviews: input.store.openReviewCountForReviewer(reviewer),
        reviewersOnHead: input.store.reviewersOnHead({ repo: job.target.repo, number: job.target.number, head: job.target.headSha }),
        limits,
      });
    },
    record({ agent, claimId, job }) {
      const reviewer = poolMeshId(agent);
      if (!reviewer) return;
      input.store.recordReviewClaim({
        claimId, reviewerMeshId: reviewer, repo: job.target.repo, number: job.target.number,
        head: job.target.headSha ?? "",
      });
    },
    complete({ claimId }) {
      input.store.completeReviewClaim(claimId);
    },
    drop({ claimId }) {
      input.store.dropReviewClaim(claimId);
    },
  };
}
