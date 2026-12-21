/**
 * The issue snapshot the work handler's claim-time approval gate reads (rfcclub/anima#780).
 *
 * The gate admits a start only while the issue still carries approval evidence bound to the exact title and body under
 * work. Suites that are about the loop *after* an approval still need that evidence, because the gate reads it before
 * any session is reserved; `approvedSnapshot` is that evidence, recorded the way the installed workflow records the
 * owner's own hand label. The gate's own refusals are covered in `__tests__/work/intent-approval-claim.test.ts`.
 */

import type { IssueState } from "../../src/mesh-jobs/consumer";
import { APPROVAL_LABEL, intentRevision, ownerGrantLabelMarker } from "../../src/mesh-jobs/intent-quorum";

/** What the installed workflow writes when the owner applies the approval label by hand for one revision. */
export function ownerGrantComment(title: string, body: string): string {
  return `The owner applied the approval label to this revision by hand.\n\n${ownerGrantLabelMarker(intentRevision(title, body))}`;
}

/** An issue snapshot carrying the approval label and the owner's grant for exactly `title`/`body`. */
export function approvedSnapshot(
  title: string,
  body: string,
  over: Partial<IssueState> = {},
): IssueState {
  return {
    title,
    body,
    labels: [APPROVAL_LABEL],
    authorLogin: "author",
    comments: [{ id: 900, author: "github-actions[bot]", body: ownerGrantComment(title, body), updatedAt: "", url: "https://example/900" }],
    ...over,
  };
}

/** `issue`/`issueState` readers for a `GitHubReader` whose every number serves one approved issue. */
export function approvedReader(title: string, body: string, over: () => Partial<IssueState> = () => ({})) {
  return {
    issue: async () => ({ title, body, labels: [APPROVAL_LABEL] }),
    issueState: async () => approvedSnapshot(title, body, over()),
  };
}
