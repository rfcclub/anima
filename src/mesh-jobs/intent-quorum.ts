/**
 * Who has decided what about one revision of an intent (rfcclub/anima#780).
 *
 * The approval label is authority: it is applied by the repository workflow, never by an agent, and only when a
 * quorum of independent reviewers approved the current revision. Every reader — the tool that records a decision, the
 * dispatcher that spends reviewers, the label reconciliation and the work lane that starts an approved intent — goes
 * through `evaluateRevision`, so there is exactly one decision rule.
 *
 * A decision is durable and attributable: each reviewer posts its own record (a comment GitHub attributes to that
 * reviewer's account), so a later writer can never drop another reviewer's vote and the roster is checked against the
 * API's author, not against a name inside a body some other account wrote.
 */

/** The workflow's display-only box (its own comment); it is never the evidence for a decision. */
export const APPROVAL_BOX_MARKER = "<!-- orca-approve -->";
export const UNTICKED_BOX = "- [ ] Approve";
export const TICKED_BOX = "- [x] Approve";

/** The Orca workflow authors its button and audit comments as this exact bot login. */
export const WORKFLOW_LOGIN = "github-actions[bot]";

/** The label that authorises the work lane to start an intent. Only the repository workflow applies it. */
export const APPROVAL_LABEL = "orca:approved";

/** How many independent approvals the current revision needs. */
export const INTENT_QUORUM = 2;

/** One reviewer's own approval record: `<!-- anima-approval:<revision> -->`, authored by that reviewer. */
const APPROVAL_RECORD = /<!--\s*anima-approval:([0-9a-f]+)\s*-->/g;
/** One reviewer's own "not ready" record for a revision: `<!-- anima-objection:<revision> -->`. */
const OBJECTION_RECORD = /<!--\s*anima-objection:([0-9a-f]+)\s*-->/g;
const LEGACY_APPROVAL_BY = /<!--\s*anima-review-approval:([0-9a-f]+)\s+by:(\S+)\s*-->/g;
/** Whether a body carries any decision marker at all: these two are the stateless copies of the record patterns. */
const ANY_APPROVAL_RECORD = /<!--\s*anima-approval:[0-9a-f]+\s*-->/;
const ANY_OBJECTION_RECORD = /<!--\s*anima-objection:[0-9a-f]+\s*-->/;
/** Any review evidence at all: a decision record, a legacy `by:` record, or the tool's revision marker. */
const ANY_REVIEW_TRACE = /<!--\s*anima-(?:review-approval:[0-9a-f]+\s+by:\S+|review-rev:[0-9a-f]+)/;

/** Hidden marker the tool appends to an intent-review verdict comment: which revision it was written for. */
export const revisionMarker = (revision: string): string => `<!-- anima-review-rev:${revision} -->`;
/** A reviewer's own approval of `revision` (written into that reviewer's own comment). */
export const approvalMarker = (revision: string, _login?: string): string => `<!-- anima-approval:${revision} -->`;
/** A reviewer's own "not ready" verdict on `revision`. */
export const objectionMarker = (revision: string): string => `<!-- anima-objection:${revision} -->`;

/** One issue comment as every reader of an intent sees it: its text, who wrote it, and where it is. */
export interface IntentComment { id?: number; body: string; author: string; url?: string; updatedAt?: string }

/** The approval box: the workflow's own comment, never a lookalike posted by anyone else. */
export function isApprovalBox(comment: IntentComment): boolean {
  return comment.body.includes(APPROVAL_BOX_MARKER) && comment.author.toLowerCase() === WORKFLOW_LOGIN;
}

/**
 * Every login that voted "approved" on `revision`. Only a record GitHub attributes to that same account counts: the
 * comment's author and the marker inside it must agree, so no account can vote on another's behalf. The legacy
 * `by:` markers on the shared box are still read, because decisions recorded before rfcclub/anima#780's per-reviewer
 * records must keep counting for the revision they name.
 */
