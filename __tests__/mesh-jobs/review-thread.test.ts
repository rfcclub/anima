import { describe, expect, test } from "bun:test";
import { REVIEW_NOT_POSTED_PROMPT, reviewRound, reviewThread, type ReviewRound } from "../../src/mesh-jobs/review-thread";
import type { ProviderMessage } from "../../src/providers/interface";

const ok = { status: "ok", event: "APPROVE" };
const review = "Reviewer: jade\nAPPROVE\nNo findings";

function call(action: string, pr: number, result: unknown, extra: Record<string, unknown> = {}) {
  return {
    name: "anima_github", arguments: JSON.stringify({ action, repo: "rfcclub/anima", pr, ...extra }),
    result: JSON.stringify(result), blocked: false,
  };
}

function round(text: string, toolCalls: ReviewRound["toolCalls"] = []): ReviewRound {
  return { text, toolOutputs: toolCalls.map((c) => `[anima_github] ${c.result}`), toolCalls };
}

const conversation: ProviderMessage[] = [{ role: "user", content: "review PR 723" }];

describe("reviewThread (#725)", () => {
  test("a GitHub read before the written review still gets the one re-ask, and a posted review ends the turn", async () => {
    const asked: ProviderMessage[][] = [];
    const read = round("I read the threads.", [call("review_threads", 723, { status: "ok", threads: [] })]);
    const result = await reviewThread({
      agent: "jade", repo: "rfcclub/anima", pr: 723, conversation, first: read,
      rounds: async (messages) => {
        asked.push(messages);
        return round("Posted.", [call("review", 723, ok)]);
      },
    });
    // A read-only GitHub call is not a posted review: the turn must still be asked to post the text it wrote.
    expect(asked).toHaveLength(1);
    expect(asked[0]!.at(-1)).toEqual({ role: "user", content: REVIEW_NOT_POSTED_PROMPT });
    expect(asked[0]!.at(-2)).toEqual({ role: "assistant", content: "I read the threads." });
    expect(result.toolCalls).toHaveLength(2);
  });

  test("a rejected review submission does not count as posted, and the review written first survives the re-ask", async () => {
    const refused = round(review, [call("review", 723, { status: "error", message: "Error: not found at the PR head: src/a.ts" })]);
    const asked: ProviderMessage[][] = [];
    const result = await reviewThread({
      agent: "jade", repo: "rfcclub/anima", pr: 723, conversation, first: refused,
      rounds: async (messages) => { asked.push(messages); return round("I will try again later."); },
    });
    expect(asked).toHaveLength(1);
    // The host never invents review text: the review the agent wrote is what the turn reports.
    expect(result.text).toBe(review);
  });

  test("a re-ask round whose tool execution throws still reports the review written first", async () => {
    const failures: unknown[] = [];
    const result = await reviewThread({
      agent: "jade", repo: "rfcclub/anima", pr: 723, conversation, first: round(review),
      rounds: async () => { throw new Error("executeTool threw"); },
      onRoundError: (error) => failures.push(error),
    });
    // The turn does not end at the throw: the review the agent wrote is still what it reports (#725).
    expect(result.text).toBe(review);
    expect(failures).toHaveLength(1);
  });

  test("a successful review call for this pull request is not asked again", async () => {
    let asked = 0;
    const posted = round("Posted.", [call("review", 723, ok)]);
    const result = await reviewThread({
      agent: "jade", repo: "rfcclub/anima", pr: 723, conversation, first: posted,
      rounds: async () => { asked += 1; return round("extra"); },
    });
    expect(asked).toBe(0);
    expect(result.toolCalls).toHaveLength(1);
  });

  test("a review posted for another pull request does not count and is asked again", async () => {
    let asked = 0;
    const result = await reviewThread({
      agent: "jade", repo: "rfcclub/anima", pr: 723, conversation,
      first: round(review, [call("review", 719, ok)]),
      rounds: async () => { asked += 1; return round("Posted.", [call("review", 723, ok)]); },
    });
    expect(asked).toBe(1);
    expect(result.toolCalls).toHaveLength(2);
  });
});

describe("reviewRound (#725)", () => {
  test("a round that throws does not end the review turn", async () => {
    const failures: unknown[] = [];
    const result = await reviewRound(
      async () => { throw new Error("tool execution failed"); },
      { text: "Reviewer: jade\nCOMMENT\nfindings", toolOutputs: [], toolCalls: [] },
      (error) => failures.push(error),
    );
    expect(result.text).toContain("Reviewer: jade");
    expect(failures).toHaveLength(1);
  });

  test("a round that returns is reported unchanged", async () => {
    const round1 = { text: "written", toolOutputs: [], toolCalls: [] };
    expect(await reviewRound(async () => round1, { text: "", toolOutputs: [], toolCalls: [] })).toBe(round1);
  });
});


test("a failed review call falls back to the last completed response, read after the failure (rfcclub/anima#729 review)", async () => {
  let last = "first";
  const result = await reviewRound(async () => { last = "later round"; throw new Error("tool threw"); }, () => last);
  expect(result).toBe("later round");
});
