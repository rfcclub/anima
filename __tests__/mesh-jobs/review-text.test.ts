import { describe, expect, test } from "bun:test";
import { parseReviewText, postedReview, reviewConclusion, reviewFinalText, reviewStdoutText, type ToolCallRecord } from "../../src/mesh-jobs/review-text";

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

  test("a review is kept exactly as the agent wrote it, not trimmed for submission", () => {
    // The host posts only the text the agent wrote: leading and trailing whitespace is part of that text (#725).
    const padded = "\n\nReviewer: jade\nAPPROVE\n\n  indented finding\n\n";
    expect(reviewFinalText({ agent: "jade", first: padded, retry: "posted?", posted: false })).toBe(padded);
    expect(reviewFinalText({ agent: "jade", first: "x", retry: padded, posted: false })).toBe(padded);
  });

  test("two answers that are not reviews keep the later one rather than the review of another agent", () => {
    const other = "Reviewer: finn\nAPPROVE";
    expect(reviewFinalText({ agent: "jade", first: other, retry: "nothing to add", posted: false })).toBe("nothing to add");
    expect(reviewFinalText({ agent: "jade", first: "", retry: "", posted: false })).toBe("");
  });
});

describe("postedReview (#725)", () => {
  const call = (args: Record<string, unknown>, result: unknown, extra: Partial<ToolCallRecord> = {}): ToolCallRecord => ({
    name: "anima_github", arguments: JSON.stringify(args), result: JSON.stringify(result), blocked: false, ...extra,
  });
  const ok = { status: "ok", event: "COMMENT" };
  const target = { repo: "rfcclub/anima", pr: 723 };

  test("a review POST for this pull request that GitHub accepted counts as posted", () => {
    expect(postedReview([call({ action: "review", repo: "rfcclub/anima", pr: 723 }, ok)], target)).toBe(true);
  });

  test("a GitHub read before the review does not count: the review must still be asked for", () => {
    const read = call({ action: "review_threads", repo: "rfcclub/anima", pr: 723 }, { status: "ok", threads: [] });
    expect(postedReview([read], target)).toBe(false);
    expect(postedReview([read, call({ action: "review", repo: "rfcclub/anima", pr: 723 }, ok)], target)).toBe(true);
  });

  test("a refused review submission is not a posted review, so the re-ask is not suppressed", () => {
    const refused = call({ action: "review", repo: "rfcclub/anima", pr: 723 }, { status: "error", message: "Error: not found at the PR head: src/a.ts" });
    expect(postedReview([refused], target)).toBe(false);
    expect(postedReview([{ ...refused, blocked: true }], target)).toBe(false);
  });

  test("a review on another pull request or another repository is not this job's review", () => {
    expect(postedReview([call({ action: "review", repo: "rfcclub/anima", pr: 719 }, ok)], target)).toBe(false);
    expect(postedReview([call({ action: "review", repo: "rfcclub/other", pr: 723 }, ok)], target)).toBe(false);
    expect(postedReview([call({ action: "review", pr: 723 }, ok)], { repo: "rfcclub/other", pr: 723 })).toBe(false);
    expect(postedReview([call({ action: "review", repo: "rfcclub/anima", pr: 723 }, ok)], { repo: "rfcclub/anima" })).toBe(true);
  });

  test("a call whose arguments or result are not JSON is never mistaken for a posted review", () => {
    expect(postedReview([{ name: "anima_github", arguments: "not json", result: JSON.stringify(ok), blocked: false }], target)).toBe(false);
    expect(postedReview([{ name: "anima_github", arguments: JSON.stringify({ action: "review", pr: 723 }), result: "ok", blocked: false }], { repo: "rfcclub/anima", pr: 723 })).toBe(false);
  });
});

