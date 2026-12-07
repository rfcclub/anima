import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MeshClaim, MeshJob, MeshJobReport } from "../../src/mesh-jobs/client";
import { MeshJobConsumer, type JobsPort } from "../../src/mesh-jobs/consumer";
import type { MeshJobsWorkConfig } from "../../src/mesh-jobs/config";
import { buildStartWorkJob, dispatchApprovedIssues, issueDigest, type PipelineConfig } from "../../src/mesh-jobs/pipeline";
import { createWorkHandler } from "../../src/work/consumer";
import type { Executor, ExecutionResult } from "../../src/work/executor";
import { Reconciler, type MeshEnqueuer, type WorkGitHub } from "../../src/work/reconciler";
import { loadWorkConfig } from "../../src/work/config";
import { WorkStore } from "../../src/work/store";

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
        const job = this.jobs.find((j) => this.claimable(j, workerMeshId));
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
});
