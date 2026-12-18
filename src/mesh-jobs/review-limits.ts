/**
 * Review load limits (rfcclub/anima#823): reviews are spread evenly instead of clustering on a few reviewers and on
 * the same pull request. A reviewer in the pool holds at most `maxOpenReviewsPerReviewer` other open pull requests at
 * once and takes no new one until one of those closes; one pull request carries at most `maxReviewersPerPr` pool
 * reviewers (a review on its current head, or a live claim). Reviewers outside the pool — external reviewers and the
 * reviewers run on other hosts — are never counted and never refused.
 *
 * Two things a claim must not trip over: the pull request it is for and the reviewer making it are both excluded from
 * the counts, so re-reviewing a pull request a reviewer already holds is never refused by a cap it is not adding to.
 * Each cap is exempted on its own scope: a re-review adds no open pull request whatever the head, so the open-review
 * cap is exempted by holding the pull request, while the head cap — which counts reviewers on one head — is exempted
 * only by holding the very head being claimed (rfcclub/anima#1028). The counts and the record are decided in one store
 * transaction, so two claims landing together cannot both pass a check neither of them alone would fail.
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
  /** Other open pull requests this reviewer holds a review on: the one being claimed never counts against itself. */
  otherOpenReviews: number;
  /**
   * Whether this reviewer already holds this very pull request: a re-review of it adds no open pull request, so the
   * open-review cap never refuses it.
   */
  holdsTarget?: boolean;
  /**
   * Whether this reviewer already holds a claim on the *claimed head*: only then does the re-review add no reviewer to
   * the head, so only then is it exempt from the reviewers-per-pr cap (rfcclub/anima#1028).
   */
  holdsHeadTarget?: boolean;
  /** Other pool reviewers already on the claimed head: this reviewer never counts against itself. */
  otherReviewersOnHead: number;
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
  // A re-review of a pull request the reviewer already holds adds no open pull request, so it is never refused here.
  if (open !== undefined && facts.holdsTarget !== true && facts.otherOpenReviews >= open) {
    return {
      limit: "open-reviews",
      reason: `${facts.reviewer} already holds ${facts.otherOpenReviews} other open review(s); the pool limit is ${open}`,
    };
  }
  const perPr = limits.maxReviewersPerPr;
  // The head cap is head-scoped, so its exemption must be too: a reviewer that already reviewed an *earlier* head of
  // this pull request is a new reviewer on the claimed head and adds to its cap (rfcclub/anima#1028). Only a claim
  // already held on this very head adds nobody, so only that is exempt.
  if (perPr !== undefined && facts.holdsHeadTarget !== true && facts.otherReviewersOnHead >= perPr) {
    return {
      limit: "reviewers-per-pr",
      reason: `this pull request already has ${facts.otherReviewersOnHead} other pool reviewers; the limit is ${perPr}`,
    };
  }
  return null;
}

/** Whether a reviewer is outside the pool: matched by agent name or Mesh ID, without case. */
export function isOutsidePool(reviewer: { agent: string; meshId?: string }, outside: readonly string[] = []): boolean {
  const names = new Set(outside.map((entry) => entry.trim().toLowerCase()).filter((entry) => entry !== ""));
  return names.has(reviewer.agent.toLowerCase()) || (reviewer.meshId !== undefined && names.has(reviewer.meshId.toLowerCase()));
}

/** The load other claims already hold, as the store counts it for one reservation. */
export interface ReviewClaimCounts {
  /** Open pull requests the reviewer holds besides the one being claimed (distinct pull requests). */
  otherOpenReviews: number;
  /** Pool reviewers already counted on the claimed head besides the reviewer making the claim. */
  otherReviewersOnHead: number;
  /**
   * Whether this reviewer already holds this very pull request (a review or a live claim on it). A re-review adds no
   * open pull request, so the open-review cap never refuses it — not even a reviewer already above the cap, which is
   * how a reviewer mid-cutover keeps re-reviewing what it already holds (rfcclub/anima#823 review).
   */
  holdsTarget?: boolean;
  /**
   * Whether this reviewer already holds a claim on the claimed head itself. The reviewers-per-pr cap counts reviewers
   * on one head, so a reviewer returning to an earlier head is a *new* reviewer there and must not be exempt
   * (rfcclub/anima#1028).
   */
  holdsHeadTarget?: boolean;
}

/**
 * What one attempt to record a claim wrote (rfcclub/anima#823 review). The caller gets a decision it can act on
 * instead of a bare boolean: `reserved` and `existing` are the only outcomes that may run a review, and both mean the
 * row the review runs under is really in the store.
 */
