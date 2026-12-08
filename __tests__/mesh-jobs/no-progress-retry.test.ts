/**
 * A "no progress" block takes one bounded automatic next step (rfcclub/anima#801): the lane re-queues the work for
 * another configured author, records the retry as an event, and never retries the same block again. With no other
 * author, with no session allowance left, or with a pull request recorded, nothing is retried and the block stays
 * for a person. `needsRetry` is the whole decision, so the test does not need a live gateway.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { needsRetry } from "../../src/mesh-jobs/pipeline";
import type { MeshJobsWorkConfig } from "../../src/mesh-jobs/config";
import { loadWorkConfig } from "../../src/work/config";
import { WorkStore } from "../../src/work/store";

const workConfig = {
  author: "worker", authorMeshId: "worker@mesh",
  extraAuthors: [{ agent: "vesta", meshId: "vesta@mesh" }],
} as unknown as MeshJobsWorkConfig;
const solo = { author: "worker", authorMeshId: "worker@mesh" } as MeshJobsWorkConfig;

let root: string;
let store: WorkStore;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "no-progress-retry-"));
  store = WorkStore.open(":memory:", { rootBase: root });
});
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

let nextIssue = 7;
function blocked(reason = "no progress in 3 revise rounds", caps: { maxSessions?: number } = {}) {
  const work = store.createWork({
    repo: "example/repo", issue: nextIssue++, approvedDigest: "d1d1d1d1d1d1",
    config: loadWorkConfig({ author: "worker", ...(caps.maxSessions ? { caps: { maxSessions: caps.maxSessions } } : {}) }),
  }).work;
  const reserved = store.reserveSession(work.workId, { jobId: "old", claimId: "claim-old" });
  if (!reserved.ok) throw new Error(reserved.reason);
  store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 10, stopCause: "done" });
  store.setState(work.workId, "blocked", reason);
  return store.getWork(work.workId)!;
}

describe("the no-progress retry decision", () => {
  test("a no-progress block with another author and an unused session picks that author", () => {
    expect(needsRetry(blocked(), workConfig, 0)).toBe("vesta");
  });

  test("a second block of the same kind is not retried again", () => {
    expect(needsRetry(blocked(), workConfig, 1)).toBeNull();
  });

  test("without another configured author nothing is retried", () => {
    expect(needsRetry(blocked(), solo, 0)).toBeNull();
  });

  test("the retry never moves to the author that already has the work", () => {
    const once = { author: "vesta", authorMeshId: "vesta@mesh", extraAuthors: [{ agent: "vesta", meshId: "vesta@mesh" }] } as MeshJobsWorkConfig;
    expect(needsRetry({ ...blocked(), author: "vesta" }, once, 0)).toBeNull();
  });

  test("a work whose session allowance is spent is not retried", () => {
    expect(needsRetry(blocked("no progress in 3 revise rounds", { maxSessions: 1 }), workConfig, 0)).toBeNull();
  });

  test("only a no-progress block is retried automatically", () => {
    expect(needsRetry(blocked("operator stopped the work"), workConfig, 0)).toBeNull();
    expect(needsRetry(blocked("approval changed"), workConfig, 0)).toBeNull();
  });

  test("a work with a recorded pull request keeps its author", () => {
    const work = blocked();
    store.recordPullRequest(work.workId, { number: 12, head: "a".repeat(40), url: "https://example.test/pull/12" });
    store.setState(work.workId, "blocked", "no progress in 3 revise rounds");
    expect(needsRetry(store.getWork(work.workId)!, workConfig, 0)).toBeNull();
  });

  test("the store moves the work once and records the retry", () => {
    const work = blocked();
    const moved = store.retryWithAuthor({ workId: work.workId, reason: work.blockedReason!, author: "vesta" });
    expect(moved).toMatchObject({ author: "vesta", state: "queued", blockedReason: null });
    expect(store.listEvents(work.workId).filter((event) => event.kind === "no-progress-retry")).toHaveLength(1);
    // A second attempt on the same work is refused: the work is no longer blocked.
    expect(store.retryWithAuthor({ workId: work.workId, reason: work.blockedReason!, author: "worker" })).toBeNull();
  });
});
