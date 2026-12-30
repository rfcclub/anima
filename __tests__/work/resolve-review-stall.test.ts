import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOrderDoneVerifier } from "../../src/work/order-production";
import { RESOLVE_STALL_CAP, RESOLVE_STALL_RETRY_DELAY_MS, WorkOrderQueue, stallKeyFromNote } from "../../src/work/order-queue";
import { runNextWorkOrder } from "../../src/work/order-runner";
import { feedbackFingerprint, scanWorkOrders, type OrderScannerGitHub, type PrFeedbackSummary } from "../../src/work/order-scanner";
import { SANDBOX_BINARY } from "../../src/work/sandbox";

// #1380: a resolve-review order whose threads need no commit used to be dropped as "head unchanged" and continued
// without limit. The thread answers now finish it, and the same failure on one head stops after a fixed count.

const hostTest = test.skipIf(!existsSync(SANDBOX_BINARY));
const HEAD = "a".repeat(40);
const HEAD2 = "b".repeat(40);
const SINCE = "2026-12-26T10:00:00.000Z";
const BEFORE = "2026-12-26T09:00:00.000Z";
const AFTER = "2026-12-26T10:30:00.000Z";
const STALL_REASON = `done verification failed: PR #5 head unchanged (${HEAD}); push a new commit`;

let dir: string;
let queue: WorkOrderQueue;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-resolve-stall-"));
  queue = WorkOrderQueue.open(join(dir, "work.db"));
});

