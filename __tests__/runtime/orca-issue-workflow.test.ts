import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  appliedLabelMarker,
  approvalMarker,
  APPROVAL_BOX_MARKER,
  INTENT_QUORUM,
  intentRevision,
  ownerGrantLabelMarker,
  ownerVetoLabelMarker,
  objectionMarker,
  revisionMarker,
  TICKED_BOX,
  UNTICKED_BOX,
  type IntentComment,
} from "../../src/mesh-jobs/intent-quorum";
import {
  ACTORS_PATH,
  eventFromPayload,
  runOrcaIssue,
  type IssuePort,
  type WorkflowEvent,
  type WorkflowIssue,
} from "../../.github/scripts/orca-issue";

const BUTTON = `${APPROVAL_BOX_MARKER}\n${UNTICKED_BOX}\n\nA reviewer ticks the box above to approve this issue as the intent of record.`;
const LABEL = "orca:approved";
const OPTIONS = { label: LABEL, botLogin: "github-actions[bot]" };

/** A reviewer's own approval record, which GitHub attributes to that reviewer's account (#780). */
const approvalOf = (revision: string, login: string): IntentComment => ({
  id: 50, author: login, body: `Approved: ready for work.\n\n${approvalMarker(revision, login)}`,
});
const ACTORS = "reviewers:\n  - login: cleo-gotako[bot]\n    kind: agent\n  - login: pia-gotako[bot]\n    kind: agent\n";

/** An in-memory issue: the workflow's writes land here, so a second run sees them and must change nothing. */
class FakePort implements IssuePort {
  commentsList: IntentComment[] = [];
  labels: string[];
  writes: string[] = [];
  private nextId = 100;
  constructor(
    readonly record: WorkflowIssue, comments: IntentComment[] = [], private readonly actors = ACTORS,
    /** The repository owner, as GitHub's own API reports it: the only account whose label event is a hand choice. */
    private readonly owner = "rfcclub",
  ) {
    this.labels = [...record.labels];
    this.commentsList = comments;
  }
  private snapshot(): WorkflowIssue { return { ...this.record, labels: [...this.labels] }; }
  async issue() { return this.snapshot(); }
  async repositoryOwner() { return this.owner; }
  async comments() { return this.commentsList.map((comment) => ({ ...comment })); }
  async defaultBranchFile(path: string) { return path === ACTORS_PATH ? this.actors : null; }
  async createComment(_number: number, body: string) {
    this.writes.push(`comment:${body.split("\n")[0]}`);
    this.commentsList.push({ id: this.nextId++, body, author: "github-actions[bot]" });
  }
  async addLabel(_number: number, label: string) { this.writes.push(`add:${label}`); if (!this.labels.includes(label)) this.labels.push(label); }
  async removeLabel(_number: number, label: string) { this.writes.push(`remove:${label}`); this.labels = this.labels.filter((name) => name !== label); }
}

function issueOf(overrides: Partial<WorkflowIssue> = {}): WorkflowIssue {
  return { number: 7, title: "Intent", body: "BODY", labels: ["orca:intent"], author: "rfcclub", state: "open", ...overrides };
}

const revisionOf = (issue: WorkflowIssue) => intentRevision(issue.title, issue.body);
const opened = (number = 7): WorkflowEvent => ({ kind: "issue", number, sender: "rfcclub" });

