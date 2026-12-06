/**
 * rfcclub/anima#776 Task 4 — a legacy allowance block must re-arm under the new rule.
 *
 * Characterization first: the no-pull-request continuation path already exists
 * (`continueAfterLimit`, used by `recoverCheckpointedWork`), but it is capped by
 * `caps.maxContinuations`, a counter from the per-work allowance model this
 * change removes. A work blocked under the old rule whose continuations are
 * spent stays blocked forever even though its agent has budget.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CAPS, loadWorkConfig } from "../../src/work/config";
import { LIMIT_BLOCK_REASON, WorkStore } from "../../src/work/store";

const HEAD = "a".repeat(40);
let store: WorkStore;
let rootBase: string;

beforeEach(() => {
  rootBase = mkdtempSync(join(tmpdir(), "agent-budget-rearm-"));
  store = WorkStore.open(":memory:", { rootBase });
});
afterEach(() => { store.close(); rmSync(rootBase, { recursive: true, force: true }); });

/**
 * A work blocked exactly as the old rule left it: a trusted limit stop, no pull
 * request, and `sessionsUsed` at the old cap.
 */
function legacyAllowanceBlock(continuations = 0) {
  const caps = { maxSessions: 1, sessionWallMs: 1_000, workWallMs: 1_000, maxContinuations: Math.max(1, continuations) };
  const config = loadWorkConfig({ author: "finn", caps });
  const work = store.createWork({ repo: "example/repo", issue: 7, approvedDigest: "a".repeat(12), config }).work;
  mkdirSync(work.root, { recursive: true, mode: 0o700 });

  const reserved = store.reserveSession(work.workId, { jobId: "j1", claimId: "c1" });
  if (!reserved.ok) throw new Error(`reserve refused: ${reserved.reason}`);
  store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 1_000, stopCause: "max_reached" });
  store.recordStop({
    sessionId: reserved.session.sessionId, workId: work.workId, adapter: "loop", stopCause: "max_reached",
    cessation: "proven", cessationCheck: null, head: HEAD, status: "", evidence: "unavailable",
    trusted: true, interrupted: false,
  });
  const reason = `sessions exhausted (${caps.maxSessions} of ${caps.maxSessions} used)`;
  expect(LIMIT_BLOCK_REASON.test(reason)).toBe(true);
  store.setState(work.workId, "blocked", reason);
  // A recorded continuation carries the caps it was granted against; the store reads the first one back as the
  // base for later grants, so a fixture without it would fail for the wrong reason.
  const baseCaps = { maxSessions: caps.maxSessions, maxContinuations: caps.maxContinuations,
    maxStalledRounds: DEFAULT_CAPS.maxStalledRounds, maxIterationsPerSession: DEFAULT_CAPS.maxIterationsPerSession,
    sessionWallMs: caps.sessionWallMs, workWallMs: caps.workWallMs };
  for (let i = 0; i < continuations; i += 1) {
    store.appendEvent(work.workId, "limit-continuation", { n: i + 1, stopCause: "max_reached", sessionId: `old-${i}`, baseCaps });
  }

  const blocked = store.getWork(work.workId)!;
  const latest = store.latestEndedSession(work.workId)!;
  return {
    work: blocked,
    resume: () => store.continueAfterLimit({
      workId: blocked.workId, root: blocked.root, generation: blocked.generation,
      sessionId: latest.sessionId, jobType: "start-work", state: "blocked",
    }),
  };
}

describe("a legacy allowance block without a pull request", () => {
  test("it re-arms under the new rule even though its old continuation counter is spent", () => {
    // maxContinuations is 1 and one continuation is already recorded, so the old
    // counter is exhausted. The allowance model it belongs to no longer exists.
    const { resume } = legacyAllowanceBlock(1);
    const resumed = resume();
    expect(resumed).not.toBe(null);
    expect(resumed!.state).toBe("checkpointed");
    expect(resumed!.blockedReason).toBe(null);
  });

  test("re-arming is recorded so the same block is not re-armed twice", () => {
    const { work, resume } = legacyAllowanceBlock(1);
    expect(resume()).not.toBe(null);
    store.setState(work.workId, "blocked", work.blockedReason ?? "sessions exhausted (1 of 1 used)");
    const again = store.continueAfterLimit({
      workId: work.workId, root: work.root, generation: store.getWork(work.workId)!.generation,
      sessionId: store.latestEndedSession(work.workId)!.sessionId, jobType: "start-work", state: "blocked",
    });
    expect(again).toBe(null);
  });

  test("an unproven stop still re-arms nothing", () => {
    const config = loadWorkConfig({ author: "penny", caps: { maxSessions: 1, sessionWallMs: 1_000, workWallMs: 1_000 } });
    const work = store.createWork({ repo: "example/other", issue: 9, approvedDigest: "b".repeat(12), config }).work;
    mkdirSync(work.root, { recursive: true, mode: 0o700 });
    const reserved = store.reserveSession(work.workId, { jobId: "j", claimId: "c" });
    if (!reserved.ok) throw new Error(reserved.reason);
    store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 1_000, stopCause: "max_reached" });
    store.recordStop({
      sessionId: reserved.session.sessionId, workId: work.workId, adapter: "loop", stopCause: "max_reached",
      cessation: "proven", cessationCheck: null, head: HEAD, status: "", evidence: "unavailable",
      trusted: false, interrupted: false,
    });
    store.setState(work.workId, "blocked", "sessions exhausted (1 of 1 used)");

    expect(store.continueAfterLimit({
      workId: work.workId, root: work.root, generation: store.getWork(work.workId)!.generation,
      sessionId: store.latestEndedSession(work.workId)!.sessionId, jobType: "start-work", state: "blocked",
    })).toBe(null);
  });
});
