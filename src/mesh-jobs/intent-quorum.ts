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

const LEGACY_APPROVAL_BY = /<!--\s*anima-review-approval:([0-9a-f]+)\s+by:(\S+)\s*-->/g;

/**
 * The logins named by legacy `by:` approval markers for `revision` in one comment. Before per-reviewer records, an
 * approval was a marker with the reviewer's login inside the workflow's shared box; the quorum and the review tool's
 * "already recorded" check both read it, so a decision written that way keeps counting for the revision it names.
 */
export function legacyApprovalLogins(body: string, revision: string): string[] {
  return [...body.matchAll(LEGACY_APPROVAL_BY)].filter((match) => match[1] === revision).map((match) => match[2]!);
}

/** Hidden marker the tool appends to an intent-review verdict comment: which revision it was written for. */
export const revisionMarker = (revision: string): string => `<!-- anima-review-rev:${revision} -->`;
/** A reviewer's own approval of `revision` (written into that reviewer's own comment). */
export const approvalMarker = (revision: string, _login?: string): string => `<!-- anima-approval:${revision} -->`;
/** A reviewer's own "not ready" verdict on `revision`. */
export const objectionMarker = (revision: string): string => `<!-- anima-objection:${revision} -->`;
/**
 * The marker on an ordinary review-turn comment (a question, a clarification). It names the revision the comment was
 * written for, like every review-turn comment, but says the comment is no verdict: it never ends a revision, never
 * spends the reviewer's one decision, and never blocks the reviewer from recording that decision afterwards (#780
 * review).
 */
export const noteMarker = (revision: string): string => `<!-- anima-review-note:${revision} -->`;

/** One issue comment as every reader of an intent sees it: its text, who wrote it, and where it is. */
export interface IntentComment { id?: number; body: string; author: string; url?: string; updatedAt?: string }

/** The approval box: the workflow's own comment, never a lookalike posted by anyone else. */
export function isApprovalBox(comment: IntentComment): boolean {
  return comment.body.includes(APPROVAL_BOX_MARKER) && comment.author.toLowerCase() === WORKFLOW_LOGIN;
}

/** One decision a reviewer recorded on one revision, and the comment that records it. */
interface DecisionEntry {
  author: string;
  verdict: "approved" | "objection";
  comment: IntentComment;
}

/**
 * The decision one comment records on `revision`, if any. The markers are evidence only together with the account
 * GitHub attributes the comment to: an approval marker counts only on the approving account's own comment, and a
 * legacy `by:` marker only when its login is that comment's author. A comment with neither marker is an ordinary
 * comment, never a verdict: a reviewer asking a question must not end the revision (#780 review).
 *
 * A comment that names this revision and does not say it is an ordinary note (no `noteMarker`) is a "not ready": that
 * is the shape every verdict had before the note marker existed, so this keeps a rejection already on an issue ending
 * its revision instead of spending a second reviewer on it (#780 review).
 *
 * A "not ready" marker outranks an approval marker in the same comment (#783 review): the body of a verdict comment is
 * model-supplied and may quote issue text, so a comment that carries both must never count as an approval. The
 * objection is read first and the approval last, and an ordinary note is only read when no objection is present, so
 * neither a quoted approval nor a quoted note can mask a reviewer's "not ready".
 */
function commentVerdict(comment: IntentComment, revision: string): "approved" | "objection" | null {
  if (isApprovalBox(comment)) return null;
  if (!comment.author.trim()) return null;
  const legacy = legacyApprovalLogins(comment.body, revision).some(
    (login) => login.toLowerCase() === comment.author.trim().toLowerCase(),
  );
  if (comment.body.includes(objectionMarker(revision))) return "objection";
  if (comment.body.includes(noteMarker(revision))) return null;
  if (comment.body.includes(revisionMarker(revision))) return "objection";
  if (comment.body.includes(approvalMarker(revision)) || legacy) return "approved";
  return null;
}

/**
 * Every decision recorded on `revision`, in the order GitHub returns the comments. The legacy `by:` entries of the
 * shared box are read at the box's own position, because decisions recorded before rfcclub/anima#780's per-reviewer
 * records must keep counting for the revision they name.
 */
