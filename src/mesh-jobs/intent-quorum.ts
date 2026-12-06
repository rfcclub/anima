/**
 * Who has decided what about one revision of an intent (rfcclub/anima#780).
 *
 * The approval label is authority: it is applied by the repository workflow, never by an agent, and only when a
 * quorum of independent reviewers approved the current revision. Both the tool that records a decision and the
 * dispatcher that spends reviewers read the same evidence from the same markers, so there is one definition of
 * "this reviewer approved this revision" and of "this reviewer said not ready".
 */

/** Approval markers and their revision live in the issue comments, so they can be read back by any process. */
export const APPROVAL_BOX_MARKER = "<!-- orca-approve -->";
export const UNTICKED_BOX = "- [ ] Approve";
export const TICKED_BOX = "- [x] Approve";

/** The Orca workflow authors its button and audit comments as this exact bot login. */
export const WORKFLOW_LOGIN = "github-actions[bot]";

/** The label that authorises the work lane to start an intent. Only the repository workflow applies it. */
export const APPROVAL_LABEL = "orca:approved";

/** How many independent approvals the current revision needs. */
export const INTENT_QUORUM = 2;

const APPROVAL_BY = /<!--\s*anima-review-approval:([0-9a-f]+)\s+by:(\S+)\s*-->/g;

/** Hidden marker the tool appends to an intent-review comment: which revision of the issue it was written for. */
export const revisionMarker = (revision: string): string => `<!-- anima-review-rev:${revision} -->`;
/** Written on the approval box: which revision, and which reviewer approved it. */
export const approvalMarker = (revision: string, login: string): string => `<!-- anima-review-approval:${revision} by:${login} -->`;

/** One issue comment as every reader of an intent sees it: its text, who wrote it, and where it is. */
export interface IntentComment { id?: number; body: string; author: string; url?: string }

/** The approval box: the workflow's own comment, never a lookalike posted by anyone else. */
export function isApprovalBox(comment: IntentComment): boolean {
  return comment.body.includes(APPROVAL_BOX_MARKER) && comment.author.toLowerCase() === WORKFLOW_LOGIN;
}

/** The logins that recorded an approval of `revision` on the workflow's box, in order, once each. */
export function approvedLogins(comments: readonly IntentComment[], revision: string): string[] {
  const out: string[] = [];
  for (const comment of comments) {
    if (!isApprovalBox(comment)) continue;
    for (const match of comment.body.matchAll(APPROVAL_BY)) {
      if (match[1] !== revision) continue;
      const login = match[2]!;
      if (!out.some((seen) => seen.toLowerCase() === login.toLowerCase())) out.push(login);
    }
  }
  return out;
}

/**
 * The first "not ready" verdict on `revision`: a comment by a configured reviewer carrying this revision's marker.
 * The workflow's own box is not a verdict, and a comment by the intent's author or by a stranger is not one either:
 * only a reviewer spends the reviewers' time.
 */
export function objection(
  comments: readonly IntentComment[],
  revision: string,
  reviewerLogins: readonly string[],
): IntentComment | null {
  const marker = revisionMarker(revision);
  return comments.find((comment) =>
    comment.body.includes(marker)
    && !comment.body.includes(APPROVAL_BOX_MARKER)
    && reviewerLogins.some((login) => login.toLowerCase() === comment.author.toLowerCase())) ?? null;
}

/** A reviewer slot the dispatcher may spend, and the login whose approval would count. */
export interface IntentReviewer { meshId: string; login: string }

/**
 * The one reviewer to dispatch for `revision`, or null when reviewing that revision is over: a quorum approved it,
 * or one reviewer already said not ready (the first reviewer decides, and no other reviewer is spent on it).
 *
 * Reviewing is sequential. The next reviewer is the first roster entry that has not approved this revision and is
 * not its author; while the dispatched reviewer has not answered yet that is the same entry again, so the same job
 * is replayed and nobody else is dispatched meanwhile.
 */
export function nextIntentReviewer(input: {
  reviewers: readonly IntentReviewer[];
  authorLogin: string;
  comments: readonly IntentComment[];
  revision: string;
}): IntentReviewer | null {
  const { reviewers, authorLogin, comments, revision } = input;
  const author = authorLogin.toLowerCase();
  const logins = reviewers.map((reviewer) => reviewer.login);
  if (objection(comments, revision, logins)) return null;
  if (approvedLogins(comments, revision).length >= INTENT_QUORUM) return null;
  return reviewers.find((reviewer) =>
    reviewer.login.toLowerCase() !== author && reviewerDecision(comments, revision, reviewer.login) === null) ?? null;
}

/** True when the current revision carries a quorum of independent approvals and may be labelled. */
export function quorumReached(comments: readonly IntentComment[], revision: string): boolean {
  return approvedLogins(comments, revision).length >= INTENT_QUORUM;
}

/**
 * The revision a decision is bound to: the same hash the review budget puts in the turn's environment and in every
 * marker the tool writes (title + newline + body). The dispatcher and the workflow read it from here, so there is one
 * definition of "the current revision" (rfcclub/anima#780).
 */
export { intentRevision } from "../tools/review-budget";

/**
 * The workflow's record of the label it applied, for which revision. Only the workflow writes it, so an owner's
 * own label (applied by hand) carries none and the workflow never removes that one.
 */
const appliedMarker = (revision: string): string => `<!-- anima-intent-approved:${revision} -->`;
const APPLIED_ANY = /<!--\s*anima-intent-approved:([0-9a-f]+)\s*-->/g;
/** The workflow noted it withdrew its label for a revision: it does not withdraw again for the same text. */
const withdrawnMarker = (revision: string): string => `<!-- anima-intent-unapproved:${revision} -->`;

