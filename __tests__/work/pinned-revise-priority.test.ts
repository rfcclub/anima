import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWorkConfig } from "../../src/work/config";
import { HIGH_PRIORITY, HIGH_PRIORITY_LABEL } from "../../src/work/priority";
import { REVISE_PRIORITY, Reconciler, type MeshEnqueuer, type WorkGitHub } from "../../src/work/reconciler";
import { WorkStore } from "../../src/work/store";
import { buildStartWorkJob, issueDigest } from "../../src/mesh-jobs/pipeline";

interface QueuedJob {
  id: string;
  type: string;
  priority: number;
  createdAt: number;
  eligible: string[];
  target: { repo: string; kind: string; number: number; headSha?: string };
}

/** Priority-ordered queue matching colony-mesh JobStore: ORDER BY priority DESC, created_at ASC, insertion order. */
class PriorityQueue {
  readonly jobs: QueuedJob[] = [];
  private readonly claimed = new Set<string>();

  enqueue(input: Record<string, unknown>, createdAt: number): QueuedJob {
    const job: QueuedJob = {
      id: `job-${this.jobs.length + 1}`,
      type: String(input.type),
      priority: typeof input.priority === "number" ? input.priority : 0,
      createdAt,
      eligible: Array.isArray(input.eligible) ? (input.eligible as string[]) : [],
      target: input.target as QueuedJob["target"],
    };
    this.jobs.push(job);
    return job;
  }

  claim(workerMeshId: string): QueuedJob | null {
    const w = workerMeshId.toLowerCase();
    const candidates = this.jobs
      .map((job, idx) => ({ job, idx }))
      .filter(({ job }) => !this.claimed.has(job.id) && job.eligible.some((id) => id.toLowerCase() === w))
      .sort((a, b) => (b.job.priority - a.job.priority) || (a.job.createdAt - b.job.createdAt) || (a.idx - b.idx));
    const winner = candidates[0]?.job ?? null;
    if (winner) this.claimed.add(winner.id);
    return winner;
  }
}

describe("pinned revise priority above HIGH_PRIORITY backlog", () => {
  let dir: string;
  let store: WorkStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "anima-revise-prio-"));
    store = WorkStore.open(join(dir, "work.db"), { rootBase: join(dir, "works") });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("REVISE_PRIORITY is strictly greater than HIGH_PRIORITY", () => {
    expect(REVISE_PRIORITY).toBeGreaterThan(HIGH_PRIORITY);
  });

  test("pinned revise is claimed first ahead of 210 HIGH_PRIORITY start-work jobs, and a high-priority PR revise outranks an unlabelled revise", async () => {
    const queue = new PriorityQueue();
    // Seed 210 earlier HIGH_PRIORITY start-work jobs eligible to both europa and maria.
    for (let i = 1; i <= 210; i += 1) {
      queue.enqueue(
        buildStartWorkJob({
          repo: "rfcclub/anima",
          issue: 1000 + i,
          digest: issueDigest(`high priority issue ${i}`),
          authorMeshId: "europa@anima",
          extraAuthorMeshIds: ["maria@anima"],
          priority: HIGH_PRIORITY,
          now: i,
        }),
        i,
      );
    }

    const head1 = "a".repeat(40);
    const head2 = "b".repeat(40);
    const cfg = loadWorkConfig({ workRoot: join(dir, "works"), author: "europa" });

    const { work: plainWork } = store.createWork({ repo: "rfcclub/anima", issue: 501, approvedDigest: "111111111111", config: cfg });
    store.setState(plainWork.workId, "running");
    store.recordPullRequest(plainWork.workId, { number: 501, head: head1, url: "https://github.com/rfcclub/anima/pull/501" });
    store.setState(plainWork.workId, "in-review");

    const { work: urgentWork } = store.createWork({ repo: "rfcclub/anima", issue: 502, approvedDigest: "222222222222", config: cfg });
    store.setState(urgentWork.workId, "running");
    store.recordPullRequest(urgentWork.workId, { number: 502, head: head2, url: "https://github.com/rfcclub/anima/pull/502" });
    store.setState(urgentWork.workId, "in-review");

    let clock = 500;
    const github: WorkGitHub = {
      pullRequest: async (_repo, n) => ({
        repo: "rfcclub/anima",
        number: n,
        state: "open",
        merged: false,
        headSha: n === 501 ? head1 : head2,
        headRef: n === 501 ? plainWork.branch : urgentWork.branch,
        baseRef: "master",
        body: `Fixes #${n}`,
        authorLogin: "europa[bot]",
        url: `https://github.com/rfcclub/anima/pull/${n}`,
        labels: n === 502 ? [HIGH_PRIORITY_LABEL] : [],
      }),
      reviews: async (_repo, n) => [{
        authorLogin: "cleo[bot]",
        state: "CHANGES_REQUESTED",
        commitId: n === 501 ? head1 : head2,
        submittedAt: "2026-12-01T00:00:00Z",
      }],
      mergePullRequest: async () => { throw new Error("unexpected merge"); },
      checks: async () => [],
      findPullRequest: async () => null,
    };
    const mesh: MeshEnqueuer = {
      enqueue: async (input) => {
        clock += 1;
        const job = queue.enqueue(input, clock);
        return { id: job.id };
      },
      confirm: async () => {},
    };
    const reconciler = new Reconciler({
      store,
      github,
      mesh,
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

    await reconciler.tick();

    // Claim 1: high-priority pinned revise (#502) beats both plain pinned revise (#501) and all 210 HIGH_PRIORITY start-works.
    const first = queue.claim("europa@anima");
    expect(first?.type).toBe("revise");
    expect(first?.target.number).toBe(502);
    expect(first?.priority).toBeGreaterThan(HIGH_PRIORITY);

    // The job the reconciler built itself outranks the job buildStartWorkJob builds (rfcclub/anima#654).
    const built = queue.jobs.find((job) => job.type === "revise" && job.target.number === 501);
    const startWorkPriority = Number(buildStartWorkJob({
      repo: "rfcclub/anima", issue: 1, digest: issueDigest("x"), authorMeshId: "europa@anima", now: 0,
    }).priority);
    expect(built!.priority).toBeGreaterThan(startWorkPriority);

    // Claim 2: plain pinned revise (#501) STILL beats all 210 HIGH_PRIORITY start-work jobs.
    const second = queue.claim("europa@anima");
    expect(second?.type).toBe("revise");
    expect(second?.target.number).toBe(501);
    expect(second?.priority).toBeGreaterThan(HIGH_PRIORITY);
    expect(first!.priority).toBeGreaterThan(second!.priority);

    // Claim 3: once both pinned revises are claimed, europa receives the first HIGH_PRIORITY start-work.
    const third = queue.claim("europa@anima");
    expect(third?.type).toBe("start-work");
    expect(third?.priority).toBe(HIGH_PRIORITY);
  });
});
