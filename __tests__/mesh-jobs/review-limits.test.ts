/**
 * rfcclub/anima#823: reviews are spread evenly. A pool reviewer takes at most N open pull requests at once, and one
 * pull request carries at most N pool reviewers. Reviewer load is counted from the work store and the review jobs
 * (never a GitHub call per claim); a reviewer outside the pool is never counted and never refused. Both limits
 * default to off, so the pipeline behaves exactly as before until they are configured.
 *
 * The checks and the reservation happen in one store transaction, and both counts exclude the pull request and the
 * reviewer being claimed: re-reviewing a pull request a reviewer already holds is never refused by a cap it does not
 * add to, and two claims landing together can never both pass a cap only one of them fits.
 */

import { describe, expect, test } from "bun:test";
import {
  reviewClaimRefusal, reviewLoadGuard, type ReviewClaimCounts, type ReviewClaimFacts, type ReviewLoadStore,
} from "../../src/mesh-jobs/review-limits";

const facts = (over: Partial<ReviewClaimFacts> = {}): ReviewClaimFacts => ({
  reviewer: "cleo@anima",
  poolReviewer: true,
  otherOpenReviews: 0,
  otherReviewersOnHead: 0,
  ...over,
});

describe("reviewClaimRefusal", () => {
  test("both limits unset: nothing is refused", () => {
    expect(reviewClaimRefusal(facts({ otherOpenReviews: 9, otherReviewersOnHead: 9 }))).toBeNull();
  });

  test("a pool reviewer holding the cap of other open reviews is refused, naming the open-reviews limit", () => {
    const limits = { maxOpenReviewsPerReviewer: 2, maxReviewersPerPr: 2 };
    expect(reviewClaimRefusal(facts({ otherOpenReviews: 2, limits })))
      .toEqual({ limit: "open-reviews", reason: expect.stringContaining("2 other open") });
    expect(reviewClaimRefusal(facts({ otherOpenReviews: 1, limits }))).toBeNull();
  });

  test("a head that already carries the cap of other pool reviewers refuses another pool reviewer", () => {
    const limits = { maxOpenReviewsPerReviewer: 2, maxReviewersPerPr: 2 };
    expect(reviewClaimRefusal(facts({ otherReviewersOnHead: 2, limits })))
      .toEqual({ limit: "reviewers-per-pr", reason: expect.stringContaining("2 other pool reviewers") });
    expect(reviewClaimRefusal(facts({ otherReviewersOnHead: 1, limits }))).toBeNull();
  });

  /**
   * rfcclub/anima#1028: the reviewers-per-pr cap counts reviewers on one head, so its exemption is head-scoped too. A
   * reviewer that already holds the pull request but not the claimed head is a *new* reviewer there and adds to its
   * cap; only a claim already held on this very head adds nobody and is exempt. The open-reviews cap stays
   * pull-request-scoped, because a re-review adds no open pull request whatever the head.
   */
  test("only a claim held on the claimed head is exempt from the reviewers-per-pr cap", () => {
    const limits = { maxOpenReviewsPerReviewer: 1, maxReviewersPerPr: 1 };
    expect(reviewClaimRefusal(facts({ otherReviewersOnHead: 1, holdsHeadTarget: true, limits }))).toBeNull();
    expect(reviewClaimRefusal(facts({ otherOpenReviews: 1, holdsTarget: true, holdsHeadTarget: true, limits }))).toBeNull();
    // The open cap is exempt on a pull request the reviewer holds, even on a new head...
    expect(reviewClaimRefusal(facts({ otherOpenReviews: 1, holdsTarget: true, limits }))).toBeNull();
    // ...but the head cap is not: that head is already full, and the returning reviewer is a reviewer it gains.
    expect(reviewClaimRefusal(facts({ otherReviewersOnHead: 1, holdsTarget: true, limits })))
      .toMatchObject({ limit: "reviewers-per-pr" });
    // Without holding anything, both caps still refuse.
    expect(reviewClaimRefusal(facts({ otherReviewersOnHead: 1, limits }))).toMatchObject({ limit: "reviewers-per-pr" });
    expect(reviewClaimRefusal(facts({ otherOpenReviews: 1, limits }))).toMatchObject({ limit: "open-reviews" });
  });

  test("a reviewer outside the pool is never counted and never refused", () => {
    expect(reviewClaimRefusal({
      ...facts({ poolReviewer: false, otherOpenReviews: 5, otherReviewersOnHead: 5 }),
      limits: { maxOpenReviewsPerReviewer: 2, maxReviewersPerPr: 2 },
    })).toBeNull();
  });

  test("the open-reviews limit only applies when it is the one configured", () => {
    expect(reviewClaimRefusal(facts({ otherOpenReviews: 3, limits: { maxReviewersPerPr: 2 } }))).toBeNull();
    expect(reviewClaimRefusal(facts({ otherReviewersOnHead: 3, limits: { maxOpenReviewsPerReviewer: 2 } }))).toBeNull();
  });
});

