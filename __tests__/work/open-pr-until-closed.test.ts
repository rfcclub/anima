/**
 * A work with an open pull request stays alive until that pull request is merged or closed (issue #712): the
 * session count and the running wall no longer end it; consecutive revise rounds without a new head do.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWorkConfig } from "../../src/work/config";
import { WorkStore } from "../../src/work/store";

const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const SESSION_WALL = 600_000;

let store: WorkStore;

beforeEach(() => {
  store = WorkStore.open(":memory:", { rootBase: mkdtempSync(join(tmpdir(), "open-pr-712-")) });
});
afterEach(() => store.close());

function newWork(workId: string, caps: Parameters<typeof loadWorkConfig>[0]["caps"] = {}): string {
  store.createWork({
    repo: "rfcclub/anima", issue: 7, approvedDigest: "d".repeat(12), workId,
    config: loadWorkConfig({ caps: { maxSessions: 2, workWallMs: 1_800_000, sessionWallMs: SESSION_WALL, ...caps } }),
  });
  return workId;
}

function spend(workId: string, n: number, kind: "start-work" | "revise" | undefined = undefined): void {
  const reserved = store.reserveSession(workId, { jobId: `job-${n}`, claimId: `claim-${n}` }, undefined, 0, kind);
  if (!reserved.ok) throw new Error(`reserve ${n} refused: ${reserved.reason}`);
  store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 1_000, stopCause: "done" });
}

function publish(workId: string, head = HEAD): void {
  store.recordPullRequest(workId, { number: 12, head, url: "https://github.com/rfcclub/anima/pull/12" });
  store.setState(workId, "revising");
}

describe("a work with an open pull request is not ended by the session count", () => {
  test("1. a revise session is reserved after maxSessions is used and the work is not blocked", () => {
    const workId = newWork("w712a000001", { maxSessions: 2 });
    spend(workId, 1, "start-work");
    publish(workId);
    spend(workId, 2, "revise");
    store.setState(workId, "revising");
    const next = store.reserveSession(workId, { jobId: "job-3", claimId: "claim-3" }, undefined, 0, "revise");
    expect(next.ok).toBe(true);
    if (next.ok) expect(next.deadlineMs).toBe(SESSION_WALL);
    expect(store.getWork(workId)!.state).not.toBe("blocked");
  });

  test("2. a start-work with no recorded pull request is still refused at maxSessions", () => {
    const workId = newWork("w712a000002", { maxSessions: 1 });
    spend(workId, 1, "start-work");
    const next = store.reserveSession(workId, { jobId: "job-2", claimId: "claim-2" }, undefined, 0, "start-work");
    expect(next).toMatchObject({ ok: false, reason: "sessions" });
    expect(store.getWork(workId)!.blockedReason).toContain("sessions exhausted");
  });
});

describe("progress bounds a work with an open pull request", () => {
  test("3. three consecutive revise rounds without a new head block the work with a no-progress reason", () => {
    const workId = newWork("w712a000003", { maxSessions: 2, maxStalledRounds: 3 });
    spend(workId, 1, "start-work");
    publish(workId);
    for (let i = 2; i <= 4; i++) {
      spend(workId, i, "revise");
      store.setState(workId, "revising");
    }
    store.setState(workId, "revising");
    const fourth = store.reserveSession(workId, { jobId: "job-5", claimId: "claim-5" }, undefined, 0, "revise");
    expect(fourth).toMatchObject({ ok: false, reason: "stalled" });
    expect(store.getWork(workId)).toMatchObject({
      state: "blocked", blockedReason: "no progress in 3 revise rounds",
    });
  });

  test("4. a new pull request head resets the count of rounds without progress", () => {
    const workId = newWork("w712a000004", { maxSessions: 2, maxStalledRounds: 2 });
    spend(workId, 1, "start-work");
    publish(workId);
    spend(workId, 2, "revise");
    store.setState(workId, "revising");
    spend(workId, 3, "revise");
    store.setState(workId, "revising");
    publish(workId, NEXT);
    spend(workId, 4, "revise");
    store.setState(workId, "revising");
    const next = store.reserveSession(workId, { jobId: "job-5", claimId: "claim-5" }, undefined, 0, "revise");
    expect(next.ok).toBe(true);
    expect(store.getWork(workId)!.state).not.toBe("blocked");
  });

  test("5. a work with an open pull request is no longer refused for the running wall", () => {
    const workId = newWork("w712a000005", { maxSessions: 2, workWallMs: SESSION_WALL });
    const first = store.reserveSession(workId, { jobId: "job-1", claimId: "claim-1" }, undefined, 0, "start-work");
    if (!first.ok) throw new Error("reserve refused");
    store.closeSession(first.session.sessionId, { iterations: 1, execMs: SESSION_WALL, stopCause: "deadline" });
    publish(workId);
    const next = store.reserveSession(workId, { jobId: "job-2", claimId: "claim-2" }, undefined, 0, "revise");
    expect(next.ok).toBe(true);
  });
});
