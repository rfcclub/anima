/**
 * rfcclub/anima#654: a pull request with a standing change request is revised before new work starts.
 *
 * The revise job built by the reconciler and the start-work job built by the pipeline state their relation once,
 * through the shared priority constants, instead of a bare literal in each place. The jobs are claimed through the
 * same queue stand-in as pinned-revise-priority.test.ts (../helpers/priority-queue), so both suites read one ordering;
 * that stub restates colony-mesh's `ORDER BY priority DESC, created_at ASC, insertion order`, so these tests pin the
 * priority values and their order relation, not the gateway's SQL.
 */
import { describe, expect, test } from "bun:test";
import { buildStartWorkJob, issueDigest } from "../../src/mesh-jobs/pipeline";
import { REVISE_PRIORITY } from "../../src/work/reconciler";
import { START_WORK_PRIORITY } from "../../src/work/priority";
import { PriorityQueue } from "../helpers/priority-queue";

const startWork = (issue: number, now: number, priority?: number): Record<string, unknown> => buildStartWorkJob({
  repo: "rfcclub/anima",
  issue,
  digest: issueDigest(`issue ${issue}`),
  authorMeshId: "finn@anima",
  now,
  ...(priority === undefined ? {} : { priority }),
});

const revise = (): Record<string, unknown> => ({
  type: "revise",
  priority: REVISE_PRIORITY,
  eligible: ["finn@anima"],
  target: { repo: "rfcclub/anima", kind: "pr", number: 7 },
});

describe("a revise job outranks a start-work job", () => {
  test("buildStartWorkJob states its priority through the shared constant", () => {
    expect(startWork(7, 1_000).priority).toBe(START_WORK_PRIORITY);
  });

  test("the reconciler's revise priority is greater than the start-work priority", () => {
    expect(REVISE_PRIORITY).toBeGreaterThan(Number(startWork(7, 1_000).priority));
  });

  test("a revise job created later is claimed before a queued start-work job", () => {
    const queue = new PriorityQueue();
    queue.enqueue(startWork(7, 1_000), 1_000);
    const later = queue.enqueue(revise(), 2_000);
    expect(queue.claim("finn@anima")?.id).toBe(later.id);
  });

  test("two start-work jobs are still claimed in creation order", () => {
    const queue = new PriorityQueue();
    const later = queue.enqueue(startWork(9, 3_000), 3_000);
    const earlier = queue.enqueue(startWork(8, 2_000), 2_000);
    const first = queue.claim("finn@anima");
    expect(first?.id).toBe(earlier.id);
    expect(first?.id).not.toBe(later.id);
  });
});
