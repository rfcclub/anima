import { describe, expect, test } from "bun:test";
import { dispatchApprovedIssues, dispatchIntentReviews, dispatchPrReviews, pipelineDispatchers } from "../../src/mesh-jobs/pipeline";
import { issueDispatchOptions, skipClaimApprovalGate } from "../../src/mesh-jobs/start";

// Order mode takes over starting work from approved issues, and reviewOrderMode takes over dispatching PR reviews (#935).
describe("pipelineDispatchers", () => {
  test("with issue dispatch and PR review dispatch on, a tick runs all three dispatches", () => {
    expect(pipelineDispatchers(true)).toEqual([dispatchApprovedIssues, dispatchIntentReviews, dispatchPrReviews]);
    expect(pipelineDispatchers(true, true)).toEqual([dispatchApprovedIssues, dispatchIntentReviews, dispatchPrReviews]);
  });

  test("with issue dispatch off (order mode), a tick still dispatches intent and pull request reviews", () => {
    const parts = pipelineDispatchers(false);
    expect(parts).toEqual([dispatchIntentReviews, dispatchPrReviews]);
    expect(parts).not.toContain(dispatchApprovedIssues);
  });

  test("with PR review dispatch off (reviewOrderMode active), a tick skips legacy dispatchPrReviews while keeping intent reviews", () => {
    const parts = pipelineDispatchers(false, false);
    expect(parts).toEqual([dispatchIntentReviews]);
    expect(parts).not.toContain(dispatchApprovedIssues);
    expect(parts).not.toContain(dispatchPrReviews);
  });

  test("issueDispatchOptions wires both orderMode and reviewOrderMode independently", () => {
    const base = { reviseStallMs: 120_000 } as never;
    expect(issueDispatchOptions(base)).toEqual({ issueDispatch: true, prReviewDispatch: true, reviseStallMs: 120_000 });
    expect(issueDispatchOptions({ ...base, orderMode: "active" } as never)).toEqual({ issueDispatch: false, prReviewDispatch: true, reviseStallMs: 120_000 });
    expect(issueDispatchOptions({ ...base, orderMode: "active", reviewOrderMode: "active" } as never)).toEqual({ issueDispatch: false, prReviewDispatch: false, reviseStallMs: 120_000 });
    expect(issueDispatchOptions({ ...base, reviewOrderMode: "active" } as never)).toEqual({ issueDispatch: true, prReviewDispatch: false, reviseStallMs: 120_000 });
    expect(issueDispatchOptions({ ...base, reviewOrderMode: "shadow" } as never)).toEqual({ issueDispatch: true, prReviewDispatch: true, reviseStallMs: 120_000 });
  });

  test("skipClaimApprovalGate follows the dispatcher's own review gate (#780 review)", () => {
    // Assignee mode applies no review gate in `dispatchApprovedIssues`, so the claim must not apply one either; label
    // mode keeps the gate, and no pipeline config keeps it too.
    expect(skipClaimApprovalGate(null)).toBe(false);
    expect(skipClaimApprovalGate({ dispatchMode: "label" })).toBe(false);
    expect(skipClaimApprovalGate({})).toBe(false);
    expect(skipClaimApprovalGate({ dispatchMode: "assignee" })).toBe(true);
  });
});
