import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LeaseLostError, type MeshClaim, type MeshJob, type MeshJobReport } from "../../src/mesh-jobs/client";
import { MeshJobConsumer, type JobsPort } from "../../src/mesh-jobs/consumer";
import type { MeshJobsWorkConfig } from "../../src/mesh-jobs/config";
import { buildStartWorkJob, dispatchApprovedIssues, issueDigest, type PipelineConfig } from "../../src/mesh-jobs/pipeline";
import { createWorkHandler } from "../../src/work/consumer";
import type { Executor, ExecutionResult } from "../../src/work/executor";
import { Reconciler, type MeshEnqueuer, type WorkGitHub } from "../../src/work/reconciler";
import { loadWorkConfig } from "../../src/work/config";
import { DEFAULT_PROVIDED_CAPS } from "../../src/work/lane";
import { WorkStore } from "../../src/work/store";
import type { IssueState } from "../../src/mesh-jobs/consumer";
import { intentRevision, ownerGrantLabelMarker } from "../../src/mesh-jobs/intent-quorum";

/**
 * The issue snapshot the work handler's claim-time approval gate reads (rfcclub/anima#780): the issue's own text and
 * the approval evidence bound to it, recorded by the installed workflow as the owner's hand label.
 */
function approvedState(title: string, body: string): IssueState {
  return {
    title, body, labels: ["orca:approved"], authorLogin: "author",
    comments: [{ id: 900, author: "github-actions[bot]", updatedAt: "", url: "https://example/900", body: `The owner applied the approval label to this revision by hand.\n\n${ownerGrantLabelMarker(intentRevision(title, body))}` }],
  };
}

/**
 * In-memory queue with colony-mesh `job-store.ts` semantics:
 * - `claim()` only offers jobs where `worker` is in `eligible` (or `eligible` is null),
 *   fewer than `slots` claims are `active`/`reported`, and `worker` has no `active`/`reported`/`failed` claim.
 * - `report(..., { outcome: "failed" })` marks only that worker's claim `failed`; the job stays `queued`
 *   for other eligible workers, while the failing worker will never be offered that job again.
 * - `release(...)` marks the claim `released`; the job stays `queued` for everyone including the same worker.
 */
class RealisticMeshQueue {
  private nextClaim = 0;
  readonly jobs: Array<MeshJob & { eligible: string[] | null }> = [];
  readonly claims: MeshClaim[] = [];
  readonly reports: Array<{ claimId: string; worker: string; jobId: string; report: MeshJobReport }> = [];
  readonly releases: Array<{ claimId: string; worker: string; jobId: string }> = [];

  enqueue(job: MeshJob & { eligible: string[] | null }): void {
    this.jobs.push(job);
  }

  private claimable(job: MeshJob & { eligible: string[] | null }, worker: string): boolean {
    if (job.state !== "queued") return false;
    const w = worker.toLowerCase();
    if (job.eligible !== null && !job.eligible.some((id) => id.toLowerCase() === w)) return false;
    const taken = this.claims.filter((c) => c.jobId === job.id && (c.state === "active" || c.state === "reported")).length;
    if (taken >= job.slots) return false;
    const own = this.claims.some((c) => c.jobId === job.id && c.worker.toLowerCase() === w &&
      (c.state === "active" || c.state === "reported" || c.state === "failed"));
    return !own;
  }

  portFor(workerMeshId: string): JobsPort {
    return {
      pending: async () => this.jobs.filter((j) => this.claimable(j, workerMeshId)).length,
      claim: async () => {
        // Match colony-mesh JobStore ordering: highest priority first, then earliest createdAt.
        const job = this.jobs
          .filter((j) => this.claimable(j, workerMeshId))
          .sort((a, b) => ((b as { priority?: number }).priority ?? 0) - ((a as { priority?: number }).priority ?? 0) || a.createdAt - b.createdAt)[0];
        if (!job) return null;
        const claim: MeshClaim = {
          id: `claim-${++this.nextClaim}`,
          jobId: job.id,
          worker: workerMeshId,
          state: "active",
          leaseExpiresAt: Date.now() + 60_000,
          evidenceRef: null,
        };
        this.claims.push(claim);
        return claim;
      },
      getJob: async (jobId: string) => {
        const job = this.jobs.find((j) => j.id === jobId);
        if (!job) throw new Error(`job not found: ${jobId}`);
        return job;
      },
      heartbeat: async (claimId: string) => this.claims.find((c) => c.id === claimId)!,
      report: async (claimId: string, report: MeshJobReport) => {
        const claim = this.claims.find((c) => c.id === claimId)!;
        claim.state = report.outcome === "done" ? "reported" : "failed";
        if (report.outcome === "done") claim.evidenceRef = report.evidenceRef;
        this.reports.push({ claimId, worker: claim.worker, jobId: claim.jobId, report });
        if (report.outcome === "done") {
          const job = this.jobs.find((j) => j.id === claim.jobId)!;
          const reported = this.claims.filter((c) => c.jobId === job.id && c.state === "reported").length;
          if (reported >= job.slots) job.state = "reported";
        }
        return claim;
      },
      release: async (claimId: string) => {
        const claim = this.claims.find((c) => c.id === claimId)!;
        claim.state = "released";
        this.releases.push({ claimId, worker: claim.worker, jobId: claim.jobId });
        return claim;
      },
    };
  }
}

