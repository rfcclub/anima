import { describe, expect, test } from "bun:test";

import {
  approvedLogins,
  approvalMarker,
  eligibleRoster,
  evaluateRevision,
  joinRosters,
  objectionMarker,
  noteMarker,
  approvalRecord,
  INTENT_QUORUM,
  labelAction,
  nextIntentReviewer,
  objection,
  parseActorLogins,
  quorumReached,
  revisionMarker,
  reviewerDecision,
  ownerGrantLabelMarker,
  ownerVetoLabelMarker,
  appliedLabelMarker,
  withdrawnLabelMarker,
  workApproved,
  type IntentComment,
} from "../../src/mesh-jobs/intent-quorum";

const REV_A = "aaaaaaaabbbb";
const REV_B = "bbbbbbbbcccc";
const BOT = "github-actions[bot]";
const REVIEWERS = ["jade-gotako[bot]", "pia-gotako[bot]", "cleo-gotako[bot]"];

const box = (body = "- [ ] Approve", author = BOT): IntentComment => ({
  id: 1, author, body: `<!-- orca-approve -->\n${body}`, url: "https://github.com/rfcclub/anima/issues/7#issuecomment-1",
});

/** A reviewer's own approval of a revision: its own comment, which GitHub attributes to that account (#780). */
const approvalOf = (revision: string, login: string): IntentComment => ({
  id: 3, author: login, body: `Approved.\n\n${approvalMarker(revision, login)}`,
  url: "https://github.com/rfcclub/anima/issues/7#issuecomment-3",
});

/** A legacy shared-box marker naming a login inside a body some other account wrote. */
const legacyBody = (revision: string, login: string): string =>
  `Approved.\n\n<!-- anima-review-approval:${revision} by:${login} -->`;

/** A reviewer's own "not ready" verdict: its own comment carrying the objection record for the revision (#780). */
const verdict = (revision: string, author: string, text = "Not ready: the scope is still open"): IntentComment => ({
  id: 9, author, body: `${text}\n\n${revisionMarker(revision)}\n${objectionMarker(revision)}`,
  url: "https://github.com/rfcclub/anima/issues/7#issuecomment-9",
});

describe("intent quorum: what a revision carries", () => {
  test("an approval counts only for the revision it names", () => {
    const comments = [approvalOf(REV_A, REVIEWERS[0]!)];
    expect(approvedLogins(comments, REV_A)).toEqual([REVIEWERS[0]!]);
    expect(approvedLogins(comments, REV_B)).toEqual([]);
    expect(quorumReached(comments, REV_A)).toBe(false);
  });

  test("two distinct reviewers on the current revision reach the quorum", () => {
    const comments = [approvalOf(REV_A, REVIEWERS[0]!), approvalOf(REV_A, REVIEWERS[1]!)];
    expect(approvedLogins(comments, REV_A)).toEqual([REVIEWERS[0]!, REVIEWERS[1]!]);
    expect(quorumReached(comments, REV_A)).toBe(true);
    expect(INTENT_QUORUM).toBe(2);
  });

  test("the same reviewer recorded twice is one approval", () => {
    const comments = [approvalOf(REV_A, REVIEWERS[0]!), approvalOf(REV_A, REVIEWERS[0]!.toUpperCase())];
    expect(approvedLogins(comments, REV_A)).toHaveLength(1);
  });

  test("a marker naming another account records nothing: the comment's own author is the vote", () => {
    const comments = [{ id: 1, author: REVIEWERS[1]!, body: legacyBody(REV_A, REVIEWERS[0]!) }];
    expect(approvedLogins(comments, REV_A)).toEqual([]);
  });

  test("a legacy approval whose by: login differs in case from the stored login still counts (#780 review)", () => {
    // The marker regex compares logins lower-cased; the record lookup must not be the stricter of the two.
    const comments = [{ id: 1, author: REVIEWERS[0]!, body: legacyBody(REV_A, REVIEWERS[0]!.toUpperCase()) }];
    expect(reviewerDecision(comments, REV_A, REVIEWERS[0]!)).toMatchObject({ verdict: "approved" });
    expect(approvalRecord(comments, REV_A, REVIEWERS[0]!)).not.toBeNull();
  });

  test("only a reviewer's marked comment on this revision is an objection", () => {
    const comments = [approvalOf(REV_A, REVIEWERS[0]!), verdict(REV_B, REVIEWERS[1]!)];
    expect(objection(comments, REV_A, REVIEWERS)).toBeNull();
    expect(objection(comments, REV_B, REVIEWERS)?.author).toBe(REVIEWERS[1]!);
    // A stranger's comment spends nobody's time.
    expect(objection([verdict(REV_A, "someone")], REV_A, REVIEWERS)).toBeNull();
  });
});