describe("parseReviewText (#725)", () => {
  test("the verdict is the line right after the signature, prose is never a verdict", () => {
    expect(parseReviewText("Reviewer: jade\nAPPROVE\nNo findings", "jade")?.event).toBe("APPROVE");
    expect(parseReviewText("\nReviewer: jade\n\nREQUEST_CHANGES\n- src/a.ts:1", "jade")?.event).toBe("REQUEST_CHANGES");
    expect(parseReviewText("Reviewer: jade\nI cannot APPROVE while the check is pending.", "jade")).toBeNull();
    expect(parseReviewText("Reviewer: jade\nAPPROVE\nREQUEST_CHANGES", "jade")).toBeNull();
  });

  test("a verdict anywhere but the verdict position is not the review's verdict", () => {
    // The prescribed shape is `Reviewer: <agent>`, then the verdict, then the findings. A standalone verdict quoted
    // in the findings is a different event from the one the review states, so the text is ambiguous and refused.
    expect(parseReviewText("Reviewer: jade\nFindings:\n- a\n- b\n- c\n- d\nREQUEST_CHANGES\n- src/a.ts:1", "jade")).toBeNull();
    expect(parseReviewText("Reviewer: jade\nNo findings\nAPPROVE", "jade")).toBeNull();
    // A correct verdict position does not launder a second, different verdict line further down.
    expect(parseReviewText("Reviewer: jade\nAPPROVE\n- findings say REQUEST_CHANGES\nREQUEST_CHANGES", "jade")).toBeNull();
    // Repeating the same verdict line is the same event, so it is not ambiguous.
    expect(parseReviewText("Reviewer: jade\nCOMMENT\n- a\nCOMMENT", "jade")?.event).toBe("COMMENT");
  });

  test("the verdict line may carry a Verdict: prefix or emphasis, as agents write it", () => {
    expect(parseReviewText("Reviewer: jade\nVerdict: REQUEST_CHANGES\n- src/a.ts:1", "jade")?.event).toBe("REQUEST_CHANGES");
    expect(parseReviewText("Reviewer: jade\n**Verdict: APPROVE**\nNo findings", "jade")?.event).toBe("APPROVE");
    expect(parseReviewText("Reviewer: jade\nVerdict: COMMENT (incomplete review)\nMissing files", "jade")).toBeNull();
    expect(parseReviewText("Reviewer: jade\nVerdict: APPROVE\nREQUEST_CHANGES", "jade")).toBeNull();
  });

  test("text without findings after the verdict is still a review", () => {
    expect(parseReviewText("Reviewer: jade\nAPPROVE", "jade")?.event).toBe("APPROVE");
    expect(parseReviewText("Reviewer: jade\nAPPROVE\n\n", "jade")?.event).toBe("APPROVE");
  });

  test("the signature must name exactly the claiming agent", () => {
    expect(parseReviewText("Reviewer: jade-x\nAPPROVE", "jade")).toBeNull();
    expect(parseReviewText("Reviewer: finn\nAPPROVE", "jade")).toBeNull();
    expect(parseReviewText("APPROVE\nReviewer: jade", "jade")).toBeNull();
  });

  test("only the child's frame newline is removed from stdout, never the agent's own whitespace", () => {
    // The CLI writes the turn's answer followed by one newline. Trimming stdout would edit the review (#725).
    const padded = "\n\nReviewer: jade\nAPPROVE\n\n  indented finding\n\n";
    expect(reviewStdoutText(`${padded}\n`)).toBe(padded);
    expect(parseReviewText(reviewStdoutText(`${padded}\n`), "jade")?.body).toBe(padded);
    expect(reviewStdoutText("Reviewer: jade\nAPPROVE")).toBe("Reviewer: jade\nAPPROVE");
  });

  test("the body is returned unchanged, so the host posts exactly what the agent wrote", () => {
    const text = "\n\nReviewer: jade\nCOMMENT\n\n  indented finding\n\n";
    expect(parseReviewText(text, "jade")?.body).toBe(text);
  });
});

describe("reviewConclusion (#664)", () => {
  test("states the finding without the signature or the verdict line", () => {
    expect(reviewConclusion("Reviewer: jade\nREQUEST_CHANGES\n- src/a.ts:1 quotes a line", "jade")).toBe("- src/a.ts:1 quotes a line");
  });

  test("a review that is only a signature and a verdict concludes with nothing", () => {
    expect(reviewConclusion("Reviewer: jade\nAPPROVE", "jade")).toBe("");
  });

  test("never claims a text that is not this agent's review", () => {
    expect(reviewConclusion("Reviewer: finn\nAPPROVE\nI read it", "jade")).toBe("");
  });
});
