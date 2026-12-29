import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MeshJobsWorkConfig } from "../../src/mesh-jobs/config";
import type { PullRequestReview } from "../../src/mesh-jobs/consumer";
import type { ReviewInfo } from "../../src/work/evidence";
import type { LaneProvider } from "../../src/work/lane-providers";
import { WorkOrderQueue } from "../../src/work/order-queue";
import { createReviewOrderWorkerTick, readRegularFile } from "../../src/work/review-order-worker";

const HEAD = "1".repeat(40);
const KIRO: LaneProvider = { kind: "kiro", provider: "kiro", model: "auto", slots: 1, trust: false, anyRepo: true };

function config(cloneUrl: string): MeshJobsWorkConfig {
  return {
    author: "finn", authorActor: "finn-bot", authorMeshId: "finn@host", extraAuthors: [], maxConcurrentWorks: 1,
    enqueuer: "finn", base: "master",
    reviewers: [{ agent: "carin", meshId: "carin@host", login: "carin-bot" }],
    externalReviewers: [], hostPublish: false, orderMode: "active", reviewOrderMode: "active",
    staleChangeRequestMs: 7_200_000, reviseStallMs: 7_200_000, releaseBackoffMs: 30_000, reconcileIntervalMs: 60_000,
    perToolCallMs: 120_000, cloneUrl, provider: "anthropic", model: "sonnet",
  } as unknown as MeshJobsWorkConfig;
}