describe("intent quorum: the objection a reviewer already left still stands", () => {
  // Before the note marker existed, a reviewer's "not ready" was its own comment carrying only the revision marker.
  // Those verdicts must keep ending their revision, or the upgrade would spend a second reviewer on a revision a
  // reviewer had already rejected — the very waste rfcclub/anima#780 removes (#780 review).
  const legacyVerdict = (revision: string, author: string): IntentComment => ({
    id: 11, author, body: `Not ready: no concrete change.\n\n${revisionMarker(revision)}`,
    url: "https://github.com/rfcclub/anima/issues/7#issuecomment-11",
  });

  test("a comment that only names the revision is that reviewer's not-ready", () => {
    const comments = [legacyVerdict(REV_A, REVIEWERS[0]!)];
    expect(objection(comments, REV_A, REVIEWERS)?.author).toBe(REVIEWERS[0]!);
    expect(reviewerDecision(comments, REV_A, REVIEWERS[0]!)).toMatchObject({ verdict: "objection" });
    const base = { reviewers: REVIEWERS.map((login, i) => ({ login, meshId: `r${i}` })), authorLogin: "rfcclub" };
    expect(nextIntentReviewer({ ...base, comments, revision: REV_A })).toBeNull();
  });

  test("a new ordinary comment says so with its note marker, so it is no verdict", () => {
    const note = (revision: string, author: string): IntentComment => ({
      id: 12, author, body: `Which scope did you mean?\n\n${revisionMarker(revision)}\n${noteMarker(revision)}`,
    });
    const comments = [note(REV_A, REVIEWERS[0]!)];
    expect(objection(comments, REV_A, REVIEWERS)).toBeNull();
    expect(reviewerDecision(comments, REV_A, REVIEWERS[0]!)).toBeNull();
  });

  test("a quoted approval marker never turns a not-ready into an approval (#783 review)", () => {
    // The body of a verdict comment is model-supplied and may quote issue text. A "not ready" comment that happens to
    // quote an approval marker must stay an objection: the objection marker outranks the approval one.
    const quoted: IntentComment = {
      id: 13, author: REVIEWERS[0]!,
      body: `Not ready: the quoted marker ${approvalMarker(REV_A)} is issue text, not my decision.\n\n${revisionMarker(REV_A)}\n${objectionMarker(REV_A)}`,
    };
    expect(reviewerDecision([quoted], REV_A, REVIEWERS[0]!)?.verdict).toBe("objection");
    expect(approvedLogins([quoted], REV_A)).toEqual([]);
    expect(objection([quoted], REV_A, REVIEWERS)?.author).toBe(REVIEWERS[0]!);
  });

  test("a quoted note marker never masks a not-ready (#783 review)", () => {
    const quoted: IntentComment = {
      id: 14, author: REVIEWERS[0]!,
      body: `Not ready: ${noteMarker(REV_A)} is quoted issue text.\n\n${objectionMarker(REV_A)}`,
    };
    expect(reviewerDecision([quoted], REV_A, REVIEWERS[0]!)?.verdict).toBe("objection");
  });
});

describe("intent quorum: a reviewer's latest word wins (#780 review)", () => {
  const approveOf = (revision: string, login: string, id = 4): IntentComment => ({
    id, author: login, body: `Approved.\n\n${approvalMarker(revision, login)}`,
    url: "https://github.com/rfcclub/anima/issues/7#issuecomment-4",
  });

  test("an objection a reviewer later replaced with an approval no longer ends the revision", () => {
    const comments = [verdict(REV_A, REVIEWERS[0]!), approveOf(REV_A, REVIEWERS[0]!)];
    expect(objection(comments, REV_A, REVIEWERS)).toBeNull();
    expect(approvedLogins(comments, REV_A)).toEqual([REVIEWERS[0]!]);
    expect(reviewerDecision(comments, REV_A, REVIEWERS[0]!)).toMatchObject({ verdict: "approved" });
  });

  test("an approval a reviewer later withdrew no longer counts toward the quorum", () => {
    const comments = [approveOf(REV_A, REVIEWERS[0]!), verdict(REV_A, REVIEWERS[0]!)];
    expect(approvedLogins(comments, REV_A)).toEqual([]);
    expect(approvalRecord(comments, REV_A, REVIEWERS[0]!)).toBeNull();
    expect(reviewerDecision(comments, REV_A, REVIEWERS[0]!)).toMatchObject({ verdict: "objection" });
    // The objection that is still standing is the one that ends the revision, with its own URL.
    expect(objection(comments, REV_A, REVIEWERS)?.author).toBe(REVIEWERS[0]!);
  });

  test("the edit of one comment changes that reviewer's decision; the other reviewer's is untouched", () => {
    const approvedBy = (body: string, id: number): IntentComment => ({ id, author: REVIEWERS[0]!, body });
    const comments = [
      approvedBy(`Not ready: scope.\n\n${revisionMarker(REV_A)}\n${objectionMarker(REV_A)}`, 1),
      approveOf(REV_A, REVIEWERS[1]!),
    ];
    expect(objection(comments, REV_A, REVIEWERS)?.author).toBe(REVIEWERS[0]!);
    // The same comment id, edited to an approval: its marker is what changed, not its position in the list.
    const edited = [approvedBy(`Approved after all.\n\n${approvalMarker(REV_A, REVIEWERS[0]!)}`, 1), comments[1]!];
    expect(objection(edited, REV_A, REVIEWERS)).toBeNull();
    expect(approvedLogins(edited, REV_A)).toEqual([REVIEWERS[0]!, REVIEWERS[1]!]);
  });
});

