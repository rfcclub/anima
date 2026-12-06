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

/** Reserve and close one session and count its revise round once the publication outcome is known (#712). */
function spend(workId: string, n: number, kind: "start-work" | "revise" | undefined = undefined): string {
  const reserved = store.reserveSession(workId, { jobId: `job-${n}`, claimId: `claim-${n}` }, undefined, 0, kind);
  if (!reserved.ok) throw new Error(`reserve ${n} refused: ${reserved.reason}`);
  store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 1_000, stopCause: "done" });
  store.recordRoundProgress(reserved.session.sessionId);
  return reserved.session.sessionId;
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

  test("2. a start-work with no recorded pull request keeps reserving while the agent has budget", () => {
    const workId = newWork("w712a000002", { maxSessions: 1 });
    spend(workId, 1, "start-work");
    // rfcclub/anima#776: the per-work session count is gone; a work is bounded by its agent's budget.
    const next = store.reserveSession(workId, { jobId: "job-2", claimId: "claim-2" }, undefined, 0, "start-work");
    expect(next.ok).toBe(true);
    expect(store.getWork(workId)!.state).not.toBe("blocked");
    expect(store.getWork(workId)!.blockedReason).toBe(null);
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

  test("6. a new head published by the last allowed round is progress, not a stalled round", () => {
    const workId = newWork("w712a000006", { maxSessions: 2, maxStalledRounds: 2 });
    spend(workId, 1, "start-work");
    publish(workId);
    spend(workId, 2, "revise");
    store.setState(workId, "revising");
    const reserved = store.reserveSession(workId, { jobId: "job-3", claimId: "claim-3" }, undefined, 0, "revise");
    if (!reserved.ok) throw new Error("reserve refused");
    store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 1_000, stopCause: "deadline" });
    const before = store.listEvents(workId).filter((event) => event.kind === "revise-round-stalled").length;
    // The round ends, then the host publish moves the head; only then is the round counted.
    publish(workId, NEXT);
    store.recordRoundProgress(reserved.session.sessionId);
    expect(store.listEvents(workId).filter((event) => event.kind === "revise-round-stalled")).toHaveLength(before);
    expect(store.getWork(workId)!.state).not.toBe("blocked");
    const next = store.reserveSession(workId, { jobId: "job-4", claimId: "claim-4" }, undefined, 0, "revise");
    expect(next.ok).toBe(true);
  });

  test("7. a duplicate observation of the same round counts once", () => {
    const workId = newWork("w712a000007", { maxSessions: 2, maxStalledRounds: 1 });
    spend(workId, 1, "start-work");
    publish(workId);
    const reserved = store.reserveSession(workId, { jobId: "job-2", claimId: "claim-2" }, undefined, 0, "revise");
    if (!reserved.ok) throw new Error("reserve refused");
    const sessionId = reserved.session.sessionId;
    store.closeSession(sessionId, { iterations: 1, execMs: 1_000, stopCause: "done" });
    store.recordRoundProgress(sessionId);
    store.recordRoundProgress(sessionId);
    const events = store.listEvents(workId);
    expect(events.filter((event) => event.kind === "revise-round-counted")).toHaveLength(1);
    expect(events.filter((event) => event.kind === "revise-round-stalled")).toHaveLength(1);
    expect(store.getWork(workId)).toMatchObject({ state: "blocked", blockedReason: "no progress in 1 revise rounds" });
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