function decisionEntries(comments: readonly IntentComment[], revision: string): DecisionEntry[] {
  const out: DecisionEntry[] = [];
  for (const comment of comments) {
    if (isApprovalBox(comment)) {
      for (const login of legacyApprovalLogins(comment.body, revision)) {
        out.push({ author: login, verdict: "approved", comment });
      }
      continue;
    }
    const verdict = commentVerdict(comment, revision);
    if (verdict) out.push({ author: comment.author.trim(), verdict, comment });
  }
  return out;
}

/**
 * The decisions recorded on `revision` with their position, ordered by when each comment was last written. GitHub
 * keeps an edited comment at its original position in the list, so the list order is the order of first writing: an
 * edit that turns an objection into an approval is the reviewer's last word only when the edit time says so (#780
 * review). A comment whose edit time GitHub did not give falls back to its position.
 */
function orderedDecisionsWithIndex(
  comments: readonly IntentComment[], revision: string,
): Array<{ entry: DecisionEntry; index: number }> {
  const entries = decisionEntries(comments, revision);
  const editedAt = (entry: DecisionEntry): number | null => {
    const at = Date.parse(entry.comment.updatedAt ?? "");
    return Number.isFinite(at) ? at : null;
  };
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const at = editedAt(a.entry);
      const bt = editedAt(b.entry);
      if (at !== null && bt !== null && at !== bt) return at - bt;
      return a.index - b.index;
    });
}

/** The ordered decisions alone, for callers that do not compare positions. */
function orderedDecisions(comments: readonly IntentComment[], revision: string): DecisionEntry[] {
  return orderedDecisionsWithIndex(comments, revision).map(({ entry }) => entry);
}

/**
 * The last decision each login recorded on `revision`. A reviewer that changed its mind is counted once, as it
 * decided last: an objection a reviewer later replaced with an approval no longer ends the revision, and an approval
 * a reviewer later withdrew no longer counts toward the quorum (#780 review).
 */
function latestDecisions(comments: readonly IntentComment[], revision: string): Map<string, DecisionEntry> {
  const latest = new Map<string, DecisionEntry>();
  for (const entry of orderedDecisions(comments, revision)) latest.set(entry.author.toLowerCase(), entry);
  return latest;
}

/**
 * Every login whose latest decision on `revision` is an approval. Only a record GitHub attributes to that same
 * account counts: the comment's author and the marker inside it must agree, so no account can vote on another's
 * behalf. The legacy `by:` markers on the shared box are still read, because decisions recorded before
 * rfcclub/anima#780's per-reviewer records must keep counting for the revision they name.
 */
export function approvedLogins(comments: readonly IntentComment[], revision: string): string[] {
  const out: string[] = [];
  for (const entry of latestDecisions(comments, revision).values()) {
    if (entry.verdict !== "approved") continue;
    if (!out.some((seen) => seen.toLowerCase() === entry.author.toLowerCase())) out.push(entry.author);
  }
  return out;
}

/** The comment that records `login`'s latest decision on `revision`, when it is an approval. */
export function approvalRecord(comments: readonly IntentComment[], revision: string, login: string): IntentComment | null {
  const entry = latestDecisions(comments, revision).get(login.toLowerCase());
  return entry?.verdict === "approved" ? entry.comment : null;
}

/**
 * The most recent "not ready" verdict still standing on `revision`: a comment authored by a reviewer of the roster
 * that carries the objection marker for this revision. The workflow's own box is not a verdict, a comment by the
 * intent's author or by a stranger is not one either (only a reviewer spends the reviewers' time), and a reviewer
 * whose latest word on the revision is an approval no longer objects (#780 review).
 */
export function objection(
  comments: readonly IntentComment[],
  revision: string,
  reviewerLogins: readonly string[],
): IntentComment | null {
  const roster = new Set(reviewerLogins.map((login) => login.toLowerCase()));
  const ordered = orderedDecisionsWithIndex(comments, revision);
  const lastIndex = new Map<string, number>();
  for (const { entry, index } of ordered) lastIndex.set(entry.author.toLowerCase(), index);
  let standing: DecisionEntry | null = null;
  for (const { entry, index } of ordered) {
    const author = entry.author.toLowerCase();
    if (entry.verdict !== "objection" || !roster.has(author)) continue;
    // Only the reviewer's own last word counts: an objection it later replaced with an approval is spent.
    if (lastIndex.get(author) !== index) continue;
    standing = entry;
  }
  return standing?.comment ?? null;
}

/** A reviewer slot the dispatcher may spend, and the login whose approval would count. */
export interface IntentReviewer { meshId: string; login: string }