describe("intent quorum: one reviewer at a time", () => {
  test("the first reviewer is dispatched, and nobody else while it has not answered", () => {
    const base = { reviewers: REVIEWERS.map((login, i) => ({ login, meshId: `r${i}` })), authorLogin: "rfcclub" };
    const first = nextIntentReviewer({ ...base, comments: [], revision: REV_A });
    expect(first?.login).toBe(REVIEWERS[0]!);
    // A replay of the same revision picks the same reviewer: a second reviewer is not dispatched meanwhile.
    expect(nextIntentReviewer({ ...base, comments: [], revision: REV_A })).toEqual(first);
  });

  test("a not-ready verdict ends the revision: no further reviewer", () => {
    const base = { reviewers: REVIEWERS.map((login, i) => ({ login, meshId: `r${i}` })), authorLogin: "rfcclub" };
    expect(nextIntentReviewer({ ...base, comments: [verdict(REV_A, REVIEWERS[0]!)], revision: REV_A })).toBeNull();
    // The next revision starts again with one reviewer.
    expect(nextIntentReviewer({ ...base, comments: [verdict(REV_A, REVIEWERS[0]!)], revision: REV_B })?.login).toBe(REVIEWERS[0]!);
  });

  test("the next reviewer is the first who has not approved and is not the author", () => {
    const base = {
      reviewers: [{ login: "author[bot]", meshId: "a" }, ...REVIEWERS.map((login, i) => ({ login, meshId: `r${i}` }))],
      authorLogin: "author[bot]",
    };
    const one = [approvalOf(REV_B, REVIEWERS[0]!)];
    expect(nextIntentReviewer({ ...base, comments: one, revision: REV_B })?.login).toBe(REVIEWERS[1]!);
    const two = [...one, approvalOf(REV_B, REVIEWERS[1]!)];
    expect(nextIntentReviewer({ ...base, comments: two, revision: REV_B })).toBeNull();
  });

  test("an approval on an older revision does not stand in for this one", () => {
    const base = { reviewers: REVIEWERS.map((login, i) => ({ login, meshId: `r${i}` })), authorLogin: "rfcclub" };
    const one = [approvalOf(REV_A, REVIEWERS[0]!)];
    expect(nextIntentReviewer({ ...base, comments: one, revision: REV_B })?.login).toBe(REVIEWERS[0]!);
  });

  test("the author's own not-ready comment ends nothing: the author is never a reviewer (#780 review)", () => {
    // The owner is on the reviewer roster (openspec/actors.yaml), so a "not ready" comment of its own carries the
    // revision marker too. The author is never dispatched for review, so its verdict is no reviewer's objection: it
    // must not spend the one reviewer this revision is entitled to.
    const base = {
      reviewers: [{ login: "rfcclub", meshId: "owner" }, ...REVIEWERS.map((login, i) => ({ login, meshId: `r${i}` }))],
      authorLogin: "rfcclub",
    };
    const comments = [verdict(REV_A, "rfcclub")];
    expect(nextIntentReviewer({ ...base, comments, revision: REV_A })?.login).toBe(REVIEWERS[0]!);
    expect(labelAction({
      label: "orca:approved", authorLogin: "rfcclub", reviewers: base.reviewers.map((r) => r.login),
      title: "Intent", body: "BODY", labels: [], comments, revision: REV_A,
    })).toEqual({ action: "none", reason: "no-quorum" });
  });
});

