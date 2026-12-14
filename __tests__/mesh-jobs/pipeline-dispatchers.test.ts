import { describe, expect, test } from "bun:test";
import { dispatchApprovedIssues, dispatchIntentReviews, dispatchPrReviews, pipelineDispatchers } from "../../src/mesh-jobs/pipeline";

// Order mode takes over starting work from approved issues. It must not also switch off the review jobs the same
// pipeline dispatches: with it on, pull requests waited for a reviewer that was never asked.
describe("pipelineDispatchers", () => {
  test("with issue dispatch on, a tick runs the issue dispatch and both review dispatches", () => {
    expect(pipelineDispatchers(true)).toEqual([dispatchApprovedIssues, dispatchIntentReviews, dispatchPrReviews]);
  });

  test("with issue dispatch off (order mode), a tick still dispatches intent and pull request reviews", () => {
    const parts = pipelineDispatchers(false);
    expect(parts).toEqual([dispatchIntentReviews, dispatchPrReviews]);
    expect(parts).not.toContain(dispatchApprovedIssues);
  });
});