export function approvedLogins(comments: readonly IntentComment[], revision: string): string[] {
  const out: string[] = [];
  const add = (login: string): void => {
    if (!out.some((seen) => seen.toLowerCase() === login.toLowerCase())) out.push(login);
  };
  for (const comment of comments) {
    if (isApprovalBox(comment)) continue;
    const author = comment.author.trim();
    if (!author) continue;
    for (const match of comment.body.matchAll(APPROVAL_RECORD)) if (match[1] === revision) add(author);
    for (const match of comment.body.matchAll(LEGACY_APPROVAL_BY)) {
      if (match[1] === revision && match[2]!.toLowerCase() === author.toLowerCase()) add(author);
    }
  }
  for (const comment of comments) {
    if (!isApprovalBox(comment)) continue;
    for (const match of comment.body.matchAll(LEGACY_APPROVAL_BY)) {
      if (match[1] !== revision) continue;
      add(match[2]!);
    }
  }
  return out;
}

/** The URL of the comment that records `login`'s approval of `revision`, when there is one. */
export function approvalRecord(comments: readonly IntentComment[], revision: string, login: string): IntentComment | null {
  const lower = login.toLowerCase();
  return comments.find((comment) => !isApprovalBox(comment)
    && comment.author.toLowerCase() === lower
    && (comment.body.includes(approvalMarker(revision)) || comment.body.includes(`by:${login}`))
    && (comment.body.includes(approvalMarker(revision))
      || [...comment.body.matchAll(LEGACY_APPROVAL_BY)].some((m) => m[1] === revision && m[2]!.toLowerCase() === lower))) ?? null;
}

/**
 * The first "not ready" verdict on `revision`: a comment authored by a reviewer that carries the objection marker for
 * this revision, or the tool's older revision marker. The workflow's own box is not a verdict, and a comment by the
 * intent's author or by a stranger is not one either: only a reviewer spends the reviewers' time.
 */
export function objection(
  comments: readonly IntentComment[],
  revision: string,
  reviewerLogins: readonly string[],
): IntentComment | null {
  const marker = revisionMarker(revision);
  const own = objectionMarker(revision);
  return comments.find((comment) => {
    if (isApprovalBox(comment)) return false;
    if (!reviewerLogins.some((login) => login.toLowerCase() === comment.author.toLowerCase())) return false;
    if (comment.body.includes(own)) return true;
    return comment.body.includes(marker)
      && !comment.body.includes(APPROVAL_BOX_MARKER)
      && !comment.body.includes(approvalMarker(revision))
      && ![...comment.body.matchAll(APPROVAL_RECORD)].some((m) => m[1] === revision);
  }) ?? null;
}

/** A reviewer slot the dispatcher may spend, and the login whose approval would count. */
export interface IntentReviewer { meshId: string; login: string }

/** The one shared decision rule: what a revision's recorded decisions amount to. */
export interface RevisionDecision {
  /** Independent approving logins of the roster on this revision (never its author). */
  approvals: string[];
  /** The login whose "not ready" ends review of this revision, when there is one. */
  objectionBy: string | null;
  /** The first objection comment, for its URL. */
  objectionComment: IntentComment | null;
  /** `approved` at quorum, `not-ready` after the first objection, `waiting` otherwise. */
  status: "approved" | "not-ready" | "waiting";
  /** Why reviewing stopped, when it did. */
  reason: "quorum" | "objection" | "author-only" | null;
}

/**
 * The canonical decision for one revision of one intent. Both the dispatcher and the workflow call this with their own
 * eligible roster, so the two cannot disagree about whether a revision is approved, finished, or still waiting.
 * The author of the intent never counts, and a login outside the roster approves nothing.
 */