describe("intent label: the workflow applies it, a quorum or an owner removes it", () => {
  const base = {
    label: "orca:approved", authorLogin: "rfcclub", reviewers: REVIEWERS,
    title: "Intent", body: "BODY",
  };
  const twoApprovals: IntentComment[] = [
    approvalOf(REV_A, REVIEWERS[0]!),
    approvalOf(REV_A, REVIEWERS[1]!),
  ];

  test("a quorum on the current revision applies the label", () => {
    expect(labelAction({ ...base, labels: ["orca:intent"], comments: twoApprovals, revision: REV_A }))
      .toEqual({ action: "apply", revision: REV_A, approvers: [REVIEWERS[0]!, REVIEWERS[1]!] });
    expect(labelAction({ ...base, labels: ["orca:intent"], comments: twoApprovals, revision: REV_B }))
      .toEqual({ action: "none", reason: "no-quorum" });
  });

  test("one approval applies nothing: the label needs the quorum, not a tick", () => {
    expect(labelAction({ ...base, labels: ["orca:intent"], comments: [twoApprovals[0]!], revision: REV_A }))
      .toEqual({ action: "none", reason: "no-quorum" });
  });

  test("the author of the intent never counts toward its quorum", () => {
    const comments = [
      approvalOf(REV_A, REVIEWERS[0]!),
      approvalOf(REV_A, REVIEWERS[1]!),
    ];
    expect(labelAction({ ...base, authorLogin: REVIEWERS[1]!, labels: [], comments, revision: REV_A }))
      .toEqual({ action: "none", reason: "no-quorum" });
  });

  test("a stranger's marker approves nothing", () => {
    const comments = [
      approvalOf(REV_A, REVIEWERS[0]!),
      approvalOf(REV_A, "stranger[bot]"),
    ];
    expect(labelAction({ ...base, labels: [], comments, revision: REV_A })).toEqual({ action: "none", reason: "no-quorum" });
  });

  test("a label the workflow applied for this revision and the quorum still carries is left alone", () => {
    const applied: IntentComment[] = [
      ...twoApprovals,
      { id: 5, author: BOT, body: `Approved by reviewers.\n\n${appliedLabelMarker(REV_A)}` },
    ];
    expect(labelAction({ ...base, labels: ["orca:approved"], comments: applied, revision: REV_A }))
      .toEqual({ action: "none", reason: "already-approved" });
  });

  test("a label carried over from an older revision is re-recorded for the revision that has the quorum", () => {
    // The workflow applied the label for REV_A and missed the edit to REV_B; the reviewers have since approved
    // REV_B. The label on the issue names REV_A, so it does not authorise work on REV_B: the quorum on REV_B is what
    // the label must name, so the workflow records that revision as the one the label stands for (#780).
    const comments: IntentComment[] = [
      ...twoApprovals,
      { id: 5, author: BOT, body: `Approved by reviewers.\n\n${appliedLabelMarker(REV_A)}` },
      approvalOf(REV_B, REVIEWERS[0]!), approvalOf(REV_B, REVIEWERS[1]!),
    ];
    expect(labelAction({ ...base, labels: ["orca:approved"], comments, revision: REV_B }))
      .toEqual({ action: "apply", revision: REV_B, approvers: [REVIEWERS[0]!, REVIEWERS[1]!] });
    // With that provenance recorded, the same state is left alone.
    const recorded: IntentComment[] = [
      ...comments,
      { id: 6, author: BOT, body: `Approved by reviewers.\n\n${appliedLabelMarker(REV_B)}` },
    ];
    expect(labelAction({ ...base, labels: ["orca:approved"], comments: recorded, revision: REV_B }))
      .toEqual({ action: "none", reason: "already-approved" });
  });

  test("a quorum does not claim a label the workflow never applied: the owner's own label stays the owner's", () => {
    // No workflow transition anywhere: the label came from the owner. A quorum must not turn it into the workflow's
    // own, because then a later edit would let the workflow withdraw a label a person applied (#780).
    expect(labelAction({ ...base, labels: ["orca:approved"], comments: [...twoApprovals], revision: REV_A }))
      .toEqual({ action: "none", reason: "owner-label" });
  });

  test("an edit after approval withdraws the workflow's label, once", () => {
    const applied: IntentComment[] = [
      ...twoApprovals,
      { id: 5, author: BOT, body: `<!-- anima-intent-approved:${REV_A} -->\nApproved by reviewers.` },
    ];
    expect(labelAction({ ...base, labels: ["orca:approved"], comments: applied, revision: REV_B }))
      .toEqual({ action: "withdraw", revision: REV_B, previous: REV_A });
    const withdrawn: IntentComment[] = [
      ...applied,
      { id: 6, author: BOT, body: `<!-- anima-intent-unapproved:${REV_B} -->\nThe intent changed.` },
    ];
    expect(labelAction({ ...base, labels: ["orca:approved"], comments: withdrawn, revision: REV_B }))
      .toEqual({ action: "none", reason: "withdrawn" });
  });

  test("a label the owner applied by hand is never withdrawn by the workflow", () => {
    expect(labelAction({ ...base, labels: ["orca:approved"], comments: [], revision: REV_A }))
      .toEqual({ action: "none", reason: "owner-label" });
  });

  const workflowNote = (marker: string): IntentComment => ({ id: 8, author: BOT, body: `note\n\n${marker}` });

  test("the workflow's own withdrawal for an edited text is not repeated, but a fresh quorum applies the label", () => {
    // The workflow applied the label for REV_A, the intent was edited to REV_B, so the workflow withdrew its own
    // label and recorded that. The withdrawal is the workflow's, not the owner's, so the new revision's reviewers can
    // still approve it: the label is applied once more rather than the revision stalling for ever.
    const comments: IntentComment[] = [
      ...twoApprovals,
      workflowNote(appliedLabelMarker(REV_A)),
      workflowNote(withdrawnLabelMarker(REV_B)),
    ];
    expect(labelAction({ ...base, labels: ["orca:intent"], comments, revision: REV_B }))
      .toEqual({ action: "none", reason: "no-quorum" });
    const requorum: IntentComment[] = [...comments, approvalOf(REV_B, REVIEWERS[0]!), approvalOf(REV_B, REVIEWERS[1]!)];
    expect(labelAction({ ...base, labels: ["orca:intent"], comments: requorum, revision: REV_B }))
      .toEqual({ action: "apply", revision: REV_B, approvers: [REVIEWERS[0]!, REVIEWERS[1]!] });
  });

  test("the owner's removal is durable: a later run does not restore the label, even at quorum", () => {
    // The owner removed the label by hand (its authenticated transition), and the reviewers approve afterwards.
    const comments: IntentComment[] = [
      ...twoApprovals,
      workflowNote(appliedLabelMarker(REV_A)),
      workflowNote(ownerVetoLabelMarker(REV_B)),
      approvalOf(REV_B, REVIEWERS[0]!), approvalOf(REV_B, REVIEWERS[1]!),
    ];
    expect(labelAction({ ...base, labels: ["orca:intent"], comments, revision: REV_B }))
      .toEqual({ action: "none", reason: "owner-veto" });
  });

  test("the owner removing a workflow-applied label records a veto that always wins", () => {
    const comments: IntentComment[] = [
      ...twoApprovals,
      workflowNote(appliedLabelMarker(REV_A)),
      workflowNote(ownerVetoLabelMarker(REV_A)),
    ];
    expect(labelAction({ ...base, labels: ["orca:intent"], comments, revision: REV_A }))
      .toEqual({ action: "none", reason: "owner-veto" });
    // The quorum does not restore it either.
    expect(labelAction({ ...base, labels: ["orca:intent"], comments, revision: REV_A }))
      .not.toEqual({ action: "apply", revision: REV_A, approvers: [REVIEWERS[0]!, REVIEWERS[1]!] });
  });

  test("a label the owner re-applied after a workflow grant is the owner's own and is never withdrawn", () => {
    // Grant for REV_A, the workflow withdrew it for REV_B, then the owner applied it again for REV_B.
    const comments: IntentComment[] = [
      ...twoApprovals,
      workflowNote(appliedLabelMarker(REV_A)),
      workflowNote(withdrawnLabelMarker(REV_B)),
      workflowNote(ownerGrantLabelMarker(REV_B)),
    ];
    expect(labelAction({ ...base, labels: ["orca:approved"], comments, revision: REV_B }))
      .toEqual({ action: "none", reason: "owner-label" });
    // An edit after that leaves an owner's label: it is not the workflow's to withdraw.
    expect(labelAction({ ...base, labels: ["orca:approved"], comments, revision: "ccccccccdddd" }))
      .not.toMatchObject({ action: "withdraw" });
  });

  test("a label left behind by an edit authorises no work for the new revision", () => {
    // The workflow applied the label for REV_A; the issue was then edited to REV_B, whose quorum is not there yet.
    const comments: IntentComment[] = [
      ...twoApprovals,
      workflowNote(appliedLabelMarker(REV_A)),
    ];
    const input = { comments, authorLogin: "rfcclub", reviewers: REVIEWERS, labelled: true };
    expect(workApproved({ ...input, revision: REV_A })).toBe(true);
    expect(workApproved({ ...input, revision: REV_B })).toBe(false);
  });

  test("the owner's own grant, or a fresh quorum, admits work for the new revision", () => {
    const comments: IntentComment[] = [workflowNote(appliedLabelMarker(REV_A))];
    const input = { comments, authorLogin: "rfcclub", reviewers: REVIEWERS, labelled: true };
    expect(workApproved({ ...input, revision: REV_B })).toBe(false);
    const granted = [...comments, workflowNote(ownerGrantLabelMarker(REV_B))];
    expect(workApproved({ ...input, comments: granted, revision: REV_B })).toBe(true);
    const requorum = [...comments, approvalOf(REV_B, REVIEWERS[0]!), approvalOf(REV_B, REVIEWERS[1]!)];
    expect(workApproved({ ...input, comments: requorum, revision: REV_B })).toBe(true);
    // An owner veto on the revision still refuses it, whatever the quorum says.
    const vetoed = [...requorum, workflowNote(ownerVetoLabelMarker(REV_B))];
    expect(workApproved({ ...input, comments: vetoed, revision: REV_B })).toBe(false);
    // A hand re-apply after the removal is the owner's latest choice and admits the revision again.
    const regranted = [...vetoed, workflowNote(ownerGrantLabelMarker(REV_B))];
    expect(workApproved({ ...input, comments: regranted, revision: REV_B })).toBe(true);
  });
});

