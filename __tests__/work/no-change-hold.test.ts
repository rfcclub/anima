import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueBodyDigest, NO_CHANGE_BACKOFF_MS } from "../../src/work/no-change-hold";
import { PUSH_REFUSED_MARKER } from "../../src/work/push-refusal";
import { WorkOrderQueue } from "../../src/work/order-queue";
import { runNextWorkOrder, type RunNextWorkOrderDeps } from "../../src/work/order-runner";
import { scanWorkOrders, type ApprovedIssueCandidate, type OrderScannerGitHub } from "../../src/work/order-scanner";
import { SANDBOX_BINARY } from "../../src/work/sandbox";

const hostTest = test.skipIf(!existsSync(SANDBOX_BINARY));
const REPO = "org/anima";
const BODY = "Do the thing.";
const FAKE_TOKEN = ["gh", "p_", "abcdefghijklmnopqrstuvwxyz0123456789"].join("");
const ANSWER = `I did not start: the issue says this work is not authorized. token=${FAKE_TOKEN}`;

let dir: string;
let originDir: string;
let workRootBase: string;
let queue: WorkOrderQueue;
let clock: number;

function gitIn(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-no-change-"));
  originDir = join(dir, "origin.git");
  const seedDir = join(dir, "seed");
  workRootBase = join(dir, "work-root");
  mkdirSync(seedDir, { recursive: true });
  mkdirSync(workRootBase, { recursive: true });
  gitIn(seedDir, ["init", "-b", "master"]);
  writeFileSync(join(seedDir, "README.md"), "# Seed\n", "utf-8");
  gitIn(seedDir, ["add", "README.md"]);
  gitIn(seedDir, ["commit", "-m", "initial"]);
  gitIn(dir, ["clone", "--bare", seedDir, originDir]);
  clock = Date.now();
  queue = WorkOrderQueue.open(join(dir, "work.db"), { now: () => clock });
});

