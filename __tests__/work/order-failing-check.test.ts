import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildKiroOrderPrompt } from "../../src/work/adapter-kiro";
import { ghOrderScannerGitHub } from "../../src/work/gh-adapter";
import { buildPullOrderPrompt, createOrderDoneVerifier } from "../../src/work/order-production";
import { WorkOrderQueue } from "../../src/work/order-queue";
import {
  scanWorkOrders,
  type ApprovedIssueCandidate,
  type OpenPrCandidate,
  type OrderScannerGitHub,
  type PrFeedbackSummary,
} from "../../src/work/order-scanner";

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const THIRD = "c".repeat(40);

class FakeGitHub implements OrderScannerGitHub {
  prs: OpenPrCandidate[] = [];
  feedback = new Map<number, PrFeedbackSummary>();
  async listApprovedIssues(): Promise<ApprovedIssueCandidate[]> { return []; }
  async listOpenPrs(): Promise<OpenPrCandidate[]> { return this.prs; }
  async readPrFeedback(_repo: string, number: number): Promise<PrFeedbackSummary> {
    const found = this.feedback.get(number);
    if (!found) throw new Error(`missing feedback for #${number}`);
    return found;
  }
}

let dir: string;
let queue: WorkOrderQueue;
let gh: FakeGitHub;

const pr = (number: number, headSha: string): OpenPrCandidate => ({
  repo: "org/anima",
  number,
  headSha,
  authorLogin: "finn-bot",
  state: "open",
  merged: false,
});

const fb = (headSha: string, over: Partial<PrFeedbackSummary> = {}): PrFeedbackSummary => ({
  headSha,
  state: "open",
  merged: false,
  authorLogin: "finn-bot",
  changeRequests: 0,
  unresolvedComments: 0,
  reviewRound: 0,
  ...over,
});

const scan = () => scanWorkOrders({
  queue,
  github: gh,
  repos: ["org/anima"],
  knownAgents: new Set(["finn"]),
  actorToAgent: { "finn-bot": "finn" },
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-order-checks-"));
  queue = WorkOrderQueue.open(join(dir, "work.db"));
  gh = new FakeGitHub();
});

