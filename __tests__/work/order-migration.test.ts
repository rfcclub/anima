import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWorkConfig } from "../../src/work/config";
import { parseWorkOrdersArgs, runWorkOrdersMigrateCommand } from "../../src/work/order-cli";
import { ARCHIVED_TO_ORDER_EVENT, migrateBlockedWorksToOrders, type OrderMigrationGitHub } from "../../src/work/order-migration";
import { WorkOrderQueue } from "../../src/work/order-queue";
import type { PrFeedbackSummary } from "../../src/work/order-scanner";
import { WorkStore } from "../../src/work/store";

const HEAD1 = "a".repeat(40);
const DIGEST = "c".repeat(64);

class FakeMigrationGitHub implements OrderMigrationGitHub {
  prFeedback = new Map<string, PrFeedbackSummary>();
  issueStatus = new Map<string, { open: boolean; approved: boolean }>();
  failIssueKey: string | null = null;

  async readPrFeedback(repo: string, number: number): Promise<PrFeedbackSummary> {
    const val = this.prFeedback.get(`${repo}#${number}`);
    if (!val) throw new Error(`missing PR ${repo}#${number}`);
    return val;
  }

  async isIssueOpenAndApproved(repo: string, number: number): Promise<{ open: boolean; approved: boolean }> {
    if (this.failIssueKey === `${repo}#${number}`) throw new Error("GitHub read failed");
    return this.issueStatus.get(`${repo}#${number}`) ?? { open: false, approved: false };
  }
}

let dir: string;
let store: WorkStore;
let queue: WorkOrderQueue;
let gh: FakeMigrationGitHub;

function createBlockedWork(issue: number, author: string, opts: { prNumber?: number; handoffText?: string } = {}) {
  const cfg = loadWorkConfig({ author, provider: "test", model: "m" });
  const work = store.createWork({ repo: "org/anima", issue, approvedDigest: DIGEST, config: cfg }).work;
  const reserved = store.reserveSession(work.workId, { jobId: `job-${issue}`, claimId: `claim-${issue}` }, "in-process");
  if (!reserved.ok) throw new Error(`reserve failed: ${reserved.reason}`);
  store.closeSession(reserved.session.sessionId, { stopCause: "deadline", iterations: 5, execMs: 1000 });
  if (opts.prNumber) {
    store.recordPullRequest(work.workId, {
      number: opts.prNumber,
      head: HEAD1,
      url: `https://github.com/org/anima/pull/${opts.prNumber}`,
    });
  }
  if (opts.handoffText) {
    mkdirSync(join(work.root, "tmp"), { recursive: true });
    writeFileSync(join(work.root, "tmp", `AGENT_HANDOFF_${reserved.session.sessionId}.md`), opts.handoffText, "utf-8");
  }
  store.setState(work.workId, "blocked", "limit reached");
  return store.getWork(work.workId)!;
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "anima-order-mig-")));
  const dbPath = join(dir, "work.db");
  store = WorkStore.open(dbPath, { rootBase: join(dir, "roots") });
  queue = WorkOrderQueue.open(dbPath);
  gh = new FakeMigrationGitHub();
});

afterEach(() => {
  queue.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("migrateBlockedWorksToOrders (#917)", () => {
  test("migrates open-PR feedback, open-approved-issue with handoff, archives others, and stays idempotent", async () => {
    const wPrFeedback = createBlockedWork(10, "finn", { prNumber: 110 });
    const wPrClean = createBlockedWork(11, "finn", { prNumber: 111 });
    const wOpenIssue = createBlockedWork(12, "cleo", { handoffText: "Finished parser; add tests next." });
    const wClosedIssue = createBlockedWork(13, "cleo");

    gh.prFeedback.set("org/anima#110", {
      headSha: HEAD1, state: "open", merged: false, authorLogin: "finn-bot",
      changeRequests: 1, unresolvedComments: 0, reviewRound: 1,
    });
    gh.prFeedback.set("org/anima#111", {
      headSha: HEAD1, state: "open", merged: false, authorLogin: "finn-bot",
      changeRequests: 0, unresolvedComments: 0, reviewRound: 0,
    });
    gh.issueStatus.set("org/anima#12", { open: true, approved: true });
    gh.issueStatus.set("org/anima#13", { open: false, approved: true });

    // Dry run creates nothing and writes no archive events.
    const preview = await migrateBlockedWorksToOrders({ store, queue, github: gh });
    expect(preview.dryRun).toBe(true);
    expect(preview.inspected).toBe(4);
    expect(preview.createdOrders).toHaveLength(0);
    expect(queue.list()).toHaveLength(0);

    // Apply via CLI command creates 2 orders and archives all 4 works cleanly.
    const appliedJson = await runWorkOrdersMigrateCommand(
      { store, queue, github: gh },
      parseWorkOrdersArgs(["orders", "migrate", "--apply", "--json"]) as { sub: "migrate"; apply: boolean; json: boolean },
    );
    const applied = JSON.parse(appliedJson) as Awaited<ReturnType<typeof migrateBlockedWorksToOrders>>;
    expect(applied.dryRun).toBe(false);
    expect(applied.archived).toBe(4);
    expect(applied.errors).toEqual([]);
    expect(applied.createdOrders).toHaveLength(2);

    const resolveOrd = applied.createdOrders.find((o) => o.kind === "resolve-review")!;
    expect(resolveOrd.prNumber).toBe(110);
    expect(resolveOrd.assignee).toBe("finn");

    const implOrd = applied.createdOrders.find((o) => o.kind === "implement")!;
    expect(implOrd.issue).toBe(12);
    expect(implOrd.assignee).toBe("cleo");
    expect(implOrd.handoffNote).toBe("Finished parser; add tests next.");

    // Blocked work with clean open PR or closed issue gets archived without creating orders.
    expect(store.listEvents(wPrClean.workId).some((e) => e.kind === ARCHIVED_TO_ORDER_EVENT)).toBe(true);
    expect(store.listEvents(wClosedIssue.workId).some((e) => e.kind === ARCHIVED_TO_ORDER_EVENT)).toBe(true);
    expect(store.getWork(wPrFeedback.workId)?.state).toBe("blocked");

    // Re-running migration skips already-archived works cleanly.
    const second = await migrateBlockedWorksToOrders({ store, queue, github: gh, apply: true });
    expect(second.createdOrders).toHaveLength(0);
    expect(second.archived).toBe(0);
    expect(second.skipped).toBe(4);
  });

  test("read failure leaves only the failed work unarchived so retries recover cleanly", async () => {
    const wFail = createBlockedWork(20, "finn");
    const wOk = createBlockedWork(21, "cleo");
    gh.failIssueKey = "org/anima#20";
    gh.issueStatus.set("org/anima#21", { open: true, approved: true });

    const first = await migrateBlockedWorksToOrders({ store, queue, github: gh, apply: true });
    expect(first.errors).toHaveLength(1);
    expect(first.archived).toBe(1);
    expect(store.listEvents(wFail.workId).some((e) => e.kind === ARCHIVED_TO_ORDER_EVENT)).toBe(false);
    expect(store.listEvents(wOk.workId).some((e) => e.kind === ARCHIVED_TO_ORDER_EVENT)).toBe(true);
  });
});