describe("orca issue workflow: the approval label", () => {
  test("an opened intent gets one approval button, and no label", async () => {
    const port = new FakePort(issueOf());
    await runOrcaIssue(port, opened(), OPTIONS);
    expect(port.commentsList.filter((comment) => comment.body.includes(APPROVAL_BOX_MARKER))).toHaveLength(1);
    expect(port.labels).toEqual(["orca:intent"]);
  });

  test("the button is posted once, however many events arrive", async () => {
    const port = new FakePort(issueOf());
    await runOrcaIssue(port, opened(), OPTIONS);
    await runOrcaIssue(port, opened(), OPTIONS);
    expect(port.commentsList.filter((comment) => comment.body.includes(APPROVAL_BOX_MARKER))).toHaveLength(1);
  });

  test("one reviewer approval applies nothing: the label needs the quorum", async () => {
    const issue = issueOf();
    const port = new FakePort(issue, [{
      id: 1, author: "github-actions[bot]",
      body: `${BUTTON.replace(UNTICKED_BOX, TICKED_BOX)}\n\n${approvalMarker(revisionOf(issue), "cleo-gotako[bot]")}`,
    }]);
    await runOrcaIssue(port, opened(), OPTIONS);
    expect(port.labels).toEqual(["orca:intent"]);
    expect(port.writes.filter((write) => write.startsWith("add:"))).toEqual([]);
  });

  test(`${INTENT_QUORUM} independent approvals of the current revision apply the label within one run`, async () => {
    const issue = issueOf();
    const revision = revisionOf(issue);
    const port = new FakePort(issue, [approvalOf(revision, "cleo-gotako[bot]"), approvalOf(revision, "pia-gotako[bot]")]);
    const steps = await runOrcaIssue(port, opened(), OPTIONS);
    expect(port.labels).toContain(LABEL);
    expect(steps.some((step) => step.step === "apply")).toBe(true);
  });

  test("an approval of an older revision never counts for the current text", async () => {
    const issue = issueOf();
    const port = new FakePort(issue, [{
      id: 1, author: "github-actions[bot]",
      body: `${BUTTON.replace(UNTICKED_BOX, TICKED_BOX)}\n\n${approvalMarker(intentRevision("Intent", "OLDER"), "cleo-gotako[bot]")}\n\n${approvalMarker(intentRevision("Intent", "OLDER"), "pia-gotako[bot]")}`,
    }]);
    await runOrcaIssue(port, opened(), OPTIONS);
    expect(port.labels).not.toContain(LABEL);
  });

  test("the intent's author never counts toward its quorum", async () => {
    const issue = issueOf({ author: "cleo-gotako[bot]" });
    const revision = revisionOf(issue);
    const port = new FakePort(issue, [approvalOf(revision, "cleo-gotako[bot]"), approvalOf(revision, "pia-gotako[bot]")]);
    await runOrcaIssue(port, opened(), OPTIONS);
    expect(port.labels).not.toContain(LABEL);
  });

  test("an account outside the actor list approves nothing", async () => {
    const issue = issueOf();
    const revision = revisionOf(issue);
    const port = new FakePort(issue, [approvalOf(revision, "cleo-gotako[bot]"), approvalOf(revision, "eve-gotako[bot]")]);
    await runOrcaIssue(port, opened(), OPTIONS);
    expect(port.labels).not.toContain(LABEL);
  });

  test("a lookalike button posted by anyone else records no approval", async () => {
    const issue = issueOf();
    const revision = revisionOf(issue);
    const port = new FakePort(issue, [{
      id: 1, author: "someone-with-write-access",
      body: `${approvalMarker(revision, "cleo-gotako[bot]")}\n\n${approvalMarker(revision, "pia-gotako[bot]")}`,
    }]);
    await runOrcaIssue(port, opened(), OPTIONS);
    expect(port.labels).not.toContain(LABEL);
  });

  test("an issue body cannot forge an approval: markers are read from comments, by the workflow's box only", async () => {
    const issue = issueOf({
      body: `BODY\n\n${BUTTON.replace(UNTICKED_BOX, TICKED_BOX)}\n\n${approvalMarker(intentRevision("Intent", "BODY\n\nx"), "cleo-gotako[bot]")}`,
    });
    const port = new FakePort(issue);
    await runOrcaIssue(port, opened(), OPTIONS);
    expect(port.labels).not.toContain(LABEL);
  });
});

describe("orca issue workflow: the second reviewer's own record", () => {
  test("the second reviewer's own comment completes the quorum and applies the label", async () => {
    // Each reviewer posts its own approval comment, so the second one arrives as a new comment event. The quorum is
    // read from the per-reviewer records, never from a box anyone could rewrite (#780).
    const issue = issueOf();
    const revision = revisionOf(issue);
    const port = new FakePort(issue, [approvalOf(revision, "cleo-gotako[bot]"), approvalOf(revision, "pia-gotako[bot]")]);
    const steps = await runOrcaIssue(port, { kind: "comment-created", number: 7, sender: "pia-gotako[bot]" }, OPTIONS);
    expect(port.labels).toContain(LABEL);
    expect(steps.some((step) => step.step === "apply")).toBe(true);
  });

  test("the first reviewer's comment alone applies nothing", async () => {
    const issue = issueOf();
    const port = new FakePort(issue, [approvalOf(revisionOf(issue), "cleo-gotako[bot]")]);
    await runOrcaIssue(port, { kind: "comment-created", number: 7, sender: "cleo-gotako[bot]" }, OPTIONS);
    expect(port.labels).not.toContain(LABEL);
  });
});