/**
 * The one eligible roster a revision is decided against: the given logins, de-duplicated by case, with the intent's
 * author removed. `evaluateRevision` and `nextIntentReviewer` both read it, so "who may approve" and "who is spent
 * next" cannot diverge (rfcclub/anima#780 review).
 */
export function eligibleRoster(reviewers: readonly string[], authorLogin: string): string[] {
  const author = authorLogin.trim().toLowerCase();
  const out: string[] = [];
  for (const login of reviewers) {
    const trimmed = login.trim();
    if (!trimmed || trimmed.toLowerCase() === author) continue;
    if (out.some((seen) => seen.toLowerCase() === trimmed.toLowerCase())) continue;
    out.push(trimmed);
  }
  return out;
}

/**
 * The roster two sources of reviewer identity agree on (rfcclub/anima#780 review). The runtime roster is the lane's
 * own configuration; the branch roster is `openspec/actors.yaml` on the default branch, which the repository workflow
 * counts. The two are read separately, so the union is the eligible set: every login either side would count, minus
 * the author. `onlyRuntime` / `onlyBranch` name the difference so the caller can report it — a mismatch must be
 * visible, never a silent stall with nobody eligible.
 */
export function joinRosters(
  runtime: readonly string[], branch: readonly string[], authorLogin: string,
): { roster: string[]; onlyRuntime: string[]; onlyBranch: string[] } {
  const covered = (list: readonly string[], other: readonly string[]): string[] => list.filter(
    (login) => !other.some((seen) => seen.toLowerCase() === login.trim().toLowerCase()));
  const author = authorLogin.trim().toLowerCase();
  const onlyRuntime = covered(runtime, branch).filter((login) => login.trim().toLowerCase() !== author);
  const onlyBranch = covered(branch, runtime).filter((login) => login.trim().toLowerCase() !== author);
  return { roster: eligibleRoster([...branch, ...runtime], authorLogin), onlyRuntime, onlyBranch };
}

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
  // One canonical roster, shared with `nextIntentReviewer`: the author is removed once, here, so a login that is never
  // dispatched for review also never approves and never objects (rfcclub/anima#780 review).
  const reviewers = eligibleRoster(input.reviewers, input.authorLogin);
  const roster = new Map<string, string>();
  for (const login of reviewers) roster.set(login.toLowerCase(), login);
  const approvals = approvedLogins(input.comments, input.revision)
    .filter((login) => roster.has(login.toLowerCase()))
    .map((login) => roster.get(login.toLowerCase())!);
  const found = objection(input.comments, input.revision, reviewers);
  const objectionBy = found ? found.author : null;
  if (found) return { approvals, objectionBy, objectionComment: found, status: "not-ready", reason: "objection" };
  if (approvals.length >= INTENT_QUORUM) return { approvals, objectionBy: null, objectionComment: null, status: "approved", reason: "quorum" };
  const anyInRoster = reviewers.length > 0;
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
  /**
   * The eligible roster the decision is taken against, when it is wider than the dispatch slots: the dispatcher joins
   * the lane's reviewers with the default-branch actor list, but only a lane reviewer can be sent a job, so the
   * quorum is read from the joined roster while the next reviewer is chosen among claimable slots
   * (rfcclub/anima#780 review). Defaults to the slots' own logins.
   */
  roster?: readonly string[];
}): IntentReviewer | null {
  const { reviewers, authorLogin, comments, revision } = input;
  const decision = evaluateRevision({
    comments, revision, authorLogin, reviewers: input.roster ?? reviewers.map((r) => r.login),
  });
  // One decision rule, one roster: the objection that stops `labelAction` from applying the label stops the dispatcher
  // from spending another reviewer, so a revision cannot be dispatched for review after it was rejected
  // (rfcclub/anima#780 review).
  if (decision.status !== "waiting") return null;
  const eligible = new Set(eligibleRoster(reviewers.map((r) => r.login), authorLogin).map((login) => login.toLowerCase()));
  return reviewers.find((reviewer) => eligible.has(reviewer.login.toLowerCase())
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
 * The label alone never admits work: it names no text, and the comments that say who approved what can be removed.
 * An owner's hand label is evidence through the workflow's own per-revision grant (`ownerGranted`), so nothing is lost
 * by refusing a label with no review evidence at all: deleting the workflow's button (or its audit comment) does not
 * turn the label into an approval (#780 review).
 */
export function workApproved(input: {
  comments: readonly IntentComment[];
  revision: string;
  authorLogin: string;
  reviewers: readonly string[];
  labelled: boolean;
}): boolean {
  if (!input.labelled) return false;
  // The owner's latest choice for this revision decides: a removal followed by a hand re-apply is a grant, and a grant
  // followed by a removal is a veto.
  const ownerLast = labelTransitions(input.comments)
    .filter((entry) => entry.revision === input.revision && (entry.kind === "grant" || entry.kind === "veto"))
    .at(-1);
  if (ownerLast?.kind === "veto") return false;
  if (ownerLast?.kind === "grant") return true;
  const decision = evaluateRevision(input);
  // One decision rule: an objection standing on this text ends the revision, so it refuses work exactly as it refuses
  // a further reviewer. A label the workflow applied before the reviewer said "not ready" does not outrank the
  // reviewer who withdrew the approval it was applied for (rfcclub/anima#780 review).
  if (decision.status === "not-ready") return false;
  if (decision.status === "approved") return true;
  // The workflow judges the quorum against the default-branch roster, which can be wider than the roster this caller
  // holds (the work lane's own reviewers). Its applied marker for this exact text, together with a quorum of approvals
  // still standing on that text from logins other than the author, is the same evidence read against that wider roster
  // (#1263 review). The marker alone is never enough: with the approvals gone it admits nothing.
  if (workflowApplied(input.comments, input.revision)) {
    const author = input.authorLogin.toLowerCase();
    const standing = new Set(
      approvedLogins(input.comments, input.revision).map((login) => login.toLowerCase()).filter((login) => login !== author),
    );
    if (standing.size >= INTENT_QUORUM) return true;
  }
  // Nothing else admits work. A label is not evidence by itself: it names no text, and the comments that would say
  // who approved what can be removed, so falling back to "the label is on and nothing contradicts it" would let a
  // label with no review evidence at all start work — and let whoever can touch a label or a comment forge an
  // approval (#780 review). An owner's own hand label is not lost by this: the workflow records that transition as a
  // per-revision grant (`ownerGranted` above), which is evidence bound to the text it approves.
  return false;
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
    reason: "no-quorum" | "already-approved" | "owner-label" | "owner-veto" | "withdrawn" | "objection";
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
  // One decision rule, both paths: a "not ready" standing on this text ends the revision here exactly as it stops the
  // dispatcher from spending another reviewer, so reconciliation can never apply the label to text a reviewer rejected
  // (rfcclub/anima#780 review). The owner's own choices above still win.
  if (decision.status === "not-ready") {
    // The workflow's own label for this revision is visible evidence that contradicts "the first not ready ends the
    // revision". Withdraw it so the issue state and the label stay consistent.
    if (last?.kind === "applied") return { action: "withdraw", revision, previous: revision };
    return { action: "none", reason: "objection" };
  }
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
  // The workflow applied the label for this very text, and the quorum no longer holds (a reviewer edited its approval
  // away): the label rests on approvals that are gone, so the workflow withdraws its own label. A label removed by hand
  // is handled above (not labelled) and is not restored.
  if (last?.kind === "applied") return { action: "withdraw", revision, previous: revision };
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
    // YAML allows a scalar to be quoted (`- login: "<app>[bot]"`); the quotes are syntax, not part of the login,
    // and a quote left in never matches the login GitHub reports (#780 review).
    const unquote = (value: string | undefined): string | undefined =>
      value?.replace(/^["']+/, "").replace(/["']+$/, "") || undefined;
    const login = unquote(named?.[1]) ?? unquote(entry?.[1]);
    if (login && !out.some((seen) => seen.toLowerCase() === login.toLowerCase())) out.push(login);
  }
  return out;
}

/**
 * The decision this reviewer has recorded for `revision`: its latest approval record or "not ready" comment.
 * Null when it has not answered yet.
 */
export function reviewerDecision(
  comments: readonly IntentComment[],
  revision: string,
  login: string,
): { verdict: "approved"; url?: string } | { verdict: "objection"; url?: string } | null {
  const entry = latestDecisions(comments, revision).get(login.toLowerCase());
  if (!entry) return null;
  const url = entry.comment.url ? { url: entry.comment.url } : {};
  return entry.verdict === "approved" ? { verdict: "approved", ...url } : { verdict: "objection", ...url };
}