describe("intent label: the owner's own choice is durable provenance (#780)", () => {
  const base = {
    label: "orca:approved", authorLogin: "rfcclub", reviewers: REVIEWERS,
    title: "Intent", body: "BODY",
  };
  const twoApprovals: IntentComment[] = [approvalOf(REV_A, REVIEWERS[0]!), approvalOf(REV_A, REVIEWERS[1]!)];
  const applied: IntentComment = { id: 5, author: BOT, body: `Approved.\n\n<!-- anima-intent-approved:${REV_A} -->` };

  test("the owner removed the label: a replay does not restore it", () => {
    const vote = (kind: "veto" | "grant"): IntentComment => ({ id: 6, author: BOT, body: kind === "veto"
      ? `Removed by hand.\n\n${ownerVetoLabelMarker(REV_A)}`
      : `Applied by hand.\n\n${ownerGrantLabelMarker(REV_A)}` });
    const removed = [...twoApprovals, applied, vote("veto")];
    expect(labelAction({ ...base, labels: [], comments: removed, revision: REV_A }))
      .toEqual({ action: "none", reason: "owner-veto" });
  });

  test("the owner re-applied the label after the workflow already withdrew one: it is never withdrawn again", () => {
    const withdrawn: IntentComment = { id: 7, author: BOT, body: `Changed.\n\n<!-- anima-intent-unapproved:${REV_A} -->` };
    const grant: IntentComment = { id: 8, author: BOT, body: `By hand.\n\n${ownerGrantLabelMarker(REV_A)}` };
    // An older workflow grant exists, and the owner then applied the label for this revision by hand.
    expect(labelAction({ ...base, labels: ["orca:approved"], comments: [applied, withdrawn, grant], revision: REV_A }))
      .toEqual({ action: "none", reason: "owner-label" });
  });

  test("an edit after the owner's own grant leaves the owner's label alone: the workflow never withdraws it", () => {
    // The owner's label for REV_A is still on the issue after an edit to REV_B. The workflow does not touch a label
    // the owner applied; the new revision simply authorises no work until it is approved (see workApproved below).
    const grant: IntentComment = { id: 8, author: BOT, body: `By hand.\n\n${ownerGrantLabelMarker(REV_A)}` };
    expect(labelAction({ ...base, labels: ["orca:approved"], comments: [grant], revision: REV_B }))
      .toEqual({ action: "none", reason: "owner-label" });
  });
});

