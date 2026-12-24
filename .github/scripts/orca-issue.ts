/**
 * The Orca issue workflow, run from the default branch on `issues` and `issue_comment` events (rfcclub/anima#780).
 *
 * This is the only writer of the intent approval label. It reads reviewer decisions from the issue itself: the
 * markers the review tool writes are the record, and the quorum rule is the one in `src/mesh-jobs/intent-quorum.ts`,
 * shared with the dispatcher, so the workflow and the host cannot disagree about what was approved.
 *
 * Everything the event carries is data. The payload names an issue number and nothing else: the issue text, the
 * comments and the actor list are read through the API, so a crafted issue body cannot inject a decision or forge the
 * actor list, and no event field is ever put into a shell command or into a label write.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  appliedLabelMarker,
  APPROVAL_BOX_MARKER,
  ownerGrantLabelMarker,
  ownerVetoLabelMarker,
  isApprovalBox,
  INTENT_QUORUM,
  intentRevision,
  labelAction,
  parseActorLogins,
  UNTICKED_BOX,
  withdrawnLabelMarker,
  WORKFLOW_LOGIN,
  type IntentComment,
} from "../../src/mesh-jobs/intent-quorum";

/** The actor list lives in the default branch: changing who may approve needs a reviewed pull request. */
export const ACTORS_PATH = "openspec/actors.yaml";
/** A draft intent carries this label until the approval label is applied. */
export const INTENT_LABEL = "orca:intent";

/** A marker the review tool writes into a decision comment, whatever revision it names. */
const DECISION_MARKER_ANY = /<!--\s*anima-(?:approval|objection|review-rev|review-approval):[0-9a-f]+/;

const BUTTON_BODY = `${APPROVAL_BOX_MARKER}\n${UNTICKED_BOX}\n\nDisplay only: each reviewer records its own approval as its own comment, and the workflow applies the approval label once two independent reviewers approve this exact revision.`;

export interface WorkflowIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  author: string;
  state: string;
}

/** Every GitHub read and write the workflow needs. The CLI below is the only implementation. */
export interface IssuePort {
  issue(number: number): Promise<WorkflowIssue>;
  comments(number: number): Promise<IntentComment[]>;
  /** The file's text on the default branch, or null when it does not exist. */
  defaultBranchFile(path: string): Promise<string | null>;
  /**
   * The repository owner's login, as GitHub itself reports it. Only this account's hand on the approval label is an
   * owner action; anyone else with labeling access can add or remove any label, and that must not become one (#780).
   */
  repositoryOwner(): Promise<string>;
  createComment(number: number, body: string): Promise<void>;
  addLabel(number: number, label: string): Promise<void>;
  removeLabel(number: number, label: string): Promise<void>;
}

/** What one event asks for: the issue to look at, and whether the workflow owns it. */
export type WorkflowEvent =
  | { kind: "issue"; number: number; sender: string }
  | { kind: "comment-edited"; number: number; commentId: number; sender: string; previousBody: string; body: string }
  /** A new comment: a reviewer's own decision record is posted as its own comment, so this is its signal. */
  | { kind: "comment-created"; number: number; sender: string }
  /**
   * A label transition on the issue. The label name and the authenticated sender come from the payload, but neither is
   * trusted on its own: the handler compares the sender with the repository owner the API reports and the name with
   * the one label this workflow owns (rfcclub/anima#780).
   */
  | { kind: "label"; number: number; sender: string; applied: boolean; label: string;
    /**
     * The revision of the issue text in the event's own snapshot, i.e. the text the owner saw when they acted. It is
     * used only to compare with the issue fetched now, never as the text to record (#783 review).
     */
    revision: string };

export interface WorkflowOptions {
  /** The label the workflow applies and withdraws. */
  label: string;
  /** The login GitHub's own token comments as. */
  botLogin: string;
}

export type WorkflowStep =
  | { step: "button" | "apply" | "withdraw" | "owner"; issue: number }
  | {
    step: "skipped";
    reason: "bot" | "not-a-button-edit" | "nothing-to-do" | "not-owner" | "not-approval-label" | "stale-label-event";
    issue: number;
  };

function isOwnBot(login: string, botLogin: string): boolean {
  return login === botLogin || login === WORKFLOW_LOGIN;
}

/** Posts the one approval button an intent has, when it has none and is not approved yet. */
async function ensureButton(port: IssuePort, issue: WorkflowIssue, label: string, steps: WorkflowStep[]): Promise<void> {
  if (!issue.labels.includes(INTENT_LABEL) || issue.labels.includes(label)) return;
  const comments = await port.comments(issue.number);
  if (comments.some((comment) => isApprovalBox(comment))) return;
  await port.createComment(issue.number, BUTTON_BODY);
  steps.push({ step: "button", issue: issue.number });
}

/**
 * Applies or withdraws the approval label for the issue's current text. The decision is `labelAction`: two
 * independent reviewer approvals of this revision apply it, an edit after approval withdraws the workflow's own
 * label, and a label the owner applied by hand is never touched.
 */