afterEach(() => {
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

function deps(session: RunNextWorkOrderDeps["runSession"]): RunNextWorkOrderDeps {
  return {
    agent: "finn",
    queue,
    workRootBase,
    resolveRepoSource: () => originDir,
    resolveContext: () => ({ body: BODY }),
    runSession: session,
    verifyDone: async () => ({ ok: false, reason: `no verified open PR matching ${REPO}#5 on branch x` }),
    treeHead: (workspace) => gitIn(workspace.tree, ["rev-parse", "HEAD"]),
    checkpointCommit: async ({ workspace }) => ({ committed: false, sha: gitIn(workspace.tree, ["rev-parse", "HEAD"]) }),
  };
}

const saysNothingDone = () => deps(async () => ({ status: "done", agentNote: ANSWER }));

describe("a session that changes nothing (#1444)", () => {
  hostTest("is retried once after a backoff, and the worker's answer is kept with secrets removed", async () => {
    queue.enqueue({ kind: "implement", repo: REPO, issue: 5, assignee: "finn" });
    const res = await runNextWorkOrder(saysNothingDone());
    expect(res.status).toBe("handed-off");
    if (res.status !== "handed-off") throw new Error("expected handed-off");
    const note = res.next.handoffNote ?? "";
    expect(note).toContain("no-change=1");
    expect(note).toContain(`issue-body=${issueBodyDigest(BODY)}`);
    expect(note).toContain("the issue says this work is not authorized");
    expect(note).not.toContain(FAKE_TOKEN);
    // No immediate successor: nothing can be claimed until the backoff passes.
    expect(res.next.notBefore).not.toBeNull();
    expect(await runNextWorkOrder(saysNothingDone())).toEqual({ status: "empty" });
    clock += NO_CHANGE_BACKOFF_MS + 60_000;
    const second = await runNextWorkOrder(saysNothingDone());
    expect(second.status).toBe("dropped");
    if (second.status !== "dropped") throw new Error("expected dropped");
    expect(second.order.state).toBe("dropped");
    expect(second.order.handoffNote).toStartWith("dropped: held, no change:");
    expect(second.order.handoffNote).toContain("no-change=2");
    expect(queue.list({ state: ["open", "claimed"], kind: "implement", repo: REPO })).toHaveLength(0);
  }, 60_000);

  hostTest("a session whose head cannot be read keeps the count (#1455)", async () => {
    queue.enqueue({ kind: "implement", repo: REPO, issue: 5, assignee: "finn" });
    const first = await runNextWorkOrder(saysNothingDone());
    expect(first.status).toBe("handed-off");
    clock += NO_CHANGE_BACKOFF_MS + 60_000;
    const second = await runNextWorkOrder({ ...saysNothingDone(), treeHead: () => null });
    expect(second.status).toBe("handed-off");
    if (second.status !== "handed-off") throw new Error("expected handed-off");
    expect(second.next.handoffNote).toContain("no-change=1");
  }, 60_000);

  hostTest("a session that leaves a commit behaves as before", async () => {
    queue.enqueue({ kind: "implement", repo: REPO, issue: 5, assignee: "finn" });
    const res = await runNextWorkOrder({
      ...saysNothingDone(),
      runSession: async ({ workspace }) => {
        writeFileSync(join(workspace.tree, "F.txt"), "x\n", "utf-8");
        gitIn(workspace.tree, ["add", "F.txt"]);
        gitIn(workspace.tree, ["commit", "-m", "feat: x"]);
        return { status: "done", agentNote: "committed, not pushed" };
      },
      checkpointCommit: async ({ workspace }) => ({ committed: false, sha: gitIn(workspace.tree, ["rev-parse", "HEAD"]) }),
    });
    expect(res.status).toBe("handed-off");
    if (res.status !== "handed-off") throw new Error("expected handed-off");
    expect(res.next.handoffNote).not.toContain("no-change");
    expect(res.next.notBefore).toBeNull();
  }, 60_000);
});

describe("a push refused for a missing permission (#1521)", () => {
  const refusal = `Error: ${PUSH_REFUSED_MARKER}: the GitHub App lacks the \`workflows\` permission.`;

  hostTest("blocks the order with the reason and is not counted as no change", async () => {
    queue.enqueue({ kind: "implement", repo: REPO, issue: 5, assignee: "finn" });
    const res = await runNextWorkOrder(deps(async () => ({ status: "done", agentNote: `push failed. ${refusal}` })));
    expect(res.status).toBe("dropped");
    if (res.status !== "dropped") throw new Error("expected dropped");
    expect(res.reason).toStartWith("blocked: ");
    expect(res.reason).toContain("`workflows` permission");
    expect(res.order.handoffNote).not.toContain("no-change");
    expect(queue.list({ state: ["open", "claimed"], kind: "implement", repo: REPO })).toHaveLength(0);
  }, 60_000);
});

describe("a held issue", () => {
  let issue: ApprovedIssueCandidate;
  const scan = () => scanWorkOrders({
    queue,
    github: {
      listApprovedIssues: async () => [issue],
      listOpenPrs: async () => [],
      readPrFeedback: async () => { throw new Error("no pull request"); },
      readPrReviews: async () => [],
    } as OrderScannerGitHub,
    repos: [REPO],
    knownAgents: new Set(["finn"]),
    actorToAgent: { "finn-bot": "finn" },
    now: () => clock,
  });

  async function hold(): Promise<void> {
    const order = queue.enqueue({ kind: "implement", repo: REPO, issue: 5, assignee: "finn" }).order;
    expect(queue.claim(order.orderId, "finn").ok).toBe(true);
    const head = `[host] stop=done verification failed: no verified open PR no-change=2 issue-body=${issueBodyDigest(BODY)}`;
    queue.drop(order.orderId, `dropped: held, no change: ${head}\n${ANSWER}`);
    clock += 1000;
  }

  beforeEach(() => {
    issue = { repo: REPO, number: 5, labels: ["orca:approved"], comments: [], body: BODY };
  });

  test("gets no new order while the issue is unchanged", async () => {
    await hold();
    const res = await scan();
    expect(res.created).toHaveLength(0);
    expect(res.heldIssues).toEqual([{ repo: REPO, issue: 5 }]);
  });

  test("a changed body makes it eligible again", async () => {
    await hold();
    issue = { ...issue, body: `${BODY} Authorized now.` };
    const res = await scan();
    expect(res.created).toHaveLength(1);
    expect(res.heldIssues).toHaveLength(0);
  });

  test("a later comment from a person makes it eligible again", async () => {
    await hold();
    issue = { ...issue, comments: [{ author: "someone", createdAt: new Date(clock + 5000).toISOString() }] };
    const res = await scan();
    expect(res.created).toHaveLength(1);
  });

  test("a comment from the lane's own author does not", async () => {
    await hold();
    issue = { ...issue, comments: [{ author: "finn-bot", createdAt: new Date(clock + 5000).toISOString() }] };
    const res = await scan();
    expect(res.created).toHaveLength(0);
  });
});

describe("the retry after a no-change session", () => {
  hostTest("is the only order of the issue: a scan after the backoff makes no second chain", async () => {
    queue.enqueue({ kind: "implement", repo: REPO, issue: 5, assignee: "finn" });
    const res = await runNextWorkOrder(saysNothingDone());
    expect(res.status).toBe("handed-off");
    clock += NO_CHANGE_BACKOFF_MS + 60_000;
    const scanned = await scanWorkOrders({
      queue,
      github: {
        listApprovedIssues: async () => [{ repo: REPO, number: 5, labels: ["orca:approved"], comments: [], body: BODY }],
        listOpenPrs: async () => [],
        readPrFeedback: async () => { throw new Error("no pull request"); },
        readPrReviews: async () => [],
      } as OrderScannerGitHub,
      repos: [REPO],
      knownAgents: new Set(["finn"]),
      actorToAgent: { "finn-bot": "finn" },
      now: () => clock,
    });
    expect(scanned.created).toHaveLength(0);
    expect(queue.list({ state: ["open", "claimed"], kind: "implement", repo: REPO })).toHaveLength(1);
  }, 60_000);
});

describe("no-change rule laws (gdp-wired)", () => {
  const check = (file: string) => {
    const run = Bun.spawnSync([join("node_modules", ".bin", "gdp-wired"), "check", "--no-propose", file], {
      cwd: join(import.meta.dir, "..", ".."),
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
  };

  test("the real counting function proves all ten laws", () => {
    const res = check("src/work/no-change-rule.ts");
    expect(res.out).toContain("10 of 10 stated laws proven");
    expect(res.code).toBe(0);
  }, 60_000);

  test("negative control: a count that never holds or never clears is refused", () => {
    const res = check("test/fixtures/gdp/no-change-broken.ts");
    expect(res.out).toContain("3 broken");
    expect(res.code).toBe(1);
  }, 60_000);
});

describe("heldForNoChange invalid timestamps", () => {
  const order = {
    issue: 7,
    updatedAt: "not-a-date",
    handoffNote: "dropped: held, no change: x",
  } as unknown as import("../../src/work/order-queue").WorkOrder;
  test("an unparseable hold time with no comment or body change keeps the issue held", async () => {
    const { heldForNoChange } = await import("../../src/work/no-change-hold");
    expect(heldForNoChange([order], 7, { personCommentTimes: [] })).toBe(true);
    expect(heldForNoChange([order], 7, { personCommentTimes: ["garbage"] })).toBe(true);
  });
  test("an unparseable hold time is still lifted by a person comment", async () => {
    const { heldForNoChange } = await import("../../src/work/no-change-hold");
    expect(heldForNoChange([order], 7, { personCommentTimes: ["2099-01-01T00:00:00Z"] })).toBe(false);
  });
  test("an unparseable hold time is still lifted by a changed body", async () => {
    const { heldForNoChange } = await import("../../src/work/no-change-hold");
    const note = `dropped: held, no change: x no-change=2 issue-body=${issueBodyDigest("old")} head=aaa`;
    const held = { ...order, handoffNote: note };
    expect(heldForNoChange([held], 7, { body: "new", personCommentTimes: [] })).toBe(false);
    expect(heldForNoChange([held], 7, { body: "old", personCommentTimes: [] })).toBe(true);
  });
  test("an unparseable comment time does not release the hold", async () => {
    const { heldForNoChange } = await import("../../src/work/no-change-hold");
    const good = { ...order, updatedAt: "2026-12-28T00:00:00Z" };
    expect(heldForNoChange([good], 7, { personCommentTimes: ["garbage"] })).toBe(true);
  });
});
