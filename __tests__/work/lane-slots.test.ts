import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkOrderQueue } from "../../src/work/order-queue";
import { startWorkOrderWorkerTick } from "../../src/work/order-production";
import { laneSlotKey, nextRunning, claimAt, slotsForKey } from "../../src/work/lane-slots";
import { createLaneSlotReloader, readLaneSlotEnv } from "../../src/work/lane-slot-reload";
import { parseLaneProviders, resolveLaneSlots, type LaneProvider } from "../../src/work/lane-providers";

let dir: string;
let originDir: string;
let workRootBase: string;
let queue: WorkOrderQueue;

function gitIn(cwd: string, args: string[]): void {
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
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-lane-slots-"));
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

const until = async (cond: () => boolean, ms = 3000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !cond()) await Bun.sleep(10);
};

describe("slot accounting rule (#1334)", () => {
  test("a claim below the cap takes the slot and a claim at the cap starts nothing", () => {
    expect(nextRunning(0, 2, "claim")).toBe(1);
    expect(nextRunning(1, 2, "claim")).toBe(2);
    expect(nextRunning(2, 2, "claim")).toBe(2);
    expect(nextRunning(3, 2, "claim")).toBe(3);
  });

  test("a finish frees one slot and never goes below zero", () => {
    expect(nextRunning(2, 2, "finish")).toBe(1);
    expect(nextRunning(1, 2, "finish")).toBe(0);
    expect(nextRunning(0, 2, "finish")).toBe(0);
  });

  test("two entries naming one provider and model share one cap", () => {
    const lanes: LaneProvider[] = [
      { provider: "p1", model: "m1", slots: 2 },
      { provider: "p1", model: "m1", slots: 1 },
      { provider: "p2", model: "m2", slots: 1 },
    ];
    expect(slotsForKey(laneSlotKey(lanes[0]!), lanes)).toBe(3);
    expect(slotsForKey(laneSlotKey(lanes[2]!), lanes)).toBe(1);
  });
});

