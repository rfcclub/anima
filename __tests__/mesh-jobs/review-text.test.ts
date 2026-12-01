import { describe, expect, test } from "bun:test";
import { parseReviewText, reviewFinalText } from "../../src/mesh-jobs/review-text";

const review = "Reviewer: jade\nREQUEST_CHANGES\n- src/a.ts:1 quotes a line";

describe("reviewFinalText (#725)", () => {
  test("a review written in the first answer survives a re-ask that only talks about posting it", () => {
    const finalText = reviewFinalText({
      agent: "jade", first: review, retry: "I have not posted it yet.", posted: false,
    });
    expect(finalText).toBe(review);
    expect(parseReviewText(finalText, "jade")).not.toBeNull();
  });

  test("a review written in the re-ask is what the turn reports", () => {
    const second = "Reviewer: jade\nAPPROVE\nNo findings";
    expect(reviewFinalText({ agent: "jade", first: "thinking out loud", retry: second, posted: false })).toBe(second);
  });

  test("once the re-ask called the review tool its answer is reported, whatever the text says", () => {
    expect(reviewFinalText({ agent: "jade", first: review, retry: "posted.", posted: true })).toBe("posted.");
  });

  test("two answers that are not reviews keep the later one rather than the review of another agent", () => {
    const other = "Reviewer: finn\nAPPROVE";
    expect(reviewFinalText({ agent: "jade", first: other, retry: "nothing to add", posted: false })).toBe("nothing to add");
    expect(reviewFinalText({ agent: "jade", first: "", retry: "", posted: false })).toBe("");
  });
});