describe("work-pinned-job-eligibility (#716)", () => {
  let dir: string;
  let store: WorkStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "anima-716-"));
    store = WorkStore.open(join(dir, "work.db"), { rootBase: join(dir, "works") });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("buildStartWorkJob ignores extraAuthorMeshIds when workId is set (existing pinned work)", () => {
    const job = buildStartWorkJob({
      repo: "rfcclub/anima",
      issue: 682,
      digest: "abcdef123456",
      authorMeshId: "europa@anima",
      extraAuthorMeshIds: ["maria@anima", "jade@anima"],
      workId: "w6820000001",
      now: 1_000,
    });
    expect(job.eligible).toEqual(["europa@anima"]);
  });

  test("checkpointed work pinned to author A is re-dispatched with eligible exactly [A]", async () => {
    const body = "approved issue 682";
    const digest = issueDigest(body);
    const workCfg = loadWorkConfig({ workRoot: join(dir, "works"), author: "europa" });
    const { work } = store.createWork({ repo: "rfcclub/anima", issue: 682, approvedDigest: digest, config: workCfg });
    mkdirSync(work.root, { recursive: true });
    const reserved = store.reserveSession(work.workId, { jobId: "job-old-682", claimId: "claim-old-682" });
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) throw new Error("reserve failed");
    store.closeSession(reserved.session.sessionId, { stopCause: "max_reached", iterations: 1, execMs: 100 });
    store.setState(work.workId, "checkpointed");

    const enqueued: Array<Record<string, unknown>> = [];
    const pipelineConfig: PipelineConfig = {
      repos: ["rfcclub/anima"], reviewRepos: ["rfcclub/anima"], intervalMs: 300_000,
      issueLabel: "orca:approved", intentLabel: "orca:intent", notBefore: 0,
      maxPerPoll: 3, maxIntentPerPoll: 2, maxReviewPerPoll: 3,
    };
    const multiWork: MeshJobsWorkConfig = {
      author: "maria", authorActor: "maria[bot]", authorMeshId: "maria@anima",
      enqueuer: "maria", base: "master",
      extraAuthors: [{ agent: "europa", meshId: "europa@anima" }],
      reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo[bot]" }],
      releaseBackoffMs: 30_000, reconcileIntervalMs: 60_000, perToolCallMs: 120_000, cloneUrl: "/tmp/{repo}",
      providedClaimers: [], providedCaps: DEFAULT_PROVIDED_CAPS,
    };

    const count = await dispatchApprovedIssues({
      config: pipelineConfig,
      work: multiWork,
      store,
      mesh: {
        getJob: async () => ({ id: "job-old-682", state: "expired", claims: [], eligible: ["maria@anima", "europa@anima"] }) as never,
        enqueue: async (input) => {
          enqueued.push(input);
          return { id: "job-new-682", state: "queued", createdAt: 1_000 } as never;
        },
      },
      gh: async (args) => {
        if (args[0] === "api") {
          return JSON.stringify({
            data: {
              repository: {
                issue: {
                  state: "OPEN",
                  body,
                  labels: { nodes: [{ name: "orca:approved" }], pageInfo: { hasNextPage: false } },
                  closedByPullRequestsReferences: { nodes: [], pageInfo: { hasNextPage: false } },
                },
              },
            },
          });
        }
        return JSON.stringify([{
          number: 682, title: "issue 682", body, createdAt: "2026-11-30T00:00:00Z",
          labels: [{ name: "orca:approved" }],
        }]);
      },
      log: () => {},
      now: () => 1_000,
    });

    expect(count).toBe(1);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.eligible).toEqual(["europa@anima"]);
  });

  test("revise job never falls back to every author when pinned author mesh ID cannot be resolved", async () => {
    const workCfg = loadWorkConfig({ workRoot: join(dir, "works"), author: "maria" });
    const { work } = store.createWork({ repo: "rfcclub/anima", issue: 711, approvedDigest: "1234567890ab", config: workCfg });
    const head = "a".repeat(40);
    store.setState(work.workId, "running");
    store.recordPullRequest(work.workId, { number: 711, head, url: "https://github.com/rfcclub/anima/pull/711" });
    store.setState(work.workId, "in-review");

    const enqueued: Array<Record<string, unknown>> = [];
    const logs: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = [];
    const github: WorkGitHub = {
      pullRequest: async () => ({
        number: 711, state: "open", merged: false, headSha: head, headRef: work.branch,
        baseRef: "master", body: "Fixes #711", authorLogin: "maria[bot]", url: "https://github.com/rfcclub/anima/pull/711",
      }),
      reviews: async () => [{ authorLogin: "cleo[bot]", state: "CHANGES_REQUESTED", commitId: head, submittedAt: "2026-11-30T12:00:00Z" }],
      mergePullRequest: async () => { throw new Error("unexpected merge"); },
      checks: async () => [],
      findPullRequest: async () => null,
    };
    const mesh: MeshEnqueuer = {
      enqueue: async (input) => { enqueued.push(input); return { id: "rev-1" }; },
      confirm: async () => {},
    };

    // Multi-author authorMeshIds without authorMeshIdByAgent: must NOT fall back to both authors.
    const reconciler = new Reconciler({
      store,
      github,
      mesh,
      config: {
        base: "master",
        authorActorByAgent: { maria: "maria[bot]", europa: "europa[bot]" },
        authorMeshIds: ["maria@anima", "europa@anima"],
        reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo[bot]" }],
        retryBackoffMs: 60_000,
      },
      log: (level, message, fields) => { logs.push({ level, message, fields }); },
      now: () => 10_000,
    });

    await reconciler.tick();

    expect(enqueued).toHaveLength(0);
    expect(logs.some((l) => l.level === "error" && /has no mesh ID/.test(String(l.fields?.error ?? "")))).toBe(true);
  });

  test("two free authors polling a pinned job and a new issue each claim a runnable job within one tick", async () => {
    const body682 = "issue 682";
    const body714 = "issue 714";
    const digest682 = issueDigest(body682);
    const digest714 = issueDigest(body714);

    const cfgEuropa = loadWorkConfig({ workRoot: join(dir, "works"), author: "europa" });
    const { work: w682 } = store.createWork({ repo: "rfcclub/anima", issue: 682, approvedDigest: digest682, config: cfgEuropa });
    store.setState(w682.workId, "checkpointed");

    const queue = new RealisticMeshQueue();
    queue.enqueue({
      id: "job-682", enqueuer: "europa@anima", type: "start-work",
      target: { repo: "rfcclub/anima", kind: "issue", number: 682 },
      slots: 1, expiresAt: 999_999, state: "queued", createdAt: 1,
      workRef: `${w682.workId}.${digest682}`,
      eligible: ["europa@anima"],
    });
    queue.enqueue({
      id: "job-714", enqueuer: "europa@anima", type: "start-work",
      target: { repo: "rfcclub/anima", kind: "issue", number: 714 },
      slots: 1, expiresAt: 999_999, state: "queued", createdAt: 2,
      workRef: `w7140000001.${digest714}`,
      eligible: ["europa@anima", "maria@anima"],
    });

    const ran: Array<{ worker: string; issue: number }> = [];
    const executor: Executor = {
      ready: async () => ({ ok: true }),
      runSession: async (input): Promise<ExecutionResult> => {
        ran.push({ worker: input.work.author, issue: input.work.issue });
        return { stopCause: "max_reached", iterations: 1, execMs: 10, finalText: "progress", outputChars: 8 };
      },
    };
    const handler = createWorkHandler({
      store,
      executor,
      github: {
        issue: async (_repo, n) => ({ title: `Issue ${n}`, body: n === 682 ? body682 : body714 }),
        issueState: async (_repo, n) => approvedState(`Issue ${n}`, n === 682 ? body682 : body714),
        pullRequest: async () => { throw new Error("unused"); },
        diff: async () => "",
        reviews: async () => [],
      },
      config: cfgEuropa,
      authors: ["maria"],
      heartbeatMs: 1000,
    });
    const consumer = new MeshJobConsumer({
      workers: [
        { agent: "maria", jobs: queue.portFor("maria@anima") },
        { agent: "europa", jobs: queue.portFor("europa@anima") },
      ],
      github: {
        issue: async () => ({ title: "", body: "" }),
        pullRequest: async () => { throw new Error("unused"); },
        diff: async () => "",
        reviews: async () => [],
      },
      runTurn: async () => {},
      heartbeatMs: 1000,
      turnTimeoutMs: 5000,
      work: handler,
      now: () => 1_000,
    });

    await consumer.tick();

    expect(ran).toContainEqual({ worker: "europa", issue: 682 });
    expect(ran).toContainEqual({ worker: "maria", issue: 714 });
  });

  test("already-queued wide-eligibility job for a pinned work does not block another author from the next eligible job", async () => {
    const body682 = "issue 682";
    const body714 = "issue 714";
    const digest682 = issueDigest(body682);
    const digest714 = issueDigest(body714);

    const cfgEuropa = loadWorkConfig({ workRoot: join(dir, "works"), author: "europa" });
    const { work: w682 } = store.createWork({ repo: "rfcclub/anima", issue: 682, approvedDigest: digest682, config: cfgEuropa });
    store.setState(w682.workId, "checkpointed");

    const queue = new RealisticMeshQueue();
    // Legacy/stale wide-eligibility job queued ahead of the new issue: both authors are listed eligible.
    queue.enqueue({
      id: "job-682-wide", enqueuer: "europa@anima", type: "start-work",
      target: { repo: "rfcclub/anima", kind: "issue", number: 682 },
      slots: 1, expiresAt: 999_999, state: "queued", createdAt: 1,
      workRef: `${w682.workId}.${digest682}`,
      eligible: ["europa@anima", "maria@anima"],
    });
    queue.enqueue({
      id: "job-714", enqueuer: "europa@anima", type: "start-work",
      target: { repo: "rfcclub/anima", kind: "issue", number: 714 },
      slots: 1, expiresAt: 999_999, state: "queued", createdAt: 2,
      workRef: `w7140000001.${digest714}`,
      eligible: ["europa@anima", "maria@anima"],
    });

    const ran: Array<{ worker: string; issue: number }> = [];
    const executor: Executor = {
      ready: async () => ({ ok: true }),
      runSession: async (input): Promise<ExecutionResult> => {
        ran.push({ worker: input.work.author, issue: input.work.issue });
        return { stopCause: "max_reached", iterations: 1, execMs: 10, finalText: "progress", outputChars: 8 };
      },
    };
    const handler = createWorkHandler({
      store,
      executor,
      github: {
        issue: async (_repo, n) => ({ title: `Issue ${n}`, body: n === 682 ? body682 : body714 }),
        issueState: async (_repo, n) => approvedState(`Issue ${n}`, n === 682 ? body682 : body714),
        pullRequest: async () => { throw new Error("unused"); },
        diff: async () => "",
        reviews: async () => [],
      },
      config: cfgEuropa,
      authors: ["maria"],
      heartbeatMs: 1000,
    });

    // Maria polls FIRST so she hits job-682-wide before europa.
    const mariaConsumer = new MeshJobConsumer({
      workers: [{ agent: "maria", jobs: queue.portFor("maria@anima") }],
      github: { issue: async () => ({ title: "", body: "" }), pullRequest: async () => { throw new Error("unused"); }, diff: async () => "", reviews: async () => [] },
      runTurn: async () => {},
      heartbeatMs: 1000,
      turnTimeoutMs: 5000,
      work: handler,
      now: () => 1_000,
    });
    await mariaConsumer.tick();

    // Maria refused job-682-wide (failed, not released) and immediately claimed and ran job-714 in the same tick.
    expect(ran).toEqual([{ worker: "maria", issue: 714 }]);
    expect(queue.reports).toContainEqual({
      claimId: "claim-1", worker: "maria@anima", jobId: "job-682-wide", report: { outcome: "failed" },
    });
    expect(queue.releases.filter((r) => r.jobId === "job-682-wide")).toEqual([]);
    // Europa's work is still intact and job-682-wide is still queued for europa.
    expect(store.getWork(w682.workId)?.state).toBe("checkpointed");
    expect(store.getWork(w682.workId)?.author).toBe("europa");

    // Europa polls next and claims job-682-wide cleanly.
    const europaConsumer = new MeshJobConsumer({
      workers: [{ agent: "europa", jobs: queue.portFor("europa@anima") }],
      github: { issue: async () => ({ title: "", body: "" }), pullRequest: async () => { throw new Error("unused"); }, diff: async () => "", reviews: async () => [] },
      runTurn: async () => {},
      heartbeatMs: 1000,
      turnTimeoutMs: 5000,
      work: handler,
      now: () => 1_000,
    });
    await europaConsumer.tick();

    expect(ran).toEqual([
      { worker: "maria", issue: 714 },
      { worker: "europa", issue: 682 },
    ]);
  });

  test("issue poll enqueues newly approved work for idle authors while another author is revising, and the idle author runs it on tick", async () => {
    const body711 = "issue 711";
    const body714 = "issue 714";
    const digest711 = issueDigest(body711);
    const digest714 = issueDigest(body714);
    const head = "b".repeat(40);

    const cfgEuropa = loadWorkConfig({ workRoot: join(dir, "works"), author: "europa" });
    const { work: w711 } = store.createWork({ repo: "rfcclub/anima", issue: 711, approvedDigest: digest711, config: cfgEuropa });
    store.setState(w711.workId, "running");
    store.recordPullRequest(w711.workId, { number: 711, head, url: "https://github.com/rfcclub/anima/pull/711" });
    store.setState(w711.workId, "revising");

    const queue = new RealisticMeshQueue();
    const pipelineConfig: PipelineConfig = {
      repos: ["rfcclub/anima"], reviewRepos: ["rfcclub/anima"], intervalMs: 300_000,
      issueLabel: "orca:approved", intentLabel: "orca:intent", notBefore: 0,
      maxPerPoll: 3, maxIntentPerPoll: 2, maxReviewPerPoll: 3,
    };
    const multiWork: MeshJobsWorkConfig = {
      author: "europa", authorActor: "europa[bot]", authorMeshId: "europa@anima",
      enqueuer: "europa", base: "master",
      extraAuthors: [{ agent: "maria", meshId: "maria@anima" }],
      reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo[bot]" }],
      releaseBackoffMs: 30_000, reconcileIntervalMs: 60_000, perToolCallMs: 120_000, cloneUrl: "/tmp/{repo}",
      providedClaimers: [], providedCaps: DEFAULT_PROVIDED_CAPS,
    };

    let nextJobId = 0;
    const dispatched = await dispatchApprovedIssues({
      config: pipelineConfig,
      work: multiWork,
      store,
      mesh: {
        enqueue: async (input) => {
          const id = `job-new-${++nextJobId}`;
          const job: MeshJob & { eligible: string[] | null } = {
            id,
            enqueuer: "europa@anima",
            type: input.type as MeshJob["type"],
            target: input.target as MeshJob["target"],
            slots: Number(input.slots),
            expiresAt: Number(input.expiresAt),
            state: "queued",
            createdAt: 1_000,
            workRef: String(input.workRef),
            eligible: Array.isArray(input.eligible) ? (input.eligible as string[]) : null,
          };
          queue.enqueue(job);
          return job;
        },
      },
      gh: async (args) => {
        // The guard re-reads the issue labels right before the first enqueue.
        if (args[0] === "api" && /^repos\/.+\/issues\/\d+$/.test(args[1] ?? "")) return JSON.stringify(["orca:approved"]);
        // The approval label names no text, so dispatch also reads the evidence bound to this revision (#780).
        if (args[0] === "api" && /\/issues\/\d+\/comments/.test(args[1] ?? "")) {
          return JSON.stringify({
            id: 900, user: { login: "github-actions[bot]" }, html_url: "u",
            body: `The owner applied the approval label to this revision by hand.\n\n${ownerGrantLabelMarker(intentRevision("issue 714", body714))}`,
          });
        }
        return JSON.stringify([{
          number: 714, title: "issue 714", body: body714, createdAt: "2026-11-30T00:00:00Z",
          labels: [{ name: "orca:approved" }],
        }]);
      },
      log: () => {},
      now: () => 1_000,
    });

    expect(dispatched).toBe(1);
    expect(queue.jobs).toHaveLength(1);
    expect(queue.jobs[0]!.eligible).toEqual(["europa@anima", "maria@anima"]);
    expect(queue.jobs[0]!.workRef).toMatch(new RegExp(`^w[0-9a-f]{10}\\.${digest714}$`));

    const ran: Array<{ worker: string; issue: number }> = [];
    const executor: Executor = {
      ready: async () => ({ ok: true }),
      runSession: async (input): Promise<ExecutionResult> => {
        ran.push({ worker: input.work.author, issue: input.work.issue });
        return { stopCause: "max_reached", iterations: 1, execMs: 10, finalText: "progress", outputChars: 8 };
      },
    };
    const handler = createWorkHandler({
      store,
      executor,
      github: {
        issue: async (_repo, n) => ({ title: `Issue ${n}`, body: n === 714 ? body714 : body711 }),
        issueState: async (_repo, n) => approvedState(`Issue ${n}`, n === 714 ? body714 : body711),
        pullRequest: async () => { throw new Error("unused"); },
        diff: async () => "",
        reviews: async () => [],
      },
      config: cfgEuropa,
      authors: ["maria"],
      heartbeatMs: 1000,
    });
    const consumer = new MeshJobConsumer({
      workers: [
        { agent: "europa", jobs: queue.portFor("europa@anima") },
        { agent: "maria", jobs: queue.portFor("maria@anima") },
      ],
      github: { issue: async () => ({ title: "", body: "" }), pullRequest: async () => { throw new Error("unused"); }, diff: async () => "", reviews: async () => [] },
      runTurn: async () => {},
      heartbeatMs: 1000,
      turnTimeoutMs: 5000,
      work: handler,
      now: () => 1_000,
    });

    // Tick 1: if revising europa claims #714 first, it releases without starting it and enters cooldown;
    // maria (idle) claims and runs #714 without waiting for europa's revision to finish.
    await consumer.tick();
    if (ran.length === 0) await consumer.tick();
    expect(ran).toEqual([{ worker: "maria", issue: 714 }]);
  });

  test("legacy wide-eligibility revise job that collected another author's failed claim and expired settles and re-arms cleanly, while active claims stay protected", async () => {
    const head = "c".repeat(40);
    const clock = 10_000;

    // Case A: settlement (settleUnrunnableRevision) when change request is cleared and legacy wide job expired after non-pinned author failed.
    const cfgA = loadWorkConfig({ workRoot: join(dir, "works-a"), author: "europa" });
    const { work: workA } = store.createWork({ repo: "rfcclub/anima", issue: 720, approvedDigest: "aaaaaaaaaaaa", config: cfgA });
    store.setState(workA.workId, "running");
    store.recordPullRequest(workA.workId, { number: 720, head, url: "https://github.com/rfcclub/anima/pull/720" });
    const keyA = `revise:${workA.workId}@${head}`;
    store.enqueueOutbox({ key: keyA, workId: workA.workId, purpose: "revise", payload: { repo: "rfcclub/anima", number: 720, head } });
    store.completeOutbox(keyA);
    store.appendEvent(workA.workId, "revise-dispatched", { jobId: "legacy-wide-a", head, number: 720 });
    store.setState(workA.workId, "revising");

    const githubA: WorkGitHub = {
      pullRequest: async () => ({
        number: 720, state: "open", merged: false, headSha: head, headRef: workA.branch,
        baseRef: "master", body: "Fixes #720", authorLogin: "europa[bot]", url: "https://github.com/rfcclub/anima/pull/720",
      }),
      reviews: async () => [],
      mergePullRequest: async () => { throw new Error("unexpected merge"); },
      checks: async () => [],
      findPullRequest: async () => null,
    };

    // First verify an ACTIVE claim on the legacy wide job blocks settlement.
    const activeMesh: MeshEnqueuer = {
      enqueue: async () => { throw new Error("unexpected enqueue"); },
      confirm: async () => {},
      getJob: async (id) => ({
        id, enqueuer: "queue@anima", type: "revise", state: "queued",
        target: { repo: "rfcclub/anima", kind: "pr", number: 720, headSha: head },
        slots: 1, eligible: ["europa@anima", "maria@anima"], excluded: [],
        workRef: `${workA.workId}.aaaaaaaaaaaa`,
        createdAt: clock - 1_000, expiresAt: clock + 60_000,
        claims: [{ id: "c-act", jobId: id, worker: "maria@anima", state: "active", leaseExpiresAt: clock + 5_000, evidenceRef: null }],
      }),
    };
    const reconcilerActive = new Reconciler({
      store, github: githubA, mesh: activeMesh,
      config: {
        base: "master",
        authorActorByAgent: { europa: "europa[bot]", maria: "maria[bot]" },
        authorMeshIds: ["europa@anima", "maria@anima"],
        authorMeshIdByAgent: { europa: "europa@anima", maria: "maria@anima" },
        reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo[bot]" }],
        retryBackoffMs: 60_000,
      },
      now: () => clock,
    });
    await reconcilerActive.tick();
    expect(store.getWork(workA.workId)!.state).toBe("revising");

    // Now the legacy wide job has expired with only maria's failed claim (europa never ran): it settles to in-review.
    const expiredMesh: MeshEnqueuer = {
      enqueue: async () => { throw new Error("unexpected enqueue"); },
      confirm: async () => {},
      getJob: async (id) => ({
        id, enqueuer: "queue@anima", type: "revise", state: "expired",
        target: { repo: "rfcclub/anima", kind: "pr", number: 720, headSha: head },
        slots: 1, eligible: ["europa@anima", "maria@anima"], excluded: [],
        workRef: `${workA.workId}.aaaaaaaaaaaa`,
        createdAt: clock - 1_000, expiresAt: clock - 1,
        claims: [{ id: "c-fail-b", jobId: id, worker: "maria@anima", state: "failed", leaseExpiresAt: clock - 1, evidenceRef: null }],
      }),
    };
    const reconcilerExpired = new Reconciler({
      store, github: githubA, mesh: expiredMesh,
      config: {
        base: "master",
        authorActorByAgent: { europa: "europa[bot]", maria: "maria[bot]" },
        authorMeshIds: ["europa@anima", "maria@anima"],
        authorMeshIdByAgent: { europa: "europa@anima", maria: "maria@anima" },
        reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo[bot]" }],
        retryBackoffMs: 60_000,
      },
      now: () => clock,
    });
    await reconcilerExpired.tick();
    expect(store.getWork(workA.workId)!.state).toBe("in-review");

    // Case B: re-arm (rearmJobState) yields exactly one pinned replacement when an existing legacy wide revise job expired after B failed.
    const cfgB = loadWorkConfig({ workRoot: join(dir, "works-b"), author: "europa" });
    const { work: workB } = store.createWork({ repo: "rfcclub/anima", issue: 721, approvedDigest: "bbbbbbbbbbbb", config: cfgB });
    mkdirSync(join(workB.root, "tree"), { recursive: true });
    store.setState(workB.workId, "running");
    store.recordPullRequest(workB.workId, { number: 721, head, url: "https://github.com/rfcclub/anima/pull/721" });
    store.setState(workB.workId, "revising");
    const resB = store.reserveSession(workB.workId, { jobId: "legacy-wide-b", claimId: "claim-b" }, undefined, 0, "revise");
    expect(resB.ok).toBe(true);
    if (!resB.ok) throw new Error("reserve failed");
    store.setStartJob(workB.workId, "legacy-wide-b");
    store.closeSession(resB.session.sessionId, { stopCause: "max_reached", iterations: 1, execMs: 100 });
    store.recordStop({
      workId: workB.workId, sessionId: resB.session.sessionId, adapter: "loop",
      stopCause: "max_reached", cessation: "proven", cessationCheck: null,
      head, status: "", evidence: "unavailable", trusted: true, interrupted: false,
    });
    store.setState(workB.workId, "blocked", "sessions exhausted (3 of 3 used)");
    const keyB = `revise:${workB.workId}@${head}`;
    store.enqueueOutbox({ key: keyB, workId: workB.workId, purpose: "revise", payload: { repo: "rfcclub/anima", number: 721, head } });
    store.completeOutbox(keyB);
    store.appendEvent(workB.workId, "revise-dispatched", { jobId: "legacy-wide-b", head, number: 721 });

    const enqueuedB: Array<Record<string, unknown>> = [];
    const githubB: WorkGitHub = {
      pullRequest: async () => ({
        repo: "rfcclub/anima", number: 721, state: "open", merged: false, headSha: head, headRef: workB.branch,
        baseRef: "master", body: "Fixes #721", authorLogin: "europa[bot]", url: "https://github.com/rfcclub/anima/pull/721",
      }),
      reviews: async () => [{ authorLogin: "cleo[bot]", state: "CHANGES_REQUESTED", commitId: head, submittedAt: "2026-11-30T12:00:00Z" }],
      mergePullRequest: async () => { throw new Error("unexpected merge"); },
      checks: async () => [],
      findPullRequest: async () => null,
    };
    const rearmMesh: MeshEnqueuer = {
      enqueue: async (input) => { enqueuedB.push(input); return { id: "pinned-rearm-1" }; },
      confirm: async () => {},
      getJob: async (id) => ({
        id, enqueuer: "queue@anima", type: "revise", state: "expired",
        target: { repo: "rfcclub/anima", kind: "pr", number: 721, headSha: head },
        slots: 1, eligible: ["europa@anima", "maria@anima"], excluded: [],
        workRef: `${workB.workId}.bbbbbbbbbbbb`,
        createdAt: clock - 1_000, expiresAt: clock - 1,
        claims: [{ id: "c-fail-b2", jobId: id, worker: "maria@anima", state: "failed", leaseExpiresAt: clock - 1, evidenceRef: null }],
      }),
      retrySession: () => ({
        enqueuer: "queue@anima",
        getJob: async (id) => ({
          id, enqueuer: "queue@anima", type: "revise", state: "expired",
          target: { repo: "rfcclub/anima", kind: "pr", number: 721, headSha: head },
          slots: 1, eligible: ["europa@anima", "maria@anima"], excluded: [],
          workRef: `${workB.workId}.bbbbbbbbbbbb`,
          createdAt: clock - 1_000, expiresAt: clock - 1,
          claims: [{ id: "c-fail-b2", jobId: id, worker: "maria@anima", state: "failed", leaseExpiresAt: clock - 1, evidenceRef: null }],
        }),
        enqueue: async (input) => { enqueuedB.push(input); return { id: "pinned-rearm-1" }; },
      }),
    };
    const reconcilerRearm = new Reconciler({
      store, github: githubB, mesh: rearmMesh,
      read: (_tree, args) => {
        if (args[0] === "rev-parse") return `${head}\n`;
        if (args[0] === "symbolic-ref") return `refs/heads/${workB.branch}\n`;
        return "";
      },
      config: {
        base: "master",
        authorActorByAgent: { europa: "europa[bot]", maria: "maria[bot]" },
        authorMeshIds: ["europa@anima", "maria@anima"],
        authorMeshIdByAgent: { europa: "europa@anima", maria: "maria@anima" },
        reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo[bot]" }],
        retryBackoffMs: 60_000,
      },
      now: () => clock,
    });
    await reconcilerRearm.tick();

    expect(enqueuedB).toHaveLength(1);
    expect(enqueuedB[0]!.eligible).toEqual(["europa@anima"]);
    expect(String(enqueuedB[0]!.idempotencyKey)).toBe(`revise-rearm:${workB.workId}@${head}:legacy-wide-b`);
  });

  test("replaying an approved issue after author availability flips does not strand it or create a second live job (#793 P1)", async () => {
    const body711 = "issue 711";
    const body712 = "issue 712";
    const body714 = "issue 714";
    const head = "d".repeat(40);

    const cfgEuropa = loadWorkConfig({ workRoot: join(dir, "works-p1"), author: "europa" });
    const { work: w711 } = store.createWork({ repo: "rfcclub/anima", issue: 711, approvedDigest: issueDigest(body711), config: cfgEuropa });
    store.setState(w711.workId, "running");
    store.recordPullRequest(w711.workId, { number: 711, head, url: "https://github.com/rfcclub/anima/pull/711" });
    store.setState(w711.workId, "revising");

    const queue = new RealisticMeshQueue();
    const byKey = new Map<string, MeshJob & { eligible: string[] | null }>();
    const pipelineConfig: PipelineConfig = {
      repos: ["rfcclub/anima"], reviewRepos: ["rfcclub/anima"], intervalMs: 300_000,
      issueLabel: "orca:approved", intentLabel: "orca:intent", notBefore: 0,
      maxPerPoll: 3, maxIntentPerPoll: 2, maxReviewPerPoll: 3,
    };
    const multiWork: MeshJobsWorkConfig = {
      author: "europa", authorActor: "europa[bot]", authorMeshId: "europa@anima",
      enqueuer: "europa", base: "master",
      extraAuthors: [{ agent: "maria", meshId: "maria@anima" }],
      reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo[bot]" }],
      releaseBackoffMs: 30_000, reconcileIntervalMs: 60_000, perToolCallMs: 120_000, cloneUrl: "/tmp/{repo}",
      providedClaimers: [], providedCaps: DEFAULT_PROVIDED_CAPS,
    };

    const idempotentMesh = {
      getJob: async (id: string) => {
        const j = queue.jobs.find((x) => x.id === id);
        if (!j) throw new Error(`job not found: ${id}`);
        return { ...j, excluded: [], claims: queue.claims.filter((c) => c.jobId === id) } as never;
      },
      enqueue: async (input: Record<string, unknown>) => {
        const key = String(input.idempotencyKey);
        const existing = byKey.get(key);
        // Real Mesh idempotency returns the ORIGINAL queued row unchanged.
        if (existing) return existing;
        const job: MeshJob & { eligible: string[] | null } = {
          id: `job-idem-${byKey.size + 1}`,
          enqueuer: "europa@anima",
          type: input.type as MeshJob["type"],
          target: input.target as MeshJob["target"],
          slots: Number(input.slots),
          expiresAt: Number(input.expiresAt),
          state: "queued",
          createdAt: 1_000,
          workRef: String(input.workRef),
          eligible: Array.isArray(input.eligible) ? (input.eligible as string[]) : null,
        };
        byKey.set(key, job);
        queue.enqueue(job);
        return job;
      },
    };
    const ghIssue714 = async (args: string[]) => {
      // The guard re-reads the issue labels right before the first enqueue.
      if (args[0] === "api" && /^repos\/.+\/issues\/\d+$/.test(args[1] ?? "")) return JSON.stringify(["orca:approved"]);
      // The approval label names no text, so dispatch also reads the evidence bound to this revision (#780).
      if (args[0] === "api" && /\/issues\/\d+\/comments/.test(args[1] ?? "")) {
        return JSON.stringify({
          id: 900, user: { login: "github-actions[bot]" }, html_url: "u",
          body: `The owner applied the approval label to this revision by hand.\n\n${ownerGrantLabelMarker(intentRevision("issue 714", body714))}`,
        });
      }
      return JSON.stringify([{
        number: 714, title: "issue 714", body: body714, createdAt: "2026-11-30T00:00:00Z",
        labels: [{ name: "orca:approved" }],
      }]);
    };

    // Poll 1: europa is revising, maria is idle.
    expect(await dispatchApprovedIssues({ config: pipelineConfig, work: multiWork, store, mesh: idempotentMesh, gh: ghIssue714, log: () => {}, now: () => 1_000 })).toBe(1);
    expect(queue.jobs).toHaveLength(1);

    // Availability flips before #714 is claimed: europa finishes revising (now idle), maria starts revising another PR.
    store.setState(w711.workId, "in-review");
    const cfgMaria = loadWorkConfig({ workRoot: join(dir, "works-p1"), author: "maria" });
    const { work: w712 } = store.createWork({ repo: "rfcclub/anima", issue: 712, approvedDigest: issueDigest(body712), config: cfgMaria });
    store.setState(w712.workId, "running");
    store.recordPullRequest(w712.workId, { number: 712, head, url: "https://github.com/rfcclub/anima/pull/712" });
    store.setState(w712.workId, "revising");

    // Poll 2: replay returns the same queued job (no second live job created).
    await dispatchApprovedIssues({ config: pipelineConfig, work: multiWork, store, mesh: idempotentMesh, gh: ghIssue714, log: () => {}, now: () => 2_000 });
    expect(queue.jobs).toHaveLength(1);

    // Worker tick: europa (now idle) claims and runs #714; maria (now revising) does not start #714.
    const ran: Array<{ worker: string; issue: number }> = [];
    const executor: Executor = {
      ready: async () => ({ ok: true }),
      runSession: async (input): Promise<ExecutionResult> => {
        ran.push({ worker: input.work.author, issue: input.work.issue });
        return { stopCause: "max_reached", iterations: 1, execMs: 10, finalText: "progress", outputChars: 8 };
      },
    };
    const handler = createWorkHandler({
      store,
      executor,
      github: {
        issue: async (_repo, n) => ({ title: `Issue ${n}`, body: body714 }),
        issueState: async (_repo) => approvedState("Issue 714", body714),
        pullRequest: async () => { throw new Error("unused"); },
        diff: async () => "",
        reviews: async () => [],
      },
      config: cfgEuropa,
      authors: ["maria"],
      heartbeatMs: 1000,
    });
    const europaConsumer = new MeshJobConsumer({
      workers: [{ agent: "europa", jobs: queue.portFor("europa@anima") }],
      github: { issue: async () => ({ title: "", body: "" }), pullRequest: async () => { throw new Error("unused"); }, diff: async () => "", reviews: async () => [] },
      runTurn: async () => {},
      heartbeatMs: 1000,
      turnTimeoutMs: 5000,
      work: handler,
      now: () => 2_000,
    });

    await europaConsumer.tick();
    expect(ran).toEqual([{ worker: "europa", issue: 714 }]);
  });

  test("expired legacy wide revise job still settles after a historical eligible author is removed from config (#793 P2)", async () => {
    const head = "e".repeat(40);
    const clock = 10_000;
    const cfg = loadWorkConfig({ workRoot: join(dir, "works-p2"), author: "europa" });
    const { work } = store.createWork({ repo: "rfcclub/anima", issue: 722, approvedDigest: "cccccccccccc", config: cfg });
    store.setState(work.workId, "running");
    store.recordPullRequest(work.workId, { number: 722, head, url: "https://github.com/rfcclub/anima/pull/722" });
    const key = `revise:${work.workId}@${head}`;
    store.enqueueOutbox({ key, workId: work.workId, purpose: "revise", payload: { repo: "rfcclub/anima", number: 722, head } });
    store.completeOutbox(key);
    store.appendEvent(work.workId, "revise-dispatched", { jobId: "legacy-removed-author", head, number: 722 });
    store.setState(work.workId, "revising");

    const github: WorkGitHub = {
      pullRequest: async () => ({
        repo: "rfcclub/anima", number: 722, state: "open", merged: false, headSha: head, headRef: work.branch,
        baseRef: "master", body: "Fixes #722", authorLogin: "europa[bot]", url: "https://github.com/rfcclub/anima/pull/722",
      }),
      reviews: async () => [],
      mergePullRequest: async () => { throw new Error("unexpected merge"); },
      checks: async () => [],
      findPullRequest: async () => null,
    };
    const mesh: MeshEnqueuer = {
      enqueue: async () => { throw new Error("unexpected enqueue"); },
      confirm: async () => {},
      getJob: async (id) => ({
        id, enqueuer: "queue@anima", type: "revise", state: "expired",
        target: { repo: "rfcclub/anima", kind: "pr", number: 722, headSha: head },
        slots: 1, eligible: ["europa@anima", "retired-author@anima"], excluded: [],
        workRef: `${work.workId}.cccccccccccc`,
        createdAt: clock - 1_000, expiresAt: clock - 1,
        claims: [{ id: "c-retired", jobId: id, worker: "retired-author@anima", state: "failed", leaseExpiresAt: clock - 1, evidenceRef: null }],
      }),
    };
    const reconciler = new Reconciler({
      store, github, mesh,
      config: {
        base: "master",
        authorActorByAgent: { europa: "europa[bot]" },
        authorMeshIds: ["europa@anima"],
        authorMeshIdByAgent: { europa: "europa@anima" },
        reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo[bot]" }],
        retryBackoffMs: 60_000,
      },
      now: () => clock,
    });

    await reconciler.tick();
    expect(store.getWork(work.workId)!.state).toBe("in-review");
  });

  test("revising author claims its pinned revise on tick 1 even behind a priority-100 new-issue start-work, while B still gets the new issue (#793 Coda/Rina)", async () => {
    const body711 = "issue 711";
    const body714 = "issue 714";
    const digest711 = issueDigest(body711);
    const digest714 = issueDigest(body714);
    const head = "f".repeat(40);

    const cfgEuropa = loadWorkConfig({ workRoot: join(dir, "works-prio"), author: "europa" });
    const { work: w711 } = store.createWork({ repo: "rfcclub/anima", issue: 711, approvedDigest: digest711, config: cfgEuropa });
    store.setState(w711.workId, "running");
    store.recordPullRequest(w711.workId, { number: 711, head, url: "https://github.com/rfcclub/anima/pull/711" });
    store.setState(w711.workId, "revising");
    store.appendEvent(w711.workId, "revise-dispatched", { jobId: "job-711-revise", head, number: 711 });

    const queue = new RealisticMeshQueue();
    // Priority-100 new-issue start-work outranks europa's priority-0 pinned revise.
    queue.enqueue({
      id: "job-714-high", enqueuer: "europa@anima", type: "start-work",
      target: { repo: "rfcclub/anima", kind: "issue", number: 714 },
      slots: 1, expiresAt: 999_999, state: "queued", createdAt: 1,
      workRef: `w7140000009.${digest714}`,
      eligible: ["europa@anima", "maria@anima"],
      priority: 100,
    } as MeshJob & { eligible: string[] | null; priority: number });
    queue.enqueue({
      id: "job-711-revise", enqueuer: "europa@anima", type: "revise",
      target: { repo: "rfcclub/anima", kind: "pr", number: 711, headSha: head },
      slots: 1, expiresAt: 999_999, state: "queued", createdAt: 2,
      workRef: `${w711.workId}.${digest711}`,
      eligible: ["europa@anima"],
      priority: 0,
    } as MeshJob & { eligible: string[] | null; priority: number });

    const ran: Array<{ worker: string; kind: string; issue: number }> = [];
    let releasedBeforeRevise = false;
    let failedBeforeRevise = -1;
    const executor: Executor = {
      ready: async () => ({ ok: true }),
      runSession: async (input): Promise<ExecutionResult> => {
        if (input.kind === "revise") {
          // Deferred start-work claim must already be RELEASED (not failed) before revise executes.
          releasedBeforeRevise = queue.releases.some((r) => r.jobId === "job-714-high" && r.worker === "europa@anima");
          failedBeforeRevise = queue.reports.filter((r) => r.jobId === "job-714-high").length;
        }
        ran.push({ worker: input.work.author, kind: input.kind, issue: input.work.issue });
        return { stopCause: "max_reached", iterations: 1, execMs: 10, finalText: "progress", outputChars: 8 };
      },
    };
    const handler = createWorkHandler({
      store,
      executor,
      github: {
        issue: async (_repo, n) => ({ title: `Issue ${n}`, body: n === 711 ? body711 : body714 }),
        issueState: async (_repo, n) => approvedState(`Issue ${n}`, n === 711 ? body711 : body714),
        pullRequest: async () => ({ headSha: head, state: "open", merged: false, title: "PR 711", body: "Fixes #711", author: "europa[bot]" }),
        diff: async () => "",
        reviews: async () => [],
      },
      config: cfgEuropa,
      authors: ["maria"],
      heartbeatMs: 1000,
    });

    // Europa polls alone (maria does NOT claim): europa must run its pinned revise on tick 1.
    const europaConsumer = new MeshJobConsumer({
      workers: [{ agent: "europa", jobs: queue.portFor("europa@anima") }],
      github: { issue: async () => ({ title: "", body: "" }), pullRequest: async () => { throw new Error("unused"); }, diff: async () => "", reviews: async () => [] },
      runTurn: async () => {},
      heartbeatMs: 1000,
      turnTimeoutMs: 5000,
      work: handler,
      now: () => 1_000,
    });
    await europaConsumer.tick();

    expect(ran).toEqual([{ worker: "europa", kind: "revise", issue: 711 }]);
    expect(releasedBeforeRevise).toBe(true);
    expect(failedBeforeRevise).toBe(0);
    expect(store.listWorks().some((w) => w.issue === 714)).toBe(false);

    // Maria polls next and gets the priority-100 new issue cleanly.
    const mariaConsumer = new MeshJobConsumer({
      workers: [{ agent: "maria", jobs: queue.portFor("maria@anima") }],
      github: { issue: async () => ({ title: "", body: "" }), pullRequest: async () => { throw new Error("unused"); }, diff: async () => "", reviews: async () => [] },
      runTurn: async () => {},
      heartbeatMs: 1000,
      turnTimeoutMs: 5000,
      work: handler,
      now: () => 1_000,
    });
    await mariaConsumer.tick();

    expect(ran).toEqual([
      { worker: "europa", kind: "revise", issue: 711 },
      { worker: "maria", kind: "start-work", issue: 714 },
    ]);
  });

  test("if shouldDefer throws, the just-acquired claim is released rather than leaked (#793 Rina)", async () => {
    const queue = new RealisticMeshQueue();
    queue.enqueue({
      id: "job-throw-1", enqueuer: "europa@anima", type: "start-work",
      target: { repo: "rfcclub/anima", kind: "issue", number: 730 },
      slots: 1, expiresAt: 999_999, state: "queued", createdAt: 1,
      workRef: `w7300000001.${issueDigest("issue 730")}`,
      eligible: ["europa@anima"],
    });

    const consumer = new MeshJobConsumer({
      workers: [{ agent: "europa", jobs: queue.portFor("europa@anima") }],
      github: { issue: async () => ({ title: "", body: "" }), pullRequest: async () => { throw new Error("unused"); }, diff: async () => "", reviews: async () => [] },
      runTurn: async () => {},
      heartbeatMs: 1_000,
      turnTimeoutMs: 5_000,
      work: {
        shouldDefer: () => { throw new Error("SQLITE_BUSY"); },
        run: async () => { throw new Error("should not execute"); },
      },
      now: () => 1_000,
    });

    await consumer.tick();

    expect(queue.releases).toEqual([{ claimId: "claim-1", worker: "europa@anima", jobId: "job-throw-1" }]);
    expect(queue.reports).toEqual([]);
    expect(queue.claims.filter((c) => c.state === "active")).toEqual([]);
  });

  test("defer lookahead stops at its wall-clock scan budget and releases held claims (#793 Rina)", async () => {
    const queue = new RealisticMeshQueue();
    for (let i = 1; i <= 10; i += 1) {
      queue.enqueue({
        id: `job-scan-${i}`, enqueuer: "europa@anima", type: "start-work",
        target: { repo: "rfcclub/anima", kind: "issue", number: 800 + i },
        slots: 1, expiresAt: 999_999, state: "queued", createdAt: i,
        workRef: `w80000000${String(i).padStart(2, "0")}.${issueDigest(`issue ${800 + i}`)}`,
        eligible: ["europa@anima"],
      });
    }

    let clock = 1_000;
    let deferCalls = 0;
    const consumer = new MeshJobConsumer({
      workers: [{ agent: "europa", jobs: queue.portFor("europa@anima") }],
      github: { issue: async () => ({ title: "", body: "" }), pullRequest: async () => { throw new Error("unused"); }, diff: async () => "", reviews: async () => [] },
      runTurn: async () => {},
      heartbeatMs: 1_000,
      turnTimeoutMs: 5_000,
      work: {
        shouldDefer: () => {
          deferCalls += 1;
          clock += 600; // exceeds 1000ms scan budget after 2 deferred claims
          return true;
        },
        run: async () => { throw new Error("should not execute"); },
      },
      now: () => clock,
    });

    await consumer.tick();

    expect(deferCalls).toBe(2);
    expect(queue.releases).toHaveLength(2);
    expect(queue.claims.filter((c) => c.state === "active")).toEqual([]);
  });

  test("revising author reaches its pinned revise on tick 1 even behind 64 priority-100 start-work jobs (#793 Coda cap probe)", async () => {
    const body711 = "issue 711";
    const digest711 = issueDigest(body711);
    const head = "1".repeat(40);

    const cfgEuropa = loadWorkConfig({ workRoot: join(dir, "works-64"), author: "europa" });
    const { work: w711 } = store.createWork({ repo: "rfcclub/anima", issue: 711, approvedDigest: digest711, config: cfgEuropa });
    store.setState(w711.workId, "running");
    store.recordPullRequest(w711.workId, { number: 711, head, url: "https://github.com/rfcclub/anima/pull/711" });
    store.setState(w711.workId, "revising");
    store.appendEvent(w711.workId, "revise-dispatched", { jobId: "job-711-revise-after-64", head, number: 711 });

    const queue = new RealisticMeshQueue();
    for (let i = 1; i <= 64; i += 1) {
      queue.enqueue({
        id: `job-high-${i}`, enqueuer: "europa@anima", type: "start-work",
        target: { repo: "rfcclub/anima", kind: "issue", number: 900 + i },
        slots: 1, expiresAt: 999_999, state: "queued", createdAt: i,
        workRef: `w90000000${String(i).padStart(2, "0")}.${issueDigest(`issue ${900 + i}`)}`,
        eligible: ["europa@anima", "maria@anima"],
        priority: 100,
      } as MeshJob & { eligible: string[] | null; priority: number });
    }
    queue.enqueue({
      id: "job-711-revise-after-64", enqueuer: "europa@anima", type: "revise",
      target: { repo: "rfcclub/anima", kind: "pr", number: 711, headSha: head },
      slots: 1, expiresAt: 999_999, state: "queued", createdAt: 65,
      workRef: `${w711.workId}.${digest711}`,
      eligible: ["europa@anima"],
      priority: 0,
    } as MeshJob & { eligible: string[] | null; priority: number });

    const ran: Array<{ worker: string; kind: string; issue: number }> = [];
    let releasedCountBeforeRevise = 0;
    const executor: Executor = {
      ready: async () => ({ ok: true }),
      runSession: async (input): Promise<ExecutionResult> => {
        if (input.kind === "revise") {
          releasedCountBeforeRevise = queue.releases.length;
        }
        ran.push({ worker: input.work.author, kind: input.kind, issue: input.work.issue });
        return { stopCause: "max_reached", iterations: 1, execMs: 10, finalText: "progress", outputChars: 8 };
      },
    };
    const handler = createWorkHandler({
      store,
      executor,
      github: {
        issue: async (_repo, n) => ({ title: `Issue ${n}`, body: n === 711 ? body711 : `issue ${n}` }),
        issueState: async (_repo, n) => approvedState(`Issue ${n}`, n === 711 ? body711 : `issue ${n}`),
        pullRequest: async () => ({ headSha: head, state: "open", merged: false, title: "PR 711", body: "Fixes #711", author: "europa[bot]" }),
        diff: async () => "",
        reviews: async () => [],
      },
      config: cfgEuropa,
      authors: ["maria"],
      heartbeatMs: 1_000,
    });

    const europaConsumer = new MeshJobConsumer({
      workers: [{ agent: "europa", jobs: queue.portFor("europa@anima") }],
      github: { issue: async () => ({ title: "", body: "" }), pullRequest: async () => { throw new Error("unused"); }, diff: async () => "", reviews: async () => [] },
      runTurn: async () => {},
      heartbeatMs: 1_000,
      turnTimeoutMs: 5_000,
      work: handler,
      now: () => 1_000,
    });

    await europaConsumer.tick();

    expect(ran).toEqual([{ worker: "europa", kind: "revise", issue: 711 }]);
    expect(releasedCountBeforeRevise).toBe(64);
    expect(queue.reports.filter((r) => r.jobId.startsWith("job-high-"))).toEqual([]);
  });

  test("stalled release does not delay selected revise past scan budget, and selected revise lease is revalidated via heartbeat (#793 Rina round 4)", async () => {
    const body711 = "issue 711";
    const digest711 = issueDigest(body711);
    const head = "2".repeat(40);

    const cfgEuropa = loadWorkConfig({ workRoot: join(dir, "works-stall"), author: "europa" });
    const { work: w711 } = store.createWork({ repo: "rfcclub/anima", issue: 711, approvedDigest: digest711, config: cfgEuropa });
    store.setState(w711.workId, "running");
    store.recordPullRequest(w711.workId, { number: 711, head, url: "https://github.com/rfcclub/anima/pull/711" });
    store.setState(w711.workId, "revising");
    store.appendEvent(w711.workId, "revise-dispatched", { jobId: "job-711-revise-stall", head, number: 711 });

    const queue = new RealisticMeshQueue();
    queue.enqueue({
      id: "job-stall-start", enqueuer: "europa@anima", type: "start-work",
      target: { repo: "rfcclub/anima", kind: "issue", number: 990 },
      slots: 1, expiresAt: 999_999, state: "queued", createdAt: 1,
      workRef: `w9900000001.${issueDigest("issue 990")}`,
      eligible: ["europa@anima", "maria@anima"],
      priority: 100,
    } as MeshJob & { eligible: string[] | null; priority: number });
    queue.enqueue({
      id: "job-711-revise-stall", enqueuer: "europa@anima", type: "revise",
      target: { repo: "rfcclub/anima", kind: "pr", number: 711, headSha: head },
      slots: 1, expiresAt: 999_999, state: "queued", createdAt: 2,
      workRef: `${w711.workId}.${digest711}`,
      eligible: ["europa@anima"],
      priority: 0,
    } as MeshJob & { eligible: string[] | null; priority: number });

    const basePort = queue.portFor("europa@anima");
    const heartbeats: string[] = [];
    const stalledReleasePort: JobsPort = {
      ...basePort,
      release: (claimId) => claimId === "claim-1" ? new Promise<MeshClaim>(() => {}) : basePort.release!(claimId),
      heartbeat: async (claimId) => {
        heartbeats.push(claimId);
        return basePort.heartbeat(claimId);
      },
    };

    const ran: Array<{ worker: string; kind: string; issue: number }> = [];
    const executor: Executor = {
      ready: async () => ({ ok: true }),
      runSession: async (input): Promise<ExecutionResult> => {
        ran.push({ worker: input.work.author, kind: input.kind, issue: input.work.issue });
        return { stopCause: "max_reached", iterations: 1, execMs: 10, finalText: "progress", outputChars: 8 };
      },
    };
    const handler = createWorkHandler({
      store,
      executor,
      github: {
        issue: async (_repo, n) => ({ title: `Issue ${n}`, body: n === 711 ? body711 : `issue ${n}` }),
        issueState: async (_repo, n) => approvedState(`Issue ${n}`, n === 711 ? body711 : `issue ${n}`),
        pullRequest: async () => ({ headSha: head, state: "open", merged: false, title: "PR 711", body: "Fixes #711", author: "europa[bot]" }),
        diff: async () => "",
        reviews: async () => [],
      },
      config: cfgEuropa,
      authors: ["maria"],
      heartbeatMs: 150,
    });

    const consumer = new MeshJobConsumer({
      workers: [{ agent: "europa", jobs: stalledReleasePort }],
      github: { issue: async () => ({ title: "", body: "" }), pullRequest: async () => { throw new Error("unused"); }, diff: async () => "", reviews: async () => [] },
      runTurn: async () => {},
      heartbeatMs: 150,
      turnTimeoutMs: 5_000,
      work: handler,
    });

    const t0 = Date.now();
    await consumer.tick();
    const dt = Date.now() - t0;

    expect(dt).toBeLessThan(800);
    expect(heartbeats.length).toBeGreaterThanOrEqual(1);
    expect(ran).toEqual([{ worker: "europa", kind: "revise", issue: 711 }]);

    // If revalidation heartbeat fails with LeaseLostError, the stale revise must NOT execute.
    const queue2 = new RealisticMeshQueue();
    queue2.enqueue({
      id: "job-stall-start-2", enqueuer: "europa@anima", type: "start-work",
      target: { repo: "rfcclub/anima", kind: "issue", number: 991 },
      slots: 1, expiresAt: 999_999, state: "queued", createdAt: 1,
      workRef: `w9910000001.${issueDigest("issue 991")}`,
      eligible: ["europa@anima", "maria@anima"],
      priority: 100,
    } as MeshJob & { eligible: string[] | null; priority: number });
    queue2.enqueue({
      id: "job-711-revise-lost", enqueuer: "europa@anima", type: "revise",
      target: { repo: "rfcclub/anima", kind: "pr", number: 711, headSha: head },
      slots: 1, expiresAt: 999_999, state: "queued", createdAt: 2,
      workRef: `${w711.workId}.${digest711}`,
      eligible: ["europa@anima"],
      priority: 0,
    } as MeshJob & { eligible: string[] | null; priority: number });
    const basePort2 = queue2.portFor("europa@anima");
    const lostHbPort: JobsPort = {
      ...basePort2,
      heartbeat: async () => { throw new LeaseLostError(409, "lease-lost"); },
    };
    const ran2: unknown[] = [];
    const consumer2 = new MeshJobConsumer({
      workers: [{ agent: "europa", jobs: lostHbPort }],
      github: { issue: async () => ({ title: "", body: "" }), pullRequest: async () => { throw new Error("unused"); }, diff: async () => "", reviews: async () => [] },
      runTurn: async () => {},
      heartbeatMs: 150,
      turnTimeoutMs: 5_000,
      work: {
        shouldDefer: (_w, job) => job.type === "start-work",
        run: async () => { ran2.push("ran"); return { kind: "report", report: { outcome: "done", evidenceRef: "u" } }; },
      },
    });
    await consumer2.tick();
    expect(ran2).toEqual([]);
  });

  test("ordinary start-work aborts as lease-lost when client heartbeat hits MeshJobsTimeoutError (#793 P1-b)", async () => {
    const { MeshJobsClient } = await import("../../src/mesh-jobs/client");
    const body = "ordinary issue 995";
    const digest = issueDigest(body);
    const cfg = loadWorkConfig({ workRoot: join(dir, "works-hb-timeout"), author: "europa" });

    let signalAborted = false;
    const executor: Executor = {
      ready: async () => ({ ok: true }),
      runSession: async (input): Promise<ExecutionResult> => {
        await new Promise<void>((resolve) => {
          if (input.signal.aborted) { signalAborted = true; resolve(); return; }
          input.signal.addEventListener("abort", () => { signalAborted = true; resolve(); }, { once: true });
          setTimeout(resolve, 400);
        });
        return { stopCause: signalAborted ? "aborted" : "max_reached", iterations: 1, execMs: 10, finalText: "", outputChars: 0 };
      },
    };
    const handler = createWorkHandler({
      store,
      executor,
      github: {
        issue: async () => ({ title: "Issue 995", body }),
        issueState: async () => approvedState("Issue 995", body),
        pullRequest: async () => { throw new Error("unused"); },
        diff: async () => "",
        reviews: async () => [],
      },
      config: cfg,
      heartbeatMs: 30,
      heartbeatTimeoutMs: 60_000, // watchdog is much longer than client timeout (40ms)
    });

    const stalledFetch: typeof fetch = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("request aborted")));
      })) as unknown as typeof fetch;
    const client = new MeshJobsClient("http://127.0.0.1:1", () => "cap-test", stalledFetch, 40);

    const claim: MeshClaim = {
      id: "claim-hb-1", jobId: "job-hb-1", worker: "europa@anima",
      state: "active", leaseExpiresAt: Date.now() + 60_000, evidenceRef: null,
    };
    const job: MeshJob = {
      id: "job-hb-1", enqueuer: "europa@anima", type: "start-work",
      target: { repo: "rfcclub/anima", kind: "issue", number: 995 },
      slots: 1, expiresAt: Date.now() + 60_000, state: "queued", createdAt: 1,
      workRef: `w9950000001.${digest}`,
    };

    const outcome = await handler.run({ worker: "europa", claim, job, jobs: client });
    expect(signalAborted).toBe(true);
    expect(outcome).toEqual({ kind: "lease-lost" });
  });

  test("runReview refuses to postReview when heartbeat times out on cut-off 200 body or returns 409 (#793 round 6 P1-2)", async () => {
    const { MeshJobsClient } = await import("../../src/mesh-jobs/client");
    const head = "3".repeat(40);
    const claimObj: MeshClaim = {
      id: "claim-rev-1", jobId: "job-rev-1", worker: "cleo@anima",
      state: "active", leaseExpiresAt: Date.now() + 60_000, evidenceRef: null,
    };
    const jobObj: MeshJob = {
      id: "job-rev-1", enqueuer: "queue@anima", type: "review",
      target: { repo: "rfcclub/anima", kind: "pr", number: 50, headSha: head },
      slots: 1, expiresAt: Date.now() + 60_000, state: "queued", createdAt: 1,
    };

    let hbMode: "ok" | "409" | "cutoff-200" = "ok";
    let claimedOnce = false;
    const streamsToClose: Array<() => void> = [];
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/jobs/pending") return Response.json({ count: claimedOnce ? 0 : 1 });
        if (path === "/jobs/claim") {
          if (claimedOnce) return new Response(null, { status: 204 });
          claimedOnce = true;
          return Response.json(claimObj);
        }
        if (path === `/jobs/${jobObj.id}`) return Response.json(jobObj);
        if (path === `/jobs/claims/${claimObj.id}/report`) return Response.json({ ...claimObj, state: "reported" });
        if (path === `/jobs/claims/${claimObj.id}/heartbeat`) {
          if (hbMode === "ok") return Response.json(claimObj);
          if (hbMode === "409") return new Response("lease-lost", { status: 409 });
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("{\"id\":"));
                streamsToClose.push(() => { try { controller.close(); } catch { /* ignore */ } });
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(null, { status: 404 });
      },
    });

    const runCase = async (mode: "ok" | "409" | "cutoff-200") => {
      hbMode = mode;
      claimedOnce = false;
      let posts = 0;
      const client = new MeshJobsClient(`http://127.0.0.1:${srv.port}`, () => "cap-rev", fetch, 100);
      const consumer = new MeshJobConsumer({
        workers: [{ agent: "cleo", jobs: client }],
        github: {
          pullRequest: async () => ({ headSha: head, state: "open", merged: false, title: "PR 50", body: "", author: "europa[bot]" }),
          diff: async () => "diff --git a/a b/a\n",
          issue: async () => ({ title: "", body: "" }),
          reviews: async () => [],
        },
        runTurn: async () => ({ finalText: "Reviewer: cleo\nCOMMENT\nNo findings" }),
        postReview: async () => { posts += 1; },
        heartbeatMs: 60_000,
        turnTimeoutMs: 5_000,
      });
      await consumer.tick();
      return posts;
    };

    try {
      expect(await runCase("ok")).toBe(1);
      expect(await runCase("409")).toBe(0);
      expect(await runCase("cutoff-200")).toBe(0);
    } finally {
      for (const close of streamsToClose) close();
      srv.stop(true);
    }
  });

  test("overlapping periodic heartbeat loss while alive() is in flight prevents postReview and report (#793 round 7)", async () => {
    const head = "4".repeat(40);
    const claimObj: MeshClaim = {
      id: "claim-ov-1", jobId: "job-ov-1", worker: "cleo@anima",
      state: "active", leaseExpiresAt: Date.now() + 60_000, evidenceRef: null,
    };
    const jobObj: MeshJob = {
      id: "job-ov-1", enqueuer: "queue@anima", type: "review",
      target: { repo: "rfcclub/anima", kind: "pr", number: 51, headSha: head },
      slots: 1, expiresAt: Date.now() + 60_000, state: "queued", createdAt: 1,
    };

    let claimed = false;
    let hbCalls = 0;
    let posts = 0;
    const reports: MeshJobReport[] = [];
    const overlapPort: JobsPort = {
      pending: async () => (claimed ? 0 : 1),
      claim: async () => {
        if (claimed) return null;
        claimed = true;
        return claimObj;
      },
      getJob: async () => jobObj,
      heartbeat: async () => {
        hbCalls += 1;
        if (hbCalls === 1) {
          // On-demand alive() heartbeat: stays in flight while periodic heartbeat fires and loses the lease.
          await new Promise((r) => setTimeout(r, 60));
          return claimObj;
        }
        // Overlapping periodic heartbeat marks watch.lost = true while call 1 is still pending.
        throw new LeaseLostError(409, "lease-lost");
      },
      report: async (_id, report) => {
        reports.push(report);
        return { ...claimObj, state: "reported" };
      },
    };

    const consumer = new MeshJobConsumer({
      workers: [{ agent: "cleo", jobs: overlapPort }],
      github: {
        pullRequest: async () => ({ headSha: head, state: "open", merged: false, title: "PR 51", body: "", author: "europa[bot]" }),
        diff: async () => "diff --git a/a b/a\n",
        issue: async () => ({ title: "", body: "" }),
        reviews: async () => [],
      },
      runTurn: async () => ({ finalText: "Reviewer: cleo\nCOMMENT\nNo findings" }),
      postReview: async () => { posts += 1; },
      heartbeatMs: 15,
      turnTimeoutMs: 5_000,
    });

    await consumer.tick();

    expect(hbCalls).toBeGreaterThanOrEqual(2);
    expect(posts).toBe(0);
    expect(reports).toEqual([]);
  });

  test("ordinary start-work fails closed as lease-lost when heartbeat returns 500 headers with a stalled body (#793 round 8 Coda)", async () => {
    const { MeshJobsClient } = await import("../../src/mesh-jobs/client");
    const body = "ordinary issue 996";
    const digest = issueDigest(body);
    const cfg = loadWorkConfig({ workRoot: join(dir, "works-500-stall"), author: "europa" });

    const streamsToClose: Array<() => void> = [];
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("internal error: "));
              streamsToClose.push(() => { try { controller.close(); } catch { /* ignore */ } });
            },
          }),
          { status: 500 },
        );
      },
    });

    let signalAborted = false;
    let fallbackCalls = 0;
    const executor: Executor = {
      ready: async () => ({ ok: true }),
      runSession: async (input): Promise<ExecutionResult> => {
        await new Promise<void>((resolve) => {
          if (input.signal.aborted) { signalAborted = true; resolve(); return; }
          input.signal.addEventListener("abort", () => { signalAborted = true; resolve(); }, { once: true });
          setTimeout(resolve, 400);
        });
        return { stopCause: signalAborted ? "aborted" : "max_reached", iterations: 1, execMs: 10, finalText: "", outputChars: 0 };
      },
    };
    const handler = createWorkHandler({
      store,
      executor,
      github: {
        issue: async () => ({ title: "Issue 996", body }),
        issueState: async () => approvedState("Issue 996", body),
        pullRequest: async () => { throw new Error("unused"); },
        diff: async () => "",
        reviews: async () => [],
      },
      publishFallback: async () => { fallbackCalls += 1; return { published: false, reason: "test" }; },
      config: cfg,
      heartbeatMs: 25,
      heartbeatTimeoutMs: 60_000,
    });

    const client = new MeshJobsClient(`http://127.0.0.1:${srv.port}`, () => "cap-500", fetch, 40);
    const claim: MeshClaim = {
      id: "claim-500-1", jobId: "job-500-1", worker: "europa@anima",
      state: "active", leaseExpiresAt: Date.now() + 60_000, evidenceRef: null,
    };
    const job: MeshJob = {
      id: "job-500-1", enqueuer: "europa@anima", type: "start-work",
      target: { repo: "rfcclub/anima", kind: "issue", number: 996 },
      slots: 1, expiresAt: Date.now() + 60_000, state: "queued", createdAt: 1,
      workRef: `w9960000001.${digest}`,
    };

    try {
      const outcome = await handler.run({ worker: "europa", claim, job, jobs: client });
      expect(signalAborted).toBe(true);
      expect(fallbackCalls).toBe(0);
      expect(outcome).toEqual({ kind: "lease-lost" });
    } finally {
      for (const close of streamsToClose) close();
      srv.stop(true);
    }
  });
});