afterEach(() => {
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("work orders for failing pull request checks (#994)", () => {
  test("creates one resolve-review order per head when checks fail without review feedback", async () => {
    gh.prs = [pr(7, OLD), pr(8, OLD)];
    gh.feedback.set(7, fb(OLD, { failingChecks: ["test", "install"], reviewRound: 1 }));
    gh.feedback.set(8, fb(OLD));

    const first = await scan();
    // PR 7 has failing checks and PR 8 is clean; the check loop gives both a check order (#1135).
    expect(first.created.map((o) => ({ pr: o.prNumber, head: o.prHead, round: o.reviewRound }))).toEqual([
      { pr: 7, head: OLD, round: 1 },
      { pr: 8, head: OLD, round: 1 },
    ]);

    const repeat = await scan();
    expect(repeat.created).toEqual([]);
    expect(repeat.skippedDuplicates).toBe(2);
  });

  test("the check loop re-enqueues after a dropped order on the same head (#1135)", async () => {
    gh.prs = [pr(11, OLD)];
    gh.feedback.set(11, fb(OLD, { failingChecks: ["test"], reviewRound: 1 }));
    await scan();

    const claimed = queue.pullAndClaim("finn")!;
    expect(queue.handoff(claimed.orderId, "finn", "stuck", { maxDepth: 1 }).ok).toBe(true);
    const child = queue.pullAndClaim("finn")!;
    expect(queue.handoff(child.orderId, "finn", "still stuck", { maxDepth: 1 })).toMatchObject({
      ok: false,
      reason: "depth-cap-reached",
    });

    // No active check order is left for the pull request: the scan puts the next check at the queue tail.
    const againSameHead = await scan();
    expect(againSameHead.created.map((o) => ({ pr: o.prNumber, head: o.prHead }))).toEqual([{ pr: 11, head: OLD }]);
    expect(againSameHead.blocked).toEqual([]);
  });

  test("gets a new check order on every new head that still fails, with no round cap", async () => {
    const head = (n: number) => String.fromCharCode(97 + (n % 26)).repeat(40);
    gh.prs = [pr(12, head(0))];
    gh.feedback.set(12, fb(head(0), { failingChecks: ["install"], reviewRound: 1 }));
    for (let round = 1; round <= 8; round++) {
      const scanned = await scan();
      expect(scanned.created.map((o) => ({ pr: o.prNumber, head: o.prHead }))).toEqual([{ pr: 12, head: head(round - 1) }]);
      expect(scanned.blocked).toEqual([]);
      const claimed = queue.pullAndClaim("finn")!;
      expect(queue.complete(claimed.orderId, "finn", { prNumber: 12, prHead: head(round) }).ok).toBe(true);
      // The new head still fails a check: it earns the next check order.
      gh.prs = [pr(12, head(round))];
      gh.feedback.set(12, fb(head(round), { failingChecks: ["test"], reviewRound: 1 }));
    }
    const last = await scan();
    expect(last.blocked).toEqual([]);
    expect(last.created).toHaveLength(1);
  });

  test("gh adapter reports terminal check failures and ignores passing or in-progress checks", async () => {
    const readWithRollup = (statusCheckRollup: unknown[]) => ghOrderScannerGitHub(async (args) => {
      if (args[1] === "repos/org/anima/pulls/9") {
        return JSON.stringify({
          number: 9,
          state: "open",
          html_url: "https://example.invalid/9",
          mergeable: true,
          head: { sha: OLD, ref: "finn/9" },
          base: { ref: "master", repo: { full_name: "org/anima" } },
          body: "",
          user: { login: "finn-bot" },
        });
      }
      if (args[1]?.startsWith("repos/org/anima/pulls/9/reviews")) return JSON.stringify([]);
      if (args[0] === "api" && args[1] === "graphql") {
        return JSON.stringify({
          data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } },
        });
      }
      if (args[0] === "pr" && args[1] === "view") {
        return JSON.stringify({ statusCheckRollup });
      }
      throw new Error(`unexpected gh args: ${args.join(" ")}`);
    }).readPrFeedback("org/anima", 9);

    const failed = await readWithRollup([
      { name: "install", conclusion: "SUCCESS", status: "COMPLETED" },
      { name: "test", conclusion: "FAILURE", status: "COMPLETED" },
      { name: "lint", conclusion: "TIMED_OUT", status: "COMPLETED" },
      { name: "test", conclusion: "FAILURE", status: "COMPLETED" },
      { name: "slow", conclusion: "", status: "IN_PROGRESS" },
    ]);
    expect(failed.failingChecks).toEqual(["test", "lint"]);
    expect(failed.reviewRound).toBe(1);

    const pendingOrGreen = await readWithRollup([
      { name: "install", conclusion: "SUCCESS", status: "COMPLETED" },
      { name: "optional", conclusion: "SKIPPED", status: "COMPLETED" },
      { name: "test", conclusion: null, status: "IN_PROGRESS" },
      { context: "ci/legacy", state: "PENDING" },
    ]);
    expect(pendingOrGreen.failingChecks).toBeUndefined();
    expect(pendingOrGreen.reviewRound).toBe(0);
  });

  test("createOrderDoneVerifier rejects when checks are still failing on the new head", async () => {
    const verify = createOrderDoneVerifier({
      listOpenPrs: async () => [],
      readPrFeedback: async () => fb(NEW, { failingChecks: ["test"], reviewRound: 1 }),
    });
    const res = await verify({
      order: { kind: "resolve-review", repo: "org/anima", prNumber: 9, prHead: OLD, assignee: "finn" } as never,
      workspace: { branch: "finn/9" } as never,
      outcome: { status: "done" },
    });
    expect(res).toEqual({ ok: false, reason: expect.stringContaining("failing check(s): test") });
  });

  test("prompts include failing check names and rerun/file guidance", () => {
    const order = queue.enqueue({
      kind: "resolve-review",
      repo: "org/anima",
      prNumber: 9,
      prHead: OLD,
      assignee: "finn",
    }).order;
    const pullPrompt = buildPullOrderPrompt(
      order,
      { branch: "finn/9", head: OLD, failingChecks: ["install", "test\ninjected"] },
      { tree: "/tree", branch: "finn/9" } as never,
    );
    expect(pullPrompt).toContain("Failing check(s) on the current head: install, test injected.");
    expect(pullPrompt).toContain("push a new commit");
    expect(pullPrompt).toContain("blocked so a maintainer can rerun the check or file an issue");

    const kiroPrompt = buildKiroOrderPrompt({
      repo: "org/anima",
      branch: "finn/9",
      kind: "resolve-review",
      prNumber: 9,
      prHead: OLD,
      failingChecks: ["test"],
    });
    expect(kiroPrompt).toContain("Failing check(s) on the current head: test.");
    expect(kiroPrompt).toContain("push a new commit");
    expect(kiroPrompt).toContain("blocked so a maintainer can rerun the check or file an issue");
  });

  test("gh adapter keeps review feedback if statusCheckRollup read fails", async () => {
    const adapter = ghOrderScannerGitHub(async (args) => {
      if (args[1] === "repos/org/anima/pulls/9") {
        return JSON.stringify({
          number: 9,
          state: "open",
          html_url: "https://example.invalid/9",
          mergeable: true,
          head: { sha: OLD, ref: "finn/9" },
          base: { ref: "master", repo: { full_name: "org/anima" } },
          body: "",
          user: { login: "finn-bot" },
        });
      }
      if (args[1]?.startsWith("repos/org/anima/pulls/9/reviews")) {
        return JSON.stringify([
          { id: 1, state: "CHANGES_REQUESTED", commit_id: OLD, submitted_at: "2026-12-12T10:00:00Z", user: { login: "cleo-bot", type: "Bot" }, html_url: "" },
        ]);
      }
      if (args[0] === "api" && args[1] === "graphql") {
        return JSON.stringify({
          data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } },
        });
      }
      if (args[0] === "pr" && args[1] === "view") {
        throw new Error("gh rate limit");
      }
      throw new Error(`unexpected gh args: ${args.join(" ")}`);
    }, { reviewerLogins: ["cleo-bot"] });

    const feedback = await adapter.readPrFeedback("org/anima", 9);
    expect(feedback.changeRequests).toBe(1);
    expect(feedback.failingChecks).toBeUndefined();
  });
});
