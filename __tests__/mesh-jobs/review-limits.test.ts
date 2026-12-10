/**
 * rfcclub/anima#823: reviews are spread evenly. A pool reviewer takes at most N open pull requests at once, and one
 * pull request carries at most N pool reviewers. Reviewer load is counted from the work store and the review jobs
 * (never a GitHub call per claim); a reviewer outside the pool is never counted and never refused. Both limits
 * default to off, so the pipeline behaves exactly as before until they are configured.
 */

import { describe, expect, test } from "bun:test";
import { reviewClaimRefusal, reviewLoadGuard, type ReviewClaimFacts, type ReviewLoadStore } from "../../src/mesh-jobs/review-limits";

const facts = (over: Partial<ReviewClaimFacts> = {}): ReviewClaimFacts => ({
  reviewer: "cleo@anima",
  poolReviewer: true,
  openReviews: 0,
  reviewersOnHead: 0,
  ...over,
});

describe("reviewClaimRefusal", () => {
  test("both limits unset: nothing is refused", () => {
    expect(reviewClaimRefusal(facts({ openReviews: 9, reviewersOnHead: 9 }))).toBeNull();
  });

  test("a pool reviewer holding the cap of open reviews is refused, naming the open-reviews limit", () => {
    const refusal = reviewClaimRefusal({
      ...facts({ openReviews: 2 }), limits: { maxOpenReviewsPerReviewer: 2, maxReviewersPerPr: 2 },
    });
    expect(refusal).toEqual({ limit: "open-reviews", reason: expect.stringContaining("2 open") });
    expect(reviewClaimRefusal({
      ...facts({ openReviews: 1 }), limits: { maxOpenReviewsPerReviewer: 2, maxReviewersPerPr: 2 },
    })).toBeNull();
  });

  test("a head that already carries the cap of pool reviewers refuses another pool reviewer", () => {
    const refusal = reviewClaimRefusal({
      ...facts({ reviewersOnHead: 2 }), limits: { maxOpenReviewsPerReviewer: 2, maxReviewersPerPr: 2 },
    });
    expect(refusal).toEqual({ limit: "reviewers-per-pr", reason: expect.stringContaining("2 pool reviewers") });
    expect(reviewClaimRefusal({
      ...facts({ reviewersOnHead: 1 }), limits: { maxOpenReviewsPerReviewer: 2, maxReviewersPerPr: 2 },
    })).toBeNull();
  });

  test("a reviewer outside the pool is never counted and never refused", () => {
    expect(reviewClaimRefusal({
      ...facts({ poolReviewer: false, openReviews: 5, reviewersOnHead: 5 }),
      limits: { maxOpenReviewsPerReviewer: 2, maxReviewersPerPr: 2 },
    })).toBeNull();
  });

  test("the open-reviews limit only applies when it is the one configured", () => {
    expect(reviewClaimRefusal({
      ...facts({ openReviews: 3 }), limits: { maxReviewersPerPr: 2 },
    })).toBeNull();
    expect(reviewClaimRefusal({
      ...facts({ reviewersOnHead: 3 }), limits: { maxOpenReviewsPerReviewer: 2 },
    })).toBeNull();
  });
});

/** An in-memory stand-in for the work store's review claims, so the guard is testable without a database. */
function fakeStore() {
  const rows = new Map<string, { reviewer: string; repo: string; number: number; head: string; state: "claimed" | "done" }>();
  return {
    rows,
    openReviewCountForReviewer(reviewerMeshId: string): number {
      const seen = new Set<string>();
      for (const row of rows.values()) {
        if (row.reviewer !== reviewerMeshId.toLowerCase()) continue;
        seen.add(`${row.repo}#${row.number}`);
      }
      return seen.size;
    },
    reviewersOnHead(input: { repo: string; number: number; head: string }): number {
      const seen = new Set<string>();
      for (const row of rows.values()) {
        if (row.repo === input.repo.toLowerCase() && row.number === input.number && row.head === input.head.toLowerCase()) {
          seen.add(row.reviewer);
        }
      }
      return seen.size;
    },
    recordReviewClaim(input: { claimId: string; reviewerMeshId: string; repo: string; number: number; head: string }): boolean {
      if (rows.has(input.claimId)) return false;
      rows.set(input.claimId, {
        reviewer: input.reviewerMeshId.toLowerCase(), repo: input.repo.toLowerCase(),
        number: input.number, head: input.head.toLowerCase(), state: "claimed",
      });
      return true;
    },
    completeReviewClaim(claimId: string): void {
      const row = rows.get(claimId);
      if (row) row.state = "done";
    },
    dropReviewClaim(claimId: string): void {
      rows.delete(claimId);
    },
    finishReviewClaims(input: { repo: string; number: number }): void {
      for (const [key, row] of rows) {
        if (row.repo === input.repo.toLowerCase() && row.number === input.number) rows.delete(key);
      }
    },
  };
}