describe("orca issue workflow: an edit after approval", () => {
  async function approved(): Promise<FakePort> {
    const issue = issueOf();
    const revision = revisionOf(issue);
    const port = new FakePort(issue, [approvalOf(revision, "cleo-gotako[bot]"), approvalOf(revision, "pia-gotako[bot]")]);
    await runOrcaIssue(port, opened(), OPTIONS);
    expect(port.labels).toContain(LABEL);
    return port;
  }

  test("the workflow's own label is withdrawn for the new revision, and the label no longer authorises work", async () => {
    const port = await approved();
    port.record.body = "BODY, edited";
    const steps = await runOrcaIssue(port, opened(), OPTIONS);
    expect(port.labels).not.toContain(LABEL);
    expect(steps.some((step) => step.step === "withdraw")).toBe(true);
  });

  test("the withdrawal happens once, and after it the new revision waits for its own reviewers", async () => {
    const port = await approved();
    port.record.body = "BODY, edited";
    await runOrcaIssue(port, opened(), OPTIONS);
    const removals = port.writes.filter((write) => write.startsWith("remove:")).length;
    await runOrcaIssue(port, opened(), OPTIONS);
    expect(port.writes.filter((write) => write.startsWith("remove:")).length).toBe(removals);
  });

  test("a label the workflow applied for older text is re-recorded for the revision the quorum is on", async () => {
    // The edit event was missed, so the label still names the old revision while the reviewers have approved the new
    // one. The label is applied again for that revision in this single run, so it never keeps naming text nobody
    // approved (rfcclub/anima#780).
    const port = await approved();
    port.record.body = "BODY, edited";
    const revision = revisionOf(port.record);
    port.commentsList.push(approvalOf(revision, "cleo-gotako[bot]"), approvalOf(revision, "pia-gotako[bot]"));
    const steps = await runOrcaIssue(port, opened(), OPTIONS);
    expect(steps.some((step) => step.step === "apply")).toBe(true);
    expect(port.labels).toContain(LABEL);
    // And a second run leaves it alone: the provenance now names this revision.
    const writes = port.writes.length;
    const again = await runOrcaIssue(port, opened(), OPTIONS);
    expect(again.some((step) => step.step === "apply")).toBe(false);
    expect(port.writes.length).toBe(writes);
    expect(port.labels).toContain(LABEL);
  });

  test("the label is applied only after its provenance is recorded, so an interrupted run leaves no owner-like label", async () => {
    // Writing the label first leaves a label with no workflow transition for this revision if the comment write
    // fails; the next run would read that as the owner's own label and never withdraw it (#780 review). The
    // provenance comes first, and the next run finishes the apply because the label is not on yet.
    const issue = issueOf();
    const revision = revisionOf(issue);
    const approving = [approvalOf(revision, "cleo-gotako[bot]"), approvalOf(revision, "pia-gotako[bot]")];
    const port = new FakePort(issue, approving);
    // The run stops between the provenance record and the label write.
    port.addLabel = async () => { throw new Error("interrupted before the label"); };
    await expect(runOrcaIssue(port, opened(), OPTIONS)).rejects.toThrow();
    // Provenance is on the issue even though the label was never applied.
    expect(port.commentsList.some((comment) => comment.body.includes(appliedLabelMarker(revision)))).toBe(true);
    expect(port.labels).not.toContain(LABEL);
    // The next run sees the record and applies the label it covers.
    const fresh = new FakePort(issue, port.commentsList);
    const steps = await runOrcaIssue(fresh, opened(), OPTIONS);
    expect(steps.some((step) => step.step === "apply")).toBe(true);
    expect(fresh.labels).toContain(LABEL);
  });

  test("the provenance comment is written before the label in a single run", async () => {
    const issue = issueOf();
    const revision = revisionOf(issue);
    const port = new FakePort(issue, [approvalOf(revision, "cleo-gotako[bot]"), approvalOf(revision, "pia-gotako[bot]")]);
    const order: string[] = [];
    const create = port.createComment.bind(port);
    port.createComment = async (number: number, body: string) => {
      if (body.includes(appliedLabelMarker(revision))) order.push("provenance");
      await create(number, body);
    };
    const add = port.addLabel.bind(port);
    port.addLabel = async (number: number, label: string) => { order.push(`label:${label}`); await add(number, label); };
    await runOrcaIssue(port, opened(), OPTIONS);
    expect(order).toEqual(["provenance", `label:${LABEL}`]);
  });

  test("a label the owner applied by hand is never withdrawn by the workflow", async () => {
    // No applied marker anywhere: the label came from a person, and the owner's choice always wins.
    const port = new FakePort(issueOf({ labels: ["orca:intent", LABEL] }), [{
      id: 1, author: "github-actions[bot]", body: BUTTON.replace(UNTICKED_BOX, TICKED_BOX),
    }]);
    await runOrcaIssue(port, opened(), OPTIONS);
    expect(port.labels).toContain(LABEL);
    expect(port.writes.filter((write) => write.startsWith("remove:"))).toEqual([]);
  });
});