async function reconcileLabel(
  port: IssuePort, issue: WorkflowIssue, options: WorkflowOptions, steps: WorkflowStep[],
): Promise<void> {
  const actors = parseActorLogins((await port.defaultBranchFile(ACTORS_PATH)) ?? "");
  const comments = await port.comments(issue.number);
  const revision = intentRevision(issue.title, issue.body);
  const decision = labelAction({
    title: issue.title, body: issue.body, labels: issue.labels, label: options.label,
    authorLogin: issue.author, comments, reviewers: actors, revision,
  });
  if (decision.action === "apply") {
    // The marker records which revision the label was applied for, so a later edit can tell a workflow label from
    // the owner's own and withdraw only its own. It is written before the label: a run that stops in between leaves
    // provenance with no label, which the next run simply applies, rather than a label with no transition, which
    // would read as the owner's own and never be withdrawn (#780 review).
    await port.createComment(issue.number, `Approved by ${decision.approvers.map((login) => `@${login}`).join(" and ")}:`
      + ` this revision has ${INTENT_QUORUM} independent reviewer approvals and is now the approved intent of record.`
      + `\n\n${appliedLabelMarker(revision)}`);
    await port.addLabel(issue.number, options.label);
    steps.push({ step: "apply", issue: issue.number });
    return;
  }
  if (decision.action === "withdraw") {
    await port.removeLabel(issue.number, options.label);
    await port.createComment(issue.number, `The intent text changed after it was approved: the approval label was`
      + ` withdrawn, so this revision waits for ${INTENT_QUORUM} independent reviewer approvals again.`
      + `\n\n${withdrawnLabelMarker(revision)}`);
    steps.push({ step: "withdraw", issue: issue.number });
    return;
  }
  steps.push({ step: "skipped", reason: "nothing-to-do", issue: issue.number });
}

/** One event in, idempotent GitHub writes out. */
export async function runOrcaIssue(
  port: IssuePort, event: WorkflowEvent, options: WorkflowOptions,
): Promise<WorkflowStep[]> {
  const steps: WorkflowStep[] = [];
  if (isOwnBot(event.sender, options.botLogin)) return [{ step: "skipped", reason: "bot", issue: event.number }];

  if (event.kind === "comment-edited") {
    // An edit is a signal to re-read the decisions; which decision it is comes from the markers, never from the
    // event's text (#780). Two kinds of edit change a decision: the workflow's own button, and a reviewer editing its
    // own comment. GitHub keeps an edited comment where it was, so skipping the edit would leave the label stale until
    // some unrelated event re-ran the workflow (#780 review). An edit that removes the marker is a decision change too, so
    // the previous body counts: otherwise a reviewer could withdraw an approval and leave the label standing (#1263).
    const edited = (await port.comments(event.number)).find((comment) => comment.id === event.commentId);
    if (!edited || !(isApprovalBox(edited) || DECISION_MARKER_ANY.test(event.previousBody)
      || DECISION_MARKER_ANY.test(edited.body))) {
      return [{ step: "skipped", reason: "not-a-button-edit", issue: event.number }];
    }
  }
  if (event.kind === "label") {
    // Only the repository owner's own hand on the approval label is a grant or a veto. Anyone else with labeling
    // access can touch any label, and an unrelated label transition says nothing about an approval, so both are
    // refused before anything is recorded: otherwise any such account could forge a durable owner action (#780).
    if (event.label !== options.label) {
      // An unrelated label records no owner transition, but it still re-reads the issue: when the intent label is added
      // after the issue opened, this `labeled` event is the first chance to post the approval button, and without it
      // `approve_intent` refuses every reviewer for want of a box (#783 review). The button write is idempotent.
      const issue = await port.issue(event.number);
      if (issue.state === "open") await ensureButton(port, issue, options.label, steps);
      steps.push({ step: "skipped", reason: "not-approval-label", issue: event.number });
      return steps;
    }
    const owner = await port.repositoryOwner();
    if (!owner || event.sender.toLowerCase() !== owner.toLowerCase()) {
      return [{ step: "skipped", reason: "not-owner", issue: event.number }];
    }
    // Now the owner's label transitions are recorded per revision, from the authenticated actor GitHub names, so a
    // later run can never restore a label the owner removed or withdraw one the owner applied (#780).
    const issue = await port.issue(event.number);
    const revision = intentRevision(issue.title, issue.body);
    // The owner acted on the snapshot the event carries. When the issue was edited since, the fetched text is not what
    // they approved or vetoed, so nothing is recorded: a grant marker for new text would admit work on text the owner
    // never saw (fail-open). A missing snapshot fails closed the same way (#783 review).
    if (!event.revision || event.revision !== revision) {
      return [{ step: "skipped", reason: "stale-label-event", issue: event.number }];
    }
    await port.createComment(event.number, event.applied
      ? `The owner applied the approval label to this revision by hand; the workflow leaves it alone.\n\n${ownerGrantLabelMarker(revision)}`
      : `The owner removed the approval label from this revision by hand; the workflow will not restore it.\n\n${ownerVetoLabelMarker(revision)}`);
    steps.push({ step: "owner", issue: event.number });
    // A grant is the owner's own approval, so it also withdraws nothing and applies nothing else.
    return steps;
  }

  const issue = await port.issue(event.number);
  if (issue.state !== "open") return [{ step: "skipped", reason: "nothing-to-do", issue: issue.number }];
  await ensureButton(port, issue, options.label, steps);
  const fresh = steps.some((entry) => entry.step === "button") ? await port.issue(event.number) : issue;
  await reconcileLabel(port, fresh, options, steps);
  return steps;
}