export type ReviewClaimReservation =
  /** The row was written by this call. */
  | { kind: "reserved" }
  /** This exact claim was already recorded: idempotent, and the review may run under the same row. */
  | { kind: "existing" }
  /** A cap refused it; nothing was written. */
  | { kind: "refused" }
  /** The claim ID is already held by a different claim, or the insert wrote nothing: never run a review on this. */
  | { kind: "conflict" }
  /**
   * The store was busy (another writer held the lock) and nothing was written or decided (rfcclub/anima#823 review).
   * This is not a failure of the review: the caller hands the claim back so the job stays on the queue and is offered
   * again on a later poll.
   */
  | { kind: "busy" };

/**
 * The store the guard counts from (rfcclub/anima#823): the work store's review claims. Typed structurally so the
 * guard is testable without a database and so nothing here reaches GitHub: the count is already-known data.
 */
export interface ReviewLoadStore {
  /**
   * Counts and records one claim in a single immediate transaction: `admit` sees the load the other claims hold and
   * returns true to admit the claim, and the row is written only then. The decision and the reservation therefore
   * cannot disagree, two claims on separate connections cannot both pass a check neither alone would fail, and a
   * refused claim leaves nothing behind (rfcclub/anima#823 review).
   */
  reserveReviewClaim(input: {
    claimId: string; reviewerMeshId: string; repo: string; number: number; head: string;
    /** The queue's own lease expiry for this claim, in epoch ms: the evidence its unposted row lives on. */
    leaseExpiresAt?: number;
    admit: (counts: ReviewClaimCounts) => boolean;
  }): ReviewClaimReservation;
  /** Fresh lease evidence from the queue: an unposted claim is expired only once this stops being renewed. */
  renewReviewClaim(input: { claimId: string; leaseExpiresAt: number }): void;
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
  /**
   * Reserves this claim atomically. Null when the worker may run the review and the claim is recorded (or when the
   * worker is outside the pool, which is never counted); otherwise the limit that refused it, and nothing was written.
   */
  reserve(input: {
    agent: string; claimId: string; job: ReviewLoadJob;
    /** The queue's lease expiry for the claim; absent means no liveness evidence, so the age fallback applies. */
    leaseExpiresAt?: number;
  }): ReviewClaimRefusal | null;
  /** A confirmed heartbeat: the claim's live lease, so its unposted row is not expired while the worker runs. */
  renew(input: { claimId: string; leaseExpiresAt: number }): void;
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
    reserve({ agent, claimId, job, leaseExpiresAt }) {
      const reviewer = poolMeshId(agent);
      if (!reviewer) return null;
      if (limits.maxOpenReviewsPerReviewer === undefined && limits.maxReviewersPerPr === undefined) return null;
      if (!job.target.headSha) return null; // no head to count against; the job is refused as unrunnable elsewhere
      // The refusal is decided inside the transaction, where it sees the same counts the reservation would be held
      // against, and handed out of it: the store writes the row only when this returned true.
      let refusal: ReviewClaimRefusal | null = null;
      const result = input.store.reserveReviewClaim({
        claimId, reviewerMeshId: reviewer, repo: job.target.repo, number: job.target.number,
        head: job.target.headSha,
        ...(leaseExpiresAt !== undefined ? { leaseExpiresAt } : {}),
        admit: (counts) => {
          refusal = reviewClaimRefusal({
            reviewer, poolReviewer: true,
            otherOpenReviews: counts.otherOpenReviews, otherReviewersOnHead: counts.otherReviewersOnHead,
            ...(counts.holdsTarget === true ? { holdsTarget: true } : {}),
            ...(counts.holdsHeadTarget === true ? { holdsHeadTarget: true } : {}), limits,
          });
          return refusal === null;
        },
      });
      if (result.kind === "reserved" || result.kind === "existing") return null;
      // A store that was busy decided nothing: the claim goes back on the queue and is offered again, exactly as a
      // refusal is, and the review never runs without a recorded row (rfcclub/anima#823 review).
      if (result.kind === "busy") {
        return { limit: "open-reviews", reason: "the work store was busy; the review claim is handed back and retried" };
      }
      // A refused claim names its cap; anything else means no row was recorded, and the review must not run without
      // one (rfcclub/anima#823 review). Both fail closed, exactly as a refusal does.
      return refusal ?? { limit: "open-reviews", reason: "the review claim could not be recorded; not running without one" };
    },
    renew({ claimId, leaseExpiresAt }) {
      input.store.renewReviewClaim({ claimId, leaseExpiresAt });
    },
    complete({ claimId }) {
      input.store.completeReviewClaim(claimId);
    },
    drop({ claimId }) {
      input.store.dropReviewClaim(claimId);
    },
  };
}