describe("work admission: the label must name this revision (#780)", () => {
  const base = { authorLogin: "rfcclub", reviewers: REVIEWERS, labelled: true };

  test("a bare label is never evidence, even with no comments at all (#780 review)", () => {
    // The label names no text, and comments can be deleted. A label with no review evidence at all must not start
    // work: otherwise deleting the workflow's button (or every comment) turns the label into an approval.
    expect(workApproved({ ...base, comments: [], revision: REV_A })).toBe(false);
    expect(workApproved({ ...base, comments: [], revision: REV_A, labelled: false })).toBe(false);
  });

  test("deleting the workflow's button does not turn a leftover label into an approval (#780 review)", () => {
    // A quorum approved REV_A and the workflow applied the label; the button and the audit comment are then removed
    // by hand, leaving the label and nothing else. The label still names no text, so it authorises no work.
    expect(workApproved({ ...base, comments: [], revision: REV_A })).toBe(false);
    // The owner's own hand label is still honoured through the workflow's recorded grant for this revision.
    const grant: IntentComment[] = [{ id: 8, author: BOT, body: `By hand.\n\n${ownerGrantLabelMarker(REV_A)}` }];
    expect(workApproved({ ...base, comments: grant, revision: REV_A })).toBe(true);
  });

  test("once the workflow is watching the issue, the label must name this revision", () => {
    // The workflow posts its approval box on every intent it sees. From then on a label with no evidence for this
    // exact text starts nothing: an edit can land after the workflow's last look.
    expect(workApproved({ ...base, comments: [box()], revision: REV_A })).toBe(false);
    const older = [
      box(), approvalOf(REV_B, REVIEWERS[0]!), approvalOf(REV_B, REVIEWERS[1]!),
      { id: 9, author: BOT, body: `note\n\n${appliedLabelMarker(REV_B)}` },
    ];
    expect(workApproved({ ...base, comments: older, revision: REV_A })).toBe(false);
    expect(workApproved({ ...base, comments: older, revision: REV_B })).toBe(true);
    // The applied marker alone is provenance, not approval: with the quorum gone the label admits nothing (#1263).
    const gone = [box(), { id: 9, author: BOT, body: `note\n\n${appliedLabelMarker(REV_B)}` }];
    expect(workApproved({ ...base, comments: gone, revision: REV_B })).toBe(false);
  });

  test("a quorum the workflow counted with a wider roster still admits the work (#1263)", () => {
    const comments = [
      box(), approvalOf(REV_A, REVIEWERS[0]!), approvalOf(REV_A, "branch-only-reviewer"),
      { id: 9, author: BOT, body: `Approved.\n\n${appliedLabelMarker(REV_A)}` },
    ];
    expect(workApproved({ ...base, comments, revision: REV_A })).toBe(true);
    expect(workApproved({ ...base, comments: comments.filter((c) => c.id !== 9), revision: REV_A })).toBe(false);
  });

  test("a quorum that no longer holds withdraws the workflow's own label (#1263)", () => {
    const comments = [
      approvalOf(REV_A, REVIEWERS[0]!), { id: 5, author: BOT, body: `Approved.\n\n${appliedLabelMarker(REV_A)}` },
    ];
    expect(labelAction({
      label: "orca:approved", authorLogin: "rfcclub", reviewers: REVIEWERS, title: "Intent", body: "BODY",
      labels: ["orca:approved"], comments, revision: REV_A,
    })).toEqual({ action: "withdraw", revision: REV_A, previous: REV_A });
  });

  test("a quorum on this text admits the work", () => {
    const comments = [approvalOf(REV_A, REVIEWERS[0]!), approvalOf(REV_A, REVIEWERS[1]!)];
    expect(workApproved({ ...base, comments, revision: REV_A })).toBe(true);
  });

  test("the workflow's own grant for this text admits the work while the quorum holds; for older text it does not", () => {
    const applied: IntentComment[] = [
      approvalOf(REV_A, REVIEWERS[0]!), approvalOf(REV_A, REVIEWERS[1]!),
      { id: 5, author: BOT, body: `Approved.\n\n<!-- anima-intent-approved:${REV_A} -->` },
    ];
    expect(workApproved({ ...base, comments: applied, revision: REV_A })).toBe(true);
    expect(workApproved({ ...base, comments: applied, revision: REV_B })).toBe(false);
  });

  test("the owner's revision-scoped grant admits the work, and its veto refuses it", () => {
    const grant: IntentComment[] = [{ id: 8, author: BOT, body: `By hand.\n\n${ownerGrantLabelMarker(REV_A)}` }];
    expect(workApproved({ ...base, comments: grant, revision: REV_A })).toBe(true);
    const veto: IntentComment[] = [...grant, { id: 9, author: BOT, body: `Off.\n\n${ownerVetoLabelMarker(REV_A)}` }];
    expect(workApproved({ ...base, comments: veto, revision: REV_A })).toBe(false);
  });

  test("no label, no work, whatever the evidence", () => {
    const comments = [approvalOf(REV_A, REVIEWERS[0]!), approvalOf(REV_A, REVIEWERS[1]!)];
    expect(workApproved({ ...base, comments, revision: REV_A, labelled: false })).toBe(false);
  });
});