afterEach(() => {
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

function dropOne(prHead: string, reason: string, feedbackFp: string | null = null): void {
  // Like the runner: the open continuation order of the last drop is the next one to fail.
  const existing = queue.list({ kind: "resolve-review", state: "open" })[0];
  const order = existing ?? queue.enqueue({ kind: "resolve-review", repo: "org/anima", prNumber: 5, prHead, assignee: "finn", feedbackFp, reviewRound: queue.nextResolveRound({ repo: "org/anima", prNumber: 5 }) }).order;
  queue.claim(order.orderId, "finn");
  const handed = queue.handoff(order.orderId, "finn", `[host] stop=${reason} head=${"c".repeat(40)}\nagent text`, { maxDepth: Infinity });
  if (!handed.ok) throw new Error(handed.reason);
}

function feedback(over: Partial<PrFeedbackSummary> = {}): PrFeedbackSummary {
  return { headSha: HEAD, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 1, reviewRound: 0, ...over };
}

function verifier(opts: {
  fb?: Partial<PrFeedbackSummary>;
  latest: Array<{ author: string; createdAt: string }>;
  snapshot?: { ids: string[]; at: string };
}) {
  return createOrderDoneVerifier({
    listOpenPrs: async () => [],
    readPrFeedback: async () => feedback(opts.fb),
    authorActorByAgent: { finn: "finn-bot" },
    threadSnapshot: () => opts.snapshot ?? { ids: ["T1"], at: SINCE },
    unresolvedThreads: async () => [{ id: "T1", path: "a.ts", line: 1, author: "cleo-bot", body: "x", latest: opts.latest }],
  });
}

const order = { orderId: "ord_1", kind: "resolve-review", repo: "org/anima", prNumber: 5, prHead: HEAD, assignee: "finn", excludedAgents: [] } as never;
const ws = { branch: "b", tree: "/nonexistent", home: "/nonexistent" } as never;

describe("no-commit finish (#1380)", () => {
  test("a new reply from the author on every snapshot thread finishes the order without a commit", async () => {
    const res = await verifier({ latest: [{ author: "cleo-bot", createdAt: BEFORE }, { author: "finn-bot", createdAt: AFTER }] })({ order, workspace: ws, outcome: { status: "done" } });
    expect(res).toEqual({ ok: true, prNumber: 5, prHead: HEAD, noop: true });
  });

  test("an older reply from the author does not count", async () => {
    const res = await verifier({ latest: [{ author: "finn-bot", createdAt: BEFORE }] })({ order, workspace: ws, outcome: { status: "done" } });
    expect(res).toEqual({ ok: false, reason: expect.stringContaining("head unchanged") });
  });

  test("a reply from someone other than the author does not count", async () => {
    const res = await verifier({ latest: [{ author: "cleo-bot", createdAt: AFTER }] })({ order, workspace: ws, outcome: { status: "done" } });
    expect(res.ok).toBe(false);
  });

  test("a conflict or a failing check still needs a pushed head", async () => {
    const replies = [{ author: "finn-bot", createdAt: AFTER }];
    const conflict = await verifier({ fb: { conflicting: true }, latest: replies })({ order, workspace: ws, outcome: { status: "done" } });
    expect(conflict).toEqual({ ok: false, reason: expect.stringContaining("head unchanged") });
    const failing = await verifier({ fb: { failingChecks: ["test"] }, latest: replies })({ order, workspace: ws, outcome: { status: "done" } });
    expect(failing).toEqual({ ok: false, reason: expect.stringContaining("head unchanged") });
  });

  test("without a snapshot the head must still move", async () => {
    const verify = createOrderDoneVerifier({
      listOpenPrs: async () => [],
      readPrFeedback: async () => feedback(),
      authorActorByAgent: { finn: "finn-bot" },
    });
    const res = await verify({ order, workspace: ws, outcome: { status: "done" } });
    expect(res.ok).toBe(false);
  });
});

describe("repeated drops on one head (#1380)", () => {
  test("stallKeyFromNote drops the head and file parts of the handoff header", () => {
    expect(stallKeyFromNote(`[host] stop=${STALL_REASON} head=${"c".repeat(40)} files=[x]\nnote`)).toBe(STALL_REASON);
    expect(stallKeyFromNote("[host] stop=deadline")).toBeNull();
  });

  test("the count grows with each drop, resets on another reason or head, and is read from stored orders", () => {
    for (let i = 0; i < 3; i++) dropOne(HEAD, STALL_REASON);
    expect(queue.resolveReviewStall({ repo: "org/anima", prNumber: 5, prHead: HEAD })).toEqual({ count: RESOLVE_STALL_CAP, key: STALL_REASON });
    expect(queue.resolveReviewStall({ repo: "org/anima", prNumber: 5, prHead: HEAD2 }).count).toBe(0);
    dropOne(HEAD, "done verification failed: PR #5 still has failing check(s): test");
    expect(queue.resolveReviewStall({ repo: "org/anima", prNumber: 5, prHead: HEAD }).count).toBe(1);
    queue.close();
    queue = WorkOrderQueue.open(join(dir, "work.db"));
    expect(queue.resolveReviewStall({ repo: "org/anima", prNumber: 5, prHead: HEAD }).count).toBe(1);
  });

  test("the scanner creates no further order after the cap and flags the pull request", async () => {
    const gh: OrderScannerGitHub = {
      listApprovedIssues: async () => [],
      listOpenPrs: async () => [{ repo: "org/anima", number: 5, headSha: HEAD, authorLogin: "finn-bot", state: "open", merged: false }],
      readPrFeedback: async () => feedback(),
    };
    const scan = () => scanWorkOrders({ queue, github: gh, repos: ["org/anima"], knownAgents: new Set(["finn"]), actorToAgent: { "finn-bot": "finn" } });
    for (let i = 0; i < RESOLVE_STALL_CAP - 1; i++) dropOne(HEAD, STALL_REASON, feedbackFingerprint(feedback()));
    // One drop short of the cap: the lane still has its continuation order and makes no second one.
    expect((await scan()).created).toEqual([]);
    const last = queue.list({ kind: "resolve-review", state: "open" })[0]!;
    queue.claim(last.orderId, "finn");
    queue.drop(last.orderId, `[host] stop=${STALL_REASON}`);
    const capped = await scan();
    expect(capped.created).toEqual([]);
    expect(capped.blocked).toEqual([{ repo: "org/anima", prNumber: 5, headSha: HEAD }]);
  });
});

describe("the hold follows the feedback (#1450)", () => {
  const gh = (fb: () => PrFeedbackSummary): OrderScannerGitHub => ({
    listApprovedIssues: async () => [],
    listOpenPrs: async () => [{ repo: "org/anima", number: 5, headSha: HEAD, authorLogin: "finn-bot", state: "open", merged: false }],
    readPrFeedback: async () => fb(),
  });
  const scan = (fb: () => PrFeedbackSummary) =>
    scanWorkOrders({ queue, github: gh(fb), repos: ["org/anima"], knownAgents: new Set(["finn"]), actorToAgent: { "finn-bot": "finn" } });

  async function holdAt(fb: () => PrFeedbackSummary): Promise<void> {
    expect((await scan(fb)).created.length).toBe(1);
    for (let i = 0; i < RESOLVE_STALL_CAP; i++) {
      const open = queue.list({ kind: "resolve-review", state: "open" })[0]!;
      queue.claim(open.orderId, "finn");
      if (i < RESOLVE_STALL_CAP - 1) queue.handoff(open.orderId, "finn", `[host] stop=${STALL_REASON}`, { maxDepth: Infinity });
      else queue.drop(open.orderId, `[host] stop=${STALL_REASON}`);
    }
  }

  test("two drops hold the pull request, also after a restart", async () => {
    await holdAt(() => feedback());
    queue.close();
    queue = WorkOrderQueue.open(join(dir, "work.db"));
    const res = await scan(() => feedback());
    expect(res.created).toEqual([]);
    expect(res.blocked.length).toBe(1);
  });

  test.each([
    ["a new comment", { unresolvedComments: 2 }],
    ["a new review", { changeRequests: 1, newestFeedbackAt: AFTER }],
    ["a changed check result", { failingChecks: ["test"] }],
  ])("%s lifts the hold", async (_name, over) => {
    await holdAt(() => feedback());
    const res = await scan(() => feedback(over as Partial<PrFeedbackSummary>));
    expect(res.blocked).toEqual([]);
    expect(res.created.length).toBe(1);
  });

  test("an open continuation order is reused when the feedback changes: no second order", async () => {
    expect((await scan(() => feedback())).created.length).toBe(1);
    const open = queue.list({ kind: "resolve-review", state: "open" })[0]!;
    queue.claim(open.orderId, "finn");
    queue.handoff(open.orderId, "finn", `[host] stop=${STALL_REASON}`, { maxDepth: Infinity });
    const res = await scan(() => feedback({ unresolvedComments: 3 }));
    expect(res.created).toEqual([]);
    expect(queue.list({ kind: "resolve-review", state: "open" }).length).toBe(1);
  });

  test("old drops without a stored fingerprint are lifted by any current fingerprint", () => {
    dropOne(HEAD, STALL_REASON);
    dropOne(HEAD, STALL_REASON);
    const target = { repo: "org/anima", prNumber: 5, prHead: HEAD };
    expect(queue.resolveReviewStall(target).count).toBe(2);
    expect(queue.resolveReviewStall({ ...target, feedbackFp: "fp-new" }).count).toBe(0);
  });

  test("a new head lifts the hold", async () => {
    await holdAt(() => feedback());
    expect(queue.resolveReviewStall({ repo: "org/anima", prNumber: 5, prHead: HEAD2 }).count).toBe(0);
  });
});

describe("the loop itself (#1380)", () => {
  let originDir: string;
  let workRootBase: string;

  function git(cwd: string, args: string[]): string {
    const proc = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir,
        GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid",
      },
    });
    if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
    return proc.stdout.toString().trim();
  }

  hostTest("a worker that never pushes ends in a bounded number of orders and then a flagged pull request", async () => {
    const seed = join(dir, "seed");
    originDir = join(dir, "origin.git");
    workRootBase = join(dir, "work-root");
    mkdirSync(seed, { recursive: true });
    mkdirSync(workRootBase, { recursive: true });
    git(seed, ["init", "-b", "master"]);
    writeFileSync(join(seed, "README.md"), "# Seed\n", "utf-8");
    git(seed, ["add", "README.md"]);
    git(seed, ["commit", "-m", "initial"]);
    git(dir, ["clone", "--bare", seed, originDir]);
    const clone = join(dir, "pr-clone");
    git(dir, ["clone", originDir, clone]);
    git(clone, ["checkout", "-b", "finn/pr-5"]);
    writeFileSync(join(clone, "CODE.ts"), "export const v = 1;\n", "utf-8");
    git(clone, ["add", "CODE.ts"]);
    git(clone, ["commit", "-m", "pr"]);
    git(clone, ["push", "origin", "finn/pr-5"]);
    const head = git(clone, ["rev-parse", "HEAD"]);

    const gh: OrderScannerGitHub = {
      listApprovedIssues: async () => [],
      listOpenPrs: async () => [{ repo: "org/anima", number: 5, headSha: head, authorLogin: "finn-bot", state: "open", merged: false }],
      readPrFeedback: async () => feedback({ headSha: head }),
    };
    let ran = 0;
    let skew = 0;
    queue.close();
    queue = WorkOrderQueue.open(join(dir, "work.db"), { now: () => Date.now() + skew });
    for (let i = 0; i < RESOLVE_STALL_CAP * 3; i++) {
      if (ran > 0 && ran < RESOLVE_STALL_CAP) {
        // The retry waits, and carries the first session's answer.
        const waiting = queue.list({ kind: "resolve-review", state: "open" })[0]!;
        expect(Date.parse(waiting.notBefore!)).toBeGreaterThan(Date.now());
        expect(waiting.handoffNote).toContain("head unchanged");
        skew += RESOLVE_STALL_RETRY_DELAY_MS + 1_000;
      }
      await scanWorkOrders({ queue, github: gh, repos: ["org/anima"], knownAgents: new Set(["finn"]), actorToAgent: { "finn-bot": "finn" } });
      const res = await runNextWorkOrder({
        agent: "finn",
        queue,
        workRootBase,
        resolveRepoSource: () => originDir,
        resolveContext: () => ({ branch: "finn/pr-5" }),
        runSession: async () => ({ status: "done" }),
        verifyDone: async () => ({ ok: false, reason: `PR #5 head unchanged (${head}); push a new commit` }),
      });
      if (res.status === "empty") break;
      ran += 1;
    }
    expect(ran).toBe(RESOLVE_STALL_CAP);
    expect(queue.list({ kind: "resolve-review", state: ["open", "claimed"] })).toEqual([]);
    const final = await scanWorkOrders({ queue, github: gh, repos: ["org/anima"], knownAgents: new Set(["finn"]), actorToAgent: { "finn-bot": "finn" } });
    expect(final.created).toEqual([]);
    expect(final.blocked).toEqual([{ repo: "org/anima", prNumber: 5, headSha: head }]);
  });
});

