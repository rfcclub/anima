import { describe, expect, test } from "bun:test";

import {
  approvedLogins,
  approvalMarker,
  INTENT_QUORUM,
  labelAction,
  nextIntentReviewer,
  objection,
  parseActorLogins,
  quorumReached,
  revisionMarker,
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

const verdict = (revision: string, author: string, text = "Not ready: the scope is still open"): IntentComment => ({
  id: 9, author, body: `${text}\n\n${revisionMarker(revision)}`, url: "https://github.com/rfcclub/anima/issues/7#issuecomment-9",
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

  test("only a reviewer's marked comment on this revision is an objection", () => {
    const comments = [approvalOf(REV_A, REVIEWERS[0]!), verdict(REV_B, REVIEWERS[1]!)];
    expect(objection(comments, REV_A, REVIEWERS)).toBeNull();
    expect(objection(comments, REV_B, REVIEWERS)?.author).toBe(REVIEWERS[1]!);
    // A stranger's comment spends nobody's time.
    expect(objection([verdict(REV_A, "someone")], REV_A, REVIEWERS)).toBeNull();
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

  test("a label already on the current quorum is left alone", () => {
    expect(labelAction({ ...base, labels: ["orca:approved"], comments: twoApprovals, revision: REV_A }))
      .toEqual({ action: "none", reason: "already-approved" });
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
});
