/**
 * castle-work-loop, WL-2/WL-3/WL-9: the work handler inside the job consumer.
 * A fake Mesh port, a fake session executor, a scripted GitHub reader, a real work store.
 */

import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeshJobConsumer, type JobsPort, type GitHubReader, type IssueState } from "../../src/mesh-jobs/consumer";
import { LeaseLostError, type MeshClaim, type MeshJob, type MeshJobReport } from "../../src/mesh-jobs/client";
import { WorkStore } from "../../src/work/store";
import { createWorkHandler, type SessionExecutor, type SessionResult } from "../../src/work/consumer";
import { PUBLISH_FALLBACK_NO_PR_PREFIX } from "../../src/work/evidence";
import { issueDigest12 } from "../../src/work/approval";
import type { IssueClaimPort } from "../../src/work/issue-claims";
import { loadWorkConfig } from "../../src/work/config";
import { captureLimitHandoff, shouldContinueAfterLimit } from "../../src/work/production";
import { publishCommittedWork } from "../../src/work/publish-fallback";
import { createSessionExecutor } from "../../src/work/executor";
import { createLowAdapter } from "../../src/work/adapter-low";
import { createStopRecorder, reconcileLimitCheckpoints } from "../../src/work/stops";
import { runHostCheckpoint, type HostCheckpointCommit } from "../../src/work/publish-checkpoint";
import { readTreeGit } from "../../src/work/workspace";
import { APPROVAL_LABEL, intentRevision, ownerGrantLabelMarker } from "../../src/mesh-jobs/intent-quorum";

const BODY = "Intent body v1";
const DIGEST = issueDigest12(BODY);
const REF = `wabc1234ef0.${DIGEST}`;

let root: string;
let store: WorkStore;
let clock: number;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "work-cons-")));
  store = WorkStore.open(":memory:", { rootBase: root });
  clock = 1_000_000;
});
afterEach(() => store.close());

/** Another writer took the work while this session still ran: its generation is no longer current. */
function advanceGeneration(workId: string): void {
  (store as unknown as { db: { run: (sql: string, params: unknown[]) => void } }).db.run(
    "UPDATE works SET generation = generation + 1 WHERE work_id = ?", [workId],
  );
}

function workJob(over: Partial<MeshJob> = {}): MeshJob {
  return {
    id: "job-1", enqueuer: "owner@mesh", type: "start-work", target: { repo: "rfcclub/anima", kind: "issue", number: 7 },
    slots: 1, expiresAt: clock + 86_400_000, state: "queued", createdAt: clock, workRef: REF, ...over,
  } as MeshJob;
}

class FakeJobs implements JobsPort {
  queued: MeshJob[] = [];
  claimsMade: MeshClaim[] = [];
  released: string[] = [];
  reports: Array<{ claimId: string; report: MeshJobReport }> = [];
  heartbeats = 0;
  heartbeatError: Error | null = null;
  /** How long a heartbeat request takes to answer; the answer (or error) arrives after this. */
  heartbeatDelayMs = 0;
  /** Per-call answers, consumed in call order; once empty, `heartbeatDelayMs` / `heartbeatError` apply. */
  heartbeatScript: Array<{ delayMs: number; error?: Error }> = [];
  /** A gateway that never answers a heartbeat. */
  heartbeatHangs = false;
  private n = 0;
  async pending() { return this.queued.length; }
  async claim(): Promise<MeshClaim | null> {
    const job = this.queued.shift();
    if (!job) return null;
    const claim = { id: `claim-${++this.n}`, jobId: job.id, worker: "finn@anima", state: "active", leaseExpiresAt: clock + 300_000, evidenceRef: null } as MeshClaim;
    this.claimsMade.push(claim);
    this.jobsById.set(job.id, job);
    return claim;
  }
  jobsById = new Map<string, MeshJob>();
  async getJob(id: string) { return this.jobsById.get(id)!; }
  async heartbeat(claimId: string): Promise<MeshClaim> {
    this.heartbeats++;
    if (this.heartbeatHangs) await new Promise<never>(() => {});
    const step = this.heartbeatScript.shift();
    const delayMs = step ? step.delayMs : this.heartbeatDelayMs;
    const error = step ? step.error ?? null : this.heartbeatError;
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (error) throw error;
    return { id: claimId } as MeshClaim;
  }
  async report(claimId: string, report: MeshJobReport) { this.reports.push({ claimId, report }); return { id: claimId } as MeshClaim; }
  async release(claimId: string) { this.released.push(claimId); const claim = this.claimsMade.find((c) => c.id === claimId)!; this.queued.push(this.jobsById.get(claim.jobId)!); return { id: claimId } as MeshClaim; }
}

/** The text the reader serves for an issue number; the snapshot below must carry approval for exactly this. */
const issueText = (n: number): { title: string; body: string } =>
  ({ title: "t", body: n === 7 || n === 8 ? currentBody : `PR #${n} body` });

const github: GitHubReader = {
  async pullRequest() { return { headSha: "a".repeat(40), state: "open", merged: false, title: "PR", body: "", author: "author" }; },
  async diff() { throw new Error("not used"); },
  async issue(_repo, n) { return { ...issueText(n), labels: currentLabels }; },
  async reviews() { return []; },
  /**
   * The claim-time approval gate (rfcclub/anima#780) reads the issue snapshot and the evidence bound to it. These tests
   * are about the loop after the approval, so the snapshot carries the owner's revision-scoped grant for the text the
   * reader serves; the gate's own refusals are covered in intent-approval-claim.test.ts.
   */
  async issueState(_repo, n) {
    const { title, body } = issueText(n);
    return {
      // These tests cover the loop after an approval, so the snapshot carries the label the gate requires; the gate's
      // own refusals (an unlabelled or edited issue) are covered in intent-approval-claim.test.ts.
      title, body, labels: [...new Set([...currentLabels, APPROVAL_LABEL])], authorLogin: "author",
      comments: [{
        id: 900, author: "github-actions[bot]", updatedAt: "", url: "https://example/900",
        body: `The owner applied the approval label to this revision by hand.\n\n${ownerGrantLabelMarker(intentRevision(title, body))}`,
      }],
    };
  },
};
let currentBody = BODY;
let currentLabels: string[] = [];

/** The snapshot the approval gate reads, carrying the owner's revision-scoped grant for `title`/`body`. */
function approvedSnapshot(title: string, body: string, labels: string[]): IssueState {
  return {
    title, body, labels, authorLogin: "author",
    comments: [{
      id: 900, author: "github-actions[bot]", updatedAt: "", url: "https://example/900",
      body: `The owner applied the approval label to this revision by hand.\n\n${ownerGrantLabelMarker(intentRevision(title, body))}`,
    }],
  };
}

/**
 * A reader that serves one fixed issue for every number, with the approval evidence bound to that exact text: a test
 * that gives its own title must not leave the gate reading the shared snapshot of another revision.
 */
function issueServing(title: string, body: string) {
  return {
    issue: async () => ({ title, body, labels: [...new Set([...currentLabels, APPROVAL_LABEL])] }),
    issueState: async () => approvedSnapshot(title, body, [...new Set([...currentLabels, APPROVAL_LABEL])]),
  };
}
beforeEach(() => { currentBody = BODY; currentLabels = []; });

class FakeExecutor implements SessionExecutor {
  inputs: Array<{ workId: string; sessionNo: number; maxIterations: number; deadlineMs: number; provider: string; model: string }> = [];
  results: SessionResult[] = [];
  readyResult: { ok: true } | { ok: false; reason: string } = { ok: true };
  hangUntilAbort = false;
  /** With hangUntilAbort: reject (as a production executor can on setup, provider, loop or stopAll errors) instead of returning. */
  rejectAfterAbort = false;
  /** How long a session runs before it returns. */
  sessionMs = 0;
  ready() { return this.readyResult; }
  async runSession(input: Parameters<SessionExecutor["runSession"]>[0]): Promise<SessionResult> {
    this.inputs.push({ workId: input.work.workId, sessionNo: input.session.no, maxIterations: input.maxIterations, deadlineMs: input.deadlineMs, provider: input.work.provider, model: input.work.model });
    if (this.hangUntilAbort) {
      await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve()));
      if (this.rejectAfterAbort) throw new Error("executor failed after the abort");
      return this.results.shift() ?? { stopCause: "interrupted", iterations: 1, execMs: 1000, cessation: "proven" };
    }
    if (this.sessionMs) await new Promise((r) => setTimeout(r, this.sessionMs));
    return this.results.shift() ?? { stopCause: "max_reached", iterations: 5, execMs: 60_000, cessation: "proven" };
  }
}

function build(over: { executor?: FakeExecutor; jobs?: FakeJobs; evidenceOptions?: Array<{ revise: boolean; expectHead?: string }>; evidence?: (workId: string, options?: { revise: boolean; expectHead?: string }) => Promise<{ ok: true; url: string } | { ok: false; reason: string }>; agent?: string; authors?: string[]; releaseBackoffMs?: number; findPublishedPr?: () => Promise<boolean>; recordStop?: (input: import("../../src/work/stops").StopInput) => unknown; checkpointCommit?: HostCheckpointCommit; issueClaims?: IssueClaimPort; publishFallback?: (input: { work: unknown; kind: "start-work" | "revise"; stopCause: string; limitTerminal?: boolean }) => Promise<{ published: boolean; reason?: string; host?: { sha: string; prOutput: string; checks: string[] }; hostPushed?: boolean; hostSha?: string; pushedSha?: string }> } = {}) {
  const jobs = over.jobs ?? new FakeJobs();
  const executor = over.executor ?? new FakeExecutor();
  const logs: string[] = [];
  const handler = createWorkHandler({
    store, executor, github, heartbeatMs: 10, now: () => clock,
    ...(over.authors ? { authors: over.authors } : {}),
    collectEvidence: (workId, options) => {
      // What the handler asked the evidence check to look for (rfcclub/anima#726).
      over.evidenceOptions?.push({ revise: options.revise, ...(options.expectHead ? { expectHead: options.expectHead } : {}) });
      return (over.evidence ?? (async () => ({ ok: false, reason: "no pull request" })))(workId, options);
    },
    findPublishedPr: over.findPublishedPr ?? (async () => false),
      heartbeatTimeoutMs: 30,
    ...(over.publishFallback ? { publishFallback: over.publishFallback as never } : {}),
    ...(over.recordStop ? { recordStop: over.recordStop as never } : {}),
    ...(over.checkpointCommit ? { checkpointCommit: over.checkpointCommit as never } : {}),
    ...(over.issueClaims ? { issueClaims: over.issueClaims } : {}),
    log: (_level, message) => { logs.push(message); },
  });
  const consumer = new MeshJobConsumer({
    workers: [{ agent: over.agent ?? "finn", jobs }], github, runTurn: async () => { throw new Error("review path not used"); },
    heartbeatMs: 10, turnTimeoutMs: 1000, now: () => clock, work: handler, releaseBackoffMs: over.releaseBackoffMs ?? 30_000,
    log: (_level, message) => { logs.push(message); },
  });
  return { jobs, executor, consumer, logs };
}

/**
 * A grant that one session uses up (rfcclub/anima#776): the default fake session reports 60 s, so the session that
 * runs against this budget ends with the agent's budget spent. The work itself carries no allowance.
 */
function oneSessionGrant(): void {
  agentGrant(60_000);
}

/** A deployment whose agents start with exactly `ms` of session execution time (rfcclub/anima#776). */
function agentGrant(ms: number): void {
  store.close();
  store = WorkStore.open(":memory:", { rootBase: root, budget: { defaultGrantMs: ms, ceilingMs: ms } });
}

/** What an operator sees when the budget ran out: sessions and their execution time (rfcclub/anima#776). */
const SPENT_LIMIT = /^agent budget spent after \d+ sessions? and \d+ s$/;

