/**
 * The one re-ask a review turn gets when it ended without a posted review (#725), kept out of the CLI entry point
 * so it can be exercised without a provider or a server process.
 *
 * A reviewer sometimes writes its whole review as the turn's final text and never calls the review tool: the review
 * then exists but is not on GitHub. The turn asks its own conversation once more to post it, and the review text it
 * already wrote survives that re-ask.
 *
 * What counts as posted is decided by the tool calls themselves, never by whether a GitHub tool ran: reading the
 * threads, a review on another pull request or a refused submission are all not this job's review (`postedReview`).
 */
import type { ProviderMessage, ProviderResponse } from "../providers/interface";
import { postedReview, reviewFinalText, type ToolCallRecord } from "./review-text";

/** What a review turn is told when it ended without calling the review tool. Asked exactly once. */
export const REVIEW_NOT_POSTED_PROMPT =
  "Your review was not posted: you ended your turn without calling anima_github action=review. Call that tool now, "
  + "exactly once, with the review you just wrote as the body, the same repo, pr and event, and the body's first line "
  + "`Reviewer: <your agent name>`. Do not rewrite the findings, do not edit files and do not call any other tool.";

/** The tool calls and outputs of one round of a review turn. */
export interface ReviewRound {
  /** The round's final text answer. */
  text: string;
  toolOutputs: string[];
  toolCalls: ToolCallRecord[];
}

export interface ReviewThreadInput {
  /** The claiming agent: only a review it wrote for itself is posted. */
  agent: string;
  repo: string;
  /** The pull request under review, when the host knows it. */
  pr?: number;
  /** The conversation the first round ran in; the re-ask continues it. */
  conversation: ProviderMessage[];
  /** The turn's first answer. */
  first: ReviewRound;
  /** Runs one more round of the same conversation (tools included). */
  rounds(messages: ProviderMessage[]): Promise<ReviewRound>;
  /** Told when the re-ask round itself failed, so the caller can log it (#725). */
  onRoundError?(error: unknown): void;
}

/**
 * The final text the turn reports, and every tool call it made. A review the re-ask posted is reported as posted;
 * a review the agent wrote as text is kept even when the re-ask only talks about posting it.
 */
export async function reviewThread(input: ReviewThreadInput): Promise<ReviewRound> {
  const target = { repo: input.repo, pr: input.pr };
  const calls = [...input.first.toolCalls];
  // A GitHub read, a refusal or a review on another pull request is not this job's review: the turn must still be
  // asked to post. Only a successful review call for this repository and pull request ends the turn here.
  if (postedReview(calls, target)) return input.first;

  const retryMessages: ProviderMessage[] = [
    ...input.conversation,
    ...(input.first.text.trim() ? [{ role: "assistant" as const, content: input.first.text }] : []),
    { role: "user", content: REVIEW_NOT_POSTED_PROMPT },
  ];
  // A re-ask whose tool execution fails still must not lose the review the agent already wrote: the round is
  // allowed to fail into an empty answer, which `reviewFinalText` then resolves in favour of the first text (#725).
  const retry = await reviewRound(
    () => input.rounds(retryMessages),
    { text: "", toolOutputs: [], toolCalls: [] },
    input.onRoundError,
  );
  calls.push(...retry.toolCalls);
  return {
    // The review the agent wrote first survives the re-ask even when the re-ask only talks about posting it.
    text: reviewFinalText({
      agent: input.agent,
      first: input.first.text,
      retry: retry.text,
      posted: postedReview(calls, target),
    }),
    toolOutputs: [...input.first.toolOutputs, ...retry.toolOutputs],
    toolCalls: calls,
  };
}

/**
 * One round of a review turn, kept alive when the round throws (#725). Talk rethrows a failed tool execution, and in
 * an ordinary talk session that is the right exit; in a review it is not, because the throw would end the process
 * before the one re-ask and the host would report a tool error where the turn's own outcome belongs. The review
 * keeps the round it can still report, and the failure goes to the caller's log instead of ending the turn.
 */
export async function reviewRound<T>(
  run: () => Promise<T>,
  fallback: T | (() => T),
  onError?: (error: unknown) => void,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    onError?.(error);
    // A function is read only now, after the failure: the caller can hand back the last model response that
    // completed inside the failed call instead of the one it started with (rfcclub/anima#729 review).
    return typeof fallback === "function" ? (fallback as () => T)() : fallback;
  }
}
