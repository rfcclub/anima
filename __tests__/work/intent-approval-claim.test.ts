/**
 * The work lane's claim-time gate (rfcclub/anima#780): the approval label names no text, so a start is admitted only
 * while the issue still carries approval evidence for the exact title+body the work was approved for.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GitHubReader, IssueState } from "../../src/mesh-jobs/consumer";
import type { MeshClaim, MeshJob } from "../../src/mesh-jobs/client";
import { approvalMarker, intentRevision } from "../../src/mesh-jobs/intent-quorum";
import { WorkStore } from "../../src/work/store";
import { createWorkHandler, type SessionExecutor, type SessionResult } from "../../src/work/consumer";
import { issueDigest12 } from "../../src/work/approval";
import { loadWorkConfig } from "../../src/work/config";

const BODY = "Intent body v1";
const TITLE = "Intent";
const DIGEST = issueDigest12(BODY);
const REF = `wabc1234ef0.${DIGEST}`;
const REVIEWERS = ["cleo-gotako[bot]", "pia-gotako[bot]"];
const APPROVAL = "orca:approved";

let root: string;
let store: WorkStore;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "work-claim-")));
  store = WorkStore.open(":memory:", { rootBase: root });
});
afterEach(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
});

/** An issue snapshot as the reader returns it, with the two reviewers' approvals on the revision given. */
function stateOf(title: string, body: string, extra: Partial<IssueState> = {}): IssueState {
  const revision = intentRevision(title, body);
  return {
    title, body, labels: [APPROVAL], authorLogin: "rfcclub",
    comments: REVIEWERS.map((login, index) => ({
      id: index + 1, author: login, body: `Approved.\n\n${approvalMarker(revision)}`,
      updatedAt: "", url: `https://example/${index}`,
    })),
    ...extra,
  };
}

class IdleExecutor implements SessionExecutor {
  ran = 0;
  ready() { return { ok: true } as const; }
  async runSession(): Promise<SessionResult> {
    this.ran += 1;
    return { stopCause: "max_reached", iterations: 1, execMs: 1000, cessation: "proven" };
  }
}

function job(): MeshJob {
  return {
    id: "job-1", enqueuer: "owner@mesh", type: "start-work",
    target: { repo: "rfcclub/anima", kind: "issue", number: 7 },
    slots: 1, expiresAt: 1_000_000 + 86_400_000, state: "queued", createdAt: 1_000_000, workRef: REF,
  } as MeshJob;
}

function handlerFor(states: IssueState[], executor = new IdleExecutor(), extra: { skipApprovalGate?: boolean } = {}) {
  let index = 0;
  const github: GitHubReader = {
    async pullRequest() { return { headSha: "a".repeat(40), state: "open", merged: false, title: "PR", body: "", author: "author" }; },
    async diff() { return ""; },
    async issue() { const s = states[Math.min(index, states.length - 1)]!; return { title: s.title, body: s.body }; },
    async reviews() { return []; },
    async issueState() { try { const s = states[Math.min(index++, states.length - 1)]!; return s; } catch (e) { console.error("THROW", e); throw e; } },
  };
  const handler = createWorkHandler({
    store, executor, github, heartbeatMs: 10, now: () => 1_000_000,
    intentReviewers: REVIEWERS, approvalLabel: APPROVAL,
    ...(extra.skipApprovalGate ? { skipApprovalGate: true } : {}),
    collectEvidence: async () => ({ ok: false, reason: "no pull request" }),
    log: (_l, m, f) => console.log("LOG", m, JSON.stringify(f ?? {})),
  });
  return { handler, executor };
}

const claim = { id: "claim-1", jobId: "job-1" } as MeshClaim;

test("the approved revision starts and spends one session", async () => {
  const { handler, executor } = handlerFor([stateOf(TITLE, BODY)]);
  await handler.run({ worker: "finn", claim, job: job(), jobs: { pending: async () => 0 } as never });
  expect(executor.ran).toBe(1);
});