describe("changing provider slots at run time (#1334)", () => {
  test("a slot-list change applies to the next claim and orders already running finish on their slot", async () => {
    const first = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 10, assignee: "a1" }).order;
    const second = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 11, assignee: "a2" }).order;
    const third = queue.enqueue({ kind: "implement", repo: "org/anima", issue: 12, assignee: "a3" }).order;
    const used: string[] = [];
    const releases: Array<() => void> = [];
    const stop = startWorkOrderWorkerTick({
      queue,
      agents: ["a1", "a2", "a3"],
      lanes: [{ provider: "p1", model: "m1", slots: 1 }],
      workRootBase,
      resolveRepoSource: () => originDir,
      runOnStart: true,
      intervalMs: 60_000,
      runSession: async ({ order, lane }) => {
        used.push(`${order.orderId}:${lane!.provider}/${lane!.model}`);
        if (order.orderId === first.orderId) await new Promise<void>((r) => releases.push(r));
        return { status: "done", prNumber: 92, prHead: "f".repeat(40) };
      },
    });
    await until(() => used.length >= 1);
    expect(used[0]).toBe(`${first.orderId}:p1/m1`);

    // The operator moves the single slot from p1 to p2 while the first order is still running.
    stop.setLaneProviders([{ provider: "p2", model: "m2", slots: 1 }]);
    await Bun.sleep(50);
    // The running order still holds the only slot of its provider, and nothing new started on p2 while it runs.
    expect(used).toHaveLength(1);

    releases.splice(0).forEach((r) => r());
    await until(() => used.length >= 2);
    // The next claim reads the new list, whichever order the queue hands out.
    expect(used[1]).toMatch(/^ord_[0-9a-f]+:p2\/m2$/);
    expect(used[1]).not.toBe(`${first.orderId}:p1/m1`);

    releases.splice(0).forEach((r) => r());
    await until(() => used.length >= 3);
    releases.splice(0).forEach((r) => r());
    await until(() => queue.get(third.orderId)?.state === "done");
    await stop();

    expect(used.filter((u) => u.endsWith("p1/m1"))).toHaveLength(1);
    expect(used.filter((u) => u.endsWith("p2/m2"))).toHaveLength(2);
  });

  test("a slot change after stop has begun starts no new order", async () => {
    queue.enqueue({ kind: "implement", repo: "org/anima", issue: 70, assignee: "a1" });
    queue.enqueue({ kind: "implement", repo: "org/anima", issue: 71, assignee: "a2" });
    const started: string[] = [];
    const releases: Array<() => void> = [];
    const stop = startWorkOrderWorkerTick({
      queue,
      agents: ["a1", "a2"],
      lanes: [{ provider: "p1", model: "m1", slots: 1 }],
      workRootBase,
      resolveRepoSource: () => originDir,
      runOnStart: true,
      intervalMs: 60_000,
      runSession: async ({ order }) => {
        started.push(order.orderId);
        await new Promise<void>((r) => releases.push(r));
        return { status: "done", prNumber: 92, prHead: "f".repeat(40) };
      },
    });
    await until(() => started.length >= 1);
    expect(started).toHaveLength(1);

    // A reloader poll that lands after shutdown began must not start a second order: `stop` waits for it to end.
    const stopping = stop();
    stop.setLaneProviders([{ provider: "p1", model: "m1", slots: 2 }]);
    await Bun.sleep(50);
    expect(started).toHaveLength(1);

    releases.splice(0).forEach((r) => r());
    await stopping;
    expect(started).toHaveLength(1);
  });

  test("a shrink keeps the running sessions counted and starts no claim above the new cap", async () => {
    const agents = ["a1", "a2", "a3"];
    agents.forEach((agent, i) => queue.enqueue({ kind: "implement", repo: "org/anima", issue: 40 + i, assignee: agent }));
    const used: string[] = [];
    const releases: Array<() => void> = [];
    let runningNow = 0;
    let peak = 0;
    const stop = startWorkOrderWorkerTick({
      queue,
      agents,
      lanes: [{ provider: "p1", model: "m1", slots: 2 }],
      workRootBase,
      resolveRepoSource: () => originDir,
      runOnStart: true,
      intervalMs: 60_000,
      runSession: async ({ lane }) => {
        used.push(`${lane!.provider}/${lane!.model}`);
        runningNow += 1;
        peak = Math.max(peak, runningNow);
        try {
          await new Promise<void>((r) => releases.push(r));
        } finally {
          runningNow -= 1;
        }
        return { status: "done", prNumber: 92, prHead: "f".repeat(40) };
      },
    });
    await until(() => used.length >= 2);
    expect(used).toHaveLength(2);

    // Shrink to one slot: the two running sessions finish on their slot and nothing new starts until both end.
    stop.setLaneProviders([{ provider: "p1", model: "m1", slots: 1 }]);
    await Bun.sleep(50);
    expect(used).toHaveLength(2);

    releases.splice(0, 1).forEach((r) => r());
    await Bun.sleep(50);
    // One session still runs on the slot, which is now at its cap of one: the third order must not start.
    expect(used).toHaveLength(2);

    releases.splice(0).forEach((r) => r());
    await until(() => used.length >= 3);
    releases.splice(0).forEach((r) => r());
    await until(() => queue.list({ lane: "work", state: "done" }).length === 3);
    await stop();

    expect(peak).toBe(2);
    expect(used).toHaveLength(3);
  });

  test("an invalid value is refused and the previous slots stay in use", async () => {
    const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
    let applied: LaneProvider[] | undefined;
    let env: Record<string, string | undefined> = {
      ANIMA_WORK_ORDER_PROVIDERS: "p1:m1:1",
    };
    const reloader = createLaneSlotReloader({
      initial: { lanes: [{ provider: "p1", model: "m1", slots: 1 }] },
      readEnv: () => env,
      resolve: (values) => resolveLaneSlots(values, {
        create: async ({ type }) => {
          if (type !== "p1" && type !== "p2") throw new Error(`unsupported provider type: ${type}`);
          return {};
        },
      }),
      apply: (next) => {
        applied = next.lanes;
      },
      log: (level, msg, fields) => logs.push({ level, msg, ...(fields ? { fields } : {}) }),
    });

    // An unknown provider is refused as a whole: the slots in use stay.
    env = { ANIMA_WORK_ORDER_PROVIDERS: "typo:m1:1" };
    expect(await reloader.poll()).toBe("refused");
    expect(applied).toBeUndefined();
    expect(logs.at(-1)).toMatchObject({
      level: "error",
      msg: "order lane slot change refused; keeping the current slots",
    });
    expect(String(logs.at(-1)!.fields!.error)).toContain("typo");

    // A value that does not parse is refused too, and a repeat poll of the same bad value reports nothing new.
    env = { ANIMA_WORK_ORDER_PROVIDERS: "p1:m1:0" };
    expect(await reloader.poll()).toBe("refused");
    expect(await reloader.poll()).toBe("unchanged");
    expect(applied).toBeUndefined();
    expect(logs).toHaveLength(2);

    // A valid value is applied and logged with the resulting slot list.
    env = { ANIMA_WORK_ORDER_PROVIDERS: "p2:m2:2" };
    expect(await reloader.poll()).toBe("applied");
    expect(applied).toEqual([{ provider: "p2", model: "m2", slots: 2 }]);
  });

  test("a cosmetic edit of the slot value keeps the slots and reports once that nothing moved", async () => {
    const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
    let applied = 0;
    let env: Record<string, string | undefined> = { ANIMA_WORK_ORDER_PROVIDERS: "p1:m1:1" };
    const reloader = createLaneSlotReloader({
      initial: { lanes: [{ provider: "p1", model: "m1", slots: 1 }] },
      readEnv: () => env,
      resolve: (values) => resolveLaneSlots(values, { create: async () => ({}) }),
      apply: () => {
        applied += 1;
      },
      log: (level, msg, fields) => logs.push({ level, msg, ...(fields ? { fields } : {}) }),
    });

    // Spacing around the same entry: the fingerprint advances, the slots do not change, and the edit is not dropped
    // without a word.
    env = { ANIMA_WORK_ORDER_PROVIDERS: " p1:m1:1 " };
    expect(await reloader.poll()).toBe("unchanged");
    expect(applied).toBe(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      level: "info",
      msg: "order lane slot change resolved to the same slots",
      fields: { slots: "p1/m1=1" },
    });
    // The same value again is not reported a second time.
    expect(await reloader.poll()).toBe("unchanged");
    expect(logs).toHaveLength(1);
  });

  test("the parser at run time is the same parser as at start", () => {
    const raw = " p1:org/model-2:free:4 , p2:m2:1 ";
    expect(parseLaneProviders(raw)).toEqual({
      lanes: [
        { provider: "p1", model: "org/model-2:free", slots: 4 },
        { provider: "p2", model: "m2", slots: 1 },
      ],
    });
    expect(parseLaneProviders("p1:m1:0")).toEqual({ error: expect.any(String) });
  });

  test("an env-file line wins over the process value, and a missing line keeps the process value", () => {
    const envFile = join(dir, "anima.env");
    writeFileSync(envFile, 'ANIMA_WORK_ORDER_PROVIDERS="p2:m2:2"\n', "utf-8");
    const env = { ANIMA_ENV_FILE: envFile, ANIMA_WORK_ORDER_PROVIDERS: "p1:m1:1" };
    expect(readLaneSlotEnv(env).ANIMA_WORK_ORDER_PROVIDERS).toBe("p2:m2:2");

    // A deployment that names the slots in its service unit instead of the file keeps its process value.
    writeFileSync(envFile, "# no slots\n", "utf-8");
    expect(readLaneSlotEnv(env).ANIMA_WORK_ORDER_PROVIDERS).toBe("p1:m1:1");
  });
});

