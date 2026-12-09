/**
 * rfcclub/anima#654: a pull request with a standing change request is revised before new work starts.
 *
 * The queue claims by priority descending, then creation time. The revise job built by the reconciler and the
 * start-work job built by the pipeline must therefore state their relation once, through the shared priority
 * constants, instead of a bare literal in each place.
 */
import { describe, expect, test } from "bun:test";
import { buildStartWorkJob, issueDigest } from "../../src/mesh-jobs/pipeline";
import { REVISE_PRIORITY } from "../../src/work/reconciler";
import { START_WORK_PRIORITY } from "../../src/work/priority";

interface QueuedJob {
  type: string;
  priority: number;
  createdAt: number;
  eligible: string[];
}

/** Colony-mesh order: priority descending, then creation time, then insertion order. */
function claim(queue: QueuedJob[]): QueuedJob | undefined {
  return [...queue].sort((a, b) => (b.priority - a.priority) || (a.createdAt - b.createdAt))[0];
}

const startWork = (issue: number, now: number, priority?: number): QueuedJob => {
  const job = buildStartWorkJob({
    repo: "rfcclub/anima",
    issue,
    digest: issueDigest(`issue ${issue}`),
    authorMeshId: "finn@anima",
    now,
    ...(priority === undefined ? {} : { priority }),
  });
  return { type: String(job.type), priority: Number(job.priority), createdAt: now, eligible: job.eligible as string[] };
};

const revise = (createdAt: number): QueuedJob => ({
  type: "revise", priority: REVISE_PRIORITY, createdAt, eligible: ["finn@anima"],
});

describe("a revise job outranks a start-work job", () => {
  test("buildStartWorkJob states its priority through the shared constant", () => {
    expect(startWork(7, 1_000).priority).toBe(START_WORK_PRIORITY);
  });

  test("the reconciler's revise priority is greater than the start-work priority", () => {
    expect(REVISE_PRIORITY).toBeGreaterThan(startWork(7, 1_000).priority);
  });

  test("a revise job created later is claimed before a queued start-work job", () => {
    const winner = claim([startWork(7, 1_000), revise(2_000)]);
    expect(winner?.type).toBe("revise");
  });

  test("two start-work jobs are still claimed in creation order", () => {
    const first = claim([startWork(9, 3_000), startWork(8, 2_000)]);
    expect(first?.type).toBe("start-work");
    expect(first?.createdAt).toBe(2_000);
  });
});
