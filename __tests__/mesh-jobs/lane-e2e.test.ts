/**
 * The lane always has something to do (rfcclub/anima#801), end to end: a lane whose only work is blocked raises that
 * block once, records one `idle` event and lists the candidates; then a newly approved issue arrives and starts on the
 * next poll with no operator action. No path starts a work on an issue that is not approved.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dispatchApprovedIssues, intentRevision, issueDigest, type PipelineConfig } from "../../src/mesh-jobs/pipeline";
import { ownerGrantLabelMarker } from "../../src/mesh-jobs/intent-quorum";
import type { MeshJobsWorkConfig } from "../../src/mesh-jobs/config";
import { laneStatus } from "../../src/mesh-jobs/lane-status";
import { raiseBlockedWorks } from "../../src/work/block-raise";
import { loadWorkConfig } from "../../src/work/config";
import { WorkStore } from "../../src/work/store";

const config: PipelineConfig = {
  repos: ["example/repo"], reviewRepos: ["example/repo"], intervalMs: 300_000,
  issueLabel: "orca:approved", intentLabel: "orca:intent", notBefore: 0,
  maxPerPoll: 3, maxIntentPerPoll: 1, maxReviewPerPoll: 1,
};
const workConfig = { author: "worker", authorMeshId: "worker@mesh", enqueuer: "worker", base: "master", reviewers: [] } as unknown as MeshJobsWorkConfig;

let root: string;
let store: WorkStore;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lane-e2e-"));
  store = WorkStore.open(":memory:", { rootBase: root });
});
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

const FULL_INTENT = "## Problem\nx\n## Desired Outcome\ny\n## Non-Goals\nz";
const approvedBody = "approved issue";

/** An approved issue list (`orca:approved`) and an intent list (`orca:intent`) the poll can be re-fed. */
function feed(state: { approved: unknown[]; intents: unknown[] }) {
  const enqueued: Array<Record<string, unknown>> = [];
  // The status read's one GraphQL call is the merged-closing-PR probe for a blocked candidate; answer it with an
  // open issue no pull request closes, the way the dispatcher's own `issueStillNeedsWork` query is answered.
  const gh = async (args: string[]) => (args[0] === "api" && args[1] === "graphql"
    ? JSON.stringify({ data: { repository: { issue: {
      closedByPullRequestsReferences: { nodes: [], pageInfo: { hasNextPage: false } } } } } })
    : JSON.stringify(args.includes("orca:approved") ? state.approved : state.intents));
  // The approval gates are answered for the issue being dispatched: `issueStillNeedsWork` compares the body's digest,
  // so a fixed body would refuse every issue but the one it belongs to (rfcclub/anima#801 review).
  const gated = async (args: string[]) => {
    const numberArg = args.find((arg) => arg.startsWith("number="));
    const number = numberArg === undefined ? NaN : Number(numberArg.slice("number=".length));
    const matched = (state.approved as Array<{ number?: number; body?: string }>).find((entry) => entry.number === number);
    return JSON.stringify({ data: { repository: { issue: { state: "OPEN", body: matched?.body ?? approvedBody,
      labels: { nodes: [{ name: "orca:approved" }], pageInfo: { hasNextPage: false } },
      closedByPullRequestsReferences: { nodes: [], pageInfo: { hasNextPage: false } } } } } });
  };
  /**
   * The approval label names no text, so a start needs evidence bound to the revision (rfcclub/anima#780): the owner's
   * own hand label, as the installed workflow records it, for the body the listing carried for that issue.
   */
  const ownerGrant = (number: number): string => {
    const matched = (state.approved as Array<{ number?: number; body?: string }>).find((entry) => entry.number === number);
    return matched?.body === undefined ? "" : JSON.stringify({
      id: 900 + number, user: { login: "github-actions[bot]" }, html_url: "u",
      body: `By hand.\n\n${ownerGrantLabelMarker(intentRevision(`issue ${number}`, matched.body))}`,
    });
  };
  // The claim-label re-read before the first enqueue is a plain `api` call; the approval gate is the GraphQL one, and
  // the approval evidence is the paginated comment read.
  const ghDispatch = async (args: string[]) =>
    (args[0] === "issue" ? gh(args) : args[0] === "api" && /\/issues\/\d+\/comments/.test(args[1] ?? "")
      ? ownerGrant(Number(/\/issues\/(\d+)\//.exec(args[1] ?? "")?.[1]))
      : args[0] === "api" && args[1] !== "graphql"
        ? JSON.stringify(["orca:approved"]) : gated(args));
  const mesh = {
    async enqueue(input: Record<string, unknown>) {
      enqueued.push(input);
      return { id: `job-${enqueued.length}`, state: "queued", createdAt: 1000 } as never;
    },
    async getJob(id: string) { return { id, state: "expired", claims: [], eligible: ["worker@mesh"] } as never; },
  };
  return { enqueued, gh, ghDispatch, mesh };
}

const issue = (number: number, body: string, label: string, createdAt = "2026-11-01T00:00:00Z") =>
  ({ number, title: `issue ${number}`, body, createdAt, labels: [{ name: label }] });

describe("a lane that is blocked, then idle, then fed a new approval", () => {
  test("the block raises once, the idle lane lists candidates, and the new approval starts", async () => {
    const blockedIssue = issue(7, approvedBody, "orca:approved");
    const state = { approved: [blockedIssue], intents: [issue(11, FULL_INTENT, "orca:intent")] };
    const lane = feed(state);

    // The work for issue 7 exists and is blocked; nothing else has ever run.
    const work = store.createWork({ repo: "example/repo", issue: 7, approvedDigest: issueDigest(approvedBody), config: loadWorkConfig({}) }).work;
    store.setState(work.workId, "blocked", "start job expired 3 times without running");

    // 1. The block raises exactly once, and a second poll raises nothing.
    const sent: Array<{ meshId: string; content: string; messageId: string }> = [];
    const raiseDeps = { store, ownerMeshId: "loop@mesh", contact: async (input: { meshId: string; content: string; messageId: string }) => { sent.push(input); } };
    expect(await raiseBlockedWorks(raiseDeps)).toBe(1);
    expect(await raiseBlockedWorks(raiseDeps)).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.content).toContain("start-expired");

    // 2. No approved issue waits to start (its only work is blocked): one idle event and a candidate list.
    // The expired-start block has no bounded next step left — that is why the work blocked — so it is raised for a
    // person and never offered as an approved candidate the lane would not actually retry (rfcclub/anima#801 review).
    const idle = await laneStatus({ store, repos: ["example/repo"], gh: lane.gh });
    expect(idle.idle).toBe(true);
    expect(idle.candidates.map((candidate) => candidate.issue)).toEqual([11]);
    expect(idle.blocked[0]).toMatchObject({ issue: 7, raised: "delivered", reasonClass: "start-expired" });
    await laneStatus({ store, repos: ["example/repo"], gh: lane.gh });
    expect(store.listLaneEvents().filter((event) => event.kind === "idle")).toHaveLength(1);

    // 3. A new approved issue arrives: the next poll starts it with no operator action.
    const freshBody = "a newly approved change";
    state.approved = [blockedIssue, issue(8, freshBody, "orca:approved", "2026-11-06T00:00:00Z")];
    const started = await dispatchApprovedIssues({ config, work: workConfig, store, mesh: lane.mesh, gh: lane.ghDispatch, log: () => {}, now: () => 1000 });
    const starts = lane.enqueued.filter((job) => job.type === "start-work");
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ target: { repo: "example/repo", kind: "issue", number: 8 } });
    expect(started).toBe(1);
  });

  test("an unapproved intent is never started, even when it is the only thing left", async () => {
    const state = { approved: [] as unknown[], intents: [issue(11, FULL_INTENT, "orca:intent")] };
    const lane = feed(state);
    await dispatchApprovedIssues({ config, work: workConfig, store, mesh: lane.mesh, gh: lane.ghDispatch, log: () => {}, now: () => 1000 });
    expect(lane.enqueued).toHaveLength(0);
    const status = await laneStatus({ store, repos: ["example/repo"], gh: lane.gh });
    expect(status.idle).toBe(true);
    // The intent is offered to the owner, not started.
    expect(status.candidates.map((candidate) => [candidate.issue, candidate.kind])).toEqual([[11, "intent"]]);
  });
});

