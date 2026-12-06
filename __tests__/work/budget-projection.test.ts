/**
 * rfcclub/anima#776 Task 5 — records stay readable and budget state is visible.
 *
 * RED-first: `sessionWallMs > workWallMs` still throws today (checkCaps), and the
 * projection has no per-agent budget surface.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWorkConfig, parseStoredCaps } from "../../src/work/config";
import { readAgentBudgets } from "../../src/work/projection";
import { WorkStore } from "../../src/work/store";

let store: WorkStore;
let rootBase: string;
let dbPath: string;

beforeEach(() => {
  rootBase = mkdtempSync(join(tmpdir(), "agent-budget-proj-"));
  dbPath = join(rootBase, "work.db");
  store = WorkStore.open(dbPath, { rootBase });
});
afterEach(() => { store.close(); rmSync(rootBase, { recursive: true, force: true }); });

describe("stored records stay readable", () => {
  test("a caps_json written before this change parses without error", () => {
    const legacy = JSON.stringify({
      maxSessions: 3, maxContinuations: 2, maxStalledRounds: 3,
      maxIterationsPerSession: 5, sessionWallMs: 600_000, workWallMs: 1_800_000,
    });
    expect(parseStoredCaps(legacy).maxSessions).toBe(3);
  });

  test("sessionWallMs greater than workWallMs no longer throws", () => {
    // workWallMs stopped bounding a work; the ordering constraint between the two has no meaning left.
    expect(() => loadWorkConfig({ caps: { sessionWallMs: 600_000, workWallMs: 100_000 } })).not.toThrow();
    expect(loadWorkConfig({ caps: { sessionWallMs: 600_000, workWallMs: 100_000 } }).caps.sessionWallMs).toBe(600_000);
  });
});

describe("the projection reports agent budget state", () => {
  test("remaining budget, open requests and waiting works are reported per agent", () => {
    const config = loadWorkConfig({ author: "finn" });
    const one = store.createWork({ repo: "example/repo", issue: 7, approvedDigest: "a".repeat(12), config }).work;
    store.setAgentBudget("finn", 0);
    store.fileBudgetRequest({ agent: "finn", workId: one.workId, done: "d", remaining: "r", askedMs: 3_600_000 });
    const two = store.createWork({
      repo: "example/repo", issue: 8, approvedDigest: "b".repeat(12), config: loadWorkConfig({ author: "penny" }),
    }).work;
    store.setAgentBudget("penny", 1_200_000);

    const projected = readAgentBudgets(dbPath);

    const finn = projected.find((entry) => entry.agent === "finn")!;
    expect(finn.remainingMs).toBe(0);
    expect(finn.openRequest?.workId).toBe(one.workId);
    expect(finn.waitingWorks).toEqual([one.workId]);

    const penny = projected.find((entry) => entry.agent === "penny")!;
    expect(penny.remainingMs).toBe(1_200_000);
    expect(penny.openRequest).toBe(null);
    expect(penny.waitingWorks).toEqual([]);
    expect(two.workId).toBeTruthy();
  });
});

describe("an effort estimate is never a limit (rfcclub/anima#776)", () => {
  test("an estimate cannot be smuggled in as a cap, so it can never gate a session", () => {
    // The intent allows an estimate for a person deciding a budget request, but forbids it acting as a limit,
    // a block reason or a ground for refusal. Caps reject unknown keys, which is what keeps it out of the gate.
    expect(() => loadWorkConfig({ caps: { estimateMs: 3_600_000 } as unknown as Record<string, number> }))
      .toThrow(/unknown work cap/);
  });

  test("a spent budget refuses on budget alone, never on an estimate", () => {
    const config = loadWorkConfig({ author: "finn" });
    const work = store.createWork({ repo: "example/repo", issue: 9, approvedDigest: "c".repeat(12), config }).work;
    store.setAgentBudget("finn", 0);
    const refused = store.reserveSession(work.workId, { jobId: "j", claimId: "c" });
    expect(refused).toEqual({ ok: false, reason: "budget" });
  });
});