test("work-pool-lane-limit: four lanes run six queued works without duplicate writers", async () => {
  const agents = ["finn", "writer-a", "writer-b", "writer-c", "writer-d", "writer-e"];
  const jobs = new FakeJobs();
  const started: Array<{ issue: number; author: string }> = [];
  const barrier = Promise.withResolvers<void>();
  const executor: SessionExecutor = {
    ready: async () => ({ ok: true }),
    async runSession({ work }) {
      started.push({ issue: work.issue, author: work.author });
      await barrier.promise;
      return { stopCause: "max_reached", iterations: 1, execMs: 1000, cessation: "proven" };
    },
  };
  const handler = createWorkHandler({
    store, executor, github: { ...github, ...issueServing("Work", BODY) },
    heartbeatMs: 1000, authors: agents.slice(1), ...{ maxConcurrentWorks: 4 },
    collectEvidence: async () => ({ ok: false, reason: "no pull request" }),
  });
  const consumer = new MeshJobConsumer({
    workers: agents.map((agent) => ({ agent, jobs })), github, work: handler,
    heartbeatMs: 1000, now: () => clock, turnTimeoutMs: 1000,
    runTurn: async () => { throw new Error("review path not used"); },
  });
  jobs.queued.push(...agents.map((_, index) => workJob({
    id: `pool-${index}`, target: { repo: "rfcclub/anima", kind: "issue", number: 20 + index },
    workRef: `w${(1000 + index).toString(16).padStart(10, "0")}.${DIGEST}`,
  })));
  const tick = consumer.tick();
  // The claim-time approval gate (rfcclub/anima#780) reads the issue snapshot before a session is reserved, so reaching
  // the four running sessions takes more than one turn of the event loop; wait for them instead of counting turns.
  for (let i = 0; i < 200 && started.length < 4; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  const overlapped = started.length;
  const persisted = store.listWorks().length;
  const returned = jobs.queued.map((job) => job.id).sort();
  barrier.resolve();
  await tick;

  expect({ overlapped, persisted, returned }).toEqual({ overlapped: 4, persisted: 4, returned: ["pool-4", "pool-5"] });
  expect(jobs.reports).toEqual([]);
  expect(new Set(started.map(({ author }) => author)).size).toBe(4);
  expect(new Set(started.map(({ issue }) => issue)).size).toBe(4);
});

describe("a revise that ends done with a dirty tree (rfcclub/anima#841)", () => {
  test("is not counted as a finished round: it blocks and records why", async () => {
    const config = loadWorkConfig({ externalAdapter: "low" });
    const { work } = store.createWork({ repo: "example/repo", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0", config });
    const head = "a".repeat(40);
    store.recordPullRequest(work.workId, { number: 12, head, url: "https://github.com/example/repo/pull/12" });
    store.setState(work.workId, "revising");
    const recordStop = createStopRecorder({ store, read: (_tree, args) => args[0] === "rev-parse" ? head : " M src/x.ts\n" });
    const handler = createWorkHandler({
      store, config, github, heartbeatMs: 10,
      executor: {
        adapterKind: "low", ready: () => ({ ok: true }),
        async runSession() { return { stopCause: "done", iterations: 3, execMs: 1000, cessation: "proven" }; },
      },
      continuation: () => ({ ok: true }),
      recordStop: (input) => recordStop(input),
      collectEvidence: async () => ({ ok: false, reason: "no new commit since the review that asked for changes" }),
    });
    const jobs = new FakeJobs();
    const job = workJob({ type: "revise", target: { repo: work.repo, kind: "pr", number: 12, headSha: head } });
    store.appendEvent(work.workId, "revise-dispatched", { jobId: job.id, head, number: 12 });
    jobs.queued.push(job);
    const claim = (await jobs.claim())!;
    await handler.run({ worker: config.author, claim, job, jobs });

    const blocked = store.getWork(work.workId)!.blockedReason;
    expect(blocked).toContain("dirty tree at done");
    expect(blocked).toContain("no new commit since the review that asked for changes");
    expect(store.listEvents(work.workId).some((event) => event.kind === "dirty-tree-at-done")).toBe(true);
  });
  test("with a verified head, the reason names the leftover edits and does not claim no head was published", async () => {
    const config = loadWorkConfig({ externalAdapter: "low" });
    const { work } = store.createWork({ repo: "example/repo", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0", config });
    const head = "a".repeat(40);
    store.recordPullRequest(work.workId, { number: 12, head, url: "https://github.com/example/repo/pull/12" });
    store.setState(work.workId, "revising");
    const recordStop = createStopRecorder({ store, read: (_tree, args) => args[0] === "rev-parse" ? head : " M src/x.ts\n" });
    const handler = createWorkHandler({
      store, config, github, heartbeatMs: 10,
      executor: {
        adapterKind: "low", ready: () => ({ ok: true }),
        async runSession() { return { stopCause: "done", iterations: 3, execMs: 1000, cessation: "proven" }; },
      },
      continuation: () => ({ ok: true }),
      recordStop: (input) => recordStop(input),
      collectEvidence: async () => ({ ok: true, url: "https://github.com/example/repo/pull/12" }),
    });
    const jobs = new FakeJobs();
    const job = workJob({ type: "revise", target: { repo: work.repo, kind: "pr", number: 12, headSha: head } });
    store.appendEvent(work.workId, "revise-dispatched", { jobId: job.id, head, number: 12 });
    jobs.queued.push(job);
    const claim = (await jobs.claim())!;
    await handler.run({ worker: config.author, claim, job, jobs });

    expect(store.getWork(work.workId)!.blockedReason).toBe("dirty tree at done: uncommitted edits remain beside the verified head");
    expect(store.listEvents(work.workId).some((event) => event.kind === "dirty-tree-at-done")).toBe(true);
  });
});

describe("an issue given directly to an agent", () => {
  test("is released before its first session, and starts once the assigned label is removed", async () => {
    currentLabels = ["orca:approved", "orca:assigned"];
    const { jobs, executor, consumer, logs } = build();
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(executor.inputs).toEqual([]);
    expect(jobs.released).toEqual(["claim-1"]);
    expect(store.listWorks()[0]?.sessionsUsed ?? 0).toBe(0);
    expect(logs).toContain("work not started: the issue was assigned directly");

    currentLabels = ["orca:approved"];
    clock += 60_000;
    await consumer.tick();
    expect(executor.inputs).toHaveLength(1);
  });
});

describe("a bounded session and release", () => {
  test("a start-work claim creates the work, runs session 1 with the caps, and a stop on the iteration cap releases the claim without a report", async () => {
    const { jobs, executor, consumer } = build();
    jobs.queued.push(workJob());
    await consumer.tick();

    const works = store.listWorks();
    expect(works.length).toBe(1);
    expect(works[0]!.workId).toBe("wabc1234ef0");
    expect(works[0]!.author).toBe("finn");
    expect(executor.inputs).toEqual([{ workId: "wabc1234ef0", sessionNo: 1, maxIterations: 5, deadlineMs: 600_000, provider: "agnes", model: "agnes-3.0-flash" }]);
    expect(jobs.released).toEqual(["claim-1"]);
    expect(jobs.reports).toEqual([]);
    expect(works[0]!.state).toBe("checkpointed");
    expect(works[0]!.sessionsUsed).toBe(1);
    expect(store.listSessions("wabc1234ef0")[0]!.iterations).toBe(5);
  });

  test("the released job is not claimed again until the backoff has passed, then the same work continues", async () => {
    const { jobs, executor, consumer } = build();
    jobs.queued.push(workJob());
    await consumer.tick();
    clock += 10_000; // inside the 30 s backoff
    await consumer.tick();
    expect(jobs.claimsMade.length).toBe(1);
    clock += 30_000;
    await consumer.tick();
    expect(jobs.claimsMade.length).toBe(2);
    expect(store.listWorks().length).toBe(1);
    expect(executor.inputs.map((i) => i.sessionNo)).toEqual([1, 2]);
    expect(executor.inputs.every((i) => i.workId === "wabc1234ef0")).toBe(true);
  });

  test("heartbeats go out while a session runs", async () => {
    const executor = new FakeExecutor();
    const orig = executor.runSession.bind(executor);
    executor.runSession = async (input) => { await new Promise((r) => setTimeout(r, 60)); return orig(input); };
    const { jobs, consumer } = build({ executor });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.heartbeats).toBeGreaterThanOrEqual(2);
  });
});

describe("a failing issue lookup (#643)", () => {
  function handlerWith(lookup: () => Promise<{ title: string; body: string }>) {
    const executor = new FakeExecutor();
    const logs: string[] = [];
    const gh: GitHubReader = { ...github, issue: lookup as never };
    const handler = createWorkHandler({
      store, executor, github: gh, heartbeatMs: 10,
      collectEvidence: async () => ({ ok: false, reason: "unused" }),
      log: (_level, message) => logs.push(message),
    });
    return { handler, executor, logs };
  }
  const claim = { id: "claim-1", jobId: "job-1" } as MeshClaim;

  test("an issue that no longer exists blocks the work with the cause and reports failed once", async () => {
    const { handler, executor } = handlerWith(async () => {
      throw new Error("gh issue view exited 1: GraphQL: Could not resolve to an issue or pull request with the number of 7. (repository.issue)");
    });
    const result = await handler.run({ worker: "finn", claim, job: workJob(), jobs: new FakeJobs() });
    expect(result).toEqual({ kind: "report", report: { outcome: "failed" } });
    const work = store.getWork("wabc1234ef0")!;
    expect(work.state).toBe("blocked");
    expect(work.blockedReason).toBe("issue no longer exists");
    expect(executor.inputs).toEqual([]);
  });

  test("a vague 404 or a DNS failure is not proof the issue is gone: the claim is released and the work stays open", async () => {
    for (const message of ["gh issue view exited 1: HTTP 404: Not Found", "gh issue view exited 1: getaddrinfo: host not found", "gh: command not found"]) {
      const { handler } = handlerWith(async () => { throw new Error(message); });
      const result = await handler.run({ worker: "finn", claim, job: workJob(), jobs: new FakeJobs() });
      expect(result).toEqual({ kind: "release", reason: "issue lookup failed" });
      expect(store.getWork("wabc1234ef0")!.state).toBe("queued");
    }
  });

  test("a temporary failure releases the claim; the count lives in the work events, so a new handler continues it, and after the bound the work is blocked with the cause", async () => {
    const outcomes: Array<{ kind: string }> = [];
    let executorUsed = false;
    for (let i = 0; i < 241; i++) {
      // a new handler every time: the bound must not depend on process memory
      const { handler, executor } = handlerWith(async () => { throw new Error("gh issue view exited 1: HTTP 502 Bad Gateway"); });
      outcomes.push(await handler.run({ worker: "finn", claim, job: workJob(), jobs: new FakeJobs() }) as never);
      if (executor.inputs.length) executorUsed = true;
    }
    expect(outcomes.slice(0, 240).every((o) => o.kind === "release")).toBe(true);
    expect(outcomes[240]).toEqual({ kind: "report", report: { outcome: "failed" } });
    const work = store.getWork("wabc1234ef0")!;
    expect(work.state).toBe("blocked");
    expect(work.blockedReason).toBe("issue lookup kept failing");
    expect(executorUsed).toBe(false);
  });

  test("a GitHub 5xx server error is a transient remote read, not a verdict", async () => {
    const { handler } = handlerWith(async () => { throw new Error("gh issue view exited 1: gh: Server Error (HTTP 502)"); });
    const result = await handler.run({ worker: "finn", claim, job: workJob(), jobs: new FakeJobs() });
    expect(result).toEqual({ kind: "release", reason: "issue lookup failed" });
    expect(store.getWork("wabc1234ef0")!.state).toBe("queued");
  });

  test("a successful lookup resets the count", async () => {
    let fail = true;
    const { handler } = handlerWith(async () => { if (fail) throw new Error("gh issue view exited 1: timeout"); return { title: "t", body: BODY }; });
    expect((await handler.run({ worker: "finn", claim, job: workJob(), jobs: new FakeJobs() })).kind).toBe("release");
    fail = false;
    await handler.run({ worker: "finn", claim, job: workJob(), jobs: new FakeJobs() });
    fail = true;
    const outcomes = [];
    for (let i = 0; i < 5; i++) outcomes.push((await handler.run({ worker: "finn", claim, job: workJob(), jobs: new FakeJobs() })).kind);
    expect(outcomes).toEqual(Array(5).fill("release"));
  });
});

describe("a remote read before the session (#426)", () => {
  const HEAD = "a".repeat(40);
  const claim = { id: "claim-1", jobId: "job-1" } as MeshClaim;

  /** A revising work whose pull request the read must confirm before any session is reserved. */
  function revising() {
    const created = store.createWork({
      repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0", config: loadWorkConfig({}),
    }).work;
    store.recordPullRequest(created.workId, { number: 12, head: HEAD, url: "https://github.com/rfcclub/anima/pull/12" });
    store.setState(created.workId, "revising");
    const revise = workJob({ type: "revise", target: { repo: "rfcclub/anima", kind: "pr", number: 12, headSha: HEAD } });
    store.appendEvent(created.workId, "revise-dispatched", { jobId: revise.id, head: HEAD, number: 12 });
    return revise;
  }

  function handlerWith(overrides: Partial<Parameters<typeof createWorkHandler>[0]> = {}) {
    const executor = new FakeExecutor();
    const handler = createWorkHandler({
      store, executor, github, heartbeatMs: 10, now: () => clock,
      collectEvidence: async () => ({ ok: false, reason: "unused" }),
      ...overrides,
    });
    return { handler, executor };
  }

  test("a failing pull-request lookup releases the claim with its reason before any session", async () => {
    const { handler, executor } = handlerWith({
      github: { ...github, pullRequest: async () => { throw new Error("error connecting to ghes.example.test:443"); } },
    });
    const revise = revising();
    const result = await handler.run({ worker: "finn", claim, job: revise, jobs: new FakeJobs() });
    expect(result).toEqual({ kind: "release", reason: "pull request lookup failed" });
    expect(executor.inputs).toEqual([]);
    expect(store.getWork("wabc1234ef0")!.state).toBe("revising");
  });

  test("a pull request GitHub says is gone is a verdict on the job, not an outage", async () => {
    const { handler } = handlerWith({
      github: { ...github, pullRequest: async () => { throw new Error("GraphQL: Could not resolve to a PullRequest with the number of 12."); } },
    });
    const revise = revising();
    const result = await handler.run({ worker: "finn", claim, job: revise, jobs: new FakeJobs() });
    expect(result).toEqual({ kind: "report", report: { outcome: "failed" } });
    expect(store.getWork("wabc1234ef0")!.state).toBe("revising");
  });

  test("a failing revision feedback check releases the claim with its reason", async () => {
    const { handler } = handlerWith({
      validateRevision: async () => { throw new Error("error connecting to ghes.example.test:443"); },
    });
    const revise = revising();
    const result = await handler.run({ worker: "finn", claim, job: revise, jobs: new FakeJobs() });
    expect(result).toEqual({ kind: "release", reason: "revision feedback check failed" });
  });

  test("the gh runner's own timeout text is a transient remote read, not a verdict", async () => {
    // The exact message spawnGh throws when Bun's spawn deadline kills gh (src/mesh-jobs/github.ts).
    const { handler } = handlerWith({
      validateRevision: async () => { throw new Error("gh pr view timed out after 60000ms"); },
    });
    const revise = revising();
    const result = await handler.run({ worker: "finn", claim, job: revise, jobs: new FakeJobs() });
    expect(result).toEqual({ kind: "release", reason: "revision feedback check failed" });
    expect(store.getWork("wabc1234ef0")!.state).toBe("revising");
  });

  test("an older `exited 143` deadline kill is a transient remote read too", async () => {
    // The shape a runner without the timeout wording produced: silence before the SIGTERM is the outage, not a verdict.
    const { handler } = handlerWith({
      validateRevision: async () => { throw new Error("gh pr view exited 143: "); },
    });
    const revise = revising();
    const result = await handler.run({ worker: "finn", claim, job: revise, jobs: new FakeJobs() });
    expect(result).toEqual({ kind: "release", reason: "revision feedback check failed" });
  });

  test("GitHub's rate limit answer is a transient remote read", async () => {
    const { handler } = handlerWith({
      validateRevision: async () => { throw new Error("gh: API rate limit exceeded for 203.0.113.7. (HTTP 403)"); },
    });
    const revise = revising();
    const result = await handler.run({ worker: "finn", claim, job: revise, jobs: new FakeJobs() });
    expect(result).toEqual({ kind: "release", reason: "revision feedback check failed" });
    expect(store.getWork("wabc1234ef0")!.state).toBe("revising");
  });

  test("a secondary rate limit answer is a transient remote read", async () => {
    const { handler } = handlerWith({
      validateRevision: async () => { throw new Error("gh: You have exceeded a secondary rate limit. (HTTP 403)"); },
    });
    const revise = revising();
    const result = await handler.run({ worker: "finn", claim, job: revise, jobs: new FakeJobs() });
    expect(result).toEqual({ kind: "release", reason: "revision feedback check failed" });
    expect(store.getWork("wabc1234ef0")!.state).toBe("revising");
  });

  test("a GitHub 5xx in the revision feedback check is a transient remote read", async () => {
    const { handler } = handlerWith({
      validateRevision: async () => { throw new Error("gh: Server Error (HTTP 502)"); },
    });
    const revise = revising();
    const result = await handler.run({ worker: "finn", claim, job: revise, jobs: new FakeJobs() });
    expect(result).toEqual({ kind: "release", reason: "revision feedback check failed" });
    expect(store.getWork("wabc1234ef0")!.state).toBe("revising");
  });

  test("a permanent misconfiguration is not released forever: after the bound the work blocks with the cause", async () => {
    const { handler } = handlerWith({
      github: { ...github, pullRequest: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:8080"); } },
    });
    const revise = revising();
    const outcomes: Array<{ kind: string }> = [];
    for (let i = 0; i < 241; i++) {
      outcomes.push(await handler.run({ worker: "finn", claim, job: revise, jobs: new FakeJobs() }) as never);
    }
    expect(outcomes.slice(0, 240).every((o) => o.kind === "release")).toBe(true);
    expect(outcomes[240]).toEqual({ kind: "report", report: { outcome: "failed" } });
    const work = store.getWork("wabc1234ef0")!;
    expect(work.state).toBe("blocked");
    expect(work.blockedReason).toBe("pull request lookup kept failing");
  });

  test("a non-transient pull-request error is reported failed, not released", async () => {
    const { handler } = handlerWith({
      github: { ...github, pullRequest: async () => { throw new Error("GraphQL: Resource not accessible by integration"); } },
    });
    const revise = revising();
    const result = await handler.run({ worker: "finn", claim, job: revise, jobs: new FakeJobs() });
    expect(result).toEqual({ kind: "report", report: { outcome: "failed" } });
    expect(store.getWork("wabc1234ef0")!.state).toBe("revising");
  });

  test("a successful feedback check after a failed one resets the consecutive-failure count", async () => {
    // The counter must count consecutive failures: a work whose feedback read failed once per revision and then
    // answered every time must never accumulate its way into the bound (rfcclub/anima#426 review).
    let fail = true;
    const { handler } = handlerWith({
      validateRevision: async () => { if (fail) throw new Error("error connecting to ghes.example.test:443"); return { ok: true }; },
    });
    const revise = revising();
    const retries = () => store.countEventsSince("wabc1234ef0",
      "remote-lookup-retry:revision feedback check", "remote-lookup-recovered:revision feedback check");
    expect((await handler.run({ worker: "finn", claim, job: revise, jobs: new FakeJobs() })).kind).toBe("release");
    expect(retries()).toBe(1);
    fail = false;
    await handler.run({ worker: "finn", claim, job: revise, jobs: new FakeJobs() });
    expect(retries()).toBe(0);
    fail = true;
    for (let i = 0; i < 5; i++) {
      expect((await handler.run({ worker: "finn", claim, job: revise, jobs: new FakeJobs() })).kind).toBe("release");
    }
    expect(retries()).toBe(5);
  });

  test("a connection error thrown after the session is never turned into a release", async () => {
    // The session already ran and closed: releasing here would re-run the whole start-work turn (#426 review).
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "done", iterations: 1, execMs: 100, cessation: "proven" });
    const { jobs, consumer } = build({
      executor,
      evidence: async () => { throw new Error("error connecting to ghes.example.test:443"); },
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(store.listSessions("wabc1234ef0")).toHaveLength(1);
    expect(jobs.released).toEqual([]);
    expect(jobs.reports.map(({ report }) => report.outcome)).toEqual(["failed"]);
  });
});

describe("who may run it", () => {
  test("blocked and accepted claims log their reason without executing a session", async () => {
    store.createWork({
      repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0", config: loadWorkConfig({}),
    });
    const logs: Array<{ message: string; fields: Record<string, unknown> }> = [];
    const executor = new FakeExecutor();
    const jobs = new FakeJobs();
    const handler = createWorkHandler({
      store, executor, github, heartbeatMs: 10,
      collectEvidence: async () => ({ ok: false, reason: "unused" }),
      log: (_level, message, fields = {}) => logs.push({ message, fields }),
    });
    const claim = { id: "claim-1", jobId: "job-1" } as MeshClaim;
    store.setState("wabc1234ef0", "blocked", "sessions exhausted");
    const blocked = await handler.run({ worker: "finn", claim, job: workJob(), jobs });
    store.setState("wabc1234ef0", "accepted");
    const accepted = await handler.run({ worker: "finn", claim, job: workJob(), jobs });
    expect(blocked).toEqual({ kind: "report", report: { outcome: "failed" } });
    expect(accepted).toEqual(blocked);
    expect(executor.inputs).toEqual([]);
    expect(logs).toEqual([
      { message: "work refused", fields: { workId: "wabc1234ef0", state: "blocked", reason: "sessions exhausted" } },
      { message: "work refused", fields: { workId: "wabc1234ef0", state: "accepted", reason: null } },
    ]);
  });

  test("a claim blocked by a changed approval also logs the blocked reason", async () => {
    store.createWork({
      repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0", config: loadWorkConfig({}),
    });
    currentBody = "different approved body";
    const logs: Array<{ message: string; fields: Record<string, unknown> }> = [];
    const executor = new FakeExecutor();
    const handler = createWorkHandler({
      store, executor, github, heartbeatMs: 10,
      collectEvidence: async () => ({ ok: false, reason: "unused" }),
      log: (_level, message, fields = {}) => logs.push({ message, fields }),
    });
    const result = await handler.run({
      worker: "finn", claim: { id: "claim-1", jobId: "job-1" } as MeshClaim, job: workJob(), jobs: new FakeJobs(),
    });
    expect(result).toEqual({ kind: "report", report: { outcome: "failed" } });
    expect(executor.inputs).toEqual([]);
    expect(logs).toContainEqual({
      message: "work refused", fields: { workId: "wabc1234ef0", state: "blocked", reason: "approval changed" },
    });
  });

  test("a worker that is not the pinned author does not run the work", async () => {
    const { jobs, executor, consumer } = build({ agent: "cleo" });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(executor.inputs.length).toBe(0);
    expect(jobs.reports.map((r) => r.report.outcome)).toEqual(["failed"]);
  });

  test("a listed extra author may start a new work, and the work is pinned to it", async () => {
    const { jobs, executor, consumer } = build({ agent: "jade", authors: ["jade"] });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(executor.inputs.length).toBe(1);
    expect(store.listWorks().map((w) => w.author)).toEqual(["jade"]);
  });

  test("an agent that is neither the author nor a listed extra author is still refused", async () => {
    const { jobs, executor, consumer } = build({ agent: "kai", authors: ["jade"] });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(executor.inputs.length).toBe(0);
    expect(jobs.reports.map((r) => r.report.outcome)).toEqual(["failed"]);
    expect(store.listWorks().length).toBe(0);
  });

  test("a work pinned to one author fails the non-pinned author's claim so it stops re-claiming without touching the work (#716)", async () => {
    const first = build({ agent: "finn", authors: ["jade"] });
    first.jobs.queued.push(workJob());
    await first.consumer.tick();
    expect(store.listWorks().map((w) => w.author)).toEqual(["finn"]);
    const before = first.executor.inputs.length;

    const second = build({ agent: "jade", authors: ["jade"] });
    second.jobs.queued.push(workJob());
    await second.consumer.tick();
    expect(second.executor.inputs.length).toBe(0);
    expect(second.jobs.reports.map((r) => r.report.outcome)).toEqual(["failed"]);
    expect(second.jobs.released).toEqual([]);
    expect(store.listWorks().map((w) => w.author)).toEqual(["finn"]);
    expect(first.executor.inputs.length).toBe(before);
  });

  test("a job without a readable work reference is not run", async () => {
    const { jobs, executor, consumer } = build();
    jobs.queued.push(workJob({ workRef: undefined }));
    await consumer.tick();
    expect(executor.inputs.length).toBe(0);
    expect(jobs.reports.map((r) => r.report.outcome)).toEqual(["failed"]);
    expect(store.listWorks().length).toBe(0);
  });
});

describe("pinned model and isolation", () => {
  test("a model-reported blocker blocks the work without host publish fallback or a done report", async () => {
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "blocked", blockedReason: "missing test fixture", iterations: 1, execMs: 500, cessation: "proven" });
    let fallbackCalls = 0;
    const { jobs, consumer } = build({
      executor,
      publishFallback: async () => { fallbackCalls++; return { published: true }; },
      evidence: async () => ({ ok: true, url: "https://example.test/pr/1" }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(store.getWork("wabc1234ef0")!.state).toBe("blocked");
    expect(store.getWork("wabc1234ef0")!.blockedReason).toContain("missing test fixture");
    expect(jobs.reports.map((r) => r.report.outcome)).toEqual(["failed"]);
    expect(fallbackCalls).toBe(0);
  });

  test("an unavailable pinned model blocks the work and no other model is tried", async () => {
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "model_unavailable", iterations: 0, execMs: 500, cessation: "proven" });
    const { jobs, consumer } = build({ executor });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(store.getWork("wabc1234ef0")!.state).toBe("blocked");
    expect(store.getWork("wabc1234ef0")!.blockedReason).toContain("model");
    expect(executor.inputs.length).toBe(1);
    expect(executor.inputs[0]!.model).toBe("agnes-3.0-flash");
    expect(jobs.reports.map((r) => r.report.outcome)).toEqual(["failed"]);
  });

  test("when the write boundary cannot be established no session starts and the work is blocked", async () => {
    const executor = new FakeExecutor();
    executor.readyResult = { ok: false, reason: "isolation unavailable: probe failed" };
    const { jobs, consumer } = build({ executor });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(executor.inputs.length).toBe(0);
    expect(store.getWork("wabc1234ef0")!.state).toBe("blocked");
    expect(store.getWork("wabc1234ef0")!.blockedReason).toContain("isolation");
    expect(store.getWork("wabc1234ef0")!.sessionsUsed).toBe(0);
  });

  test("asynchronous isolation readiness is awaited before deciding or reserving a session", async () => {
    const executor = new FakeExecutor();
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    let resolveReady!: (r: { ok: false; reason: string }) => void;
    const pending = new Promise<{ ok: false; reason: string }>((resolve) => { resolveReady = resolve; });
    executor.ready = (() => { enter(); return pending; }) as unknown as typeof executor.ready;
    const { jobs, consumer } = build({ executor });
    jobs.queued.push(workJob());
    const running = consumer.tick();
    await entered;
    try {
      expect(store.getWork("wabc1234ef0")!.state).not.toBe("blocked");
      expect(executor.inputs.length).toBe(0);
      expect(jobs.reports.length).toBe(0);
    } finally {
      resolveReady({ ok: false, reason: "isolation unavailable: async check" });
      await running;
    }
    expect(store.getWork("wabc1234ef0")!.blockedReason).toContain("async check");
    expect(store.getWork("wabc1234ef0")!.sessionsUsed).toBe(0);
  });
});

describe("lease loss", () => {
  test("lease loss during a real workspace fetch records unproven cessation without charging unused iterations", async () => {
    const source = join(root, "source"), remote = join(root, "remote.git"), bin = join(root, "slow-git-bin");
    mkdirSync(source); mkdirSync(bin);
    const git = (cwd: string, ...args: string[]) => {
      const result = Bun.spawnSync(["git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args],
        { cwd, env: { PATH: process.env.PATH ?? "", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    };
    git(root, "init", "--bare", "-q", "-b", "main", remote);
    git(source, "init", "-q", "-b", "main");
    writeFileSync(join(source, "fixture.txt"), "base");
    git(source, "add", "fixture.txt"); git(source, "commit", "-qm", "base");
    git(source, "remote", "add", "origin", remote); git(source, "push", "-q", "-u", "origin", "main");
    const realGit = Bun.which("git")!, marker = join(root, "fetch.pid");
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" fetch "*) echo $$ > "${marker}"; exec /bin/sleep 30;; esac\nexec "${realGit}" "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath ?? ""}`;
    let authorStarted = false;
    const jobs = new FakeJobs();
    jobs.heartbeat = async () => {
      if (existsSync(marker)) throw new LeaseLostError(409, "lease-lost");
      return { id: "claim-1" } as MeshClaim;
    };
    const executor = createSessionExecutor({
      store, sessionStore: {} as never, sessionManager: {} as never,
      ready: () => ({ ok: true }), cloneSource: () => source, base: "main",
      createProvider: async () => { authorStarted = true; throw new Error("unexpected author"); },
      loadIdentity: async () => { throw new Error("unexpected author"); },
      issue: async () => ({ title: "unused", body: BODY }),
    });
    const handler = createWorkHandler({
      store, executor, github, heartbeatMs: 15, heartbeatTimeoutMs: 500,
      recordStop: createStopRecorder({ store, read: readTreeGit }),
      collectEvidence: async () => ({ ok: false, reason: "unused" }),
    });
    const job = workJob();
    const claim = { id: "claim-1", jobId: job.id, worker: "finn@anima", state: "active" } as MeshClaim;
    try {
      const outcome = await handler.run({ worker: "finn", claim, job, jobs });
      expect(outcome.kind).toBe("lease-lost");
      expect(existsSync(marker)).toBe(true);
      const pid = Number(readFileSync(marker, "utf8").trim());
      let alive = true;
      try { process.kill(pid, 0); } catch { alive = false; }
      expect(alive).toBe(false);
      const work = store.getWork("wabc1234ef0")!;
      expect(work.state).toBe("blocked");
      expect(work.blockedReason).toContain("cessation-unproven");
      expect(work.iterationsUsed).toBe(0);
      expect(store.listSessions(work.workId)[0]!.stopCause).toBe("interrupted");
      expect(authorStarted).toBe(false);
    } finally {
      process.env.PATH = oldPath;
    }
  }, 15_000);

  test("a heartbeat lease loss prevents the aborted session from writing domain progress", async () => {
    const executor = new FakeExecutor();
    let writeRejected = false;
    let replacementSignalRejected = false;
    executor.runSession = async (input) => {
      const owner = {
        workId: input.work.workId, sessionId: input.session.sessionId, leaseId: input.claim.id,
        generation: input.session.generation, signal: input.signal,
      };
      const api = store as unknown as {
        createDomainItem?: (subject: typeof owner, id: string) => unknown;
        updateDomainItem?: (subject: typeof owner, id: string, update: unknown) => unknown;
        getDomainItem?: (workId: string, id: string) => unknown;
      };
      api.createDomainItem?.(owner, "item-1");
      if (!api.getDomainItem?.(owner.workId, "item-1")) {
        return { stopCause: "interrupted", iterations: 1, execMs: 1, cessation: "proven" };
      }
      await new Promise<void>((resolve) => {
        if (input.signal.aborted) resolve();
        else input.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      try {
        api.updateDomainItem?.(owner, "item-1", { status: "completed", evidence: [], result: { type: "text", value: "done" } });
      } catch {
        writeRejected = true;
      }
      try {
        api.updateDomainItem?.(
          { ...owner, signal: new AbortController().signal },
          "item-1",
          { status: "completed", evidence: [], result: { type: "text", value: "done" } },
        );
      } catch {
        replacementSignalRejected = true;
      }
      return { stopCause: "interrupted", iterations: 1, execMs: 1, cessation: "proven" };
    };
    const { jobs, consumer } = build({ executor });
    jobs.heartbeatError = new LeaseLostError(409, "lease-lost");
    jobs.queued.push(workJob());
    await consumer.tick();
    const api = store as unknown as { getDomainItem?: (workId: string, id: string) => { status: string } | null };
    expect(api.getDomainItem?.("wabc1234ef0", "item-1")?.status).toBe("not_started");
    expect(writeRejected).toBe(true);
    expect(replacementSignalRejected).toBe(true);
    expect(jobs.reports).toEqual([]);
  });

  test("a lost lease aborts the session; with proven cessation the work is checkpointed and nothing is reported", async () => {
    const executor = new FakeExecutor();
    executor.hangUntilAbort = true;
    const { jobs, consumer } = build({ executor });
    jobs.heartbeatError = new LeaseLostError(409, "lease-lost");
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.reports).toEqual([]);
    expect(jobs.released).toEqual([]);
    expect(store.getWork("wabc1234ef0")!.state).toBe("checkpointed");
    expect(store.listSessions("wabc1234ef0")[0]!.endedAt).not.toBeNull();
  });

  test("when the old session cannot be proven stopped the work is blocked and no new session starts", async () => {
    const executor = new FakeExecutor();
    executor.hangUntilAbort = true;
    executor.results.push({ stopCause: "interrupted", iterations: 1, execMs: 1000, cessation: "unproven" });
    const { jobs, consumer } = build({ executor });
    jobs.heartbeatError = new LeaseLostError(409, "lease-lost");
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(store.getWork("wabc1234ef0")!.state).toBe("blocked");
    expect(store.getWork("wabc1234ef0")!.blockedReason).toContain("cessation");

    // the job comes back and is claimed again: still no writer
    jobs.heartbeatError = null;
    executor.hangUntilAbort = false;
    jobs.queued.push(workJob());
    clock += 60_000;
    await consumer.tick();
    expect(executor.inputs.length).toBe(1);
  });

  test("an unproven workspace timeout records timeout without claiming a lease interruption", async () => {
    const executor = new FakeExecutor();
    executor.results.push({
      stopCause: "workspace_timeout" as never, iterations: 0, execMs: 60_000,
      cessation: "unproven", cessationCheck: "workspace-preparation-timeout",
    });
    const { jobs, consumer } = build({ executor });
    jobs.queued.push(workJob());
    await consumer.tick();
    const work = store.getWork("wabc1234ef0")!;
    expect(work.state).toBe("blocked");
    expect(work.blockedReason).toMatch(/workspace preparation timed out/i);
    expect(work.blockedReason).toMatch(/cessation-unproven/i);
    expect(store.listSessions(work.workId)[0]!.stopCause).toBe("workspace_timeout");
    expect(work.iterationsUsed).toBe(0);
  });
});

describe("caps and approval", () => {
  test("the agent's budget, not a session count, ends the run and the work waits for a grant", async () => {
    // Three sessions of 60 s are all the grant holds, and a work carries no allowance (#776).
    agentGrant(180_000);
    const { jobs, executor, consumer } = build();
    for (let i = 0; i < 4; i++) {
      jobs.queued.push(workJob());
      await consumer.tick();
      clock += 60_000;
    }
    expect(executor.inputs.length).toBe(3);
    const work = store.getWork("wabc1234ef0")!;
    expect(work.state).toBe("checkpointed");
    expect(work.blockedReason).toBeNull();
    expect(store.listBudgetRequests("finn")).toHaveLength(1);
    expect(store.agentBudget("finn").remainingMs).toBe(0);
    expect(jobs.reports).toEqual([]);
  });

  test("if the issue changed after it was enqueued the work is blocked and nothing runs", async () => {
    const { jobs, executor, consumer } = build();
    currentBody = "Intent body v2";
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(executor.inputs.length).toBe(0);
    expect(store.getWork("wabc1234ef0")!.state).toBe("blocked");
    expect(store.getWork("wabc1234ef0")!.blockedReason).toContain("approval");
  });

  test("a revise job checks the approved issue, not the PR number in its target", async () => {
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "done", iterations: 1, execMs: 100, cessation: "proven" });
    const { jobs, consumer } = build({
      executor, evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }),
    });
    // The work already exists and is revising; its approved digest is the issue body, while the revise job
    // targets PR 12 (a different body).
    const created = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: "wabc1234ef0" }).work;
    store.setState(created.workId, "revising");
    store.recordPullRequest(created.workId, { number: 12, head: "a".repeat(40), url: "https://github.com/rfcclub/anima/pull/12" });
    const reviseJob = workJob({ type: "revise", target: { repo: "rfcclub/anima", kind: "pr", number: 12, headSha: "a".repeat(40) } });
    store.appendEvent(created.workId, "revise-dispatched", { jobId: reviseJob.id, head: "a".repeat(40), number: 12 });
    jobs.queued.push(reviseJob);
    await consumer.tick();
    expect(store.getWork(created.workId)!.state).toBe("in-review");
    expect(jobs.reports[0]!.report).toEqual({ outcome: "done", evidenceRef: "https://github.com/rfcclub/anima/pull/12" });
  });
});

describe("done", () => {
  test("a model that says done without a verified pull request is not reported done", async () => {
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "done", iterations: 2, execMs: 30_000, cessation: "proven" });
    const { jobs, consumer } = build({ executor, evidence: async () => ({ ok: false, reason: "no pull request" }) });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.reports.map((r) => r.report.outcome)).toEqual(["failed"]);
    expect(store.getWork("wabc1234ef0")!.state).toBe("blocked");
    expect(store.getWork("wabc1234ef0")!.blockedReason).toContain("pull request");
  });

  test("verified pull request evidence is what the done report carries, and the work is in review", async () => {
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "done", iterations: 2, execMs: 30_000, cessation: "proven" });
    const { jobs, consumer } = build({ executor, evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }) });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.reports).toEqual([{ claimId: "claim-1", report: { outcome: "done", evidenceRef: "https://github.com/rfcclub/anima/pull/12" } }]);
    expect(store.getWork("wabc1234ef0")!.state).toBe("in-review");
    // the job is remembered so the enqueuer can confirm it once the work is accepted
    const reported = store.listEvents("wabc1234ef0").filter((e) => e.kind === "job-reported");
    expect(reported.map((e) => e.detail)).toEqual([{ jobId: "job-1", type: "start-work" }]);
    expect(store.getWork("wabc1234ef0")!.startJobId).toBe("job-1");
  });
});

