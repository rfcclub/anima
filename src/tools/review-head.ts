/**
 * The revision a review child is posting for (#725).
 *
 * A review turn runs in its own `anima talk` child process, and the GitHub tool runs there. The host knows which
 * pull request and which head the claim is for, so it names them in the child's environment; the review action then
 * binds its POST to that commit. A verdict reached on the job's checkout can never land on a newer revision of the
 * pull request, even when the model leaves `commit_id` out — which it always does, since its prompt does not know it.
 */

/** Set by the consumer on the child it starts for a review turn. */
export const REVIEW_HEAD_ENV = "ANIMA_REVIEW_HEAD";

/** Set to "1" when the review turn has no checkout and sees only the diff (#1336). */
export const REVIEW_DIFF_ONLY_ENV = "ANIMA_REVIEW_DIFF_ONLY";

/** Host-appended note when a review is posted without a repository checkout (#1336). */
export const DIFF_ONLY_NOTE = "Reviewed from the diff only (no checkout available).";

/** Appends [DIFF_ONLY_NOTE] when `diffOnly` is true and the body does not already mention diff-only. */
export function withDiffOnlyNote(body: string, diffOnly: boolean): string {
  if (!diffOnly) return body;
  if (/\bdiff[- ]only\b/i.test(body)) return body;
  return `${body.trimEnd()}\n\n${DIFF_ONLY_NOTE}`;
}

export interface ReviewHead {
  repo: string;
  pr: number;
  /** Full 40-character commit SHA. */
  headSha: string;
}

export function formatReviewHead(target: ReviewHead): string {
  return `${target.repo}#${target.pr}@${target.headSha}`;
}

export function parseReviewHead(value: string | undefined): ReviewHead | null {
  const m = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9]\d*)@([0-9a-f]{40})$/i.exec(value ?? "");
  return m ? { repo: m[1]!, pr: Number(m[2]), headSha: m[3]!.toLowerCase() } : null;
}