describe("one decision rule for dispatch and label reconciliation (#780 review)", () => {
  const base = {
    label: "orca:approved", authorLogin: "rfcclub", reviewers: REVIEWERS,
    title: "Intent", body: "BODY",
  };

  test("an eligible first not-ready ends the revision in both paths", () => {
    const comments = [verdict(REV_A, REVIEWERS[0]!)];
    // The dispatcher spends nobody else, and reconciliation applies no label: one rule, not two.
    expect(nextIntentReviewer({
      reviewers: REVIEWERS.map((login, i) => ({ login, meshId: `r${i}` })), authorLogin: "rfcclub", comments, revision: REV_A,
    })).toBeNull();
    expect(labelAction({ ...base, labels: ["orca:intent"], comments, revision: REV_A }))
      .toEqual({ action: "none", reason: "objection" });
  });

  test("a not-ready by a login outside the roster ends nothing in either path", () => {
    const comments = [verdict(REV_A, "stranger[bot]")];
    expect(nextIntentReviewer({
      reviewers: REVIEWERS.map((login, i) => ({ login, meshId: `r${i}` })), authorLogin: "rfcclub", comments, revision: REV_A,
    })?.login).toBe(REVIEWERS[0]!);
    expect(labelAction({ ...base, labels: ["orca:intent"], comments, revision: REV_A }))
      .toEqual({ action: "none", reason: "no-quorum" });
  });

  test("the owner's own grant outranks a later not-ready, its veto outranks a quorum", () => {
    const note = (marker: string): IntentComment => ({ id: 21, author: BOT, body: `note\n\n${marker}` });
    const objection = verdict(REV_A, REVIEWERS[0]!);
    expect(labelAction({ ...base, labels: ["orca:approved"], comments: [note(ownerGrantLabelMarker(REV_A)), objection], revision: REV_A }))
      .toEqual({ action: "none", reason: "owner-label" });
  });
});