export function evaluateRevision(input: {
  comments: readonly IntentComment[];
  revision: string;
  authorLogin: string;
  reviewers: readonly string[];
}): RevisionDecision {
  const author = input.authorLogin.trim().toLowerCase();
  const roster = new Map<string, string>();
  for (const login of input.reviewers) roster.set(login.toLowerCase(), login);
  const approvals = approvedLogins(input.comments, input.revision)
    .filter((login) => roster.has(login.toLowerCase()) && login.toLowerCase() !== author)
    .map((login) => roster.get(login.toLowerCase())!);
  const found = objection(input.comments, input.revision, input.reviewers);
  const objectionBy = found ? found.author : null;
  if (found) return { approvals, objectionBy, objectionComment: found, status: "not-ready", reason: "objection" };
  if (approvals.length >= INTENT_QUORUM) return { approvals, objectionBy: null, objectionComment: null, status: "approved", reason: "quorum" };
  const anyInRoster = input.reviewers.some((login) => login.toLowerCase() !== author);
  return {
    approvals, objectionBy: null, objectionComment: null, status: "waiting",
    reason: anyInRoster ? null : "author-only",
  };
}

/**
 * The one reviewer to dispatch for `revision`, or null when reviewing that revision is over: a quorum approved it,
 * or one reviewer already said not ready (the first reviewer decides, and no other reviewer is spent on it).
 *
 * Reviewing is sequential. The next reviewer is the first roster entry that has not answered for this revision and is
 * not its author; while the dispatched reviewer has not answered yet that is the same entry again, so the same job is
 * replayed and nobody else is dispatched meanwhile.
 */
export function nextIntentReviewer(input: {
  reviewers: readonly IntentReviewer[];
  authorLogin: string;
  comments: readonly IntentComment[];
  revision: string;
}): IntentReviewer | null {
  const { reviewers, authorLogin, comments, revision } = input;
  const decision = evaluateRevision({ comments, revision, authorLogin, reviewers: reviewers.map((r) => r.login) });
  if (decision.status !== "waiting") return null;
  return reviewers.find((reviewer) => reviewer.login.toLowerCase() !== authorLogin.trim().toLowerCase()
    && reviewerDecision(comments, revision, reviewer.login) === null) ?? null;
}

/** True when the current revision carries a quorum of independent approvals. */
export function quorumReached(
  comments: readonly IntentComment[], revision: string, reviewers?: readonly string[], authorLogin = "",
): boolean {
  // Without an explicit roster every recorded approver counts: the count itself is what this asks.
  const roster = reviewers && reviewers.length > 0 ? reviewers : approvedLogins(comments, revision);
  return evaluateRevision({ comments, revision, authorLogin, reviewers: roster }).status === "approved";
}

/**
 * The revision a decision is bound to: the same hash the review budget puts in the turn's environment and in every
 * marker the tool writes (title + newline + body). The dispatcher and the workflow read it from here, so there is one
 * definition of "the current revision" (rfcclub/anima#780).
 */
export { intentRevision } from "../tools/review-budget";

/**
 * The workflow's record of the label it applied, for which revision. Only the workflow writes it, so an owner's own
 * label (applied by hand) carries none and the workflow never removes that one.
 */
const appliedMarker = (revision: string): string => `<!-- anima-intent-approved:${revision} -->`;
const APPLIED_ANY = /<!--\s*anima-intent-approved:([0-9a-f]+)\s*-->/g;
/** The workflow noted it withdrew its label for a revision: it does not withdraw again for the same text. */
const withdrawnMarker = (revision: string): string => `<!-- anima-intent-unapproved:${revision} -->`;
const WITHDRAWN_ANY = /<!--\s*anima-intent-unapproved:([0-9a-f]+)\s*-->/g;
/** The owner removed the label by hand for this revision: a durable veto the workflow never overrides. */
const ownerVetoMarker = (revision: string): string => `<!-- anima-intent-owner-veto:${revision} -->`;
const OWNER_VETO_ANY = /<!--\s*anima-intent-owner-veto:([0-9a-f]+)\s*-->/g;
/** The owner applied the label by hand for this revision: the owner's own grant, kept as its own provenance. */
const ownerGrantMarker = (revision: string): string => `<!-- anima-intent-owner-grant:${revision} -->`;
const OWNER_GRANT_ANY = /<!--\s*anima-intent-owner-grant:([0-9a-f]+)\s*-->/g;

export const appliedLabelMarker = appliedMarker;
export const withdrawnLabelMarker = withdrawnMarker;
export const ownerVetoLabelMarker = ownerVetoMarker;
export const ownerGrantLabelMarker = ownerGrantMarker;

