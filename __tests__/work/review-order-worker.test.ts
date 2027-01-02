import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MeshJobsWorkConfig } from "../../src/mesh-jobs/config";
import type { GitHubReader, PullRequestReview } from "../../src/mesh-jobs/consumer";
import type { ReviewInfo } from "../../src/work/evidence";
import { EMPTY_DIFF_REASON, WorkOrderQueue } from "../../src/work/order-queue";
import type { OpenPrCandidate, PrFeedbackSummary } from "../../src/work/order-scanner";
import { createReviewOrderWorkerTick, isTransientReviewFailure } from "../../src/work/review-order-worker";

const HEAD1 = "1".repeat(40);
const HEAD2 = "2".repeat(40);

function makeRepo(root: string, defaultBranch = "master", name = "repo"): string {
  const repoDir = join(root, name);
  mkdirSync(repoDir, { recursive: true });
  const run = (args: string[]) => Bun.spawnSync({ cmd: ["git", "-C", repoDir, ...args], stdout: "pipe", stderr: "pipe" });
  run(["init", "-q", "-b", defaultBranch]);
  writeFileSync(join(repoDir, "README.md"), "hello\n");
  run(["add", "-A"]);
  run(["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "init"]);
  return repoDir;
}

function makeConfig(repoDir: string): MeshJobsWorkConfig {
  return {
    author: "finn",
    authorActor: "finn-bot",
    authorMeshId: "finn-anima@host",
    extraAuthors: [],
    maxConcurrentWorks: 1,
    enqueuer: "finn",
    base: "master",
    reviewers: [
      { agent: "carin", meshId: "carin-anima@host", login: "carin-bot" },
      { agent: "miriam", meshId: "miriam-anima@host", login: "miriam-bot" },
      { agent: "ext", meshId: "ext-anima@host", login: "ext-bot", pool: false },
    ],
    externalReviewers: [],
    hostPublish: false,
    orderMode: "active",
    reviewOrderMode: "active",
    staleChangeRequestMs: 7_200_000,
    reviseStallMs: 7_200_000,
    releaseBackoffMs: 30_000,
    reconcileIntervalMs: 60_000,
    perToolCallMs: 120_000,
    cloneUrl: repoDir,
    provider: "anthropic",
    model: "sonnet",
  } as unknown as MeshJobsWorkConfig;
}

describe("createReviewOrderWorkerTick (#935 slice 4)", () => {
  let dir = "";
  let repoDir = "";
  let queue: WorkOrderQueue;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "anima-review-worker-"));
    repoDir = makeRepo(dir);
    queue = WorkOrderQueue.open(join(dir, "orders.db"));
  });

  afterEach(() => {
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("executes review order with prepared tree, posts text verdict, retains, marks reviewed, and completes fail-closed", async () => {
    const impl = queue.enqueue({ kind: "implement", repo: "org/repo", issue: 10 }).order;
    const rev = queue.enqueue({
      kind: "review",
      repo: "org/repo",
      prNumber: 42,
      prHead: HEAD1,
      excludedAgents: ["finn", "miriam"],
    }).order;

    let reviewsOnPr: PullRequestReview[] = [];
    let scannerReviews: ReviewInfo[] = [];
    const retained: Array<Record<string, unknown>> = [];
    const marked: Array<{ repo: string; pr: number; agent: string }> = [];
    let treeDisposed = false;
    const turnCalls: Array<{ agent: string; reviewTree?: string; message: string; provider?: string; model?: string }> = [];

    const github: Pick<GitHubReader, "pullRequest" | "diff" | "issue" | "reviews" | "repositoryVisibility"> = {
      pullRequest: async () => ({
        headSha: HEAD1,
        baseRef: "master",
        state: "open",
        merged: false,
        title: "Add feature X",
        body: "Closes #10",
        author: "finn-bot",
      }),
      diff: async () => "diff --git a/a.ts b/a.ts\n+export const x = 1;\n",
      issue: async () => ({ title: "Feature X", body: "Need X", labels: ["orca:approved"] }),
      reviews: async () => reviewsOnPr,
      repositoryVisibility: async () => "public",
    };

    const stop = await createReviewOrderWorkerTick({
      config: makeConfig(repoDir),
      workers: [{ agent: "carin", provider: "openai", model: "gpt-5" }],
      queue,
      workRootBase: join(dir, "work-root"),
      intervalMs: 60_000,
      runOnStart: true,
      log: () => {},
      github,
      listOpenPrs: async (): Promise<OpenPrCandidate[]> => [
        { repo: "org/repo", number: 42, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false },
      ],
      readPrFeedback: async (): Promise<PrFeedbackSummary> => ({
        headSha: HEAD1, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0,
      }),
      readPrReviews: async () => scannerReviews,
      prepareReviewTree: async () => ({
        dir: join(dir, "readonly-review-tree"),
        dispose: () => { treeDisposed = true; },
      }),
      postReview: async ({ agent, body }) => {
        const now = new Date(Date.now() + 1000).toISOString();
        reviewsOnPr = [{ commitId: HEAD1, body, submittedAt: now, url: "https://github.com/org/repo/pull/42#review-1", authorType: "Bot" }];
        scannerReviews = [{ id: 1, state: "APPROVED", commitId: HEAD1, authorLogin: `${agent}-bot`, authorType: "Bot", url: "", submittedAt: now, body }];
      },
      retainReviewVerdict: async (entry) => { retained.push(entry as unknown as Record<string, unknown>); },
      markReviewed: async (entry) => { marked.push(entry); },
      runTurn: async ({ agent, reviewTree, message, provider, model }) => {
        turnCalls.push({ agent, reviewTree, message, provider, model });
        return { finalText: "Reviewer: carin\nAPPROVE\n\nLooks clean and well tested." };
      },
    });

    for (let i = 0; i < 80 && queue.get(rev.orderId)?.state !== "done"; i++) {
      await Bun.sleep(15);
    }
    await stop();

    expect(queue.get(impl.orderId)?.state).toBe("open");
    expect(queue.get(rev.orderId)?.state).toBe("done");
    expect(queue.get(rev.orderId)?.assignee).toBe("carin");
    expect(turnCalls).toHaveLength(1);
    expect(turnCalls[0]!.agent).toBe("carin");
    expect(turnCalls[0]!.provider).toBe("openai");
    expect(turnCalls[0]!.model).toBe("gpt-5");
    expect(turnCalls[0]!.reviewTree).toBe(join(dir, "readonly-review-tree"));
    expect(turnCalls[0]!.message).toContain("Add feature X");
    expect(treeDisposed).toBe(true);
    expect(marked).toEqual([{ repo: "org/repo", pr: 42, agent: "carin" }]);
    expect(retained).toHaveLength(1);
    expect(retained[0]).toMatchObject({ agent: "carin", repo: "org/repo", number: 42, kind: "change", verdict: "APPROVE" });
  });

  test("prepares the review tree from the pull request's own base branch when it differs from the configured base", async () => {
    const mainRepo = makeRepo(dir, "main", "main-repo");
    const rev = queue.enqueue({ kind: "review", repo: "org/main-repo", prNumber: 51, prHead: HEAD1 }).order;
    let reviewsOnPr: PullRequestReview[] = [];
    let scannerReviews: ReviewInfo[] = [];

    const stop = await createReviewOrderWorkerTick({
      config: makeConfig(mainRepo),
      queue,
      workRootBase: join(dir, "work-root"),
      intervalMs: 60_000,
      runOnStart: true,
      log: () => {},
      github: {
        pullRequest: async () => ({ headSha: HEAD1, baseRef: "main", state: "open", merged: false, title: "On main", body: "", author: "finn-bot" }),
        diff: async () => "diff --git a/a.ts b/a.ts\n+export const x = 1;\n",
        issue: async () => ({ title: "", body: "", labels: [] }),
        reviews: async () => reviewsOnPr,
        repositoryVisibility: async () => "public",
      },
      listOpenPrs: async () => [{ repo: "org/main-repo", number: 51, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false }],
      readPrFeedback: async () => ({
        headSha: HEAD1, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0,
      }),
      readPrReviews: async () => scannerReviews,
      prepareReviewTree: async () => null,
      postReview: async ({ agent, body }) => {
        const now = new Date(Date.now() + 1000).toISOString();
        reviewsOnPr = [{ commitId: HEAD1, body, submittedAt: now, url: "https://github.com/org/main-repo/pull/51#review-1", authorType: "Bot" }];
        scannerReviews = [{ id: 1, state: "APPROVED", commitId: HEAD1, authorLogin: `${agent}-bot`, authorType: "Bot", url: "", submittedAt: now, body }];
      },
      markReviewed: async () => {},
      runTurn: async ({ agent }) => ({ finalText: `Reviewer: ${agent}\nAPPROVE\n\nLooks clean.` }),
    });

    for (let i = 0; i < 80 && !["done", "dropped"].includes(queue.get(rev.orderId)?.state ?? ""); i++) {
      await Bun.sleep(15);
    }
    await stop();

    expect(queue.get(rev.orderId)?.state).toBe("done");
  });

  test("accepts tool-submitted review without duplicate host postReview", async () => {
    const rev = queue.enqueue({
      kind: "review",
      repo: "org/repo",
      prNumber: 43,
      prHead: HEAD1,
      assignee: "miriam",
    }).order;

    let reviewsOnPr: PullRequestReview[] = [];
    let scannerReviews: ReviewInfo[] = [];
    let postCalls = 0;

    const stop = await createReviewOrderWorkerTick({
      config: makeConfig(repoDir),
      queue,
      workRootBase: join(dir, "work-root"),
      intervalMs: 60_000,
      runOnStart: true,
      log: () => {},
      github: {
        pullRequest: async () => ({ headSha: HEAD1, baseRef: "master", state: "open", merged: false, title: "Fix Y", body: "", author: "finn-bot" }),
        diff: async () => "diff --git a/b.ts b/b.ts\n",
        issue: async () => ({ title: "", body: "", labels: [] }),
        reviews: async () => reviewsOnPr,
        repositoryVisibility: async () => "public",
      },
      listOpenPrs: async () => [{ repo: "org/repo", number: 43, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false }],
      readPrFeedback: async () => ({ headSha: HEAD1, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 }),
      readPrReviews: async () => scannerReviews,
      prepareReviewTree: async () => null,
      postReview: async () => { postCalls += 1; },
      runTurn: async () => {
        const now = new Date(Date.now() + 1000).toISOString();
        const body = "Reviewer: miriam\nCOMMENT\n\nChecked locally.";
        reviewsOnPr = [{ commitId: HEAD1, body, submittedAt: now, url: "https://github.com/org/repo/pull/43#review-2", authorType: "Bot" }];
        scannerReviews = [{ id: 2, state: "COMMENTED", commitId: HEAD1, authorLogin: "miriam-bot", authorType: "Bot", url: "", submittedAt: now, body }];
        return { finalText: "" };
      },
    });

    for (let i = 0; i < 80 && queue.get(rev.orderId)?.state !== "done"; i++) {
      await Bun.sleep(15);
    }
    await stop();

    expect(queue.get(rev.orderId)?.state).toBe("done");
    expect(postCalls).toBe(0);
  });

  test("drops stale-head review order without running turn or dropping unrelated orders", async () => {
    const rev = queue.enqueue({
      kind: "review",
      repo: "org/repo",
      prNumber: 44,
      prHead: HEAD1,
      assignee: "carin",
    }).order;

    let turnRan = false;
    const stop = await createReviewOrderWorkerTick({
      config: makeConfig(repoDir),
      queue,
      workRootBase: join(dir, "work-root"),
      intervalMs: 60_000,
      runOnStart: true,
      log: () => {},
      github: {
        pullRequest: async () => ({ headSha: HEAD2, baseRef: "master", state: "open", merged: false, title: "Moved head", body: "", author: "finn-bot" }),
        diff: async () => "",
        issue: async () => ({ title: "", body: "", labels: [] }),
        reviews: async () => [],
      },
      listOpenPrs: async () => [{ repo: "org/repo", number: 44, headSha: HEAD2, authorLogin: "finn-bot", state: "open", merged: false }],
      readPrFeedback: async () => ({ headSha: HEAD2, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 }),
      readPrReviews: async () => [],
      postReview: async () => {},
      runTurn: async () => { turnRan = true; return { finalText: "Reviewer: carin\nAPPROVE" }; },
    });

    for (let i = 0; i < 80 && queue.get(rev.orderId)?.state !== "dropped"; i++) {
      await Bun.sleep(15);
    }
    await stop();

    expect(turnRan).toBe(false);
    expect(queue.get(rev.orderId)?.state).toBe("dropped");
  });

  test("drops timed-out review turn without posting partial text fallback", async () => {
    const rev = queue.enqueue({
      kind: "review",
      repo: "org/repo",
      prNumber: 45,
      prHead: HEAD1,
      assignee: "carin",
    }).order;

    let postCalls = 0;
    const stop = await createReviewOrderWorkerTick({
      config: makeConfig(repoDir),
      queue,
      workRootBase: join(dir, "work-root"),
      turnTimeoutMs: 25,
      intervalMs: 60_000,
      runOnStart: true,
      log: () => {},
      github: {
        pullRequest: async () => ({ headSha: HEAD1, baseRef: "master", state: "open", merged: false, title: "Slow PR", body: "", author: "finn-bot" }),
        diff: async () => "diff",
        issue: async () => ({ title: "", body: "", labels: [] }),
        reviews: async () => [],
      },
      listOpenPrs: async () => [{ repo: "org/repo", number: 45, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false }],
      readPrFeedback: async () => ({ headSha: HEAD1, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 }),
      readPrReviews: async () => [],
      prepareReviewTree: async () => null,
      postReview: async () => { postCalls += 1; },
      runTurn: async ({ signal }) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { finalText: "Reviewer: carin\nAPPROVE\npartial" };
      },
    });

    for (let i = 0; i < 80 && queue.get(rev.orderId)?.state !== "dropped"; i++) {
      await Bun.sleep(15);
    }
    await stop();

    expect(postCalls).toBe(0);
    expect(queue.get(rev.orderId)?.state).toBe("dropped");
  });

  test("refuses self-review cleanly in worker even if order lacks excludedAgents (#935)", async () => {
    const rev = queue.enqueue({
      kind: "review",
      repo: "org/repo",
      prNumber: 46,
      prHead: HEAD1,
      assignee: "carin",
    }).order;

    let turnRan = false;
    const stop = await createReviewOrderWorkerTick({
      config: makeConfig(repoDir),
      queue,
      workRootBase: join(dir, "work-root"),
      intervalMs: 60_000,
      runOnStart: true,
      log: () => {},
      github: {
        pullRequest: async () => ({ headSha: HEAD1, baseRef: "master", state: "open", merged: false, title: "Self PR", body: "", author: "carin-bot" }),
        diff: async () => "diff",
        issue: async () => ({ title: "", body: "", labels: [] }),
        reviews: async () => [],
      },
      listOpenPrs: async () => [{ repo: "org/repo", number: 46, headSha: HEAD1, authorLogin: "carin-bot", state: "open", merged: false }],
      readPrFeedback: async () => ({ headSha: HEAD1, state: "open", merged: false, authorLogin: "carin-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 }),
      readPrReviews: async () => [],
      postReview: async () => {},
      runTurn: async () => {
        turnRan = true;
        return { finalText: "Reviewer: carin\nAPPROVE" };
      },
    });

    for (let i = 0; i < 80 && queue.get(rev.orderId)?.state !== "dropped"; i++) {
      await Bun.sleep(15);
    }
    await stop();

    expect(turnRan).toBe(false);
    expect(queue.get(rev.orderId)?.state).toBe("dropped");
  });

  test("completes aborted review order when a review already landed on target head (#1104)", async () => {
    const rev = queue.enqueue({
      kind: "review",
      repo: "org/repo",
      prNumber: 48,
      prHead: HEAD1,
      assignee: "carin",
    }).order;

    const ac = new AbortController();
    let reviewsOnPr: PullRequestReview[] = [];
    let scannerReviews: ReviewInfo[] = [];
    const retained: Array<Record<string, unknown>> = [];
    const marked: Array<{ repo: string; pr: number; agent: string }> = [];
    let postCalls = 0;

    const stop = await createReviewOrderWorkerTick({
      config: makeConfig(repoDir),
      queue,
      workRootBase: join(dir, "work-root"),
      intervalMs: 60_000,
      runOnStart: true,
      signal: ac.signal,
      log: () => {},
      github: {
        pullRequest: async () => ({ headSha: HEAD1, baseRef: "master", state: "open", merged: false, title: "Landed before abort", body: "", author: "finn-bot" }),
        diff: async () => "diff --git a/c.ts b/c.ts\n",
        issue: async () => ({ title: "", body: "", labels: [] }),
        reviews: async () => reviewsOnPr,
        repositoryVisibility: async () => "public",
      },
      listOpenPrs: async () => [{ repo: "org/repo", number: 48, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false }],
      readPrFeedback: async () => ({ headSha: HEAD1, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 }),
      readPrReviews: async () => scannerReviews,
      prepareReviewTree: async () => null,
      postReview: async () => { postCalls += 1; },
      retainReviewVerdict: async (entry) => { retained.push(entry as unknown as Record<string, unknown>); },
      markReviewed: async (entry) => { marked.push(entry); },
      runTurn: async () => {
        const now = new Date(Date.now() + 1000).toISOString();
        const body = "Reviewer: carin\nAPPROVE\n\nPosted before shutdown.";
        reviewsOnPr = [{ commitId: HEAD1, body, submittedAt: now, url: "https://github.com/org/repo/pull/48#review-3", authorType: "Bot" }];
        scannerReviews = [{ id: 3, state: "APPROVED", commitId: HEAD1, authorLogin: "carin-bot", authorType: "Bot", url: "", submittedAt: now, body }];
        ac.abort();
        return { finalText: "" };
      },
    });

    for (let i = 0; i < 80 && queue.get(rev.orderId)?.state !== "done" && queue.get(rev.orderId)?.state !== "dropped"; i++) {
      await Bun.sleep(15);
    }
    await stop();

    expect(queue.get(rev.orderId)?.state).toBe("done");
    expect(postCalls).toBe(0);
    expect(marked).toEqual([{ repo: "org/repo", pr: 48, agent: "carin" }]);
    expect(retained).toHaveLength(1);
    expect(retained[0]).toMatchObject({ agent: "carin", repo: "org/repo", number: 48, verdict: "APPROVE" });
  });

  test("cancels aborted review order cleanly when no review has landed (#1104)", async () => {
    const rev = queue.enqueue({
      kind: "review",
      repo: "org/repo",
      prNumber: 49,
      prHead: HEAD1,
      assignee: "carin",
    }).order;

    const ac = new AbortController();
    const marked: Array<{ repo: string; pr: number; agent: string }> = [];
    let postCalls = 0;

    const stop = await createReviewOrderWorkerTick({
      config: makeConfig(repoDir),
      queue,
      workRootBase: join(dir, "work-root"),
      intervalMs: 60_000,
      runOnStart: true,
      signal: ac.signal,
      log: () => {},
      github: {
        pullRequest: async () => ({ headSha: HEAD1, baseRef: "master", state: "open", merged: false, title: "Not landed", body: "", author: "finn-bot" }),
        diff: async () => "diff --git a/d.ts b/d.ts\n",
        issue: async () => ({ title: "", body: "", labels: [] }),
        reviews: async () => [],
      },
      listOpenPrs: async () => [{ repo: "org/repo", number: 49, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false }],
      readPrFeedback: async () => ({ headSha: HEAD1, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 }),
      readPrReviews: async () => [],
      prepareReviewTree: async () => null,
      postReview: async () => { postCalls += 1; },
      markReviewed: async (entry) => { marked.push(entry); },
      runTurn: async () => {
        ac.abort();
        return { finalText: "Reviewer: carin\nAPPROVE\n\nNever landed." };
      },
    });

    for (let i = 0; i < 80 && queue.get(rev.orderId)?.state !== "dropped"; i++) {
      await Bun.sleep(15);
    }
    await stop();

    const settled = queue.get(rev.orderId);
    expect(settled?.state).toBe("dropped");
    expect(settled?.handoffNote).toContain("order cancelled");
    expect(postCalls).toBe(0);
    expect(marked).toHaveLength(0);
  });

  test("falls back to cancelled cleanly when landed check throws after abort (#1104)", async () => {
    const rev = queue.enqueue({
      kind: "review",
      repo: "org/repo",
      prNumber: 50,
      prHead: HEAD1,
      assignee: "carin",
    }).order;

    const ac = new AbortController();
    const marked: Array<{ repo: string; pr: number; agent: string }> = [];
    let postCalls = 0;
    let reviewsFailed = false;

    const stop = await createReviewOrderWorkerTick({
      config: makeConfig(repoDir),
      queue,
      workRootBase: join(dir, "work-root"),
      intervalMs: 60_000,
      runOnStart: true,
      signal: ac.signal,
      log: () => {},
      github: {
        pullRequest: async () => ({ headSha: HEAD1, baseRef: "master", state: "open", merged: false, title: "Read fails on abort", body: "", author: "finn-bot" }),
        diff: async () => "diff --git a/e.ts b/e.ts\n",
        issue: async () => ({ title: "", body: "", labels: [] }),
        reviews: async () => {
          if (ac.signal.aborted) {
            reviewsFailed = true;
            throw new Error("github read aborted");
          }
          return [];
        },
      },
      listOpenPrs: async () => [{ repo: "org/repo", number: 50, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false }],
      readPrFeedback: async () => ({ headSha: HEAD1, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 }),
      readPrReviews: async () => {
        if (ac.signal.aborted) throw new Error("scanner read aborted");
        return [];
      },
      prepareReviewTree: async () => null,
      postReview: async () => { postCalls += 1; },
      markReviewed: async (entry) => { marked.push(entry); },
      runTurn: async () => {
        ac.abort();
        return { finalText: "Reviewer: carin\nAPPROVE\n\nShould not post." };
      },
    });

    for (let i = 0; i < 80 && queue.get(rev.orderId)?.state !== "dropped"; i++) {
      await Bun.sleep(15);
    }
    await stop();

    const settled = queue.get(rev.orderId);
    expect(reviewsFailed).toBe(true);
    expect(settled?.state).toBe("dropped");
    expect(settled?.handoffNote).toContain("order cancelled");
    expect(postCalls).toBe(0);
    expect(marked).toHaveLength(0);
  });
});

describe("review order provider chain and transient failures", () => {
  test("classifies gateway pages and closed sockets as transient, a missing review is not", () => {
    expect(isTransientReviewFailure("anima talk exited 1: ... <title>524: A timeout occurred</title> ... cf-footer-ip")).toBe(true);
    expect(isTransientReviewFailure("anima talk exited 1: The socket connection was closed unexpectedly.")).toBe(true);
    expect(isTransientReviewFailure("anima talk exited 1: fetch failed ECONNRESET")).toBe(true);
    expect(isTransientReviewFailure("anima talk exited 1: Concurrency limit reached: 4 of 4")).toBe(true);
    expect(isTransientReviewFailure("anima talk exited 1: HTTP 502")).toBe(true);
    expect(isTransientReviewFailure("anima talk exited 1: status 503: upstream error")).toBe(true);
    expect(isTransientReviewFailure("anima talk exited 1: statusCode=524")).toBe(true);
    expect(isTransientReviewFailure("anima talk exited 1: request timed out")).toBe(true);
    expect(isTransientReviewFailure("anima talk exited 1: timeout after 30s")).toBe(true);
    expect(isTransientReviewFailure("no-review-written")).toBe(false);
    expect(isTransientReviewFailure("review-not-posted")).toBe(false);
    // Bare numbers and non-transport wording must not send a permanent failure down the retry path.
    expect(isTransientReviewFailure("anima talk exited 1: PR #503 has 429 bytes of diff")).toBe(false);
    expect(isTransientReviewFailure("anima talk exited 1: line 500: TypeError: bad input")).toBe(false);
    expect(isTransientReviewFailure("anima talk exited 1: the reviewer timed out and refused")).toBe(false);
  });

  test("omits provider/model when the worker has no explicit override so the CLI uses the agent's own chain", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anima-review-worker-"));
    const repoDir = makeRepo(dir);
    const queue = WorkOrderQueue.open(join(dir, "orders.db"));
    try {
      const rev = queue.enqueue({
        kind: "review", repo: "org/repo", prNumber: 47, prHead: HEAD1, assignee: "carin",
      }).order;
      const seen: Array<{ provider?: string; model?: string }> = [];
      let scannerReviews: ReviewInfo[] = [];
      const stop = await createReviewOrderWorkerTick({
        config: makeConfig(repoDir),
        queue,
        workRootBase: join(dir, "work-root"),
        intervalMs: 60_000,
        runOnStart: true,
        log: () => {},
        github: {
          pullRequest: async () => ({ headSha: HEAD1, baseRef: "master", state: "open", merged: false, title: "Change", body: "Closes #10", author: "finn-bot" }),
          diff: async () => "diff --git a/a.ts b/a.ts\n+export const x = 1;\n",
          issue: async () => ({ title: "Intent", body: "Body", labels: [] }),
          reviews: async () => [],
          repositoryVisibility: async () => "public",
        },
        listOpenPrs: async () => [{ repo: "org/repo", number: 47, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false }],
        readPrFeedback: async () => ({ headSha: HEAD1, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 }),
        readPrReviews: async () => scannerReviews,
        postReview: async ({ agent, body }) => {
          const now = new Date(Date.now() + 1000).toISOString();
          scannerReviews = [{ id: 1, state: "APPROVED", commitId: HEAD1, authorLogin: `${agent}-bot`, authorType: "Bot", url: "", submittedAt: now, body }];
        },
        runTurn: async ({ provider, model }) => {
          seen.push({ provider, model });
          return { finalText: "Reviewer: carin\nAPPROVE\nNo findings" };
        },
      });
      for (let i = 0; i < 80 && queue.get(rev.orderId)?.state !== "done"; i++) await Bun.sleep(15);
      await stop();
      expect(seen).toHaveLength(1);
      expect(seen[0]!.provider).toBeUndefined();
      expect(seen[0]!.model).toBeUndefined();
      expect(queue.get(rev.orderId)?.state).toBe("done");
    } finally {
      queue.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("empty diff (#1535)", () => {
  let dir = "";
  let repoDir = "";
  let queue: WorkOrderQueue;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "anima-review-empty-"));
    repoDir = makeRepo(dir);
    queue = WorkOrderQueue.open(join(dir, "orders.db"));
  });

  afterEach(() => {
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("an empty diff starts no reviewer turn, ends the order with the reason, and comments once (#1535)", async () => {
    const a = queue.enqueue({ kind: "review", repo: "org/repo", prNumber: 42, prHead: HEAD1 }).order;
    const b = queue.enqueue({ kind: "review", repo: "org/repo", prNumber: 42, prHead: HEAD1 }).order;
    let turns = 0;
    const comments: Array<{ repo: string; pr: number; body: string }> = [];
    const stop = await createReviewOrderWorkerTick({
      config: makeConfig(repoDir),
      queue,
      workRootBase: join(dir, "work-root"),
      intervalMs: 60_000,
      runOnStart: true,
      log: () => {},
      github: {
        pullRequest: async () => ({ headSha: HEAD1, baseRef: "master", state: "open", merged: false, title: "Empty", body: "", author: "finn-bot" }),
        diff: async () => "\n",
        issue: async () => ({ title: "", body: "", labels: [] }),
        reviews: async () => [],
        repositoryVisibility: async () => "public",
      },
      listOpenPrs: async (): Promise<OpenPrCandidate[]> => [
        { repo: "org/repo", number: 42, headSha: HEAD1, authorLogin: "finn-bot", state: "open", merged: false },
      ],
      readPrFeedback: async (): Promise<PrFeedbackSummary> => ({
        headSha: HEAD1, state: "open", merged: false, authorLogin: "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0,
      }),
      readPrReviews: async () => [],
      postReview: async () => {},
      postComment: async ({ repo, pr, body }) => { comments.push({ repo, pr, body }); },
      runTurn: async () => { turns += 1; return { finalText: "APPROVE" }; },
    });
    for (let i = 0; i < 80 && (queue.get(a.orderId)?.state !== "dropped" || queue.get(b.orderId)?.state !== "dropped"); i++) {
      await Bun.sleep(15);
    }
    await stop();
    expect(turns).toBe(0);
    for (const o of [a, b]) {
      expect(queue.get(o.orderId)?.state).toBe("dropped");
      expect(queue.get(o.orderId)?.handoffNote).toContain(EMPTY_DIFF_REASON);
    }
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("no changed files");
    expect(queue.reviewEmptyDiffHeld({ repo: "org/repo", prNumber: 42, prHead: HEAD1 })).toBe(true);
  });
});