/* ------------------------------------------------------------------------------------------------ the CLI --- */

const API = "https://api.github.com";

function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; this command runs inside GitHub Actions`);
  return value;
}

function githubPort(repo: string, token: string): IssuePort {
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const response = await fetch(`${API}/repos/${repo}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json",
        "User-Agent": "anima-orca-issue", ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status >= 300) throw new Error(`GitHub answered ${response.status} for ${method} ${path}`);
    return response.status === 204 ? null : response.json();
  };
  return {
    async issue(number) {
      const issue = await call("GET", `/issues/${number}`);
      return {
        number: Number(issue.number), title: String(issue.title ?? ""), body: String(issue.body ?? ""),
        labels: (issue.labels ?? []).map((label: any) => String(label?.name ?? "")),
        author: String(issue.user?.login ?? ""), state: String(issue.state ?? ""),
      };
    },
    async comments(number) {
      const out: IntentComment[] = [];
      for (let page = 1; page <= 20; page++) {
        const list = (await call("GET", `/issues/${number}/comments?per_page=100&page=${page}`)) as any[];
        for (const comment of list) {
          out.push({
            id: Number(comment.id), body: String(comment.body ?? ""), author: String(comment.user?.login ?? ""),
            ...(comment.html_url ? { url: String(comment.html_url) } : {}),
            ...(comment.updated_at ? { updatedAt: String(comment.updated_at) } : {}),
          });
        }
        if (list.length < 100) break;
      }
      return out;
    },
    async defaultBranchFile(path) {
      const response = await fetch(`${API}/repos/${repo}/contents/${path}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "anima-orca-issue" },
      });
      if (response.status === 404) return null;
      if (response.status >= 300) throw new Error(`GitHub answered ${response.status} for the actor list`);
      const file = (await response.json()) as { content?: string; encoding?: string };
      return Buffer.from(String(file.content ?? ""), "base64").toString("utf8");
    },
    async repositoryOwner() {
      const response = await fetch(`${API}/repos/${repo}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "anima-orca-issue" },
      });
      if (response.status >= 300) throw new Error(`GitHub answered ${response.status} for the repository owner`);
      const repository = (await response.json()) as { owner?: { login?: unknown } };
      return String(repository.owner?.login ?? "");
    },
    async createComment(number, body) { await call("POST", `/issues/${number}/comments`, { body }); },
    async addLabel(number, label) { await call("POST", `/issues/${number}/labels`, { labels: [label] }); },
    async removeLabel(number, label) { await call("DELETE", `/issues/${number}/labels/${encodeURIComponent(label)}`); },
  };
}

/** Reads the event payload file: the number it names is the only thing taken from it. */
export function eventFromPayload(eventName: string, payload: any): WorkflowEvent | null {
  const number = Number(payload?.issue?.number);
  if (!Number.isInteger(number) || number <= 0) return null;
  const sender = String(payload?.sender?.login ?? "");
  if (eventName === "issues" && (payload?.action === "labeled" || payload?.action === "unlabeled")) {
    return {
      kind: "label", number, sender, applied: payload.action === "labeled",
      label: String(payload?.label?.name ?? ""),
      revision: intentRevision(String(payload?.issue?.title ?? ""), String(payload?.issue?.body ?? "")),
    };
  }
  if (eventName === "issues") return { kind: "issue", number, sender };
  if (eventName === "issue_comment") {
    if (payload?.action === "created") return { kind: "comment-created", number, sender };
    return {
      kind: "comment-edited", number, sender,
      commentId: Number(payload?.comment?.id),
      body: String(payload?.comment?.body ?? ""),
      previousBody: String(payload?.changes?.body?.from ?? ""),
    };
  }
  return null;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const payload = JSON.parse(readFileSync(need("GITHUB_EVENT_PATH"), "utf-8"));
  const event = eventFromPayload(need("GITHUB_EVENT_NAME"), payload);
  if (event) {
    const port = githubPort(need("GITHUB_REPOSITORY"), need("GITHUB_TOKEN"));
    const steps = await runOrcaIssue(port, event, { label: "orca:approved", botLogin: "github-actions[bot]" });
    console.log(JSON.stringify({ event: event.kind, steps }));
  }
}
