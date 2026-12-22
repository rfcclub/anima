/**
 * Stand-in for the colony-mesh job queue, shared by the priority tests so they claim through one ordering.
 *
 * Colony-mesh's JobStore claims a worker's eligible job by `ORDER BY priority DESC, created_at ASC, insertion order`
 * (rfcclub/colony-mesh, src/a2a/job-store.ts). The real gateway is a git dependency that is not part of this test
 * run, so the ordering is restated here once: a test that claims through this stub checks the priority values it was
 * handed, not the gateway's SQL.
 */
export interface QueuedJob {
  id: string;
  type: string;
  priority: number;
  createdAt: number;
  eligible: string[];
  target: { repo: string; kind: string; number: number; headSha?: string };
}

/** Priority-ordered queue matching colony-mesh JobStore: ORDER BY priority DESC, created_at ASC, insertion order. */
export class PriorityQueue {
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