test("an edit between enqueue and claim never starts work for the new revision", async () => {
  // The reviewers approved the old title+body; the issue has since been edited. The label is still on it and the body
  // digest still matches — only the title moved, which the digest omits — and the work must not start.
  const edited = stateOf("An edited title", BODY);
  const approvedRevision = intentRevision(TITLE, BODY);
  edited.comments = edited.comments.map((comment) => ({ ...comment, body: `Approved.\n\n${approvalMarker(approvedRevision)}` }));
  const { handler, executor } = handlerFor([edited]);
  const outcome = await handler.run({ worker: "finn", claim, job: job(), jobs: { pending: async () => 0 } as never });
  expect(executor.ran).toBe(0);
  expect(outcome).toEqual({ kind: "report", report: { outcome: "failed" } });
  expect(store.getWork("wabc1234ef0")).toMatchObject({ state: "blocked", blockedReason: "approval changed" });
});

test("a label whose quorum was for older text still starts nothing", async () => {
  const stale = stateOf(TITLE, BODY);
  stale.comments = stale.comments.map((comment) => ({ ...comment, body: `Approved.\n\n${approvalMarker(intentRevision(TITLE, "older text"))}` }));
  const { handler, executor } = handlerFor([stale]);
  await handler.run({ worker: "finn", claim, job: job(), jobs: { pending: async () => 0 } as never });
  expect(executor.ran).toBe(0);
  expect(store.getWork("wabc1234ef0")).toMatchObject({ state: "blocked", blockedReason: "approval changed" });
});

test("a failed read of the approval evidence hands the claim back instead of spending it", async () => {
  const failing: GitHubReader = {
    async pullRequest() { throw new Error("unused"); },
    async diff() { return ""; },
    async issue() { return { title: TITLE, body: BODY }; },
    async reviews() { return []; },
    async issueState() { throw new Error("rate limited"); },
  };
  const executor = new IdleExecutor();
  const handler = createWorkHandler({
    store, executor, github: failing, heartbeatMs: 10, now: () => 1_000_000,
    intentReviewers: REVIEWERS, approvalLabel: APPROVAL,
    collectEvidence: async () => ({ ok: false, reason: "no pull request" }),
  });
  const outcome = await handler.run({ worker: "finn", claim, job: job(), jobs: { pending: async () => 0 } as never });
  // The release names what failed, so an operator can tell which read kept failing.
  expect(outcome).toEqual({ kind: "release", reason: "approval evidence read failed" });
  expect(executor.ran).toBe(0);
});

test("a reader without the issue snapshot hands the claim back: an unproven approval never starts work (#780 review)", async () => {
  // `issueState` is optional on GitHubReader. Treating its absence as "approved" was fail-open: the title could have
  // been edited and nothing would have noticed. The claim is released so the read can be retried, like any other
  // transient failure, and no session is spent.
  const blind: GitHubReader = {
    async pullRequest() { throw new Error("unused"); },
    async diff() { return ""; },
    async issue() { return { title: TITLE, body: BODY }; },
    async reviews() { return []; },
  };
  const executor = new IdleExecutor();
  const handler = createWorkHandler({
    store, executor, github: blind, heartbeatMs: 10, now: () => 1_000_000,
    intentReviewers: REVIEWERS, approvalLabel: APPROVAL,
    collectEvidence: async () => ({ ok: false, reason: "no pull request" }),
  });
  const outcome = await handler.run({ worker: "finn", claim, job: job(), jobs: { pending: async () => 0 } as never });
  expect(outcome).toEqual({ kind: "release", reason: "approval evidence read failed" });
  expect(executor.ran).toBe(0);
  expect(store.getWork("wabc1234ef0")?.state).not.toBe("blocked");
});

test("an assignee-mode start is not refused for a missing approval label (#780 review)", async () => {
  // The dispatcher applies no review gate in assignee mode: the owner's assignment of the lane account is the
  // instruction, so the issue may carry neither the approval label nor its evidence. The claim must not refuse it.
  const assigned: IssueState = {
    title: TITLE, body: BODY, labels: [], authorLogin: "rfcclub", comments: [],
  };
  const { handler, executor } = handlerFor([assigned], new IdleExecutor(), { skipApprovalGate: true });
  const outcome = await handler.run({ worker: "finn", claim, job: job(), jobs: { pending: async () => 0 } as never });
  expect(executor.ran).toBe(1);
  expect(outcome).not.toEqual({ kind: "report", report: { outcome: "failed" } });
  expect(store.getWork("wabc1234ef0")!.blockedReason).not.toBe("approval changed");
});