function workflowNote(comments: readonly IntentComment[], marker: string): boolean {
  return comments.some((comment) => comment.author.toLowerCase() === WORKFLOW_LOGIN && comment.body.includes(marker));
}

/** True when the workflow applied the approval label for `revision`. */
export function workflowApplied(comments: readonly IntentComment[], revision: string): boolean {
  return workflowNote(comments, appliedMarker(revision));
}

/** True when the owner removed the approval label for this revision; that removal always wins. */
export function ownerVetoed(comments: readonly IntentComment[], revision: string): boolean {
  return workflowNote(comments, ownerVetoMarker(revision));
}

/** True when the owner applied the approval label for this revision by hand; that grant always wins. */
export function ownerGranted(comments: readonly IntentComment[], revision: string): boolean {
  return workflowNote(comments, ownerGrantMarker(revision));
}

/** Every label transition the workflow has recorded, in the order GitHub returns the comments. */
function labelTransitions(comments: readonly IntentComment[]): Array<{ kind: "applied" | "withdrew" | "grant" | "veto"; revision: string }> {
  const out: Array<{ kind: "applied" | "withdrew" | "grant" | "veto"; revision: string }> = [];
  for (const comment of comments) {
    if (comment.author.toLowerCase() !== WORKFLOW_LOGIN) continue;
    for (const match of comment.body.matchAll(APPLIED_ANY)) out.push({ kind: "applied", revision: match[1]! });
    for (const match of comment.body.matchAll(WITHDRAWN_ANY)) out.push({ kind: "withdrew", revision: match[1]! });
    for (const match of comment.body.matchAll(OWNER_GRANT_ANY)) out.push({ kind: "grant", revision: match[1]! });
    for (const match of comment.body.matchAll(OWNER_VETO_ANY)) out.push({ kind: "veto", revision: match[1]! });
  }
  return out;
}

/**
 * Whether work may start for this exact revision of the intent (rfcclub/anima#780): the label alone names no text, so
 * it authorises work only together with evidence bound to this revision — a quorum of independent reviewers on this
 * text, the workflow's own grant for it, or the owner's revision-scoped grant. A label the workflow applied for an
 * older revision and has not withdrawn yet therefore starts nothing after an edit.
 *
 * The one label that needs no marker of its own is the owner's hand label on an issue where the workflow has recorded
 * nothing yet: before it was installed that was the only way a label got there, and an agent can never apply one. As
 * soon as the workflow records any transition on the issue, a label must name this exact revision — the owner's own
 * hand transitions are recorded as their own per-revision grants.
 */
export function workApproved(input: {
  comments: readonly IntentComment[];
  revision: string;
  authorLogin: string;
  reviewers: readonly string[];
  labelled: boolean;
}): boolean {
  if (!input.labelled) return false;
  if (ownerVetoed(input.comments, input.revision)) return false;
  if (ownerGranted(input.comments, input.revision)) return true;
  if (workflowApplied(input.comments, input.revision)) return true;
  if (evaluateRevision(input).status === "approved") return true;
  // A label on an issue with no trace of the review process at all is the owner's own hand label: before the
  // workflow was installed that was the only way a label got there, and an agent cannot apply one. One trace — the
  // workflow's approval box, a label transition it recorded, or any reviewer's decision record — means the issue went
  // through review, so from then on the label must name this exact revision. That is what stops an edit between the
  // workflow's last look and the work poll from authorising work nobody approved.
  return labelTransitions(input.comments).length === 0 && !input.comments.some((comment) =>
    isApprovalBox(comment) || ANY_APPROVAL_RECORD.test(comment.body) || ANY_OBJECTION_RECORD.test(comment.body)
    || ANY_REVIEW_TRACE.test(comment.body));
}

