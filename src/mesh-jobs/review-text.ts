/**
 * The review a turn wrote as text (#725). Both the child process and the job consumer need to recognise it: the
 * child to keep it as the turn's final answer, the consumer to post it for an agent that never called the tool.
 * No imports, so either side can use it without pulling in the other.
 */

/** The verdict a review text carries; the three GitHub review events. */
export type ReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";

/**
 * The review the agent wrote as plain text, if it is one this job may post: a first line
 * `Reviewer: <agent>` naming the claiming agent, and a verdict. The text is returned unchanged — the host
 * never writes or edits review content — with only the verdict read out for the review event.
 */
export function parseReviewText(text: string | undefined, agent: string): { event: ReviewEvent; body: string } | null {
  const body = (text ?? "").trim();
  if (!body) return null;
  const lines = body.split("\n");
  const name = agent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!new RegExp(`^\\s*Reviewer:\\s*${name}\\b`, "i").test(lines[0] ?? "")) return null;
  const head = lines.slice(0, 6).join("\n");
  const found = /\b(APPROVE|REQUEST_CHANGES|COMMENT)\b/.exec(head);
  const word = found?.[1] ?? (/\brequest changes\b/i.test(head) ? "REQUEST_CHANGES" : /\bapprove/i.test(head) ? "APPROVE" : null);
  if (!word) return null;
  return { event: word.toUpperCase() as ReviewEvent, body };
}

/**
 * What a review turn reports as its final answer, given the answer it first wrote and the answer to the one
 * re-ask to post it. A well-formed review the agent wrote must survive that re-ask: a reply that only talks about
 * posting it would otherwise replace the review and lose it (#725).
 */
export function reviewFinalText(input: {
  agent: string;
  /** The turn's first text answer. */
  first: string;
  /** The answer to the one re-ask to post the review. */
  retry: string;
  /** True when the re-ask called the review tool, so a review is on GitHub whatever the text says. */
  posted: boolean;
}): string {
  const first = input.first.trim();
  const retry = input.retry.trim();
  if (input.posted) return retry || first;
  if (parseReviewText(retry, input.agent)) return retry;
  if (parseReviewText(first, input.agent)) return first;
  return retry || first;
}