describe("one canonical eligible roster (#780 review)", () => {
  test("the author is removed once, and a login outside the roster approves or objects nothing", () => {
    // The owner is on both rosters; it never counts, and its own "not ready" is no reviewer's objection.
    const comments = [verdict(REV_A, "rfcclub"), approvalOf(REV_A, "stranger[bot]")];
    const decision = evaluateRevision({ comments, revision: REV_A, authorLogin: "rfcclub", reviewers: ["rfcclub", ...REVIEWERS] });
    expect(decision.status).toBe("waiting");
    expect(decision.approvals).toEqual([]);
  });

  test("the roster is de-duplicated by case and joined from runtime and default-branch lists", () => {
    expect(eligibleRoster(["jade-gotako[bot]", "JADE-gotako[Bot]", "rfcclub"], "rfcclub")).toEqual(["jade-gotako[bot]"]);
    const joined = joinRosters(["jade-gotako[bot]", "rfcclub"], ["pia-gotako[bot]", "rfcclub"], "rfcclub");
    expect(joined.roster).toEqual(["pia-gotako[bot]", "jade-gotako[bot]"]);
    expect(joined.onlyRuntime).toEqual(["jade-gotako[bot]"]);
    expect(joined.onlyBranch).toEqual(["pia-gotako[bot]"]);
  });

  test("a roster that differs between runtime and default branch still decides on the union", () => {
    // Each side counted only its own list before, so a login approving on the branch side was invisible to the runtime
    // side and a revision with its quorum never started. The union counts both; the difference is reported, not silent.
    const joined = joinRosters(["jade-gotako[bot]"], ["pia-gotako[bot]"], "rfcclub");
    const comments = [approvalOf(REV_A, "jade-gotako[bot]"), approvalOf(REV_A, "pia-gotako[bot]")];
    expect(evaluateRevision({ comments, revision: REV_A, authorLogin: "rfcclub", reviewers: joined.roster }).status).toBe("approved");
  });
});

describe("actors.yaml", () => {
  test("the reviewers block is read, and nothing else", () => {
    const text = [
      "# who may approve",
      "reviewers:",
      "  - login: rfcclub",
      "    kind: human",
      "  - jade-gotako[bot]",
      "agents:",
      "  - finn-gotako[bot]",
      "",
    ].join("\n");
    expect(parseActorLogins(text)).toEqual(["rfcclub", "jade-gotako[bot]"]);
  });

  test("an empty or absent file approves nobody", () => {
    expect(parseActorLogins("")).toEqual([]);
    expect(parseActorLogins("reviewers: []")).toEqual([]);
  });

  test("a quoted login is read without its quotes", () => {
    const text = [
      "reviewers:",
      '  - login: "cleo-gotako[bot]"',
      "    kind: agent",
      "  - 'pia-gotako[bot]'",
      "",
    ].join("\n");
    expect(parseActorLogins(text)).toEqual(["cleo-gotako[bot]", "pia-gotako[bot]"]);
  });
});

describe("intent label: a standing objection withdraws a workflow-applied label (#783 review F2)", () => {
  const base = {
    label: "orca:approved", authorLogin: "rfcclub", reviewers: REVIEWERS,
    title: "Intent", body: "BODY",
  };
  const twoApprovals: IntentComment[] = [
    approvalOf(REV_A, REVIEWERS[0]!),
    approvalOf(REV_A, REVIEWERS[1]!),
  ];
  const workflowNote = (marker: string): IntentComment => ({ id: 8, author: BOT, body: `note\n\n${marker}` });

  test("a workflow-applied label is withdrawn when a reviewer's not-ready stands on the same revision", () => {
    // The workflow applied the label for REV_A, then a roster reviewer posted a "not ready" for REV_A. The label is
    // withdrawn so the visible state matches "the first not ready ends the revision" (#783 review F2).
    const applied: IntentComment[] = [
      ...twoApprovals,
      workflowNote(appliedLabelMarker(REV_A)),
      verdict(REV_A, REVIEWERS[0]!),
    ];
    expect(labelAction({ ...base, labels: ["orca:approved"], comments: applied, revision: REV_A }))
      .toEqual({ action: "withdraw", revision: REV_A, previous: REV_A });
  });
});