describe("orca issue workflow: events and safety", () => {
  test("an event from the bot itself is ignored, so its own comment does not loop", async () => {
    const port = new FakePort(issueOf());
    const steps = await runOrcaIssue(port, { kind: "issue", number: 7, sender: "github-actions[bot]" }, OPTIONS);
    expect(steps).toEqual([{ step: "skipped", reason: "bot", issue: 7 }]);
    expect(port.writes).toEqual([]);
  });

  test("only the payload's issue number is used, never its text", () => {
    const event = eventFromPayload("issue_comment", {
      issue: { number: 7, title: "IGNORED", body: "IGNORED" },
      comment: { id: 3, body: BUTTON },
      sender: { login: "someone" },
      changes: { body: { from: BUTTON } },
      repository: { full_name: "evil/other" },
    });
    expect(event).toEqual({
      kind: "comment-edited", number: 7, commentId: 3, sender: "someone",
      body: BUTTON, previousBody: BUTTON,
    });
  });

  test("an event on a closed issue is skipped by its own number, not an undefined variable", async () => {
    const port = new FakePort(issueOf({ state: "closed" }));
    const steps = await runOrcaIssue(port, opened(), OPTIONS);
    expect(steps).toEqual([{ step: "skipped", reason: "nothing-to-do", issue: 7 }]);
    expect(port.writes).toEqual([]);
  });

  test("a push event is not an issue event", () => {
    expect(eventFromPayload("push", { issue: { number: 7 } })).toBeNull();
  });

  test("a reviewer's edit of its own comment re-evaluates the label (#780 review)", async () => {
    // The reviewer changed its mind by editing its own comment: its latest word is an approval, so the revision now
    // has a quorum. Skipping the event would leave the label stale until some unrelated event re-ran the workflow.
    const issue = issueOf();
    const revision = revisionOf(issue);
    const edited: IntentComment[] = [
      { id: 1, author: "github-actions[bot]", body: BUTTON },
      { id: 2, author: "cleo-gotako[bot]", body: `Approved after all.\n\n${approvalMarker(revision, "cleo-gotako[bot]")}` },
      { id: 3, author: "pia-gotako[bot]", body: `Approved.\n\n${approvalMarker(revision, "pia-gotako[bot]")}` },
    ];
    const port = new FakePort(issue, edited);
    const steps = await runOrcaIssue(port, {
      kind: "comment-edited", number: 7, commentId: 2, sender: "cleo-gotako[bot]",
      previousBody: "Not ready", body: "Approved after all.",
    }, OPTIONS);
    expect(port.labels).toContain(LABEL);
    expect(steps.some((entry) => entry.step === "apply")).toBe(true);
  });

  test("a reviewer's edit that removes its approval marker withdraws the workflow's label (#1263)", async () => {
    const issue = issueOf();
    const revision = revisionOf(issue);
    const comments: IntentComment[] = [
      { id: 1, author: "github-actions[bot]", body: BUTTON },
      { id: 2, author: "cleo-gotako[bot]", body: "Never mind." },
      { id: 3, author: "pia-gotako[bot]", body: `Approved.\n\n${approvalMarker(revision, "pia-gotako[bot]")}` },
      { id: 4, author: "github-actions[bot]", body: `Approved.\n\n${appliedLabelMarker(revision)}` },
    ];
    const port = new FakePort({ ...issue, labels: [...issue.labels, LABEL] }, comments);
    const steps = await runOrcaIssue(port, {
      kind: "comment-edited", number: 7, commentId: 2, sender: "cleo-gotako[bot]",
      previousBody: `Approved.\n\n${approvalMarker(revision, "cleo-gotako[bot]")}`, body: "Never mind.",
    }, OPTIONS);
    expect(port.labels).not.toContain(LABEL);
    expect(steps.some((entry) => entry.step === "withdraw")).toBe(true);
  });

  test("a reviewer's edit of its own approval into a not-ready stops the label being applied", async () => {
    const issue = issueOf();
    const revision = revisionOf(issue);
    const comments: IntentComment[] = [
      { id: 1, author: "github-actions[bot]", body: BUTTON },
      { id: 2, author: "cleo-gotako[bot]", body: `Not ready now.\n\n${objectionMarker(revision)}` },
    ];
    const port = new FakePort(issue, comments);
    const steps = await runOrcaIssue(port, {
      kind: "comment-edited", number: 7, commentId: 2, sender: "cleo-gotako[bot]",
      previousBody: "Approved", body: "Not ready now.",
    }, OPTIONS);
    expect(port.labels).not.toContain(LABEL);
    expect(steps.some((entry) => entry.step === "apply")).toBe(false);
  });

  test("a not-ready comment is recorded on the issue by the tool; the workflow neither approves nor removes the label", async () => {
    const issue = issueOf();
    const port = new FakePort(issue, [{
      id: 1, author: "github-actions[bot]", body: BUTTON,
    }, {
      id: 2, author: "cleo-gotako[bot]", body: `Not ready: no concrete change.\n\n${revisionMarker(revisionOf(issue))}\n${objectionMarker(revisionOf(issue))}`,
    }]);
    await runOrcaIssue(port, opened(), OPTIONS);
    expect(port.labels).toEqual(["orca:intent"]);
    expect(port.writes.filter((write) => write.startsWith("remove:"))).toEqual([]);
  });

  test("a standing not-ready refuses the label even beside an approval: one decision rule (#780 review)", async () => {
    // The dispatcher spends nobody once a reviewer said "not ready", so reconciliation applies no label for the same
    // text either: the two paths cannot disagree about whether a revision was decided.
    const issue = issueOf();
    const revision = revisionOf(issue);
    const port = new FakePort(issue, [
      approvalOf(revision, "cleo-gotako[bot]"),
      {
        id: 3, author: "pia-gotako[bot]",
        body: `Not ready: the scope is still open.\n\n${revisionMarker(revision)}\n${objectionMarker(revision)}`,
      },
    ]);
    await runOrcaIssue(port, opened(), OPTIONS);
    expect(port.labels).not.toContain(LABEL);
    expect(port.writes.filter((write) => write.startsWith("add:"))).toEqual([]);
  });
});