export const appliedLabelMarker = appliedMarker;

/** True when the workflow applied the approval label for `revision`. */
export function workflowApplied(comments: readonly IntentComment[], revision: string): boolean {
  return comments.some((comment) =>
    comment.author.toLowerCase() === WORKFLOW_LOGIN && comment.body.includes(appliedMarker(revision)));
}

/** All revisions the workflow applied the approval label for, in order, once each. */
export function workflowAppliedRevisions(comments: readonly IntentComment[]): string[] {
  const out: string[] = [];
  for (const comment of comments) {
    if (comment.author.toLowerCase() !== WORKFLOW_LOGIN) continue;
    for (const match of comment.body.matchAll(APPLIED_ANY)) if (!out.includes(match[1]!)) out.push(match[1]!);
  }
  return out;
}

/** True when the workflow already withdrew its label for this revision. */
export function workflowWithdrew(comments: readonly IntentComment[], revision: string): boolean {
  return comments.some((comment) =>
    comment.author.toLowerCase() === WORKFLOW_LOGIN && comment.body.includes(withdrawnMarker(revision)));
}

export const withdrawnLabelMarker = withdrawnMarker;

/**
 * The approving logins that count toward the quorum for `revision`: each must hold the reviewer role, must not be the
 * intent's author, and must be a distinct account. A marker naming anyone else approves nothing.
 */
export function eligibleApprovers(input: {
  comments: readonly IntentComment[];
  revision: string;
  authorLogin: string;
  reviewers: readonly string[];
}): string[] {
  const author = input.authorLogin.toLowerCase();
  const roster = new Set(input.reviewers.map((login) => login.toLowerCase()));
  return approvedLogins(input.comments, input.revision)
    .filter((login) => roster.has(login.toLowerCase()) && login.toLowerCase() !== author);
}

/** What the repository workflow does to the approval label for the current text of an intent. */
export type LabelAction =
  | { action: "apply"; revision: string; approvers: string[] }
  | { action: "withdraw"; revision: string; previous: string }
  | { action: "none"; reason: "no-quorum" | "already-approved" | "owner-label" | "withdrawn" };

/**
 * The label is the workflow's to apply, from a quorum of reviewer decisions on the current revision — and never from
 * a single tick, an issue body or a reaction (#780).
 *
 * Withdrawal is scoped to the workflow's own label: an owner's hand-applied label carries no applied marker, so the
 * workflow leaves it alone and the owner's choice always wins.
 */
export function labelAction(input: {
  title: string;
  body: string;
  labels: readonly string[];
  label: string;
  authorLogin: string;
  comments: readonly IntentComment[];
  reviewers: readonly string[];
  revision: string;
}): LabelAction {
  const { revision, label } = input;
  const approvers = eligibleApprovers({ comments: input.comments, revision, authorLogin: input.authorLogin, reviewers: input.reviewers });
  const labelled = input.labels.includes(label);
  if (approvers.length >= INTENT_QUORUM) {
    return labelled ? { action: "none", reason: "already-approved" } : { action: "apply", revision, approvers };
  }
  if (!labelled) return { action: "none", reason: "no-quorum" };
  if (workflowApplied(input.comments, revision)) return { action: "none", reason: "already-approved" };
  const applied = workflowAppliedRevisions(input.comments).filter((older) => older !== revision);
  if (applied.length === 0) return { action: "none", reason: "owner-label" };
  if (workflowWithdrew(input.comments, revision)) return { action: "none", reason: "withdrawn" };
  return { action: "withdraw", revision, previous: applied[applied.length - 1]! };
}

/**
 * The reviewer logins from `openspec/actors.yaml`. The file is read from the default branch, so who may approve
 * changes only through a reviewed pull request. A minimal parser: the workflow runs without installed dependencies.
 */
export function parseActorLogins(text: string): string[] {
  const out: string[] = [];
  let inReviewers = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trimEnd();
    if (line.trim() === "") continue;
    if (/^\S/.test(line)) {
      inReviewers = /^reviewers:\s*$/.test(line);
      continue;
    }
    if (!inReviewers) continue;
    const entry = /^\s*-\s*(?:login:\s*)?([^\s{][^\s]*)\s*$/.exec(line);
    const named = /^\s*-\s*login:\s*(\S+)\s*$/.exec(line);
    const login = named?.[1] ?? entry?.[1];
    if (login && !out.some((seen) => seen.toLowerCase() === login.toLowerCase())) out.push(login);
  }
  return out;
}

/**
 * The decision this reviewer has recorded for `revision`: an approval marker on the workflow's box with its login,
 * or its own marked comment (a "not ready"). Null when it has not answered yet.
 */
export function reviewerDecision(
  comments: readonly IntentComment[],
  revision: string,
  login: string,
): { verdict: "approved"; url?: string } | { verdict: "objection"; url?: string } | null {
  const lower = login.toLowerCase();
  if (approvedLogins(comments, revision).some((approver) => approver.toLowerCase() === lower)) {
    const box = comments.find((comment) => isApprovalBox(comment) && comment.body.includes(approvalMarker(revision, login)));
    return { verdict: "approved", ...(box?.url ? { url: box.url } : {}) };
  }
  const marker = revisionMarker(revision);
  const own = comments.find((comment) =>
    comment.author.toLowerCase() === lower && comment.body.includes(marker) && !comment.body.includes(APPROVAL_BOX_MARKER));
  return own ? { verdict: "objection", ...(own.url ? { url: own.url } : {}) } : null;
}