const POOL = [
  { agent: "cleo", meshId: "cleo@anima" },
  { agent: "jade", meshId: "jade@anima" },
  { agent: "nash", meshId: "nash@anima" },
];

const HEAD = "a".repeat(40);
const jobAt = (repo: string, number: number) => ({ target: { repo, number, headSha: HEAD } });

describe("reviewLoadGuard", () => {
  test("a reviewer holding the cap is refused a third open review, and accepted once one closes", () => {
    const store = fakeStore();
    const guard = reviewLoadGuard({ store, reviewers: POOL, limits: { maxOpenReviewsPerReviewer: 2 } });
    guard.record({ agent: "cleo", claimId: "c1", job: jobAt("rfcclub/anima", 1) });
    guard.record({ agent: "cleo", claimId: "c2", job: jobAt("rfcclub/anima", 2) });
    // The review was posted: the pull request stays held until it closes.
    guard.complete({ claimId: "c1" });
    guard.complete({ claimId: "c2" });
    expect(guard.refusal("cleo", jobAt("rfcclub/anima", 3))).toMatchObject({ limit: "open-reviews" });
    // One pull request closes: cleo is eligible again.
    store.finishReviewClaims({ repo: "rfcclub/anima", number: 1 });
    expect(guard.refusal("cleo", jobAt("rfcclub/anima", 3))).toBeNull();
  });

  test("a head with the pool reviewers full refuses another pool reviewer, but never an outside one", () => {
    const store = fakeStore();
    const guard = reviewLoadGuard({ store, reviewers: POOL, limits: { maxReviewersPerPr: 2 } });
    guard.record({ agent: "cleo", claimId: "c1", job: jobAt("rfcclub/anima", 9) });
    guard.record({ agent: "jade", claimId: "c2", job: jobAt("rfcclub/anima", 9) });
    expect(guard.refusal("nash", jobAt("rfcclub/anima", 9))).toMatchObject({ limit: "reviewers-per-pr" });
    // A worker that is not a configured pool reviewer is never refused.
    expect(guard.refusal("outside-bot", jobAt("rfcclub/anima", 9))).toBeNull();
  });

  test("a reviewer named as outside the pool is never counted and never refused", () => {
    const store = fakeStore();
    const guard = reviewLoadGuard({
      store, reviewers: POOL,
      limits: { maxOpenReviewsPerReviewer: 1, outsidePoolReviewers: ["cleo"] },
    });
    guard.record({ agent: "cleo", claimId: "c1", job: jobAt("rfcclub/anima", 1) });
    guard.complete({ claimId: "c1" });
    expect(store.rows.size).toBe(0); // an outside reviewer records nothing
    expect(guard.refusal("cleo", jobAt("rfcclub/anima", 2))).toBeNull();
  });

  test("a released claim frees the slot at once, without waiting for the pull request to close", () => {
    const store = fakeStore();
    const guard = reviewLoadGuard({ store, reviewers: POOL, limits: { maxOpenReviewsPerReviewer: 1 } });
    guard.record({ agent: "cleo", claimId: "c1", job: jobAt("rfcclub/anima", 1) });
    expect(guard.refusal("cleo", jobAt("rfcclub/anima", 2))).toMatchObject({ limit: "open-reviews" });
    guard.drop({ claimId: "c1" });
    expect(guard.refusal("cleo", jobAt("rfcclub/anima", 2))).toBeNull();
  });
});