describe("final session exhaustion", () => {
  /**
   * An agent grant that exactly `maxSessions` fake sessions use up (rfcclub/anima#776): the work carries no allowance,
   * so what bounds it is the budget of the agent that carries it, and `maxSessions` says when that runs out.
   */
  function limited(maxSessions: number) {
    agentGrant(60_000 * maxSessions);
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0",
      config: loadWorkConfig({ author: "finn" }) });
  }

  test("a spent budget without a PR files one request and leaves the work waiting, never blocked", async () => {
    limited(1);
    // The exact sequence of #776: the budget is spent, no pull request exists, and the fallback publish declines.
    const { jobs, consumer } = build({
      publishFallback: async () => ({ published: false, reason: "working tree is not clean" }),
      findPublishedPr: async () => false,
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    // The work is still in its non-terminal state, with a request filed: it is not released into "nothing happened".
    expect(store.getWork("wabc1234ef0")?.state).toBe("checkpointed");
    expect(store.getWork("wabc1234ef0")?.blockedReason).toBeNull();
    const requests = store.listBudgetRequests("finn");
    expect(requests.map((r) => r.status)).toEqual(["pending"]);
    expect(requests[0]!.workId).toBe("wabc1234ef0");
    expect(store.listEvents("wabc1234ef0").filter((event) => event.kind === "budget-waiting")).toHaveLength(1);
    expect(store.listEvents("wabc1234ef0").some((event) => event.kind === "limit-terminal-declined")).toBe(true);
    expect(jobs.released).toEqual(["claim-1"]);
    expect(jobs.reports).toEqual([]);
  });

  test("final max_reached can publish and enter review", async () => {
    limited(1);
    const { jobs, consumer } = build({ publishFallback: async () => ({ published: true }),
      evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }) });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(store.getWork("wabc1234ef0")?.state).toBe("in-review");
    expect(jobs.reports[0]?.report.outcome).toBe("done");
  });

  test("SC-020 a host publish is recorded with the pull request URL, the stop cause and the checks that ran", async () => {
    limited(1);
    const { jobs, consumer } = build({
      publishFallback: async () => ({ published: true, host: { sha: "c".repeat(40), prOutput: "{}", checks: ["no-change", "tests"] } }),
      evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();

    expect(store.getWork("wabc1234ef0")?.state).toBe("in-review");
    expect(store.listEvents("wabc1234ef0").filter((event) => event.kind === "published-by-host").map((event) => event.detail)).toEqual([
      { url: "https://github.com/rfcclub/anima/pull/12", stopCause: "max_reached", checks: ["no-change", "tests"] },
    ]);
  });

  test("a fallback push is verified against the commit the host pushed, not against what GitHub reports (rfcclub/anima#726)", async () => {
    limited(1);
    const PUSHED = "c".repeat(40);
    const seen: Array<{ revise: boolean; expectHead?: string }> = [];
    const { jobs, consumer } = build({
      publishFallback: async () => ({ published: true, pushedSha: PUSHED }),
      evidenceOptions: seen,
      evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();

    expect(seen).toEqual([{ revise: false, expectHead: PUSHED }]);
    expect(store.getWork("wabc1234ef0")?.state).toBe("in-review");
    expect(jobs.reports[0]?.report.outcome).toBe("done");
  });

  test("a fallback push whose commit never becomes the head blocks with a reason naming both commits", async () => {
    limited(1);
    const PUSHED = "c".repeat(40);
    const { jobs, consumer } = build({
      publishFallback: async () => ({ published: true, pushedSha: PUSHED }),
      evidence: async () => ({ ok: false, reason: `publish fallback head not visible: pushed ${PUSHED}, GitHub head ${"a".repeat(40)}` }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();

    const work = store.getWork("wabc1234ef0")!;
    expect(work.state).toBe("blocked");
    expect(work.blockedReason).toContain(PUBLISH_FALLBACK_NO_PR_PREFIX);
    expect(work.blockedReason).toContain(PUSHED);
    expect(work.blockedReason).toContain("a".repeat(40));
  });

  test("SC-028 failing to record the host event does not stop the evidence flow", async () => {
    limited(1);
    const original = store.appendEvent.bind(store);
    store.appendEvent = ((workId: string, kind: string, detail: unknown) => {
      if (kind === "published-by-host") throw new Error("disk full");
      return original(workId, kind as never, detail as never);
    }) as typeof store.appendEvent;
    const { jobs, consumer } = build({
      publishFallback: async () => ({ published: true, host: { sha: "c".repeat(40), prOutput: "{}", checks: ["tests"] } }),
      evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();

    expect(store.getWork("wabc1234ef0")?.state).toBe("in-review");
    expect(jobs.reports[0]?.report.outcome).toBe("done");
  });

  test("SC-027 a pushed branch without a pull request is recorded with its commit; the work waits, not blocks", async () => {
    limited(1);
    const { jobs, consumer } = build({
      publishFallback: async () => ({ published: false, reason: "pr-create-failed (branch pushed)", hostPushed: true, hostSha: "d".repeat(40) }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();

    // Spending the agent's budget never blocks the work (#776): the host push is still recorded, the work waits.
    expect(store.getWork("wabc1234ef0")?.state).toBe("checkpointed");
    expect(store.getWork("wabc1234ef0")?.blockedReason).toBeNull();
    expect(store.listEvents("wabc1234ef0").filter((event) => event.kind === "host-push-without-pr").map((event) => event.detail))
      .toEqual([{ branch: store.getWork("wabc1234ef0")!.branch, commit: "d".repeat(40), reason: "pr-create-failed (branch pushed)" }]);
    expect(store.listBudgetRequests("finn").map((r) => r.status)).toEqual(["pending"]);
  });

  test("the pushed-without-PR event is not written when the pull request turns out to exist (the response was lost)", async () => {
    limited(1);
    const { jobs, consumer } = build({
      publishFallback: async () => ({ published: false, reason: "pr-create-failed (branch pushed)", hostPushed: true, hostSha: "d".repeat(40) }),
      findPublishedPr: async () => true,
      evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();

    expect(store.getWork("wabc1234ef0")?.state).toBe("in-review");
    expect(store.listEvents("wabc1234ef0").some((event) => event.kind === "host-push-without-pr")).toBe(false);
  });

  test("the pushed-without-PR event is not written when the pull request lookup fails (unknown is not absent)", async () => {
    limited(1);
    const { jobs, consumer } = build({
      publishFallback: async () => ({ published: false, reason: "pr-create-failed (branch pushed)", hostPushed: true, hostSha: "d".repeat(40) }),
      findPublishedPr: async () => { throw new Error("github down"); },
    });
    jobs.queued.push(workJob());
    await consumer.tick();

    expect(store.listEvents("wabc1234ef0").some((event) => event.kind === "host-push-without-pr")).toBe(false);
  });

  test("the pushed-without-PR event is not written by a writer whose generation moved during the publish", async () => {
    limited(1);
    const { jobs, consumer } = build({
      publishFallback: async () => {
        advanceGeneration("wabc1234ef0");
        return { published: false, reason: "pr-create-failed (branch pushed)", hostPushed: true, hostSha: "d".repeat(40) };
      },
    });
    jobs.queued.push(workJob());
    await consumer.tick();

    expect(store.listEvents("wabc1234ef0").some((event) => event.kind === "host-push-without-pr")).toBe(false);
  });

  test("a pre-existing PR is collected as evidence rather than mistaken for no publication", async () => {
    limited(1);
    const { jobs, consumer } = build({ publishFallback: async () => ({ published: false, reason: "pull request already exists" }),
      findPublishedPr: async () => true,
      evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }) });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(store.getWork("wabc1234ef0")?.state).toBe("in-review");
    expect(jobs.reports[0]?.report.outcome).toBe("done");
  });

  test("an unavailable PR lookup does not claim no PR exists", async () => {
    limited(1);
    const { jobs, consumer } = build({ publishFallback: async () => ({ published: false }),
      findPublishedPr: async () => { throw new Error("GitHub unavailable"); } });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(store.getWork("wabc1234ef0")?.state).toBe("checkpointed");
    expect(jobs.released).toEqual(["claim-1"]);
  });

  test("a failed fallback still files the request and leaves the work waiting", async () => {
    limited(1);
    const { jobs, consumer } = build({
      publishFallback: async () => { throw new Error("publish unavailable"); },
      findPublishedPr: async () => false,
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(store.getWork("wabc1234ef0")?.state).toBe("checkpointed");
    expect(store.getWork("wabc1234ef0")?.blockedReason).toBeNull();
    expect(store.listBudgetRequests("finn")).toHaveLength(1);
  });

  test("the final session waits without a publish fallback too, and one request is filed", async () => {
    limited(1);
    const { jobs, consumer } = build({ findPublishedPr: async () => false });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(store.getWork("wabc1234ef0")?.state).toBe("checkpointed");
    expect(store.listBudgetRequests("finn")).toHaveLength(1);
    expect(jobs.released).toEqual(["claim-1"]);
  });

  test("a lease lost while looking up the PR cannot block exhausted work", async () => {
    limited(1);
    const jobs = new FakeJobs();
    let checked = false;
    const { consumer } = build({ jobs, publishFallback: async () => ({ published: false }),
      findPublishedPr: async () => {
        checked = true;
        jobs.heartbeatError = new LeaseLostError(409, "lost");
        await new Promise((resolve) => setTimeout(resolve, 40));
        return false;
      } });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(checked).toBe(true);
    expect(store.getWork("wabc1234ef0")?.state).not.toBe("blocked");
    expect(jobs.reports).toEqual([]);
  });

  test("a remaining session is released", async () => {
    limited(2);
    const { jobs, consumer } = build({ publishFallback: async () => ({ published: false }) });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(store.getWork("wabc1234ef0")?.state).toBe("checkpointed");
    expect(jobs.released).toEqual(["claim-1"]);
  });

  test("unproven cessation keeps its own blocking reason", async () => {
    limited(1);
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "max_reached", iterations: 1, execMs: 1, cessation: "unproven" });
    const { jobs, consumer } = build({ executor });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(store.getWork("wabc1234ef0")?.blockedReason).toContain("cessation-unproven");
  });

  test("a lost lease cannot block or report session exhaustion", async () => {
    limited(1);
    const executor = new FakeExecutor();
    executor.sessionMs = 40;
    const jobs = new FakeJobs();
    jobs.heartbeatError = new LeaseLostError(409, "lost");
    const { consumer } = build({ executor, jobs });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(store.getWork("wabc1234ef0")?.state).not.toBe("blocked");
    expect(jobs.reports).toEqual([]);
  });
});

describe("host publish fallback", () => {
  test("SC-001 deadline with the agent's budget spent runs the fallback as limit-terminal", async () => {
    agentGrant(500);
    const created = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0",
      config: loadWorkConfig({ caps: { sessionWallMs: 500 } }) }).work;
    expect(created.execMsUsed).toBe(0);
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "deadline", iterations: 1, execMs: 500, cessation: "proven" });
    const fallbackInputs: Array<{ limitTerminal?: boolean }> = [];
    const { jobs, consumer } = build({ executor, publishFallback: async (input) => {
      fallbackInputs.push(input);
      return { published: false };
    } });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(fallbackInputs).toHaveLength(1);
    expect(fallbackInputs[0]?.limitTerminal).toBe(true);
  });

  test("SC-002 deadline with wall time and sessions left does not run the fallback", async () => {
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "deadline", iterations: 1, execMs: 100, cessation: "proven" });
    let fallbackCalls = 0;
    const { jobs, consumer } = build({ executor, publishFallback: async () => {
      fallbackCalls++;
      return { published: false };
    } });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(fallbackCalls).toBe(0);
    expect(store.getWork("wabc1234ef0")?.state).toBe("checkpointed");
    expect(jobs.released).toEqual(["claim-1"]);
  });

  test("SC-003 deadline with the agent's budget spent runs the fallback as limit-terminal", async () => {
    agentGrant(100);
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0",
      config: loadWorkConfig({}) });
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "deadline", iterations: 1, execMs: 100, cessation: "proven" });
    const fallbackInputs: Array<{ limitTerminal?: boolean }> = [];
    const { jobs, consumer } = build({ executor, publishFallback: async (input) => {
      fallbackInputs.push(input);
      return { published: false };
    } });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(fallbackInputs).toHaveLength(1);
    expect(fallbackInputs[0]?.limitTerminal).toBe(true);
  });

  test("SC-004 non-publish stop causes do not run the fallback", async () => {
    const causes = ["provider_error", "blocked", "question", "worker_error", "quota", "interrupted", "unverified"] as const;
    let fallbackCalls = 0;
    for (let i = 0; i < causes.length; i++) {
      const workId = `w${String(i).padStart(10, "0")}`;
      const executor = new FakeExecutor();
      executor.results.push({ stopCause: causes[i]!, iterations: 1, execMs: 100, cessation: "proven" });
      const { jobs, consumer } = build({ executor, publishFallback: async () => {
        fallbackCalls++;
        return { published: false };
      } });
      jobs.queued.push(workJob({
        target: { repo: `rfcclub/test-${i}`, kind: "issue", number: 7 },
        workRef: `${workId}.${DIGEST}`,
      }));
      await consumer.tick();
    }
    expect(fallbackCalls).toBe(0);
  });

  test.each([{ maxSessions: 3 }, { maxSessions: 1 }])(
    "a revise at its session limit publishes onto the pull request and is not blocked (#712, maxSessions $maxSessions)",
    async ({ maxSessions }) => {
    const config = loadWorkConfig({ externalAdapter: "low", caps: { maxSessions, workWallMs: 60_000, sessionWallMs: 60_000 } });
    const { work } = store.createWork({ repo: "example/repo", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0", config });
    const head = "a".repeat(40);
    const url = "https://github.com/example/repo/pull/12";
    store.recordPullRequest(work.workId, { number: 12, head, url });
    store.setState(work.workId, "revising");
    const recordStop = createStopRecorder({ store, read: (_tree, args) => args[0] === "rev-parse" ? head : "" });
    let pushes = 0;
    const handler = createWorkHandler({
      store, config, github, heartbeatMs: 10,
      executor: {
        adapterKind: "low",
        ready: () => ({ ok: true }),
        async runSession({ session }) {
          const scratch = join(work.root, "tmp");
          mkdirSync(scratch, { recursive: true });
          writeFileSync(join(scratch, `AGENT_HANDOFF_${session.sessionId}.md`), "Next: verify the revision.");
          return { stopCause: "max_reached", iterations: 1, execMs: 60_000, cessation: "proven" };
        },
      },
      continuation: () => ({ ok: true }),
      recordStop: (input) => captureLimitHandoff(store, input.work, recordStop(input)),
      collectEvidence: async () => ({ ok: true, url }),
      publishFallback: async (input) => {
        if (shouldContinueAfterLimit(store, input)) return { published: false };
        pushes++;
        return { published: true };
      },
    });
    const jobs = new FakeJobs();
    const job = workJob({ type: "revise", target: { repo: work.repo, kind: "pr", number: 12, headSha: head } });
    store.appendEvent(work.workId, "revise-dispatched", { jobId: job.id, head, number: 12 });
    jobs.queued.push(job);
    const claim = (await jobs.claim())!;
    const outcome = await handler.run({ worker: config.author, claim, job, jobs });
    // The session count no longer ends a work with an open pull request: the limit commit goes onto the PR branch.
    expect(pushes).toBe(1);
    expect(outcome).toEqual({ kind: "report", report: { outcome: "done", evidenceRef: "https://github.com/example/repo/pull/12" } });
    expect(store.getWork(work.workId)?.state).toBe("in-review");
    expect(store.getWork(work.workId)?.blockedReason).toBeNull();
  });

  test("SC-005 a revise session ending in deadline is limit-terminal and runs the fallback", async () => {
    const created = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0",
      config: loadWorkConfig({ caps: { workWallMs: 500, sessionWallMs: 500 } }) }).work;
    store.setState(created.workId, "revising");
    store.recordPullRequest(created.workId, { number: 12, head: "a".repeat(40), url: "https://github.com/rfcclub/anima/pull/12" });
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "deadline", iterations: 1, execMs: 500, cessation: "proven" });
    const inputs: Array<{ limitTerminal?: boolean }> = [];
    const { jobs, consumer } = build({ executor, publishFallback: async (input) => {
      inputs.push(input);
      return { published: false, reason: "working tree is not clean" };
    } });
    const reviseJob = workJob({ type: "revise", target: { repo: "rfcclub/anima", kind: "pr", number: 12, headSha: "a".repeat(40) } });
    store.appendEvent(created.workId, "revise-dispatched", { jobId: reviseJob.id, head: "a".repeat(40), number: 12 });
    jobs.queued.push(reviseJob);
    await consumer.tick();
    // Its uncommitted work must reach the host publish (#682 checks apply), and the decline must not block for a limit.
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.limitTerminal).toBe(true);
    expect(store.getWork(created.workId)?.state).toBe("checkpointed");
    expect(store.getWork(created.workId)?.blockedReason).toBeNull();
    expect(jobs.released).toEqual(["claim-1"]);
  });

  async function expectDirtyReviseToReachPublish(stopCause: "deadline" | "max_reached") {
    const head = "a".repeat(40);
    const pushedHead = "c".repeat(40);
    const url = "https://github.com/rfcclub/anima/pull/12";
    const config = loadWorkConfig({ caps: { maxSessions: 3, workWallMs: 60_000, sessionWallMs: 500 } });
    const { work } = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0", config });
    store.recordPullRequest(work.workId, { number: 12, head, url });
    store.setState(work.workId, "revising");
    const executor = new FakeExecutor();
    executor.results.push({ stopCause, iterations: 1, execMs: 500, cessation: "proven" });
    const recordStop = createStopRecorder({ store, read: (_tree, args) =>
      args[0] === "rev-parse" ? head : " M src/example.ts\n" });
    let checkpoints = 0;
    let publishes = 0;
    const evidenceOptions: Array<{ revise: boolean; expectHead?: string }> = [];
    const { jobs, consumer } = build({ executor, recordStop,
      checkpointCommit: async () => { checkpoints++; return { checked: true as const, sha: "b".repeat(40), files: [] }; },
      publishFallback: async () => { publishes++; return { published: true, pushedSha: pushedHead }; },
      evidenceOptions,
      evidence: async () => ({ ok: true, url }),
    });
    const reviseJob = workJob({ type: "revise", target: { repo: work.repo, kind: "pr", number: 12, headSha: head } });
    store.appendEvent(work.workId, "revise-dispatched", { jobId: reviseJob.id, head, number: 12 });
    jobs.queued.push(reviseJob);
    await consumer.tick();

    expect(checkpoints).toBe(0);
    expect(publishes).toBe(1);
    expect(evidenceOptions).toEqual([{ revise: true, expectHead: pushedHead }]);
    expect(jobs.reports.map(({ report }) => report.outcome)).toEqual(["done"]);
    expect(store.getWork(work.workId)?.state).toBe("in-review");
    expect(store.getWork(work.workId)?.blockedReason).toBeNull();
  }

  test("SC-1 a dirty revise at its deadline reaches the host publish with checkpointing configured", async () => {
    await expectDirtyReviseToReachPublish("deadline");
  });

  test("SC-2 a dirty revise at its iteration limit reaches the host publish with checkpointing configured", async () => {
    await expectDirtyReviseToReachPublish("max_reached");
  });

  test("a revise round whose fallback publishes a new head is not counted as a stalled round", async () => {
    // The evidence collection inside the fallback records the new head before the round is counted, so the round
    // compares the reserved head with the verified one and never writes `revise-round-stalled` (rfcclub/anima#712).
    const HEAD = "a".repeat(40);
    const NEXT = "b".repeat(40);
    const url = "https://github.com/rfcclub/anima/pull/12";
    const created = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0",
      config: loadWorkConfig({ caps: { maxStalledRounds: 1 } }) }).work;
    store.recordPullRequest(created.workId, { number: 12, head: HEAD, url });
    store.setState(created.workId, "revising");
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "max_reached", iterations: 1, execMs: 600_000, cessation: "proven" });
    let pushes = 0;
    const { jobs, consumer } = build({
      executor,
      publishFallback: async () => { pushes++; return { published: true }; },
      evidence: async (workId) => {
        store.recordPullRequest(workId, { number: 12, head: NEXT, url });
        return { ok: true, url };
      },
    });
    const reviseJob = workJob({ type: "revise", target: { repo: "rfcclub/anima", kind: "pr", number: 12, headSha: HEAD } });
    store.appendEvent(created.workId, "revise-dispatched", { jobId: reviseJob.id, head: HEAD, number: 12 });
    jobs.queued.push(reviseJob);
    await consumer.tick();
    expect(pushes).toBe(1);
    expect(store.getWork(created.workId)?.prHead).toBe(NEXT);
    expect(store.listEvents(created.workId).filter((event) => event.kind === "revise-round-stalled")).toEqual([]);
    expect(store.getWork(created.workId)?.state).not.toBe("blocked");
  });

  test("a revise that says done over a dirty tree the host cannot publish is blocked with that reason (#841)", async () => {
    // The session edited the pull request branch and then stopped as done without committing or publishing. The host
    // publish declares the tree unclean, and this lane has no host publish at all: the round must not be reported done
    // and must not read as "no verified pull request" (the pull request exists; its head simply did not move).
    const HEAD = "a".repeat(40);
    const url = "https://github.com/rfcclub/anima/pull/12";
    const created = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0",
      config: loadWorkConfig({}) }).work;
    store.recordPullRequest(created.workId, { number: 12, head: HEAD, url });
    store.setState(created.workId, "revising");
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "done", iterations: 3, execMs: 90_000, cessation: "proven" });
    const recordStop = createStopRecorder({ store, read: (_tree, args) => args[0] === "rev-parse" ? HEAD : " M src/example.ts\n" });
    const { jobs, consumer } = build({
      executor, recordStop,
      publishFallback: async () => ({ published: false, reason: "working tree is not clean" }),
      evidence: async () => ({ ok: false, reason: "no new commit since the review that asked for changes" }),
    });
    const reviseJob = workJob({ type: "revise", target: { repo: created.repo, kind: "pr", number: 12, headSha: HEAD } });
    store.appendEvent(created.workId, "revise-dispatched", { jobId: reviseJob.id, head: HEAD, number: 12 });
    jobs.queued.push(reviseJob);
    await consumer.tick();

    // A block is reported to Mesh as failed, never as done: the round did not finish.
    expect(jobs.reports.map(({ report }) => report.outcome)).toEqual(["failed"]);
    const work = store.getWork(created.workId)!;
    expect(work.state).toBe("blocked");
    expect(work.blockedReason).toContain("dirty tree at done");
    // The evidence failure is kept after the specific prefix: the operator must not lose the real cause.
    expect(work.blockedReason).toContain("no new commit since the review that asked for changes");
    expect(work.blockedReason).not.toContain("no verified pull request");
  });

  test("SC-026 max_reached sets limitTerminal only when a cap is exhausted", async () => {
    const inputs: Array<{ limitTerminal?: boolean }> = [];
    const { jobs, consumer } = build({ publishFallback: async (input) => {
      inputs.push(input);
      return { published: false };
    } });
    jobs.queued.push(workJob());
    await consumer.tick();

    const finalWorkId = "w0000000001";
    // The agent's grant is one default fake session: the second work's session spends it, so its stop is limit-terminal.
    agentGrant(60_000);
    store.createWork({ repo: "rfcclub/anima", issue: 8, approvedDigest: DIGEST, workId: finalWorkId,
      config: loadWorkConfig({}) });
    const finalJobs = new FakeJobs();
    const finalExecutor = new FakeExecutor();
    const finalHandler = createWorkHandler({
      store, executor: finalExecutor, github, heartbeatMs: 10, now: () => clock,
      collectEvidence: async () => ({ ok: false, reason: "no pull request" }),
      publishFallback: async (input) => { inputs.push(input); return { published: false }; },
    });
    const finalConsumer = new MeshJobConsumer({
      workers: [{ agent: "finn", jobs: finalJobs }], github, runTurn: async () => { throw new Error("review path not used"); },
      heartbeatMs: 10, turnTimeoutMs: 1000, now: () => clock, work: finalHandler, releaseBackoffMs: 30_000,
    });
    finalJobs.queued.push(workJob({ workRef: `${finalWorkId}.${DIGEST}` }));
    await finalConsumer.tick();
    expect(store.getWork(finalWorkId)).toMatchObject({ sessionsUsed: 1 });
    expect(store.agentBudget("finn").remainingMs).toBe(0);
    expect(inputs).toHaveLength(2);
    expect(inputs[0]?.limitTerminal).toBeFalsy();
    expect(inputs[1]?.limitTerminal).toBe(true);
  });

  test("SC-021 a limit-terminal fallback decline is recorded with what was spent and the work waits", async () => {
    agentGrant(500);
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0",
      config: loadWorkConfig({ caps: { sessionWallMs: 500 } }) });
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "deadline", iterations: 1, execMs: 500, cessation: "proven" });
    const { jobs, consumer } = build({ executor, publishFallback: async () => ({ published: false, reason: "working tree is not clean" }) });
    jobs.queued.push(workJob());
    await consumer.tick();
    // Spending the agent's budget never blocks the work (#776): it waits in its non-terminal state.
    expect(store.getWork("wabc1234ef0")?.state).toBe("checkpointed");
    expect(store.getWork("wabc1234ef0")?.blockedReason).toBeNull();
    // The operator still sees how much the agent spent, not a generic sentence.
    const declined = store.listEvents("wabc1234ef0").filter((event) => event.kind === "limit-terminal-declined");
    expect(declined).toHaveLength(1);
    expect((declined[0]!.detail as { limit: string }).limit).toMatch(SPENT_LIMIT);
    expect(declined[0]!.detail).toMatchObject({ reason: "working tree is not clean" });
    expect(store.listBudgetRequests("finn").map((r) => r.status)).toEqual(["pending"]);
  });

  test("SC-024 a decline is work-scoped across generation 1 and 2 and operator recovery resets it", async () => {
    // The grant covers the helper's 100 ms session and one 60 s fake session exactly, so the tick's session is the
    // one that spends it (rfcclub/anima#776: the agent's budget, not a per-work session count). One session is
    // bounded by its deadline, so the wall is at least the 60 s the fake session really runs; the helper stops its
    // first session early and is charged only what it used.
    const createCheckpointedAfterFirstReservation = (workId: string, repo: string) => {
      agentGrant(60_100);
      store.createWork({ repo, issue: 7, approvedDigest: DIGEST, workId,
        config: loadWorkConfig({ caps: { sessionWallMs: 60_100 } }) });
      const first = store.reserveSession(workId, { jobId: "job-0", claimId: "claim-0" });
      expect(first.ok).toBe(true);
      if (!first.ok) throw new Error(first.reason);
      store.closeSession(first.session.sessionId, { iterations: 1, execMs: 100, stopCause: "deadline" });
      store.appendEvent(workId, "limit-terminal-declined", { limit: "agent budget spent after 1 session and 100 s", reason: "no reason given" });
    };

    createCheckpointedAfterFirstReservation("wabc1234ef0", "rfcclub/anima");
    const executor = new FakeExecutor();
    let calls = 0;
    const { jobs, consumer } = build({ executor, publishFallback: async () => { calls++; return { published: false }; } });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(store.listSessions("wabc1234ef0").map((session) => session.generation)).toEqual([1, 2]);
    expect(calls).toBe(0);

    const recoveredId = "w0000000002";
    createCheckpointedAfterFirstReservation(recoveredId, "rfcclub/other");
    store.appendEvent(recoveredId, "operator-recovery", {});
    const recoveredJobs = new FakeJobs();
    const recoveredHandler = createWorkHandler({ store, executor: new FakeExecutor(), github, heartbeatMs: 10, now: () => clock,
      collectEvidence: async () => ({ ok: false, reason: "no pull request" }),
      publishFallback: async () => { calls++; return { published: false }; } });
    const recoveredConsumer = new MeshJobConsumer({ workers: [{ agent: "finn", jobs: recoveredJobs }], github,
      runTurn: async () => { throw new Error("review path not used"); }, heartbeatMs: 10, turnTimeoutMs: 1000,
      now: () => clock, work: recoveredHandler, releaseBackoffMs: 30_000 });
    recoveredJobs.queued.push(workJob({ workRef: `${recoveredId}.${DIGEST}` }));
    await recoveredConsumer.tick();
    expect(store.listSessions(recoveredId).map((session) => session.generation)).toEqual([1, 2]);
    expect(calls).toBe(1);
  });

  test("SC-035 a PR lookup prevents blocking on a decline and sends the work to evidence", async () => {
    agentGrant(100);
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0",
      config: loadWorkConfig({}) });
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "max_reached", iterations: 1, execMs: 100, cessation: "proven" });
    let lookups = 0;
    let evidenceCalls = 0;
    const { jobs, consumer } = build({ executor, findPublishedPr: async () => { lookups++; return true; },
      publishFallback: async () => ({ published: false, reason: "working tree is not clean" }),
      evidence: async () => { evidenceCalls++; return { ok: true, url: "https://github.com/rfcclub/anima/pull/12" }; } });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(lookups).toBe(1);
    expect(evidenceCalls).toBe(1);
    expect(store.getWork("wabc1234ef0")?.state).toBe("in-review");
    expect(jobs.reports[0]?.report).toEqual({ outcome: "done", evidenceRef: "https://github.com/rfcclub/anima/pull/12" });
  });

  test("SC-036 a failed PR lookup does not block or record a decline", async () => {
    agentGrant(100);
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0",
      config: loadWorkConfig({}) });
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "max_reached", iterations: 1, execMs: 100, cessation: "proven" });
    let lookups = 0;
    const { jobs, consumer } = build({ executor, findPublishedPr: async () => { lookups++; throw new Error("lookup unavailable"); },
      publishFallback: async () => ({ published: false, reason: "working tree is not clean" }) });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(lookups).toBeGreaterThan(0);
    expect(store.getWork("wabc1234ef0")?.state).toBe("checkpointed");
    expect(store.listEvents("wabc1234ef0").some((event) => event.kind === "limit-terminal-declined")).toBe(false);
  });

  test("SC-037 no published PR records the limit-terminal decline and the work waits", async () => {
    agentGrant(100);
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0",
      config: loadWorkConfig({}) });
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "max_reached", iterations: 1, execMs: 100, cessation: "proven" });
    const { jobs, consumer } = build({ executor, findPublishedPr: async () => false,
      publishFallback: async () => ({ published: false, reason: "working tree is not clean" }) });
    jobs.queued.push(workJob());
    await consumer.tick();
    // Spending budget never blocks the work (#776): the decline is recorded and the work waits for its request.
    expect(store.getWork("wabc1234ef0")?.state).toBe("checkpointed");
    expect(store.getWork("wabc1234ef0")?.blockedReason).toBeNull();
    expect(store.listEvents("wabc1234ef0").some((event) => event.kind === "limit-terminal-declined")).toBe(true);
    expect(store.listBudgetRequests("finn").map((r) => r.status)).toEqual(["pending"]);
  });

  test("SC-025 an existing-PR decline is collected as evidence without blocking", async () => {
    agentGrant(100);
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0",
      config: loadWorkConfig({}) });
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "max_reached", iterations: 1, execMs: 100, cessation: "proven" });
    let evidenceCalls = 0;
    const { jobs, consumer } = build({ executor,
      publishFallback: async () => ({ published: false, reason: "pull request already exists" }),
      evidence: async () => { evidenceCalls++; return { ok: true, url: "https://github.com/rfcclub/anima/pull/12" }; } });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(evidenceCalls).toBe(1);
    expect(store.getWork("wabc1234ef0")?.state).toBe("in-review");
    expect(jobs.reports[0]?.report.outcome).toBe("done");
  });

  test("a max_reached session whose work is committed is published and reaches review", async () => {
    const executor = new FakeExecutor(); // default: max_reached
    const { jobs, consumer } = build({
      executor,
      publishFallback: async () => ({ published: true }),
      evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(store.getWork("wabc1234ef0")!.state).toBe("in-review");
    expect(jobs.reports).toEqual([{ claimId: "claim-1", report: { outcome: "done", evidenceRef: "https://github.com/rfcclub/anima/pull/12" } }]);
  });

  test("when the fallback publishes nothing the claim is released as before", async () => {
    const executor = new FakeExecutor();
    const { jobs, consumer } = build({
      executor,
      publishFallback: async () => ({ published: false, reason: "working tree is not clean" }),
      evidence: async () => ({ ok: false, reason: "no pull request" }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.released).toEqual(["claim-1"]);
    expect(jobs.reports).toEqual([]);
    expect(store.getWork("wabc1234ef0")!.state).toBe("checkpointed");
  });

  test("the lease heartbeat keeps running while the fallback publishes", async () => {
    const executor = new FakeExecutor();
    const { jobs, consumer } = build({
      executor,
      publishFallback: async () => { await new Promise((r) => setTimeout(r, 60)); return { published: true }; },
      evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.heartbeats).toBeGreaterThanOrEqual(2);
  });

  test("the fallback gets a guard that fails once the work generation moves on", async () => {
    const executor = new FakeExecutor();
    let guard: (() => void) | undefined;
    const { jobs, consumer } = build({
      executor,
      publishFallback: (async (input: { guard?: () => void }) => { guard = input.guard; return { published: false }; }) as never,
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(guard).toBeDefined();
    expect(() => guard!()).not.toThrow();
    // a later session reserves the work: the generation moves on, so the earlier writer is stale
    expect(store.reserveSession("wabc1234ef0", { jobId: "job-2", claimId: "claim-2" }).ok).toBe(true);
    expect(() => guard!()).toThrow(/stale writer/);
  });

  test("a lease lost while the evidence is collected neither moves the work to review nor reports done", async () => {
    const executor = new FakeExecutor();
    const jobsRef = new FakeJobs();
    const { jobs, consumer } = build({
      executor, jobs: jobsRef,
      publishFallback: async () => ({ published: true }),
      evidence: async () => {
        jobsRef.heartbeatError = new LeaseLostError(409, "lease-lost");
        await new Promise((r) => setTimeout(r, 40)); // the heartbeat (10ms) notices while the GitHub call is in flight
        return { ok: true, url: "https://github.com/rfcclub/anima/pull/12" };
      },
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.reports).toEqual([]);
    expect(store.getWork("wabc1234ef0")!.state).not.toBe("in-review");
  });

  test("a lease lost while the evidence is collected does not block the work on a late failed evidence either", async () => {
    const executor = new FakeExecutor();
    const jobsRef = new FakeJobs();
    const { jobs, consumer } = build({
      executor, jobs: jobsRef,
      publishFallback: async () => ({ published: true }),
      evidence: async () => {
        jobsRef.heartbeatError = new LeaseLostError(409, "lease-lost");
        await new Promise((r) => setTimeout(r, 40));
        return { ok: false, reason: "no pull request" };
      },
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.reports).toEqual([]);
    expect(store.getWork("wabc1234ef0")!.state).not.toBe("blocked");
  });

  test("the collector gets a guard that settles the heartbeat and then checks lease and generation", async () => {
    const executor = new FakeExecutor();
    let publishGuard: (() => void) | undefined;
    let evidenceGuard: (() => void) | undefined;
    const { jobs, consumer } = build({
      executor,
      publishFallback: (async (input: { guard?: () => void }) => { publishGuard = input.guard; return { published: true }; }) as never,
      evidence: (async (_id: string, options: { guard?: () => void }) => { evidenceGuard = options.guard; return { ok: true, url: "u" }; }) as never,
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(publishGuard).toBeDefined();
    expect(evidenceGuard).toBeDefined();
    await expect(Promise.resolve(evidenceGuard!())).resolves.toBeUndefined();
    advanceGeneration("wabc1234ef0");
    await expect(Promise.resolve().then(() => evidenceGuard!())).rejects.toThrow(/stale writer/);
  });

  test("a heartbeat still in flight when the fallback publishes nothing cannot let a lost lease report done", async () => {
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "done", iterations: 1, execMs: 1000, cessation: "proven" } as never);
    const jobsRef = new FakeJobs();
    jobsRef.heartbeatDelayMs = 40;
    jobsRef.heartbeatError = new LeaseLostError(409, "lease-lost");
    const { jobs, consumer } = build({
      executor, jobs: jobsRef,
      publishFallback: async () => { await new Promise((r) => setTimeout(r, 25)); return { published: false, reason: "skipped" }; },
      evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.reports).toEqual([]);
    expect(store.getWork("wabc1234ef0")!.state).not.toBe("in-review");
  });

  test("a generation that moved on during the fallback keeps the old done path from reporting", async () => {
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "done", iterations: 1, execMs: 1000, cessation: "proven" } as never);
    const { jobs, consumer } = build({
      executor,
      publishFallback: async () => {
        // what a stale-generation publish error becomes: the fallback reports nothing published
        advanceGeneration("wabc1234ef0");
        return { published: false, reason: "push failed: stale writer" };
      },
      evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    // a writer that lost the work reports failed (as when no session can be reserved), never done
    expect(jobs.reports).toEqual([{ claimId: "claim-1", report: { outcome: "failed" } }]);
    expect(store.getWork("wabc1234ef0")!.state).not.toBe("in-review");
  });

  test("without a fallback, a generation that moved on while the evidence was collected does not report done", async () => {
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "done", iterations: 1, execMs: 1000, cessation: "proven" } as never);
    const { jobs, consumer } = build({
      executor,
      evidence: async () => {
        advanceGeneration("wabc1234ef0");
        return { ok: true, url: "https://github.com/rfcclub/anima/pull/12" };
      },
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    // a writer that lost the work reports failed (as when no session can be reserved), never done
    expect(jobs.reports).toEqual([{ claimId: "claim-1", report: { outcome: "failed" } }]);
    expect(store.getWork("wabc1234ef0")!.state).not.toBe("in-review");
  });

  test("a delayed lost lease that is still in flight when the fallback has published cannot report done", async () => {
    const executor = new FakeExecutor();
    executor.sessionMs = 15; // the first heartbeat (10ms) is still unanswered when the session ends
    const jobsRef = new FakeJobs();
    jobsRef.heartbeatDelayMs = 40;
    jobsRef.heartbeatError = new LeaseLostError(409, "lease-lost");
    const { jobs, consumer } = build({
      executor, jobs: jobsRef,
      publishFallback: async () => ({ published: true }),
      evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.reports).toEqual([]);
    expect(store.getWork("wabc1234ef0")!.state).not.toBe("in-review");
  });

  test("a delayed lost lease still in flight does not block the work on failed evidence either", async () => {
    const executor = new FakeExecutor();
    executor.sessionMs = 15;
    const jobsRef = new FakeJobs();
    jobsRef.heartbeatDelayMs = 40;
    jobsRef.heartbeatError = new LeaseLostError(409, "lease-lost");
    const { jobs, consumer } = build({
      executor, jobs: jobsRef,
      publishFallback: async () => ({ published: true }),
      evidence: async () => ({ ok: false, reason: "no pull request" }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.reports).toEqual([]);
    expect(store.getWork("wabc1234ef0")!.state).not.toBe("blocked");
  });

  test("overlapping heartbeats cannot hide an older lost lease behind a newer success", async () => {
    const executor = new FakeExecutor();
    executor.sessionMs = 35;
    const jobsRef = new FakeJobs();
    // the first request is slow and says 409; the ones issued after it would answer ok sooner
    jobsRef.heartbeatScript = [{ delayMs: 80, error: new LeaseLostError(409, "lease-lost") }, { delayMs: 2 }, { delayMs: 2 }, { delayMs: 2 }];
    const { jobs, consumer } = build({
      executor, jobs: jobsRef,
      publishFallback: async () => ({ published: true }),
      evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.reports).toEqual([]);
    expect(store.getWork("wabc1234ef0")!.state).not.toBe("in-review");
  });

  test("without a fallback, a lost lease still in flight when the session ends cannot report done", async () => {
    const executor = new FakeExecutor();
    executor.sessionMs = 15;
    executor.results.push({ stopCause: "done", iterations: 1, execMs: 1000, cessation: "proven" } as never);
    const jobsRef = new FakeJobs();
    jobsRef.heartbeatDelayMs = 40;
    jobsRef.heartbeatError = new LeaseLostError(409, "lease-lost");
    const { jobs, consumer } = build({
      executor, jobs: jobsRef,
      evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.reports).toEqual([]);
    expect(store.getWork("wabc1234ef0")!.state).not.toBe("in-review");
  });

  test("a heartbeat issued during the fallback's PR lookup and answered 409 late stops the push and the PR", async () => {
    const executor = new FakeExecutor();
    executor.sessionMs = 5;
    const jobsRef = new FakeJobs();
    jobsRef.heartbeatDelayMs = 40;
    jobsRef.heartbeatError = new LeaseLostError(409, "lease-lost");
    const writes: string[] = [];
    const HEAD = "a".repeat(40);
    const { jobs, consumer } = build({
      executor, jobs: jobsRef,
      publishFallback: ((input: Parameters<typeof publishCommittedWork>[1]) => publishCommittedWork({
        publish: async (_w, args) => { writes.push(String(args.action)); return JSON.stringify(args.action === "open_pr" ? { status: "ok", url: "u" } : { status: "ok" }); },
        findPullRequest: async () => { await new Promise((r) => setTimeout(r, 25)); return null; },
        issue: async () => ({ title: "Intent", body: "B" }),
        base: "master",
        git: (_cwd, args) => args[0] === "status" ? "" : args[0] === "symbolic-ref" ? `refs/heads/${input.work.branch}\n` : args[0] === "rev-list" ? "2\n" : `${HEAD}\n`,
      }, input)) as never,
      evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(writes).toEqual([]);
    expect(jobs.reports).toEqual([]);
    expect(store.getWork("wabc1234ef0")!.state).not.toBe("in-review");
  });

  test("a heartbeat the gateway never answers cannot hang the handler or let it report done", async () => {
    const executor = new FakeExecutor();
    executor.sessionMs = 15; // the first heartbeat (10ms) is issued and never answered
    executor.results.push({ stopCause: "done", iterations: 1, execMs: 1000, cessation: "proven" } as never);
    const jobsRef = new FakeJobs();
    jobsRef.heartbeatHangs = true;
    const { jobs, consumer } = build({
      executor, jobs: jobsRef,
      evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }),
    });
    jobs.queued.push(workJob());
    const outcome = await Promise.race([consumer.tick().then(() => "returned"), new Promise((r) => setTimeout(() => r("hung"), 800))]);
    expect(outcome).toBe("returned");
    expect(jobs.reports).toEqual([]);
    expect(store.getWork("wabc1234ef0")!.state).not.toBe("in-review");
  });

  test("a heartbeat that never answers during the fallback also returns without writing or reporting", async () => {
    const executor = new FakeExecutor();
    executor.sessionMs = 15;
    const jobsRef = new FakeJobs();
    jobsRef.heartbeatHangs = true;
    const writes: string[] = [];
    const { jobs, consumer } = build({
      executor, jobs: jobsRef,
      publishFallback: (async (input: { settledGuard?: () => Promise<void> }) => {
        await input.settledGuard!(); // what the fallback awaits before its first write
        writes.push("push");
        return { published: true };
      }) as never,
      evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }),
    });
    jobs.queued.push(workJob());
    const outcome = await Promise.race([consumer.tick().then(() => "returned"), new Promise((r) => setTimeout(() => r("hung"), 800))]);
    expect(outcome).toBe("returned");
    expect(writes).toEqual([]);
    expect(jobs.reports).toEqual([]);
  });

  test.each([
    ["an unanswered heartbeat", (j: FakeJobs) => { j.heartbeatHangs = true; }],
    ["a 409 heartbeat", (j: FakeJobs) => { j.heartbeatError = new LeaseLostError(409, "lease-lost"); }],
  ])("%s followed by an executor that rejects keeps the work blocked locally but reports nothing", async (_name, arrange) => {
    const executor = new FakeExecutor();
    executor.hangUntilAbort = true;
    executor.rejectAfterAbort = true;
    const jobsRef = new FakeJobs();
    arrange(jobsRef);
    const { jobs, consumer } = build({ executor, jobs: jobsRef });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.reports).toEqual([]); // the claim is no longer ours: no failed report
    const w = store.getWork("wabc1234ef0")!;
    expect(w.state).toBe("blocked"); // cessation is unknown, so no new session may start
    expect(w.blockedReason).toContain("session executor failed");
  });

  test("an executor that rejects without a lease problem still reports failed", async () => {
    const executor = new FakeExecutor();
    executor.runSession = async () => { throw new Error("provider exploded"); };
    const { jobs, consumer } = build({ executor });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.reports).toEqual([{ claimId: "claim-1", report: { outcome: "failed" } }]);
    expect(store.getWork("wabc1234ef0")!.state).toBe("blocked");
  });

  test("a retained preparation marker blocks the work with its recovery reason", async () => {
    const executor = new FakeExecutor();
    executor.runSession = async () => {
      throw new Error("workspace preparation is unproven or incomplete; recovery required");
    };
    const { jobs, consumer } = build({ executor });
    jobs.queued.push(workJob());
    await consumer.tick();
    const work = store.getWork("wabc1234ef0")!;
    expect(work.state).toBe("blocked");
    expect(work.blockedReason).toContain("workspace preparation is unproven or incomplete; recovery required");
    expect(store.listSessions(work.workId)[0]!.stopCause).toBe("executor-error");
    expect(jobs.reports).toEqual([{ claimId: "claim-1", report: { outcome: "failed" } }]);
  });

  test("a fallback that cannot produce verified evidence blocks instead of claiming done", async () => {
    const executor = new FakeExecutor();
    const { jobs, consumer } = build({
      executor,
      publishFallback: async () => ({ published: true }),
      evidence: async () => ({ ok: false, reason: "no pull request" }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.reports).toEqual([{ claimId: "claim-1", report: { outcome: "failed" } }]);
    expect(store.getWork("wabc1234ef0")!.state).toBe("blocked");
    expect(store.getWork("wabc1234ef0")!.blockedReason).toContain("fallback");
  });
});

describe("work not enabled", () => {
  test("a consumer without a work handler hands a start-work claim back and does not report it failed", async () => {
    const jobs = new FakeJobs();
    const consumer = new MeshJobConsumer({
      workers: [{ agent: "finn", jobs }], github, runTurn: async () => { throw new Error("not used"); },
      heartbeatMs: 10, turnTimeoutMs: 1000, now: () => clock, releaseBackoffMs: 30_000,
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.released).toEqual(["claim-1"]);
    expect(jobs.reports).toEqual([]);
    expect(store.listWorks().length).toBe(0);
  });
});

describe("host-observed deadline recovery", () => {
  async function runDeadline(options: { cessation?: "proven" | "unproven"; leaseLost?: boolean; leaseBeforeDeadline?: boolean; stale?: boolean; cause?: SessionResult["stopCause"]; source?: "abort" | "sigint" | "unknown" } = {}) {
    const work = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0",
      config: loadWorkConfig({ author: "finn", caps: { maxSessions: 2, sessionWallMs: 30, workWallMs: 10_000 } }) }).work;
    const jobs = new FakeJobs();
    if (options.leaseLost) jobs.heartbeatScript = [{ delayMs: 50, error: new LeaseLostError(409, "lease-lost") }];
    if (options.leaseBeforeDeadline) jobs.heartbeatError = new LeaseLostError(409, "lease-lost");
    const executor = new FakeExecutor();
    executor.hangUntilAbort = true;
    executor.results.push({ stopCause: options.cause ?? "interrupted", iterations: 1, execMs: 30, cessation: options.cessation ?? "proven", interruptionSource: options.source ?? "abort" } as SessionResult);
    const original = executor.runSession.bind(executor);
    executor.runSession = async (input) => { const result = await original(input); if (options.stale) advanceGeneration(work.workId); return result; };
    const handler = createWorkHandler({ store, executor, github, heartbeatMs: 5, heartbeatTimeoutMs: 100,
      recordStop: createStopRecorder({ store, read: (_tree, args) => args[0] === "rev-parse" ? "a".repeat(40) : "" }),
      collectEvidence: async () => ({ ok: false, reason: "unused" }) });
    const job = workJob();
    const outcome = await handler.run({ worker: "finn", claim: { id: "claim-1", jobId: job.id } as MeshClaim, job, jobs });
    const session = store.listSessions(work.workId)[0]!;
    return { work, session, stop: store.getStop(session.sessionId)!, outcome };
  }

  test("a proven host deadline records deadline and permits existing blocked-work recovery", async () => {
    const { work, session, stop } = await runDeadline();
    expect(session.stopCause).toBe("deadline");
    expect(stop).toMatchObject({ stopCause: "deadline", cessation: "proven", trusted: true });
    store.setState(work.workId, "blocked", "operator review");
    // The caller supplies where a quarantine would go; this checkpoint has nothing to quarantine, so it is unused.
    const recovered = store.recoverBlockedWork({ workId: work.workId, root: work.root, base: "a".repeat(40), caps: {},
      quarantine: () => join(work.root, "quarantine", "unused"),
      plan: () => ({ ok: true, removed: [], quarantine: [] }), apply: () => ({ ok: true, removedGenerated: [], quarantined: [] }) });
    expect(recovered.state).toBe("checkpointed");
  });

  test("unproven cessation remains interrupted and cannot be recovered", async () => {
    const { work, session, stop } = await runDeadline({ cessation: "unproven" });
    expect(session.stopCause).toBe("interrupted");
    expect(stop.trusted).toBe(false);
    expect(() => store.recoverBlockedWork({ workId: work.workId, root: work.root, base: "a".repeat(40), caps: {},
      quarantine: () => join(work.root, "quarantine", "unused"),
      plan: () => ({ ok: true, removed: [], quarantine: [] }), apply: () => ({ ok: true, removedGenerated: [], quarantined: [] }) })).toThrow();
  });

  test("heartbeat lease loss settling after deadline does not yield a trusted deadline", async () => {
    const { session, stop, outcome } = await runDeadline({ leaseLost: true });
    expect(session.stopCause).toBe("interrupted");
    expect(stop.trusted).toBe(false);
    expect(outcome.kind).toBe("lease-lost");
  });

  test("lease loss before deadline stays interrupted", async () => {
    const { session, stop, outcome } = await runDeadline({ leaseBeforeDeadline: true });
    expect(session.stopCause).toBe("interrupted");
    expect(stop.trusted).toBe(false);
    expect(outcome.kind).toBe("lease-lost");
  });

  test("a stale generation does not yield a trusted deadline", async () => {
    const { session, stop } = await runDeadline({ stale: true });
    expect(session.stopCause).toBe("interrupted");
    expect(stop.trusted).toBe(false);
  });

  test("a different executor outcome is not rewritten as deadline", async () => {
    const { session } = await runDeadline({ cause: "max_reached" });
    expect(session.stopCause).toBe("max_reached");
  });

  test.each(["sigint", "unknown"] as const)("an independent or unknown %s interruption stays interrupted even if the timer fired", async (source) => {
    const { session } = await runDeadline({ source });
    expect(session.stopCause).toBe("interrupted");
  });

  test("a low session aborted at its deadline is recorded as deadline and reaches the limit-terminal fallback", async () => {
    // The external adapter stops on the host's abort with `interrupted`, and the consumer rewrites that into the
    // deadline it caused only when the adapter reports the abort provenance. Without it the session is recorded as
    // `interrupted`, its stop is untrusted, and the limit-terminal host publish never runs.
    agentGrant(1);
    const config = loadWorkConfig({ author: "finn", externalAdapter: "low", caps: { sessionWallMs: 30 } });
    const work = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0", config }).work;
    const jobs = new FakeJobs();
    const job = workJob();
    const fallbacks: Array<{ stopCause: string; limitTerminal?: boolean }> = [];
    const executor: SessionExecutor = {
      adapterKind: "low",
      ready: () => ({ ok: true }),
      async runSession(input) {
        const started = Date.now();
        // The low adapter hangs in provider setup, so no session gateway is needed: the consumer's deadline abort is
        // what ends it, exactly as a real `low` session that runs out of time.
        const low = createLowAdapter({
          store,
          runner: { start: async () => { throw new Error("a VM must not start"); } },
          createProvider: () => new Promise(() => {}),
          buildTask: async () => "task",
          treeGit: () => "a".repeat(40),
          author: () => ({ name: "finn", email: "finn@example.invalid" }),
        });
        const result = await low.run({
          work: input.work, session: input.session, claim: input.claim, kind: input.kind,
          maxIterations: input.maxIterations, deadlineMs: input.deadlineMs, signal: input.signal,
          workspace: { root: input.work.root, tree: join(input.work.root, "tree"), gitDir: join(input.work.root, "git"),
            tmp: join(input.work.root, "tmp"), home: join(input.work.root, "home"), branch: input.work.branch, created: false },
        });
        return { ...result, execMs: Math.max(0, Date.now() - started) };
      },
    };
    const handler = createWorkHandler({
      store, config, executor, github, heartbeatMs: 5, heartbeatTimeoutMs: 100,
      continuation: () => ({ ok: true }),
      recordStop: createStopRecorder({ store, read: (_tree, args) => args[0] === "rev-parse" ? "a".repeat(40) : "" }),
      collectEvidence: async () => ({ ok: false, reason: "unused" }),
      publishFallback: async (input) => { fallbacks.push({ stopCause: input.stopCause, ...(input.limitTerminal !== undefined ? { limitTerminal: input.limitTerminal } : {}) }); return { published: false, reason: "working tree is not clean" }; },
    });
    await handler.run({ worker: "finn", claim: { id: "claim-1", jobId: job.id } as MeshClaim, job, jobs });

    const session = store.listSessions(work.workId)[0]!;
    expect(session.stopCause).toBe("deadline");
    expect(store.getStop(session.sessionId)).toMatchObject({ stopCause: "deadline", cessation: "proven", trusted: true });
    expect(fallbacks).toEqual([{ stopCause: "deadline", limitTerminal: true }]);
  });
});

describe("Slice 1 terminal limit continuation", () => {
  test("Slice 1 a trusted proven limit stop re-arms the work without adding any allowance", async () => {
    // One 500 ms session spends the whole grant (rfcclub/anima#776): the work carries no allowance, so the stop is
    // continued once and the agent's budget is what decides the next session.
    agentGrant(500);
    const config = loadWorkConfig({ caps: { sessionWallMs: 500 } });
    const work = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0", config }).work;
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "deadline", iterations: 1, execMs: 500, cessation: "proven" });
    const jobs = new FakeJobs();
    const job = workJob();
    jobs.queued.push(job);
    const claim = (await jobs.claim())!;
    const recordStop = createStopRecorder({ store, read: (_tree, args) => args[0] === "rev-parse" ? "a".repeat(40) : "" });
    const handler = createWorkHandler({ store, config, executor, github, heartbeatMs: 10, recordStop,
      collectEvidence: async () => ({ ok: false, reason: "unused" }), findPublishedPr: async () => false,
      publishFallback: async () => ({ published: false, reason: "working tree is not clean" }) });
    expect(await handler.run({ worker: config.author, claim, job, jobs })).toEqual({ kind: "release" });
    expect(store.getWork(work.workId)).toMatchObject({ state: "checkpointed", caps: { sessionWallMs: 500 } });
    expect(store.listEvents(work.workId).filter((event) => event.kind === "limit-continuation")).toHaveLength(1);
  });
});

describe("Slice 1 continuation bounds", () => {
  test("Slice 1 each trusted limit stop re-arms once and no work is ever blocked by its own spending", async () => {
    // A grant that three 500 ms sessions use up: spending it never blocks the work, and only the last stop is terminal
    // for the host publish, because that is when the agent has nothing left (rfcclub/anima#776).
    agentGrant(1_500);
    const config = loadWorkConfig({ caps: { sessionWallMs: 500 } });
    const work = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0", config }).work;
    const executor = new FakeExecutor();
    for (let i = 0; i < 3; i++) executor.results.push({ stopCause: "deadline", iterations: 1, execMs: 500, cessation: "proven" });
    const jobs = new FakeJobs();
    const job = workJob();
    let fallbackCalls = 0;
    const handler = createWorkHandler({ store, config, executor, github, heartbeatMs: 10,
      recordStop: createStopRecorder({ store, read: (_tree, args) => args[0] === "rev-parse" ? "a".repeat(40) : "" }),
      collectEvidence: async () => ({ ok: false, reason: "unused" }), findPublishedPr: async () => false,
      publishFallback: async () => { fallbackCalls++; return { published: false, reason: "no commit ahead" }; } });
    const outcomes = [];
    for (let i = 0; i < 3; i++) {
      jobs.queued.push(job);
      const claim = (await jobs.claim())!;
      outcomes.push(await handler.run({ worker: config.author, claim, job, jobs }));
    }
    expect(outcomes.map((result) => result.kind)).toEqual(["release", "release", "release"]);
    // Only the stop that left the agent without budget runs the publish fallback; the work never blocks for it.
    expect(fallbackCalls).toBe(1);
    expect(store.getWork(work.workId)).toMatchObject({ state: "checkpointed", blockedReason: null, caps: { sessionWallMs: 500 } });
    // The re-armed work is claimed again and the store refuses the reservation: the request is filed then, the
    // work waits in its non-terminal state, and nothing is blocked by the spending itself.
    jobs.queued.push(job);
    const nextClaim = (await jobs.claim())!;
    expect(await handler.run({ worker: config.author, claim: nextClaim, job, jobs })).toEqual({ kind: "release" });
    expect(store.listBudgetRequests("finn").map((r) => r.status)).toEqual(["pending"]);
    expect(store.getWork(work.workId)).toMatchObject({ state: "checkpointed", blockedReason: null });
  });

  test("Slice 1 lease loss during the PR check writes no continuation or block", async () => {
    agentGrant(500);
    const config = loadWorkConfig({ caps: { sessionWallMs: 500 } });
    const work = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0", config }).work;
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "deadline", iterations: 1, execMs: 500, cessation: "proven" });
    const jobs = new FakeJobs();
    jobs.heartbeatError = new LeaseLostError(409, "lost");
    const job = workJob();
    jobs.queued.push(job);
    const claim = (await jobs.claim())!;
    const handler = createWorkHandler({ store, config, executor, github, heartbeatMs: 10,
      recordStop: createStopRecorder({ store, read: (_tree, args) => args[0] === "rev-parse" ? "a".repeat(40) : "" }),
      collectEvidence: async () => ({ ok: false, reason: "unused" }),
      findPublishedPr: async () => { await new Promise((resolve) => setTimeout(resolve, 35)); return false; },
      publishFallback: async () => ({ published: false, reason: "no commit ahead" }) });
    expect(await handler.run({ worker: config.author, claim, job, jobs })).toEqual({ kind: "lease-lost" });
    expect(store.getWork(work.workId)?.state).toBe("checkpointed");
    expect(store.listEvents(work.workId).some((event) => event.kind === "limit-continuation" || event.kind === "limit-terminal-declined")).toBe(false);
  });
});

describe("limit checkpoint and continuation (#682)", () => {
  const HEAD = "a".repeat(40);
  const CHECKPOINT = "b".repeat(40);

  /**
   * A start-work whose stop record is trusted and whose tree is dirty, with an agent grant exactly one 500 ms session
   * spends (rfcclub/anima#776): the work itself carries no allowance.
   */
  function dirtyLimit(over: { proven?: boolean; status?: string } = {}) {
    const config = loadWorkConfig({ caps: { sessionWallMs: 500 } });
    agentGrant(500);
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0", config });
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "deadline", iterations: 1, execMs: 500,
      cessation: over.proven === false ? "unproven" : "proven" });
    const recordStop = createStopRecorder({ store, read: (_tree, args) =>
      args[0] === "rev-parse" ? HEAD : over.status ?? " M src/a.ts\n" });
    return { executor, recordStop };
  }

  test("an unauthorized worker cannot checkpoint or continue another author's work", async () => {
    const { executor, recordStop } = dirtyLimit();
    const before = store.getWork("wabc1234ef0");
    const events = store.listEvents("wabc1234ef0");
    let checkpoints = 0;
    const { jobs, consumer } = build({ agent: "cleo", executor, recordStop,
      checkpointCommit: async () => {
        checkpoints++;
        return { checked: true as const, sha: CHECKPOINT, files: [] };
      },
    });
    jobs.queued.push(workJob());
    await consumer.tick();

    expect(executor.inputs).toEqual([]);
    expect(checkpoints).toBe(0);
    expect(store.getWork("wabc1234ef0")).toEqual(before);
    expect(store.listEvents("wabc1234ef0")).toEqual(events);
    expect(store.listSessions("wabc1234ef0")).toEqual([]);
    expect(jobs.reports.map((entry) => entry.report.outcome)).toEqual(["failed"]);
  });

  test("a dirty trusted limit stop is committed on the work branch and continued", async () => {
    const { executor, recordStop } = dirtyLimit();
    const calls: Array<{ workId: string; stopCause: string }> = [];
    const checkpointCommit = async (input: { work: { workId: string }; stopCause: string }) => {
      calls.push({ workId: input.work.workId, stopCause: input.stopCause });
      return { checked: true as const, sha: CHECKPOINT, files: [{ path: "src/a.ts", added: 1, deleted: 0, binary: false }] };
    };
    const { jobs, consumer } = build({ executor, recordStop, checkpointCommit,
      publishFallback: async () => ({ published: false, reason: "working tree is not clean" }) });
    jobs.queued.push(workJob());
    await consumer.tick();

    expect(calls).toEqual([{ workId: "wabc1234ef0", stopCause: "deadline" }]);
    const work = store.getWork("wabc1234ef0")!;
    expect(work.state).toBe("checkpointed");
    // The work carries no session-count or time allowance (rfcclub/anima#776): only the agent's budget bounds it.
    expect(work.caps).toEqual({ maxStalledRounds: 3, maxIterationsPerSession: 5, sessionWallMs: 500 });
    const events = store.listEvents("wabc1234ef0");
    expect(events.filter((event) => event.kind === "limit-checkpoint").map((event) => event.detail)).toEqual([
      { sha: CHECKPOINT, sessionId: store.listSessions("wabc1234ef0")[0]!.sessionId, stopCause: "deadline" },
    ]);
    expect(events.filter((event) => event.kind === "limit-continuation")).toHaveLength(1);
    expect(jobs.released).toEqual(["claim-1"]);
    expect(jobs.reports).toEqual([]);
  });

  test("a refused checkpoint blocks the work with the check's reason and grants no continuation", async () => {
    const { executor, recordStop } = dirtyLimit();
    const { jobs, consumer } = build({ executor, recordStop,
      checkpointCommit: async () => ({ checked: false as const, reason: "secret-found", pushed: false as const }),
      publishFallback: async () => ({ published: false, reason: "working tree is not clean" }) });
    jobs.queued.push(workJob());
    await consumer.tick();

    expect(store.getWork("wabc1234ef0")).toMatchObject({ state: "blocked" });
    expect(store.getWork("wabc1234ef0")!.blockedReason).toContain("secret-found");
    expect(store.listEvents("wabc1234ef0").some((event) => event.kind === "limit-continuation")).toBe(false);
  });

  test("a stop whose only change is ignored is never checkpointed", async () => {
    const { executor, recordStop } = dirtyLimit({ status: "!! node_modules/pkg/package.json\n" });
    let calls = 0;
    const { jobs, consumer } = build({ executor, recordStop,
      checkpointCommit: async () => { calls++; return { checked: true as const, sha: CHECKPOINT, files: [] }; },
      publishFallback: async () => ({ published: false, reason: "no commit ahead of base" }) });
    jobs.queued.push(workJob());
    await consumer.tick();

    expect(calls).toBe(0);
    // Nothing is lost, so the ordinary limit path owns the work: it continues as before the checkpoint existed.
    expect(store.getWork("wabc1234ef0")!.state).toBe("checkpointed");
    expect(store.listEvents("wabc1234ef0").some((event) => event.kind === "limit-checkpoint")).toBe(false);
  });

  test("an unproven limit stop is never checkpointed", async () => {
    const { executor, recordStop } = dirtyLimit({ proven: false });
    let calls = 0;
    const { jobs, consumer } = build({ executor, recordStop,
      checkpointCommit: async () => { calls++; return { checked: true as const, sha: CHECKPOINT, files: [] }; },
      publishFallback: async () => ({ published: false }) });
    jobs.queued.push(workJob());
    await consumer.tick();

    expect(calls).toBe(0);
    expect(store.getWork("wabc1234ef0")!.state).toBe("blocked");
  });

  test("a work whose agent has no budget left is not checkpointed again and waits, not blocks", async () => {
    const { executor, recordStop } = dirtyLimit();
    let calls = 0;
    const { jobs, consumer } = build({ executor, recordStop,
      checkpointCommit: async () => { calls++; return { checked: true as const, sha: CHECKPOINT, files: [] }; },
      publishFallback: async () => ({ published: false, reason: "working tree is not clean" }) });
    jobs.queued.push(workJob());
    await consumer.tick();
    const first = store.getWork("wabc1234ef0")!;
    expect(calls).toBe(1);
    expect(first.state).toBe("checkpointed");

    // The grant is spent: the next claim reserves no session, so nothing is checkpointed and the work keeps waiting.
    clock += 60_000;
    jobs.queued.push(workJob({ id: "job-2" }));
    await consumer.tick();
    expect(calls).toBe(1);
    expect(store.getWork("wabc1234ef0")).toMatchObject({ state: "checkpointed", blockedReason: null });
    expect(store.listBudgetRequests("finn").map((r) => r.status)).toEqual(["pending"]);
  });
});

describe("limit checkpoint adoption is durable (#682 revision)", () => {
  const HEAD = "a".repeat(40);
  const CHECKPOINT = "b".repeat(40);

  function dirtyLimit() {
    const config = loadWorkConfig({ caps: { maxSessions: 1, workWallMs: 500, sessionWallMs: 500 } });
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: "wabc1234ef0", config });
    const executor = new FakeExecutor();
    executor.results.push({ stopCause: "deadline", iterations: 1, execMs: 500, cessation: "proven" });
    const recordStop = createStopRecorder({ store, read: (_tree, args) => (args[0] === "rev-parse" ? HEAD : " M src/a.ts\n") });
    return { executor, recordStop };
  }

  test("a preflight refusal runs no checkpoint and no publish fallback", async () => {
    const { executor, recordStop } = dirtyLimit();
    let checkpoints = 0;
    let fallbacks = 0;
    // The granting write would refuse: the checkpoint must not move the tree for it.
    (store as unknown as { canContinueAfterLimit: () => boolean }).canContinueAfterLimit = () => false;
    const { jobs, consumer } = build({ executor, recordStop,
      checkpointCommit: async () => { checkpoints++; return { checked: true as const, sha: CHECKPOINT, files: [] }; },
      publishFallback: async () => { fallbacks++; return { published: false, reason: "working tree is not clean" }; } });
    jobs.queued.push(workJob());
    await consumer.tick();

    expect(checkpoints).toBe(0);
    expect(fallbacks).toBe(0);
    expect(store.getWork("wabc1234ef0")!.state).toBe("blocked");
  });

  test("an adoption that cannot be recorded does not fall through to the publish fallback", async () => {
    const { executor, recordStop } = dirtyLimit();
    let fallbacks = 0;
    const appendEvent = store.appendEvent.bind(store);
    // The commit is adopted, then recording it fails: the work must not be handled as an ordinary limit stop.
    (store as unknown as { appendEvent: (workId: string, kind: string, detail?: unknown) => void }).appendEvent =
      (workId: string, kind: string, detail?: unknown) => {
        if (kind === "limit-checkpoint") throw new Error("disk full");
        appendEvent(workId, kind, detail);
      };
    const { jobs, consumer } = build({ executor, recordStop,
      checkpointCommit: async () => ({ checked: true as const, sha: CHECKPOINT, files: [] }),
      publishFallback: async () => { fallbacks++; return { published: false, reason: "working tree is not clean" }; } });
    jobs.queued.push(workJob());
    await consumer.tick();

    expect(fallbacks).toBe(0);
    const work = store.getWork("wabc1234ef0")!;
    expect(work.state).toBe("blocked");
    expect(work.blockedReason).toContain("unrecorded");
    // The pending record the next startup reconciles is durable.
    const events = store.listEvents("wabc1234ef0").map((event) => event.kind);
    expect(events.filter((kind) => kind === "limit-checkpoint-pending")).toHaveLength(1);
    expect(events).not.toContain("limit-checkpoint");
  });

  test("a refused checkpoint closes the pending record, so a restart does not continue it", async () => {
    const { executor, recordStop } = dirtyLimit();
    const { jobs, consumer } = build({ executor, recordStop,
      checkpointCommit: async () => ({ checked: false as const, reason: "secret-found", pushed: false as const }),
      publishFallback: async () => ({ published: false, reason: "working tree is not clean" }) });
    jobs.queued.push(workJob());
    await consumer.tick();

    const work = store.getWork("wabc1234ef0")!;
    expect(work.state).toBe("blocked");
    expect(work.blockedReason).toContain("secret-found");
    // The refusal is durable: the startup reconciliation reads the pending record as closed and writes nothing.
    expect(store.listEvents("wabc1234ef0").some((event) => event.kind === "limit-checkpoint-refused")).toBe(true);
    expect(reconcileLimitCheckpoints(store, (_tree, args) => (args[0] === "rev-parse" ? `${HEAD}\n` : " M src/a.ts\n")))
      .toEqual({ adopted: [], refused: [] });
    expect(store.getWork("wabc1234ef0")!.state).toBe("blocked");
    expect(store.getWork("wabc1234ef0")!.blockedReason).toContain("secret-found");
    expect(store.listEvents("wabc1234ef0").some((event) => event.kind === "limit-checkpoint")).toBe(false);
    expect(store.listEvents("wabc1234ef0").some((event) => event.kind === "limit-continuation")).toBe(false);
  });

  test.each(["after-move", "cas-failed"])("#722 an uncertain adoption %s keeps pending until branch proof", async (outcome) => {
    const { executor, recordStop } = dirtyLimit();
    let branch = HEAD;
    let fallbackCalls = 0;
    const append = store.appendEvent.bind(store);
    let failAudit = outcome === "after-move";
    (store as unknown as { appendEvent: (workId: string, kind: string, detail?: unknown) => void }).appendEvent =
      (workId, kind, detail) => {
        if (kind === "limit-checkpoint" && failAudit) { failAudit = false; throw new Error("audit failed after move"); }
        append(workId, kind, detail);
      };
    const { jobs, consumer } = build({ executor, recordStop,
      checkpointCommit: async (input) => runHostCheckpoint({
        guard: input.guard, fetchBase: () => {},
        judge: () => ({ ok: true, treeHash: "tree", files: [] }),
        commit: () => CHECKPOINT, onCommitted: input.onCommitted, onAdopted: input.onAdopted,
        adopt: (sha, record) => {
          if (outcome === "cas-failed") throw new Error("update-ref CAS failed");
          branch = sha;
          record(sha);
        },
      }),
      publishFallback: async () => { fallbackCalls++; return { published: false }; },
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    const before = store.listEvents("wabc1234ef0");
    expect(branch).toBe(outcome === "after-move" ? CHECKPOINT : HEAD);
    expect(before.some((event) => event.kind === "limit-checkpoint-committing")).toBe(true);
    expect(before.some((event) => event.kind === "limit-checkpoint-refused")).toBe(false);
    expect(before.some((event) => event.kind === "limit-checkpoint")).toBe(false);
    expect(fallbackCalls).toBe(0);
    const read = (_tree: string, args: string[]) => {
      if (args[0] === "symbolic-ref") return `refs/heads/${store.getWork("wabc1234ef0")!.branch}\n`;
      if (args[0] === "rev-parse") return `${branch}\n`;
      if (args[0] === "merge-base") throw new Error("not an ancestor");
      return "";
    };
    const result = reconcileLimitCheckpoints(store, read);
    expect(result).toEqual(outcome === "after-move"
      ? { adopted: ["wabc1234ef0"], refused: [] }
      : { adopted: [], refused: ["wabc1234ef0"] });
    const after = store.listEvents("wabc1234ef0");
    expect(after.some((event) => event.kind === "limit-checkpoint")).toBe(outcome === "after-move");
    expect(after.some((event) => event.kind === "limit-continuation")).toBe(outcome === "after-move");
  });

  test("#722 recorded adoption followed by reset failure remains blocked during reconciliation", async () => {
    const { executor, recordStop } = dirtyLimit();
    let branch = HEAD;
    const { jobs, consumer } = build({ executor, recordStop,
      checkpointCommit: async (input) => runHostCheckpoint({
        guard: input.guard, fetchBase: () => {},
        judge: () => ({ ok: true, treeHash: "tree", files: [] }),
        commit: () => CHECKPOINT, onCommitted: input.onCommitted, onAdopted: input.onAdopted,
        adopt: (sha) => { branch = sha; throw new Error("reset failed"); },
      }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(branch).toBe(CHECKPOINT);
    const before = store.listEvents("wabc1234ef0");
    expect(before.some((event) => event.kind === "limit-checkpoint")).toBe(false);
    expect(before.some((event) => event.kind === "limit-checkpoint-refused")).toBe(false);
    expect(before.some((event) => event.kind === "limit-continuation")).toBe(false);
    const read = (_tree: string, args: string[]) => args[0] === "symbolic-ref"
      ? `refs/heads/${store.getWork("wabc1234ef0")!.branch}\n` : args[0] === "status" ? " M src/a.ts\n" : `${branch}\n`;
    expect(reconcileLimitCheckpoints(store, read)).toEqual({ adopted: [], refused: ["wabc1234ef0"] });
    expect(store.getWork("wabc1234ef0")!.state).toBe("blocked");
    expect(store.getWork("wabc1234ef0")!.blockedReason).toContain("index or worktree not verified");
    expect(store.getWork("wabc1234ef0")!.blockedReason).toContain("manual intervention required");
  });

  test.each(["before-grant", "after-grant"])('#722 a transient continuation error %s is reconciled once', async (phase) => {
    const { executor, recordStop } = dirtyLimit();
    const original = store.continueAfterLimit.bind(store);
    store.continueAfterLimit = (input) => {
      if (phase === "after-grant") original(input);
      throw new Error("transient continuation error");
    };
    const { jobs, consumer } = build({ executor, recordStop, checkpointCommit: async (input) => {
      input.onCommitted?.(CHECKPOINT);
      input.onAdopted?.(CHECKPOINT);
      return { checked: true as const, sha: CHECKPOINT, files: [] };
    } });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(store.getWork("wabc1234ef0")!.state).toBe("blocked");
    expect(store.getWork("wabc1234ef0")!.blockedReason).toContain("continuation requires reconciliation");
    store.continueAfterLimit = original;
    const read = (_tree: string, args: string[]) => args[0] === "symbolic-ref"
      ? `refs/heads/${store.getWork("wabc1234ef0")!.branch}\n` : args[0] === "status" ? "" : `${CHECKPOINT}\n`;
    expect(reconcileLimitCheckpoints(store, read)).toEqual({ adopted: ["wabc1234ef0"], refused: [] });
    expect(store.getWork("wabc1234ef0")!.state).toBe("checkpointed");
    expect(store.listEvents("wabc1234ef0").filter((event) => event.kind === "limit-continuation")).toHaveLength(1);
    expect(reconcileLimitCheckpoints(store, read)).toEqual({ adopted: [], refused: [] });
  });

  test("#722 passes the trusted stop head to the checkpoint host", async () => {
    const { executor, recordStop } = dirtyLimit();
    let receivedHead: string | undefined;
    const { jobs, consumer } = build({ executor, recordStop, checkpointCommit: async (input) => {
      receivedHead = (input as typeof input & { expectedHead?: string }).expectedHead;
      return { checked: false as const, reason: "error", pushed: false as const };
    } });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(receivedHead).toBe(HEAD);
  });
});

describe("issue claim lifecycle (#833)", () => {
  function fakeClaims(over: Partial<IssueClaimPort> = {}) {
    const claimed: Array<{ repo: string; issue: number; author: string; branch: string }> = [];
    const released: Array<{ repo: string; issue: number; author: string }> = [];
    const port: IssueClaimPort = {
      async claimIssue(input) {
        claimed.push({ repo: input.repo, issue: input.issue, author: input.author, branch: input.branch });
        return { claimed: true, label: `claimed:${input.author}` };
      },
      async releaseIssueClaim(input) {
        released.push({ repo: input.repo, issue: input.issue, author: input.author });
      },
      async releaseStaleClaimIfIdle() {
        return { released: false, reason: "not stale" };
      },
      ...over,
    };
    return { port, claimed, released };
  }

  test("claims claimed:<author> on start-work when not yet labeled", async () => {
    const { port, claimed, released } = fakeClaims();
    const { jobs, executor, consumer } = build({ issueClaims: port });
    executor.results.push({ stopCause: "done", iterations: 1, execMs: 1_000, cessation: "proven" });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(claimed).toEqual([{ repo: "rfcclub/anima", issue: 7, author: "finn", branch: "work/7-wabc1234ef0" }]);
    // Evidence fails with "no pull request" -> permanent block releases own claim.
    expect(released).toEqual([{ repo: "rfcclub/anima", issue: 7, author: "finn" }]);
  });

  test("releases Mesh claim without starting when sessionsUsed === 0 and issue has a foreign claimed:* label", async () => {
    currentLabels = ["orca:approved", "claimed:cleo"];
    const { port, claimed } = fakeClaims();
    const { jobs, executor, consumer } = build({ issueClaims: port });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(executor.inputs).toHaveLength(0);
    expect(claimed).toHaveLength(0);
    expect(jobs.released).toHaveLength(1);
  });

  test("releases Mesh claim when claimIssue observes a foreign claim race", async () => {
    const { port } = fakeClaims({
      async claimIssue() {
        return { claimed: false, label: "claimed:finn", foreignClaim: "claimed:cleo" };
      },
    });
    const { jobs, executor, consumer } = build({ issueClaims: port });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(executor.inputs).toHaveLength(0);
    expect(jobs.released).toHaveLength(1);
  });

  test("own claimed:<author> does not block own work and skips redundant claimIssue", async () => {
    currentLabels = ["orca:approved", "claimed:finn"];
    const { port, claimed, released } = fakeClaims();
    const { jobs, executor, consumer } = build({
      issueClaims: port,
      evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }),
    });
    executor.results.push({ stopCause: "done", iterations: 1, execMs: 1_000, cessation: "proven" });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(executor.inputs).toHaveLength(1);
    expect(claimed).toHaveLength(0);
    expect(released).toHaveLength(0);
    expect(store.getWork("wabc1234ef0")!.state).toBe("in-review");
  });

  test("releases own claim on permanent block and preserves it on recoverable limit block", async () => {
    const { port, released } = fakeClaims();
    const { jobs, executor, consumer } = build({ issueClaims: port });
    executor.results.push({ stopCause: "model_unavailable", iterations: 1, execMs: 1_000, cessation: "proven" });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(store.getWork("wabc1234ef0")!.state).toBe("blocked");
    expect(released).toEqual([{ repo: "rfcclub/anima", issue: 7, author: "finn" }]);

    // Recoverable limit block (checkpoint preflight refused -> LIMIT_BLOCK_REASON) keeps own claim.
    const { port: port2, released: released2 } = fakeClaims();
    const originalCanContinue = store.canContinueAfterLimit.bind(store);
    store.canContinueAfterLimit = () => false;
    const { jobs: jobs2, executor: exec2, consumer: cons2 } = build({
      issueClaims: port2,
      recordStop: (input) => createStopRecorder({
        store,
        read: (_tree, args) => args[0] === "status" ? " M src/a.ts\n" : `${"a".repeat(40)}\n`,
      })(input),
      checkpointCommit: async () => ({ checked: true, sha: "b".repeat(40), files: [] }),
    });
    exec2.results.push({ stopCause: "max_reached", iterations: 5, execMs: 1_000, cessation: "proven" });
    jobs2.queued.push(workJob({ id: "job-2", workRef: `wdef5678ab0.${DIGEST}`, target: { repo: "rfcclub/anima", kind: "issue", number: 8 } }));
    await cons2.tick();
    store.canContinueAfterLimit = originalCanContinue;
    expect(store.getWork("wdef5678ab0")!.state).toBe("blocked");
    expect(released2).toEqual([]);
  });

  test("releases Mesh claim without invoking executor when claimIssue fails or cannot confirm ownership", async () => {
    const { port: throwingPort } = fakeClaims({
      async claimIssue() {
        throw new Error("HTTP 503 GitHub unavailable");
      },
    });
    const { jobs, executor, consumer } = build({ issueClaims: throwingPort });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(executor.inputs).toHaveLength(0);
    expect(jobs.released).toHaveLength(1);

    const { port: unconfirmedPort } = fakeClaims({
      async claimIssue() {
        return { claimed: false, label: "claimed:finn" };
      },
    });
    const { jobs: jobs2, executor: exec2, consumer: cons2 } = build({ issueClaims: unconfirmedPort });
    jobs2.queued.push(workJob({ id: "job-unconfirmed" }));
    await cons2.tick();
    expect(exec2.inputs).toHaveLength(0);
    expect(jobs2.released).toHaveLength(1);
  });

  test("proceeds with confirmed label ownership even when posting the claim comment fails", async () => {
    const { port, released } = fakeClaims({
      async claimIssue(input) {
        return { claimed: true, label: `claimed:${input.author}`, commentError: "HTTP 503 comment error" };
      },
    });
    const { jobs, executor, consumer } = build({
      issueClaims: port,
      evidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/15" }),
    });
    executor.results.push({ stopCause: "done", iterations: 1, execMs: 1_000, cessation: "proven" });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(executor.inputs).toHaveLength(1);
    expect(released).toHaveLength(0);
    expect(store.getWork("wabc1234ef0")!.state).toBe("in-review");
  });
});