/**
 * An in-memory stand-in for the work store's review claims, so the guard is testable without a database and the
 * self-exclusion of the claimed pull request and reviewer is exercised exactly as the real store does it.
 */
function fakeStore() {
  const rows = new Map<string, { reviewer: string; repo: string; number: number; head: string; state: "claimed" | "done"; leaseExpiresAt?: number }>();
  const store: ReviewLoadStore & {
    rows: typeof rows;
    finishReviewClaims(input: { repo: string; number: number }): void;
  } = {
    rows,
    reserveReviewClaim(input) {
      const reviewer = input.reviewerMeshId.toLowerCase();
      const repo = input.repo.toLowerCase();
      const head = input.head.toLowerCase();
      const existing = rows.get(input.claimId);
      if (existing) {
        // The same claim twice is idempotent; a claim ID held by another claim is a conflict, never a reservation.
        return existing.reviewer === reviewer && existing.repo === repo && existing.number === input.number
          ? { kind: "existing" as const }
          : { kind: "conflict" as const };
      }
      const others = new Set<string>();
      const headReviewers = new Set<string>();
      for (const row of rows.values()) {
        if (row.repo !== repo || row.number !== input.number) {
          if (row.reviewer === reviewer) others.add(`${row.repo}#${row.number}`);
          continue;
        }
        if (row.head === head && row.reviewer !== reviewer) headReviewers.add(row.reviewer);
      }
      const held = [...rows.values()].some((row) => row.reviewer === reviewer && row.repo === repo && row.number === input.number);
      // The head cap is head-scoped, so its exemption asks for a claim on this very head (rfcclub/anima#1028).
      const heldHead = [...rows.values()].some((row) =>
        row.reviewer === reviewer && row.repo === repo && row.number === input.number && row.head === head);
      const counts: ReviewClaimCounts = {
        otherOpenReviews: others.size, otherReviewersOnHead: headReviewers.size, holdsTarget: held, holdsHeadTarget: heldHead,
      };
      if (!input.admit(counts)) return { kind: "refused" as const };
      rows.set(input.claimId, { reviewer, repo, number: input.number, head, state: "claimed" });
      return { kind: "reserved" as const };
    },
    renewReviewClaim(input: { claimId: string; leaseExpiresAt: number }): void {
      const row = rows.get(input.claimId);
      if (row) row.leaseExpiresAt = input.leaseExpiresAt;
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
  return store;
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
    expect(guard.reserve({ agent: "cleo", claimId: "c1", job: jobAt("rfcclub/anima", 1) })).toBeNull();
    expect(guard.reserve({ agent: "cleo", claimId: "c2", job: jobAt("rfcclub/anima", 2) })).toBeNull();
    // The review was posted: the pull request stays held until it closes.
    guard.complete({ claimId: "c1" });
    guard.complete({ claimId: "c2" });
    expect(guard.reserve({ agent: "cleo", claimId: "c3", job: jobAt("rfcclub/anima", 3) })).toMatchObject({ limit: "open-reviews" });
    // The refused claim left nothing behind.
    expect(store.rows.has("c3")).toBe(false);
    // One pull request closes: cleo is eligible again.
    store.finishReviewClaims({ repo: "rfcclub/anima", number: 1 });
    expect(guard.reserve({ agent: "cleo", claimId: "c3", job: jobAt("rfcclub/anima", 3) })).toBeNull();
  });

  test("re-reviewing a pull request a reviewer already holds is never refused by its own open review", () => {
    const store = fakeStore();
    const guard = reviewLoadGuard({ store, reviewers: POOL, limits: { maxOpenReviewsPerReviewer: 1 } });
    expect(guard.reserve({ agent: "cleo", claimId: "c1", job: jobAt("rfcclub/anima", 9) })).toBeNull();
    // The head moved: cleo holds the pull request already, so a re-review adds nothing to the cap.
    const movedHead = { target: { repo: "rfcclub/anima", number: 9, headSha: "b".repeat(40) } };
    expect(guard.reserve({ agent: "cleo", claimId: "c2", job: movedHead })).toBeNull();
  });

  test("a head with the pool reviewers full refuses another pool reviewer, but never an outside one", () => {
    const store = fakeStore();
    const guard = reviewLoadGuard({ store, reviewers: POOL, limits: { maxReviewersPerPr: 2 } });
    expect(guard.reserve({ agent: "cleo", claimId: "c1", job: jobAt("rfcclub/anima", 9) })).toBeNull();
    expect(guard.reserve({ agent: "jade", claimId: "c2", job: jobAt("rfcclub/anima", 9) })).toBeNull();
    // Re-claiming the same head as one of the reviewers already on it is not a third reviewer.
    expect(guard.reserve({ agent: "cleo", claimId: "c3", job: jobAt("rfcclub/anima", 9) })).toBeNull();
    expect(guard.reserve({ agent: "nash", claimId: "c4", job: jobAt("rfcclub/anima", 9) })).toMatchObject({ limit: "reviewers-per-pr" });
    // A worker that is not a configured pool reviewer is never refused.
    expect(guard.reserve({ agent: "outside-bot", claimId: "c5", job: jobAt("rfcclub/anima", 9) })).toBeNull();
  });

  test("a reviewer named as outside the pool is never counted and never refused", () => {
    const store = fakeStore();
    const guard = reviewLoadGuard({
      store, reviewers: POOL,
      limits: { maxOpenReviewsPerReviewer: 1, outsidePoolReviewers: ["cleo"] },
    });
    expect(guard.reserve({ agent: "cleo", claimId: "c1", job: jobAt("rfcclub/anima", 1) })).toBeNull();
    guard.complete({ claimId: "c1" });
    expect(store.rows.size).toBe(0); // an outside reviewer records nothing
    expect(guard.reserve({ agent: "cleo", claimId: "c2", job: jobAt("rfcclub/anima", 2) })).toBeNull();
  });

  test("a store that could not record the claim never runs the review, even with capacity free", () => {
    const store = fakeStore();
    // The insert silently wrote nothing: the guard must fail closed rather than let a review run unreserved.
    const broken: ReviewLoadStore = {
      ...store,
      reserveReviewClaim: (input) => {
        input.admit({ otherOpenReviews: 0, otherReviewersOnHead: 0 });
        return { kind: "conflict" };
      },
    };
    const guard = reviewLoadGuard({ store: broken, reviewers: POOL, limits: { maxOpenReviewsPerReviewer: 2 } });
    expect(guard.reserve({ agent: "cleo", claimId: "c1", job: jobAt("rfcclub/anima", 1) })).not.toBeNull();
    // And its claim ID being already held elsewhere is equally a refusal, never an admitted claim.
    const conflicting: ReviewLoadStore = { ...store, reserveReviewClaim: () => ({ kind: "conflict" }) };
    expect(reviewLoadGuard({ store: conflicting, reviewers: POOL, limits: { maxReviewersPerPr: 2 } })
      .reserve({ agent: "cleo", claimId: "c2", job: jobAt("rfcclub/anima", 2) })).not.toBeNull();
    expect(store.rows.size).toBe(0); // nothing was reserved, so nothing is left behind
  });

  test("a reviewer already above the cap may still re-review a pull request it holds, and takes nothing new", () => {
    const store = fakeStore();
    // The cutover state: five open pull requests already held, no rows in the new table yet, and the cap now two.
    for (const number of [1, 2, 3, 4, 5]) {
      store.rows.set(`held-${number}`, { reviewer: "cleo@anima", repo: "rfcclub/anima", number, head: HEAD, state: "done" });
    }
    const guard = reviewLoadGuard({ store, reviewers: POOL, limits: { maxOpenReviewsPerReviewer: 2 } });
    // A sixth pull request is refused...
    expect(guard.reserve({ agent: "cleo", claimId: "sixth", job: jobAt("rfcclub/anima", 6) })).toMatchObject({ limit: "open-reviews" });
    // ...while the new head of one cleo already holds is admitted, and stays one open pull request.
    const movedHead = { target: { repo: "rfcclub/anima", number: 3, headSha: "b".repeat(40) } };
    expect(guard.reserve({ agent: "cleo", claimId: "head-b-3", job: movedHead })).toBeNull();
    expect(store.rows.has("sixth")).toBe(false);
  });

  /**
   * rfcclub/anima#823 review: the two-head, cap-one fixture. A reviewer whose only open pull request is the one being
   * assigned a new head is not refused: re-reviewing it adds no open pull request, so the cap is not the thing that
   * would be exceeded. The same reviewer taking a second, different pull request is still refused.
   */
  test("with a cap of one, a reviewer takes the new head of the one pull request it holds", () => {
    const store = fakeStore();
    const guard = reviewLoadGuard({ store, reviewers: POOL, limits: { maxOpenReviewsPerReviewer: 1 } });
    const headA = { target: { repo: "rfcclub/anima", number: 9, headSha: HEAD } };
    const headB = { target: { repo: "rfcclub/anima", number: 9, headSha: "b".repeat(40) } };
    expect(guard.reserve({ agent: "cleo", claimId: "c1", job: headA })).toBeNull();
    guard.complete({ claimId: "c1" });
    // The head moved: the same pull request, so the cap of one does not refuse it.
    expect(guard.reserve({ agent: "cleo", claimId: "c2", job: headB })).toBeNull();
    // A different pull request would be a second open review, and the cap of one refuses it.
    expect(guard.reserve({ agent: "cleo", claimId: "c3", job: jobAt("rfcclub/anima", 10) }))
      .toMatchObject({ limit: "open-reviews" });
  });

  /**
   * rfcclub/anima#823 review: with the head cap at one, a reviewer that posted the first review on a pull request is
   * asked again when the head moves. The moved head carries no reviewer yet, so admitting the returning reviewer fills
   * it to one rather than exceeding it — its own earlier review was on an earlier head.
   */
  test("with a head cap of one, the reviewer that already posted on the pull request re-reviews its new head", () => {
    const store = fakeStore();
    const guard = reviewLoadGuard({ store, reviewers: POOL, limits: { maxReviewersPerPr: 1 } });
    expect(guard.reserve({ agent: "cleo", claimId: "c1", job: jobAt("rfcclub/anima", 900) })).toBeNull();
    guard.complete({ claimId: "c1" });
    // The head moved and carries no reviewer: cleo becomes its one reviewer, which is what the cap allows.
    const movedHead = { target: { repo: "rfcclub/anima", number: 900, headSha: "b".repeat(40) } };
    expect(guard.reserve({ agent: "cleo", claimId: "c2", job: movedHead })).toBeNull();
    // A reviewer that does not hold it is still refused: cleo is already the one review on that head.
    expect(guard.reserve({ agent: "jade", claimId: "c3", job: movedHead }))
      .toMatchObject({ limit: "reviewers-per-pr" });
  });

  /**
   * rfcclub/anima#1028: the exemption above is head-scoped, because the cap it bypasses is. A reviewer returning from an
   * earlier head of the same pull request is a *new* reviewer on a head that already carries the cap, so admitting it
   * pushes that head over the cap.
   */
  test("a returning reviewer is refused by a head that already carries the cap", () => {
    const store = fakeStore();
    const guard = reviewLoadGuard({ store, reviewers: POOL, limits: { maxReviewersPerPr: 2 } });
    const headA = { target: { repo: "rfcclub/anima", number: 9, headSha: HEAD } };
    const headB = { target: { repo: "rfcclub/anima", number: 9, headSha: "b".repeat(40) } };
    expect(guard.reserve({ agent: "cleo", claimId: "c1", job: headA })).toBeNull();
    guard.complete({ claimId: "c1" });
    // Head B is filled to the cap by two other pool reviewers.
    expect(guard.reserve({ agent: "jade", claimId: "c2", job: headB })).toBeNull();
    expect(guard.reserve({ agent: "nash", claimId: "c3", job: headB })).toBeNull();
    // Cleo holds the pull request from head A, but not head B: admitting it would be the third reviewer on head B.
    expect(guard.reserve({ agent: "cleo", claimId: "c4", job: headB })).toMatchObject({ limit: "reviewers-per-pr" });
    // A second look at the head it does hold adds nobody, so it is admitted.
    expect(guard.reserve({ agent: "jade", claimId: "c5", job: headB })).toBeNull();
  });

  test("a released claim frees the slot at once, without waiting for the pull request to close", () => {
    const store = fakeStore();
    const guard = reviewLoadGuard({ store, reviewers: POOL, limits: { maxOpenReviewsPerReviewer: 1 } });
    expect(guard.reserve({ agent: "cleo", claimId: "c1", job: jobAt("rfcclub/anima", 1) })).toBeNull();
    expect(guard.reserve({ agent: "cleo", claimId: "c2", job: jobAt("rfcclub/anima", 2) })).toMatchObject({ limit: "open-reviews" });
    guard.drop({ claimId: "c1" });
    expect(guard.reserve({ agent: "cleo", claimId: "c2", job: jobAt("rfcclub/anima", 2) })).toBeNull();
  });
});