describe("slot accounting laws (gdp-wired)", () => {
  const bin = join("node_modules", ".bin", "gdp-wired");
  const root = join(import.meta.dir, "..", "..");
  const check = (file: string) => {
    const run = Bun.spawnSync([bin, "check", "--no-propose", file], { cwd: root, stdout: "pipe", stderr: "pipe" });
    return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
  };
  const installed = existsSync(join(root, bin));

  test.skipIf(!installed)("the real slot rule proves all its laws", () => {
    const res = check("src/work/lane-slots.ts");
    expect(res.out).toContain("7 of 7 stated laws proven");
    expect(res.code).toBe(0);
  }, 60_000);

  test.skipIf(!installed)("negative control: a claim above the cap and a finish that goes below zero are refused", () => {
    const res = check("test/fixtures/gdp/lane-slots-broken.ts");
    expect(res.out).toContain("2 broken");
    expect(res.code).toBe(1);
  }, 60_000);

  test.skipIf(!installed)("negative control: a resting slot and a slot at its cap that still take a claim are refused", () => {
    const res = check("test/fixtures/gdp/slot-rest-broken.ts");
    expect(res.out).toContain("broken");
    expect(res.code).toBe(1);
  }, 60_000);

  test("a Kiro review slot with no allow-list is told apart from one with a list, and rests only after a failure", () => {
    const any = { kind: "kiro" as const, provider: "kiro", model: "auto", slots: 1, anyRepo: true };
    const listed = { kind: "kiro" as const, provider: "kiro", model: "auto", slots: 1, repos: ["a/b"] };
    expect(laneSlotKey(any)).not.toBe(laneSlotKey(listed));
    expect(claimAt(0, 1, 0, 100)).toBe(1);
    expect(claimAt(0, 1, 200, 100)).toBe(0);
    expect(claimAt(1, 1, 0, 100)).toBe(1);
  });
});