/**
 * What the repository workflow does to the approval label for the current text of an intent.
 *
 * Provenance is explicit and durable. The workflow applies the label from a quorum, records the revision it applied
 * it for, and never restores a label the owner removed (that removal is recorded, per revision, from the authenticated
 * label event). A label the owner applied is the owner's own grant and is never withdrawn.
 *
 * A label the workflow already applied is left alone only when its own last transition for this exact revision is
 * that application. A label it applied for older text is not this revision's just because this revision also has a
 * quorum: the workflow records this revision, so a stale label never survives a missed edit (rfcclub/anima#780).
 */
export type LabelAction =
  | { action: "apply"; revision: string; approvers: string[] }
  | { action: "withdraw"; revision: string; previous: string }
  | {
    action: "none";
    reason: "no-quorum" | "already-approved" | "owner-label" | "owner-veto" | "withdrawn";
  };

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
  const { revision, label, comments } = input;
  const decision = evaluateRevision({
    comments, revision, authorLogin: input.authorLogin, reviewers: input.reviewers,
  });
  const labelled = input.labels.includes(label);
  const transitions = labelTransitions(comments);
  // Only this revision's own transitions can decide what the label means now; one for another text says nothing
  // about this one (rfcclub/anima#780).
  const last = transitions.filter((entry) => entry.revision === revision).at(-1) ?? null;
  // The owner's own choices come first, in both directions, and they are recorded per revision.
  if (last?.kind === "veto") return { action: "none", reason: "owner-veto" };
  if (last?.kind === "grant") return { action: "none", reason: "owner-label" };
  if (decision.status === "approved") {
    if (!labelled) return { action: "apply", revision, approvers: decision.approvals };
    // The quorum alone says nothing about the label that is on: a label is this revision's own only when the last
    // transition the workflow recorded for this very revision is its own application of it (rfcclub/anima#780).
    if (last?.kind === "applied") return { action: "none", reason: "already-approved" };
    // The label on the issue is the workflow's own for an older revision when the last transition it recorded is that
    // application. It now names text nobody approved, so it is applied again for the revision the quorum is on: the
    // label write is idempotent, and what changes is the recorded provenance, which now names this revision. A stale
    // label therefore never survives a quorum on the revision that replaced it, even when the edit event was missed.
    const overall = transitions.at(-1);
    if (overall?.kind === "applied" && overall.revision !== revision) {
      return { action: "apply", revision, approvers: decision.approvals };
    }
    // No workflow transition for this revision: this label is the owner's own hand label.
    return { action: "none", reason: "owner-label" };
  }
  // Nothing to reconsider when no label is on: the revision simply waits for its quorum.
  if (!labelled) return { action: "none", reason: "no-quorum" };
  // The label the workflow withdrew for this very text is not one it applies again for the same text.
  if (last?.kind === "withdrew") return { action: "none", reason: "withdrawn" };
  // The workflow already applied the label for this very text: the quorum has not shrunk, so this label is its own and
  // stays. A label that disappeared after the workflow applied it for this revision was removed by hand: it is not
  // restored, because only a person can remove a label and the owner's removal always wins.
  if (last?.kind === "applied") return { action: "none", reason: "already-approved" };
  // The label is older than this text only when the latest transition the workflow saw is its own grant for an older
  // revision. Anything after that — a grant, a veto, or a withdrawal — means a person owns the label as it stands now,
  // so the workflow never touches it.
  const overall = transitions.at(-1);
  if (overall?.kind === "applied" && overall.revision !== revision) {
    return { action: "withdraw", revision, previous: overall.revision };
  }
  return { action: "none", reason: "owner-label" };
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
 * The decision this reviewer has recorded for `revision`: its own approval record, or its own "not ready" comment.
 * Null when it has not answered yet.
 */
export function reviewerDecision(
  comments: readonly IntentComment[],
  revision: string,
  login: string,
): { verdict: "approved"; url?: string } | { verdict: "objection"; url?: string } | null {
  const record = approvalRecord(comments, revision, login);
  if (record) return { verdict: "approved", ...(record.url ? { url: record.url } : {}) };
  const lower = login.toLowerCase();
  const own = objection(comments, revision, [login]);
  return own && own.author.toLowerCase() === lower ? { verdict: "objection", ...(own.url ? { url: own.url } : {}) } : null;
}