describe("hold rule laws (gdp-wired, #1450)", () => {
  const check = (file: string) => {
    const run = Bun.spawnSync([join("node_modules", ".bin", "gdp-wired"), "check", "--no-propose", file], {
      cwd: join(import.meta.dir, "..", ".."),
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
  };

  test("the real function proves its laws", () => {
    const res = check("src/work/resolve-stall-rule.ts");
    expect(res.out).toContain("7 of 7 stated laws proven");
    expect(res.code).toBe(0);
  }, 60_000);

  test("negative control: a hold that needs three drops or lets go is refused", () => {
    const res = check("test/fixtures/gdp/resolve-stall-broken.ts");
    expect(res.out).toContain("1 broken");
    expect(res.code).toBe(1);
  }, 60_000);
});

describe("finished orders that change nothing (#1477)", () => {
  const fb = (over: Partial<PrFeedbackSummary> = {}) => feedback({ changeRequests: 1, unresolvedComments: 0, ...over });
  const gh = (head: string, f: () => PrFeedbackSummary): OrderScannerGitHub => ({
    listApprovedIssues: async () => [],
    listOpenPrs: async () => [{ repo: "org/anima", number: 5, headSha: head, authorLogin: "finn-bot", state: "open", merged: false }],
    readPrFeedback: async () => f(),
  });
  const scan = (f: () => PrFeedbackSummary) =>
    scanWorkOrders({ queue, github: gh(f().headSha, f), repos: ["org/anima"], knownAgents: new Set(["finn"]), actorToAgent: { "finn-bot": "finn" } });
  async function finishOne(f: () => PrFeedbackSummary): Promise<void> {
    const res = await scan(f);
    expect(res.created.length).toBe(1);
    const o = res.created[0]!;
    queue.claim(o.orderId, "finn");
    expect(queue.complete(o.orderId, "finn", "done").ok).toBe(true);
  }

  test("after the cap of unchanged finishes no order is made and the pull request is flagged", async () => {
    for (let i = 0; i < RESOLVE_STALL_CAP; i++) await finishOne(() => fb());
    const res = await scan(() => fb());
    expect(res.created).toEqual([]);
    expect(res.blocked).toEqual([{ repo: "org/anima", prNumber: 5, headSha: HEAD }]);
  });

  test("a new review creates an order again", async () => {
    for (let i = 0; i < RESOLVE_STALL_CAP; i++) await finishOne(() => fb());
    expect((await scan(() => fb({ newestFeedbackAt: AFTER }))).created.length).toBe(1);
  });

  test("a new head creates an order", async () => {
    for (let i = 0; i < RESOLVE_STALL_CAP; i++) await finishOne(() => fb());
    expect((await scan(() => fb({ headSha: HEAD2 }))).created.length).toBe(1);
  });
});
