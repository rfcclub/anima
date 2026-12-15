import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkOrderQueue } from "../../src/work/order-queue";
import { startWorkOrderWorkerTick } from "../../src/work/order-production";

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
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-order-concurrency-"));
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

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A session that blocks until released, so the test controls how long each order "runs". */
function gatedSessions() {
  const started: string[] = [];
  const gates = new Map<string, () => void>();
  let active = 0;
  let peak = 0;
  const runSession = async ({ order }: { order: { orderId: string; assignee: string | null } }) => {
    started.push(order.assignee ?? "?");
    active += 1;
    peak = Math.max(peak, active);
    await new Promise<void>((resolve) => gates.set(order.orderId, resolve));
    active -= 1;
    return { status: "error" as const, reason: "test session ends" };
  };
  return {
    started,
    runSession,
    release: (orderId: string) => gates.get(orderId)?.(),
    releaseAll: () => { for (const g of gates.values()) g(); },
    peak: () => peak,
  };
}

function enqueueFor(agent: string, issue: number) {
  return queue.enqueue({ kind: "implement", repo: "org/anima", issue, assignee: agent }).order;
}

function startTick(s: ReturnType<typeof gatedSessions>, agents: string[], concurrency?: number) {
  return startWorkOrderWorkerTick({
    queue,
    agents,
    workRootBase,
    resolveRepoSource: () => originDir,
    runOnStart: true,
    intervalMs: 60_000,
    ...(concurrency !== undefined ? { concurrency } : {}),
    runSession: s.runSession as never,
  });
}

describe("work order worker concurrency, slice 2 (#935)", () => {
  test("[CC-1] up to N agents run an order in the same tick, the rest wait", async () => {
    const s = gatedSessions();
    for (const [i, a] of ["a", "b", "c", "d"].entries()) enqueueFor(a, 100 + i);
    const stop = startTick(s, ["a", "b", "c", "d"], 3);
    await wait(400);
    expect(s.started.length).toBe(3);
    expect(s.peak()).toBe(3);
    s.releaseAll();
    await wait(50);
    s.releaseAll();
    await stop();
  });

  test("[CC-2] one agent never runs two orders at once", async () => {
    const s = gatedSessions();
    enqueueFor("a", 201);
    enqueueFor("a", 202);
    const stop = startTick(s, ["a", "b"], 4);
    await wait(400);
    expect(s.started).toEqual(["a"]);
    s.releaseAll();
    await wait(50);
    s.releaseAll();
    await stop();
  });

  test("[CC-3] a finished order frees its slot without waiting for the next tick", async () => {
    const s = gatedSessions();
    const [oa] = ["a", "b", "c"].map((a, i) => enqueueFor(a, 300 + i));
    const stop = startTick(s, ["a", "b", "c"], 2);
    await wait(400);
    expect(s.started.length).toBe(2);
    s.release(oa!.orderId);
    await wait(400);
    expect(s.started.length).toBe(3);
    expect(s.peak()).toBe(2);
    s.releaseAll();
    await wait(50);
    s.releaseAll();
    await stop();
  });

  test("[CC-4] without a concurrency option the tick stays sequential", async () => {
    const s = gatedSessions();
    enqueueFor("a", 401);
    enqueueFor("b", 402);
    const stop = startTick(s, ["a", "b"]);
    await wait(400);
    expect(s.started.length).toBe(1);
    expect(s.peak()).toBe(1);
    s.releaseAll();
    await wait(50);
    s.releaseAll();
    await stop();
  });

  test("[CC-5] an invalid concurrency is clamped to one, and stop waits for every running order", async () => {
    const s = gatedSessions();
    enqueueFor("a", 501);
    enqueueFor("b", 502);
    const stop = startTick(s, ["a", "b"], 0);
    await wait(400);
    expect(s.peak()).toBe(1);
    let stopped = false;
    const stopping = stop().then(() => { stopped = true; });
    await wait(50);
    expect(stopped).toBe(false);
    s.releaseAll();
    await stopping;
    expect(stopped).toBe(true);
  });

  test("[CC-6] a session that throws frees its slot and does not stop the others", async () => {
    const logs: string[] = [];
    enqueueFor("a", 601);
    enqueueFor("b", 602);
    const s = gatedSessions();
    const stop = startWorkOrderWorkerTick({
      queue,
      agents: ["a", "b"],
      workRootBase,
      resolveRepoSource: () => originDir,
      runOnStart: true,
      intervalMs: 60_000,
      concurrency: 2,
      log: (_level, msg) => { logs.push(msg); },
      runSession: (async (input: { order: { assignee: string | null; orderId: string } }) => {
        if (input.order.assignee === "a") throw new Error("boom");
        return s.runSession(input);
      }) as never,
    });
    await wait(400);
    expect(s.started).toEqual(["b"]);
    s.releaseAll();
    await stop();
  });
});

describe("order concurrency setting (#935)", () => {
  test("[CC-7] the default is 4, the environment can change it, nonsense falls back to 4", async () => {
    const { orderConcurrencyFromEnv, DEFAULT_ORDER_CONCURRENCY } = await import("../../src/work/production");
    expect(DEFAULT_ORDER_CONCURRENCY).toBe(4);
    expect(orderConcurrencyFromEnv({})).toBe(4);
    expect(orderConcurrencyFromEnv({ ANIMA_WORK_ORDER_CONCURRENCY: "2" })).toBe(2);
    expect(orderConcurrencyFromEnv({ ANIMA_WORK_ORDER_CONCURRENCY: "0" })).toBe(4);
    expect(orderConcurrencyFromEnv({ ANIMA_WORK_ORDER_CONCURRENCY: "many" })).toBe(4);
  });
});
