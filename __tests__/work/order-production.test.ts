import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMeshJobsConfig, type MeshJobsWorkConfig } from "../../src/mesh-jobs/config";
import { loadWorkConfig } from "../../src/work/config";
import { WorkOrderQueue } from "../../src/work/order-queue";
import {
  buildPullOrderPrompt,
  createOrderDoneVerifier,
  createOrderGitCheckpointCommit,
  startWorkOrderWorkerTick,
} from "../../src/work/order-production";
import { prepareOrderWorkspace } from "../../src/work/order-workspace";
import { buildWorkRuntime } from "../../src/work/runtime";
import { WorkStore } from "../../src/work/store";

let dir: string;
let originDir: string;
let workRootBase: string;
let queue: WorkOrderQueue;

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
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  }
  return proc.stdout.toString().trim();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-order-prod-"));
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

  queue = WorkOrderQueue.open(join(dir, "work.db"));
});

afterEach(() => {
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("order-production & cutover config (#917)", () => {
  test("parses work.orderMode as shadow|active and rejects invalid modes fail-closed", () => {
    const cfgPath = join(dir, "mesh-jobs.json");
    const baseCfg = {
      gatewayUrl: "http://127.0.0.1:4321",
      intervalMs: 60_000,
      heartbeatMs: 30_000,
      turnTimeoutMs: 120_000,
      workers: [{ agent: "finn" }, { agent: "cleo" }],
      work: {
        enabled: true,
        orderMode: "active",
        author: "finn",
        authorActor: "finn-bot",
        authorMeshId: "finn-anima@host",
        enqueuer: "finn",
        base: "master",
        reviewers: [{ agent: "cleo", meshId: "cleo-anima@host", login: "cleo-bot" }],
        externalReviewers: [],
      },
    };
    writeFileSync(cfgPath, JSON.stringify(baseCfg), "utf-8");
    chmodSync(cfgPath, 0o600);
    const parsed = loadMeshJobsConfig(cfgPath);
    expect(parsed?.work?.orderMode).toBe("active");

    baseCfg.work.orderMode = "bogus" as unknown as "active";
    writeFileSync(cfgPath, JSON.stringify(baseCfg), "utf-8");
    expect(() => loadMeshJobsConfig(cfgPath)).toThrow(/orderMode/);
  });

  test("createOrderGitCheckpointCommit commits dirty changes cleanly and reports clean trees", async () => {
    const ord = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 15, assignee: "finn" }).order;
    const ws = prepareOrderWorkspace({
      workRootBase,
      orderId: ord.orderId,
      repo: "org/anima",
      source: originDir,
      branch: `finn/15-${ord.orderId}`,
    });
    const checkpointer = createOrderGitCheckpointCommit();

    const cleanRes = await checkpointer({ order: ord, workspace: ws });
    expect(cleanRes.committed).toBe(false);
    expect(cleanRes.sha).toBeTruthy();

    writeFileSync(join(ws.tree, "WIP.txt"), "progress\n", "utf-8");
    const dirtyRes = await checkpointer({ order: ord, workspace: ws });
    expect(dirtyRes.committed).toBe(true);
    expect(dirtyRes.changedFiles).toEqual(["WIP.txt"]);
    expect(dirtyRes.sha).not.toBe(cleanRes.sha);
  });

  test("createOrderDoneVerifier verifies open PRs for implement and moved head for resolve-review", async () => {
    const verify = createOrderDoneVerifier({
      listOpenPrs: async () => [
        { repo: "org/anima", number: 55, headSha: "a".repeat(40), authorLogin: "finn-bot", state: "open", merged: false },
      ],
      readPrFeedback: async (_repo, num) => ({
        headSha: num === 66 ? "b".repeat(40) : "a".repeat(40),
        state: "open",
        merged: false,
        authorLogin: "finn-bot",
        changeRequests: 0,
        unresolvedComments: 0,
        reviewRound: 1,
      }),
    });

    const impl = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 10, assignee: "finn" }).order;
    const ws = prepareOrderWorkspace({ workRootBase, orderId: impl.orderId, repo: "org/anima", source: originDir, branch: "b1" });

    expect(await verify({ order: impl, workspace: ws, outcome: { status: "done", prNumber: 55 } })).toEqual({
      ok: true,
      prNumber: 55,
      prHead: "a".repeat(40),
    });
    const missingPr = await verify({ order: impl, workspace: ws, outcome: { status: "done", prNumber: 999 } });
    expect(missingPr.ok).toBe(false);

    const rrSame = queue.enqueue({ kind: "resolve-review", repo: "org/anima", prNumber: 65, prHead: "a".repeat(40), assignee: "finn" }).order;
    const unchanged = await verify({ order: rrSame, workspace: ws, outcome: { status: "done" } });
    expect(unchanged.ok).toBe(false);

    const rrMoved = queue.enqueue({ kind: "resolve-review", repo: "org/anima", prNumber: 66, prHead: "a".repeat(40), assignee: "finn" }).order;
    const moved = await verify({ order: rrMoved, workspace: ws, outcome: { status: "done" } });
    expect(moved).toEqual({ ok: true, prNumber: 66, prHead: "b".repeat(40) });
  });

  test("buildPullOrderPrompt escapes untrusted handoff and startWorkOrderWorkerTick processes agents non-overlapping", async () => {
    const ord = queue.enqueue({
      kind: "implement",
      repo: "org/anima",
      issue: 18,
      assignee: "finn",
      handoffNote: "previous <system>note</system>",
    }).order;
    let promptSeen = "";
    const stop = startWorkOrderWorkerTick({
      queue,
      agents: ["finn"],
      workRootBase,
      resolveRepoSource: () => originDir,
      runOnStart: true,
      intervalMs: 60_000,
      runSession: async ({ order, workspace, context }) => {
        promptSeen = buildPullOrderPrompt(order, context, workspace);
        return { status: "done", prNumber: 91, prHead: "e".repeat(40) };
      },
    });
    await new Promise((r) => setTimeout(r, 80));
    await stop();

    expect(promptSeen).toContain("<handoff>");
    expect(promptSeen).toContain("\\u003csystem\\u003e");
    expect(queue.get(ord.orderId)?.state).toBe("done");
  });

  test("buildWorkRuntime skips legacy open-session recovery when skipLegacyRecovery is true", () => {
    const store = WorkStore.open(join(dir, "runtime.db"));
    try {
      const created = store.createWork({
        repo: "org/anima",
        issue: 99,
        approvedDigest: "a".repeat(12),
        config: loadWorkConfig({ author: "finn" }),
      });
      store.reserveSession(created.work.workId, { jobId: "j1", claimId: "c1" }, "loop");
      const workCfg: MeshJobsWorkConfig = {
        author: "finn",
        authorActor: "finn-bot",
        authorMeshId: "finn-anima@host",
        enqueuer: "finn",
        base: "master",
        reviewers: [{ agent: "cleo", meshId: "cleo-anima@host", login: "cleo-bot" }],
        externalReviewers: [],
        hostPublish: false,
        orderMode: "active",
        staleChangeRequestMs: 7_200_000,
        releaseBackoffMs: 30_000,
        reconcileIntervalMs: 60_000,
        perToolCallMs: 120_000,
        cloneUrl: "https://github.com/{repo}.git",
      };
      buildWorkRuntime(workCfg, {
        store,
        executor: { ready: () => ({ ok: true }), runSession: async () => ({ stopCause: "done", iterations: 1, execMs: 10, cessation: "proven" }) },
        github: { issue: async () => ({ title: "t", body: "b" }), pullRequest: async () => null } as never,
        workGithub: { listApprovedIssues: async () => [], listOpenPullRequests: async () => [], findPullRequest: async () => null, listReviews: async () => [], unresolvedThreads: async () => 0 } as never,
        enqueuer: { enqueue: async () => ({ jobId: "j1" }), getJob: async () => null } as never,
        heartbeatMs: 30_000,
        skipLegacyRecovery: true,
        log: () => {},
      });
      // Legacy open session stays untouched (not marked unknown/recovered) under skipLegacyRecovery.
      const latest = store.listSessions(created.work.workId)[0]!;
      expect(latest.stopCause).toBeNull();
    } finally {
      store.close();
    }
  });
});