describe("a candidate marked for the lane is the step the dispatcher takes", () => {
  const pool = {
    author: "worker", authorMeshId: "worker@mesh",
    extraAuthors: [{ agent: "vesta", meshId: "vesta@mesh" }],
  } as unknown as MeshJobsWorkConfig;

  test("a no-progress block the read marks `lane` is retried by the dispatch; a solo pool is not", async () => {
    const body = "a stalled change";
    const work = store.createWork({ repo: "example/repo", issue: 7, approvedDigest: issueDigest(body),
      config: loadWorkConfig({ author: "worker" }) }).work;
    const reserved = store.reserveSession(work.workId, { jobId: "old", claimId: "claim-old" });
    if (!reserved.ok) throw new Error(reserved.reason);
    store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 10, stopCause: "done" });
    store.recordStop({ sessionId: reserved.session.sessionId, workId: work.workId, adapter: "local", stopCause: "done",
      cessation: "proven", cessationCheck: null, head: "c".repeat(40), status: "", evidence: "unavailable", trusted: true, interrupted: false });
    store.setState(work.workId, "blocked", "no progress in 3 revise rounds");
    const readTree = (_tree: string, args: string[]) => (args[0] === "rev-parse" ? `${"c".repeat(40)}\n` : "");

    // With another configured author the read says the lane takes the step, and the dispatch does take it.
    const lane = feed({ approved: [issue(7, body, "orca:approved")], intents: [] });
    const status = await laneStatus({ store, repos: ["example/repo"], gh: lane.gh, work: pool, readTree });
    expect(status.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[7, "lane"]]);
    await dispatchApprovedIssues({ config, work: pool, store, mesh: lane.mesh, gh: lane.ghDispatch, log: () => {},
      now: () => 1000, readTree });
    expect(store.getWork(work.workId)).toMatchObject({ state: "queued", author: "vesta" });

    // A second work blocked the same way, but the pool has no other author: the read offers the owner's action and
    // the dispatch takes no step, so the candidate is never one the lane then refuses.
    const otherBody = "another stalled change";
    const other = store.createWork({ repo: "example/repo", issue: 8, approvedDigest: issueDigest(otherBody),
      config: loadWorkConfig({ author: "worker" }) }).work;
    const otherSession = store.reserveSession(other.workId, { jobId: "old-2", claimId: "claim-old-2" });
    if (!otherSession.ok) throw new Error(otherSession.reason);
    store.closeSession(otherSession.session.sessionId, { iterations: 1, execMs: 10, stopCause: "done" });
    store.recordStop({ sessionId: otherSession.session.sessionId, workId: other.workId, adapter: "local", stopCause: "done",
      cessation: "proven", cessationCheck: null, head: "c".repeat(40), status: "", evidence: "unavailable", trusted: true, interrupted: false });
    store.setState(other.workId, "blocked", "no progress in 3 revise rounds");
    const solo = { author: "worker", authorMeshId: "worker@mesh" } as unknown as MeshJobsWorkConfig;
    const again = feed({ approved: [issue(8, otherBody, "orca:approved")], intents: [] });
    const offered = await laneStatus({ store, repos: ["example/repo"], gh: again.gh, work: solo, readTree });
    expect(offered.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[8, "owner"]]);
    await dispatchApprovedIssues({ config, work: solo, store, mesh: again.mesh, gh: again.ghDispatch, log: () => {},
      now: () => 1000, readTree });
    expect(again.enqueued).toHaveLength(0);
    expect(store.getWork(other.workId)).toMatchObject({ state: "blocked", author: "worker" });
  });
});
