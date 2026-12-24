import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activityIntervalFromEnv, AgentActivityTracker, DEFAULT_ACTIVITY_INTERVAL_MS, type ActivityOrder } from "../../src/mesh-a2a/agent-activity";
import { WorkOrderQueue } from "../../src/work/order-queue";
import { runNextWorkOrder } from "../../src/work/order-runner";
import { SANDBOX_BINARY } from "../../src/work/sandbox";

let clock: number;
let tracker: AgentActivityTracker;
beforeEach(() => {
  clock = 1_700_000_000_000;
  tracker = new AgentActivityTracker(() => clock);
});

const order: ActivityOrder = { orderId: "ord_abc123", kind: "implement", repo: "org/anima", issue: 7, attempt: 1 };

describe("agent activity (#1314)", () => {
  test("with no evidence the state is unknown", () => {
    expect(tracker.snapshot("finn")).toBeUndefined();
  });

  test("a turn start reports working and its end reports turn_ended", () => {
    tracker.turnStarted("finn");
    expect(tracker.snapshot("finn")).toMatchObject({ version: 1, activity: "turn_active", state: "working", seq: 1 });
    clock += 5;
    tracker.turnEnded("finn");
    expect(tracker.snapshot("finn")).toMatchObject({ activity: "turn_ended", state: "completed", seq: 2 });
  });

  test("overlapping turns stay working until the last one ends; an extra end never goes below idle", () => {
    tracker.turnStarted("finn");
    tracker.turnStarted("finn");
    tracker.turnEnded("finn");
    expect(tracker.snapshot("finn")?.state).toBe("working");
    tracker.turnEnded("finn");
    tracker.turnEnded("finn");
    tracker.turnStarted("finn");
    expect(tracker.snapshot("finn")?.state).toBe("working");
  });

  test("a claimed order reports working with repository, issue, order and attempt only", () => {
    tracker.claimed("finn", order);
    const snap = tracker.snapshot("finn")!;
    expect(snap).toMatchObject({ activity: "issue_accepted", state: "working", repo: "org/anima", issue: 7, order: "ord_abc123", attempt: 1 });
    expect(Object.keys(snap).sort()).toEqual(["activity", "attempt", "issue", "observed_at", "order", "repo", "seq", "since", "state", "version"]);
  });

  test("a turn inside a claimed order keeps the order and does not bump seq", () => {
    tracker.claimed("finn", order);
    const before = tracker.snapshot("finn")!;
    tracker.turnStarted("finn");
    tracker.turnEnded("finn");
    expect(tracker.snapshot("finn")).toBe(before);
  });

  test("finish reports completed; release reports available (idle); a review order reports review", () => {
    tracker.claimed("finn", order);
    tracker.finished("finn");
    expect(tracker.snapshot("finn")).toMatchObject({ activity: "completed", state: "completed" });
    tracker.claimed("finn", { ...order, orderId: "ord_rev", kind: "review", prNumber: 9 });
    expect(tracker.snapshot("finn")).toMatchObject({ activity: "review", pr: 9, order: "ord_rev" });
    tracker.released("finn");
    expect(tracker.snapshot("finn")).toMatchObject({ activity: "available", state: "idle" });
    expect(tracker.snapshot("finn")!.order).toBeUndefined();
  });

  test("a handed-off order keeps the agent working under its continuation order", () => {
    tracker.claimed("finn", order);
    tracker.handedOff("finn", { ...order, orderId: "ord_cont", attempt: 2 });
    // Still carried: working, and the snapshot names the continuation order rather than the finished one.
    expect(tracker.snapshot("finn")).toMatchObject({ activity: "issue_accepted", state: "working", order: "ord_cont", attempt: 2 });
  });

  test("seq and observed_at rise on every change", () => {
    tracker.turnStarted("finn");
    const a = tracker.snapshot("finn")!;
    tracker.turnEnded("finn");
    const b = tracker.snapshot("finn")!;
    expect(b.seq).toBe(a.seq + 1);
    expect(b.observed_at).toBeGreaterThan(a.observed_at);
  });

  test("a restart during a turn leaves no evidence, never working", async () => {
    tracker.turnStarted("finn");
    expect(tracker.snapshot("finn")?.state).toBe("working");
    // The process dies: a new process starts with a new tracker.
    const restarted = new AgentActivityTracker(() => clock);
    expect(restarted.snapshot("finn")).toBeUndefined();
    tracker.restart("finn");
    expect(tracker.snapshot("finn")).toBeUndefined();
  });

  test("a turn that throws still ends", async () => {
    await expect(tracker.trackTurn("finn", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(tracker.snapshot("finn")?.activity).toBe("turn_ended");
  });

  test("fields that do not pass the bounded checks are left out, never sent", () => {
    tracker.claimed("finn", { orderId: "../../etc/passwd", kind: "implement", repo: "/Users/me/secret path", issue: 3, attempt: 1 });
    const snap = tracker.snapshot("finn")!;
    expect(snap).toMatchObject({ activity: "issue_accepted", state: "working" });
    for (const key of ["repo", "issue", "pr", "order", "attempt"]) expect(snap).not.toHaveProperty(key);
  });

  test("agents are tracked apart", () => {
    tracker.turnStarted("finn");
    expect(tracker.snapshot("cleo")).toBeUndefined();
  });
});

describe("report interval (#1314)", () => {
  test("defaults to 60 s, accepts a configured value, and ignores a value out of range", () => {
    expect(activityIntervalFromEnv({})).toBe(DEFAULT_ACTIVITY_INTERVAL_MS);
    expect(DEFAULT_ACTIVITY_INTERVAL_MS).toBe(60_000);
    expect(activityIntervalFromEnv({ ANIMA_MESH_ACTIVITY_INTERVAL_MS: "30000" })).toBe(30_000);
    expect(activityIntervalFromEnv({ ANIMA_MESH_ACTIVITY_INTERVAL_MS: "5" })).toBe(60_000);
    expect(activityIntervalFromEnv({ ANIMA_MESH_ACTIVITY_INTERVAL_MS: "999999999" })).toBe(60_000);
    expect(activityIntervalFromEnv({ ANIMA_MESH_ACTIVITY_INTERVAL_MS: "soon" })).toBe(60_000);
  });
});

describe("order runner reports to the activity sink (#1314)", () => {
  let dir: string;
  let queue: WorkOrderQueue;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "anima-activity-"));
    queue = WorkOrderQueue.open(join(dir, "work.db"));
  });
  afterEach(() => {
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("claim then release when the order is dropped; nothing when the queue is empty", async () => {
    const calls: string[] = [];
    const sink = {
      claimed: (agent: string, o: ActivityOrder) => calls.push(`claimed:${agent}:${o.orderId}:${o.attempt}`),
      released: (agent: string) => calls.push(`released:${agent}`),
      finished: (agent: string) => calls.push(`finished:${agent}`),
    };
    const base = {
      agent: "finn", queue, workRootBase: join(dir, "work"), resolveRepoSource: () => join(dir, "missing-origin"),
      runSession: async () => ({ status: "done" as const }), activity: sink,
    };
    expect((await runNextWorkOrder(base)).status).toBe("empty");
    expect(calls).toEqual([]);
    const ord = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 11, assignee: "finn" }).order;
    const res = await runNextWorkOrder(base);
    expect(res.status).toBe("dropped");
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatch(new RegExp(`^claimed:finn:${ord.orderId}:\\d+$`));
    expect(calls[1]).toBe("released:finn");
  });

  test.skipIf(!existsSync(SANDBOX_BINARY))("a handed-off order keeps the agent holding its continuation order", async () => {
    const calls: string[] = [];
    const sink = {
      claimed: (agent: string, o: ActivityOrder) => calls.push(`claimed:${agent}:${o.orderId}`),
      handedOff: (agent: string, o: ActivityOrder) => calls.push(`handed-off:${agent}:${o.orderId}`),
      released: (agent: string) => calls.push(`released:${agent}`),
      finished: (agent: string) => calls.push(`finished:${agent}`),
    };
    // A handed-off order needs a real workspace, so the test needs a bare origin and the write sandbox.
    const gitIn = (cwd: string, args: string[]): string => {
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
    };
    const originDir = join(dir, "origin.git");
    const seedDir = join(dir, "seed");
    mkdirSync(seedDir, { recursive: true });
    gitIn(seedDir, ["init", "-b", "master"]);
    writeFileSync(join(seedDir, "README.md"), "# Seed\n", "utf-8");
    gitIn(seedDir, ["add", "README.md"]);
    gitIn(seedDir, ["commit", "-m", "initial"]);
    gitIn(dir, ["clone", "--bare", seedDir, originDir]);
    const ord = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 12, assignee: "finn" }).order;
    const res = await runNextWorkOrder({
      agent: "finn", queue, workRootBase: join(dir, "work"), resolveRepoSource: () => originDir,
      runSession: async () => ({ status: "limit", agentNote: "half done", reason: "max_reached" }),
      activity: sink,
    });
    expect(res.status).toBe("handed-off");
    if (res.status !== "handed-off") throw new Error("expected handed-off");
    expect(calls[0]).toBe(`claimed:finn:${ord.orderId}`);
    // The agent still carries the continuation order: handed off, never released.
    expect(calls[1]).toBe(`handed-off:finn:${res.next.orderId}`);
    expect(calls).not.toContain("released:finn");
  });
});

describe("activity laws (gdp-wired)", () => {
  const bin = join("node_modules", ".bin", "gdp-wired");
  const root = join(import.meta.dir, "..", "..");
  const check = (file: string) => {
    const run = Bun.spawnSync([bin, "check", "--no-propose", file], { cwd: root, stdout: "pipe", stderr: "pipe" });
    return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
  };
  const installed = existsSync(join(root, bin));

  test.skipIf(!installed)("the real rules prove all thirteen laws", () => {
    const res = check("src/mesh-a2a/agent-activity-rules.ts");
    expect(res.out).toContain("13 of 13 stated laws proven");
    expect(res.code).toBe(0);
  }, 60_000);

  test.skipIf(!installed)("negative control: a restart that keeps turns, a handoff that releases the order and a level without evidence are refused", () => {
    const res = check("test/fixtures/gdp/agent-activity-broken.ts");
    expect(res.out).toContain("3 broken");
    expect(res.code).toBe(1);
  }, 60_000);
});