describe("review order on a kiro slot (#1466)", () => {
  let dir = "";
  let queue: WorkOrderQueue;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "anima-review-kiro-"));
    queue = WorkOrderQueue.open(join(dir, "orders.db"));
    const repo = join(dir, "org-repo");
    mkdirSync(repo, { recursive: true });
    const git = (args: string[]) => Bun.spawnSync({ cmd: ["git", "-C", repo, ...args], stdout: "pipe", stderr: "pipe" });
    git(["init", "-q", "-b", "master"]);
    writeFileSync(join(repo, "README.md"), "hello\n");
    git(["add", "-A"]);
    git(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "init"]);
  });
  afterEach(() => {
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A fake `kirocrew`: records its argv, then runs `body` with the review file path found in the message. */
  function fakeKiro(body: string): string {
    const script = join(dir, "fake-kiro.ts");
    const wrapper = join(dir, "kirocrew");
    writeFileSync(
      script,
      `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(dir, "calls.log"))}, JSON.stringify({ args, gh: process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? null }) + "\\n");
const msg = readFileSync(args[args.indexOf("--message-file") + 1], "utf8");
const file = /to (\\S+review\\.md)/.exec(msg)?.[1] ?? "";
${body}
`,
    );
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    chmodSync(wrapper, 0o755);
    return wrapper;
  }

  async function run(opts: {
    binary: string;
    prAuthor?: string;
    noAgent?: boolean;
    lanes?: LaneProvider[];
    turnTimeoutMs?: number;
    wait?: (rev: string) => boolean;
  }): Promise<{ order: string; posted: Array<{ event: string; agent: string }>; turns: number }> {
    const rev = queue.enqueue({ kind: "review", repo: "org/repo", prNumber: 42, prHead: HEAD, assignee: "carin" }).order;
    const treeDir = join(dir, "review-tree");
    mkdirSync(treeDir, { recursive: true });
    let reviews: PullRequestReview[] = [];
    let scanner: ReviewInfo[] = [];
    const posted: Array<{ event: string; agent: string }> = [];
    let turns = 0;
    const stop = await createReviewOrderWorkerTick({
      config: config(join(dir, "org-repo")),
      queue,
      workRootBase: join(dir, "work-root"),
      intervalMs: 100,
      runOnStart: true,
      log: (l, m, f) => { if (process.env.DBG) console.log(l, m, JSON.stringify(f)); },
      lanes: opts.lanes ?? [KIRO],
      kiro: { binary: opts.binary, ...(opts.noAgent ? {} : { agent: "review-isolated" }) },
      ...(opts.turnTimeoutMs ? { turnTimeoutMs: opts.turnTimeoutMs } : {}),
      github: {
        pullRequest: async () => ({ headSha: HEAD, baseRef: "master", state: "open", merged: false, title: "T", body: "", author: opts.prAuthor ?? "finn-bot" }),
        diff: async () => "diff --git a/a.ts b/a.ts\n+export const x = 1;\n",
        issue: async () => ({ title: "", body: "", labels: [] }),
        reviews: async () => reviews,
        repositoryVisibility: async () => "public",
      },
      listOpenPrs: async () => [],
      readPrFeedback: async () => ({ headSha: HEAD, state: "open", merged: false, authorLogin: opts.prAuthor ?? "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 }),
      readPrReviews: async () => scanner,
      prepareReviewTree: async () => ({ dir: treeDir, dispose: () => {} }),
      postReview: async ({ agent, event, body }) => {
        posted.push({ event, agent });
        const now = new Date(Date.now() + 1000).toISOString();
        reviews = [{ commitId: HEAD, body, submittedAt: now, url: "u", authorType: "Bot" }];
        scanner = [{ id: 1, state: event === "APPROVE" ? "APPROVED" : "COMMENTED", commitId: HEAD, authorLogin: `${agent}-bot`, authorType: "Bot", url: "", submittedAt: now, body }];
      },
      markReviewed: async () => {},
      runTurn: async () => {
        turns++;
        return { finalText: "Reviewer: carin\nAPPROVE\n\nfrom a provider" };
      },
    });
    for (let i = 0; i < 300; i++) {
      const state = queue.get(rev.orderId)?.state;
      if (opts.wait ? opts.wait(rev.orderId) : state === "done" || state === "dropped") break;
      await Bun.sleep(20);
    }
    await stop();
    return { order: rev.orderId, posted, turns };
  }

  test("one review on the current head, posted by the host, with no GitHub token and no trust approval", async () => {
    const bin = fakeKiro(`writeFileSync(file, "Reviewer: carin\\nAPPROVE\\n\\nLooks fine.");
console.log(JSON.stringify({ status: "completed", completed: true, exit_code: 0, credits: 1.5 }));`);
    const out = await run({ binary: bin });
    expect(out.posted).toEqual([{ event: "APPROVE", agent: "carin" }]);
    expect(out.turns).toBe(0);
    const order = queue.get(out.order)!;
    expect(order.state).toBe("done");
    expect(order.credits).toBe(1.5);
    const calls = (await Bun.file(join(dir, "calls.log")).text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(calls).toHaveLength(1);
    expect(calls[0].args).not.toContain("--approval-mode");
    expect(calls[0].args[calls[0].args.indexOf("--cwd") + 1]).toBe(join(dir, "review-tree"));
    expect(calls[0].gh).toBeNull();
  });

  test("a missing verdict is never an approval", async () => {
    const bin = fakeKiro(`console.log(JSON.stringify({ status: "completed", completed: true, exit_code: 0 }));`);
    const out = await run({ binary: bin });
    expect(out.posted).toEqual([]);
    expect(queue.get(out.order)?.state).not.toBe("done");
  });

  test("an unreadable verdict is never an approval", async () => {
    const bin = fakeKiro(`writeFileSync(file, "I think this is fine, ship it");
console.log(JSON.stringify({ status: "completed", completed: true, exit_code: 0 }));`);
    const out = await run({ binary: bin });
    expect(out.posted).toEqual([]);
    expect(queue.get(out.order)?.state).not.toBe("done");
  });

  test("a timeout is never an approval", async () => {
    const bin = fakeKiro(`await new Promise((r) => setTimeout(r, 30000));`);
    const out = await run({ binary: bin, turnTimeoutMs: 1000 });
    expect(out.posted).toEqual([]);
    expect(queue.get(out.order)?.state).not.toBe("done");
  }, 20_000);

  test("a self-review assignment never starts Kiro and never approves", async () => {
    const bin = fakeKiro(`writeFileSync(file, "Reviewer: carin\\nAPPROVE\\n\\nok");
console.log(JSON.stringify({ status: "completed", completed: true, exit_code: 0 }));`);
    const out = await run({ binary: bin, prAuthor: "carin-bot" });
    expect(out.posted).toEqual([]);
    expect(await Bun.file(join(dir, "calls.log")).exists()).toBe(false);
  });

  test("a Kiro failure puts the order back and another slot takes it", async () => {
    const bin = fakeKiro(`console.error("out of credits"); process.exit(1);`);
    const provider: LaneProvider = { provider: "claude", model: "sonnet", slots: 1 };
    const out = await run({
      binary: bin,
      lanes: [KIRO, provider],
      wait: () => queue.list({ state: "done", lane: "review" }).length > 0,
    });
    expect(out.posted).toEqual([{ event: "APPROVE", agent: "carin" }]);
    expect(out.turns).toBe(1);
    expect(queue.list({ state: "done", lane: "review" })).toHaveLength(1);
  }, 20_000);
  test("without an isolated agent Kiro never starts and the order goes to another slot", async () => {
    const bin = fakeKiro(`console.log(JSON.stringify({ status: "completed", completed: true, exit_code: 0 }));`);
    const provider: LaneProvider = { provider: "claude", model: "sonnet", slots: 1 };
    const out = await run({ binary: bin, noAgent: true, lanes: [KIRO, provider], wait: () => queue.list({ state: "done", lane: "review" }).length > 0 });
    expect(await Bun.file(join(dir, "calls.log")).exists()).toBe(false);
    expect(out.turns).toBe(1);
  }, 20_000);

  test("the isolated agent is passed to the child", async () => {
    const bin = fakeKiro(`writeFileSync(file, "Reviewer: carin\\nAPPROVE\\n\\nok");
console.log(JSON.stringify({ status: "completed", completed: true, exit_code: 0 }));`);
    await run({ binary: bin });
    const calls = (await Bun.file(join(dir, "calls.log")).text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(calls[0].args[calls[0].args.indexOf("--agent") + 1]).toBe("review-isolated");
  });

  test("an approval request puts the order back and another slot takes it", async () => {
    const bin = fakeKiro(`console.log(JSON.stringify({ status: "asked", exit_code: 3, asks: "write file" })); process.exit(3);`);
    const provider: LaneProvider = { provider: "claude", model: "sonnet", slots: 1 };
    const out = await run({ binary: bin, lanes: [KIRO, provider], wait: () => queue.list({ state: "done", lane: "review" }).length > 0 });
    expect(out.turns).toBe(1);
  }, 20_000);

  test("a review file that is a symlink is never read", async () => {
    const outside = join(dir, "outside.txt");
    writeFileSync(outside, "Reviewer: carin\nAPPROVE\n\nok");
    const bin = fakeKiro(`const fs = await import("node:fs");
fs.symlinkSync(${JSON.stringify(outside)}, file);
console.log(JSON.stringify({ status: "completed", completed: true, exit_code: 0 }));`);
    const out = await run({ binary: bin });
    expect(out.posted).toEqual([]);
    expect(queue.get(out.order)?.state).not.toBe("done");
  });

  test("readRegularFile refuses symlinks, FIFOs, oversize files and reads regular ones", () => {
    const real = join(dir, "real.txt");
    writeFileSync(real, "hello");
    symlinkSync(real, join(dir, "link.txt"));
    const fifo = join(dir, "fifo");
    Bun.spawnSync(["mkfifo", fifo]);
    expect(readRegularFile(real, 100)).toBe("hello");
    expect(readRegularFile(real, 2)).toBeNull();
    expect(readRegularFile(join(dir, "link.txt"), 100)).toBeNull();
    expect(readRegularFile(fifo, 100)).toBeNull();
    expect(readRegularFile(join(dir, "missing"), 100)).toBeNull();
  });

  test("the Kiro prompt never tells the session to call the GitHub tool", async () => {
    const bin = fakeKiro(`writeFileSync(${JSON.stringify(join(dir, "msg.txt"))}, msg);
writeFileSync(file, "Reviewer: carin\\nAPPROVE\\n\\nLooks fine.");
console.log(JSON.stringify({ status: "completed", completed: true, exit_code: 0 }));`);
    await run({ binary: bin });
    const msg = await Bun.file(join(dir, "msg.txt")).text();
    expect(msg).not.toContain("anima_github");
    expect(msg).toContain("the host posts the review");
  });
});