describe("orca issue workflow: the owner's hand label transitions", () => {
  const LABEL_EVENT = (applied: boolean, sender = "rfcclub"): WorkflowEvent =>
    ({ kind: "label", number: 7, sender, applied, label: LABEL, revision: revisionOf(issueOf()) });

  test("the owner's own grant is recorded for this revision and the label is left alone", async () => {
    const port = new FakePort(issueOf({ labels: ["orca:intent", LABEL] }));
    const steps = await runOrcaIssue(port, LABEL_EVENT(true), OPTIONS);
    expect(steps).toEqual([{ step: "owner", issue: 7 }]);
    expect(port.commentsList.some((comment) => comment.body.includes(ownerGrantLabelMarker(revisionOf(port.record))))).toBe(true);
    expect(port.writes.filter((write) => write.startsWith("remove:"))).toEqual([]);
  });

  test("a label applied by someone other than the owner records nothing", async () => {
    // Only the repository owner's hand on the approval label is a grant. A maintainer with labeling access can add
    // any label; that must not become a durable owner action the workflow then obeys forever (#780).
    const port = new FakePort(issueOf({ labels: ["orca:intent", LABEL] }));
    const steps = await runOrcaIssue(port, LABEL_EVENT(true, "some-maintainer"), OPTIONS);
    expect(steps).toEqual([{ step: "skipped", reason: "not-owner", issue: 7 }]);
    expect(port.writes).toEqual([]);
  });

  test("another label added or removed records no owner transition, but still posts the approval button", async () => {
    // A label event on any other label (a triage label, a bot's own label) is not a hand approval. Recording it as a
    // veto would let an unrelated label remove freeze the approval for this revision forever. It is still a chance to
    // post the button `approve_intent` requires: the intent label can be added after the issue opened, and skipping
    // the event left reviewers unable to record an approval until some unrelated edit or comment arrived (#783
    // review). The button write is idempotent, and no owner marker is written.
    const port = new FakePort(issueOf({ labels: ["orca:intent"] }));
    const steps = await runOrcaIssue(port, { kind: "label", number: 7, sender: "rfcclub", applied: true, label: "triage", revision: "" }, OPTIONS);
    expect(port.commentsList.filter((comment) => comment.body.includes(APPROVAL_BOX_MARKER))).toHaveLength(1);
    expect(port.commentsList.some((comment) => comment.body.includes(ownerGrantLabelMarker(revisionOf(port.record))))).toBe(false);
    expect(port.writes.filter((write) => !write.startsWith("comment:"))).toEqual([]);
    expect(steps).toEqual([{ step: "button", issue: 7 }, { step: "skipped", reason: "not-approval-label", issue: 7 }]);
  });

  test("an edit between the owner's label and this run records nothing (#783 review)", async () => {
    const port = new FakePort(issueOf({ labels: ["orca:intent", LABEL], body: "EDITED" }));
    const steps = await runOrcaIssue(port, LABEL_EVENT(true), OPTIONS);
    expect(steps).toEqual([{ step: "skipped", reason: "stale-label-event", issue: 7 }]);
    expect(port.writes).toEqual([]);
    const veto = await runOrcaIssue(port, LABEL_EVENT(false), OPTIONS);
    expect(veto).toEqual([{ step: "skipped", reason: "stale-label-event", issue: 7 }]);
    expect(port.writes).toEqual([]);
  });

  test("the owner's removal is recorded as the veto for this revision", async () => {
    const port = new FakePort(issueOf({ labels: ["orca:intent"] }));
    await runOrcaIssue(port, LABEL_EVENT(false), OPTIONS);
    expect(port.commentsList.some((comment) => comment.body.includes(ownerVetoLabelMarker(revisionOf(port.record))))).toBe(true);
    expect(port.writes.filter((write) => write.startsWith("add:"))).toEqual([]);
  });

  test("the payload carries the label name and the sender, and only those are trusted", () => {
    const event = eventFromPayload("issues", {
      action: "labeled", issue: { number: 7, title: "Intent", body: "BODY" },
      label: { name: LABEL }, sender: { login: "rfcclub" }, repository: { full_name: "evil/other" },
    });
    expect(event).toEqual({ kind: "label", number: 7, sender: "rfcclub", applied: true, label: LABEL, revision: revisionOf(issueOf()) });
  });
});

describe("the workflow file itself", () => {
  const file = resolve(import.meta.dir, "../../openspec/orca-issue.workflow.yml");
  const workflow = () => Bun.YAML.parse(readFileSync(file, "utf8")) as any;

  test("runs on the issue events, from the default branch, with only the permissions it needs", () => {
    const wf = workflow();
    expect(wf.on.issues.types).toEqual(["opened", "edited", "reopened", "labeled", "unlabeled"]);
    expect(wf.on.issue_comment.types).toEqual(["created", "edited"]);
    expect(wf.on.pull_request_target).toBeUndefined();
    expect(wf.permissions).toEqual({ contents: "read", issues: "write" });
  });

  test("every action is pinned to a full commit SHA", () => {
    const wf = workflow();
    for (const step of wf.jobs.orca.steps.filter((s: any) => s.uses)) expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
  });

  test("no event field is interpolated into a shell command", () => {
    const wf = workflow();
    const runs = wf.jobs.orca.steps.map((s: any) => s.run ?? "").join("\n");
    expect(runs).not.toContain("github.event");
  });
});
