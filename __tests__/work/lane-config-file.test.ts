import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkOrderQueue } from "../../src/work/order-queue";
import { startWorkOrderWorkerTick, type WorkOrderWorkerHandle } from "../../src/work/order-production";
import {
  createLaneConfigReloader,
  loadLaneConfig,
  parseLaneConfig,
  resolveLaneConfigFile,
  type LaneName,
} from "../../src/work/lane-config-file";
import type { LaneProvider } from "../../src/work/lane-providers";

const HEAD = "a".repeat(40);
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
  dir = mkdtempSync(join(tmpdir(), "anima-lane-config-"));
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

const known = new Set(["pa", "pb", "pc"]);
const create = async (cfg: { type: string; model: string }): Promise<unknown> => {
  if (!known.has(cfg.type)) throw new Error(`unsupported provider type: ${cfg.type}`);
  return {};
};

function fileText(review: Array<Record<string, unknown>>): string {
  return JSON.stringify({ review });
}

/** A review-lane worker over `agents`, with the lane file held in memory and polled by hand. */
function reviewLane(agents: string[], initialText: string) {
  let text: string | null = initialText;
  const logs: Array<{ level: string; msg: string }> = [];
  const used: string[] = [];
  const releases: Array<() => void> = [];
  const hold = { value: false };
  let running = 0;
  let peak = 0;
  const parsed = parseLaneConfig(initialText);
  if ("error" in parsed) throw new Error(parsed.error);
  const stop: WorkOrderWorkerHandle = startWorkOrderWorkerTick({
    queue,
    agents,
    lane: "review",
    lanes: parsed.review!,
    workRootBase,
    resolveRepoSource: () => originDir,
    runOnStart: true,
    intervalMs: 100,
    runSession: async ({ lane }) => {
      used.push(`${lane!.provider}/${lane!.model}`);
      running += 1;
      peak = Math.max(peak, running);
      try {
        if (hold.value) await new Promise<void>((r) => releases.push(r));
      } finally {
        running -= 1;
      }
      return { status: "done", prNumber: 1, prHead: HEAD };
    },
  });
  const reloader = createLaneConfigReloader({
    lane: "review",
    path: "/operator/lanes.json",
    initial: parsed.review,
    create,
    readText: () => text,
    apply: (next) => stop.setLaneProviders(next),
    log: (level, msg) => logs.push({ level, msg }),
  });
  return {
    stop,
    reloader,
    logs,
    used,
    releases,
    hold,
    peak: () => peak,
    write: (next: string | null) => { text = next; },
  };
}

let pr = 100;
const enqueueReview = (agent: string) =>
  queue.enqueue({ kind: "review", repo: "org/anima", prNumber: pr++, prHead: HEAD, assignee: agent }).order;

describe("lane file parsing (#1358)", () => {
  test("orders entries by priority, highest first, and keeps file order between equals", () => {
    const parsed = parseLaneConfig(JSON.stringify({
      work: [{ provider: "pa", model: "m", slots: 1 }, { provider: "pb", model: "m", slots: 2, priority: 5 }, { provider: "pc", model: "m", slots: 1 }],
      review: [{ provider: "pc", model: "m", slots: 1, priority: -1 }, { provider: "pa", model: "m", slots: 1 }],
    }));
    if ("error" in parsed) throw new Error(parsed.error);
    expect(parsed.work!.map((l) => `${l.provider}=${l.slots}`)).toEqual(["pb=2", "pa=1", "pc=1"]);
    expect(parsed.review!.map((l) => l.provider)).toEqual(["pa", "pc"]);
  });

  test.each([
    ["not json", "{"],
    ["no lane", "{}"],
    ["an unknown lane", JSON.stringify({ triage: [{ provider: "pa", model: "m", slots: 1 }] })],
    ["an empty list", JSON.stringify({ review: [] })],
    ["a zero count", JSON.stringify({ review: [{ provider: "pa", model: "m", slots: 0 }] })],
    ["a fractional count", JSON.stringify({ review: [{ provider: "pa", model: "m", slots: 1.5 }] })],
    ["a stray field", JSON.stringify({ review: [{ provider: "pa", model: "m", slots: 1, token: "x" }] })],
    ["a bad priority", JSON.stringify({ review: [{ provider: "pa", model: "m", slots: 1, priority: "high" }] })],
    ["too many slots", JSON.stringify({ review: [{ provider: "pa", model: "m", slots: 33 }] })],
    ["one good lane and one bad lane", JSON.stringify({ work: [{ provider: "pa", model: "m", slots: 1 }], review: [{ provider: "pa" }] })],
  ])("refuses %s as a whole", (_name, text) => {
    expect("error" in parseLaneConfig(text)).toBe(true);
  });

  test("the file path comes from ANIMA_LANES_FILE, else the anima home", () => {
    expect(resolveLaneConfigFile({ ANIMA_LANES_FILE: "/x/lanes.json" })).toBe("/x/lanes.json");
    expect(resolveLaneConfigFile({ ANIMA_HOME: "/h" })).toBe("/h/lanes.json");
  });

  test("an unknown provider refuses the file and an absent file is not an error", async () => {
    const path = join(dir, "lanes.json");
    expect(await loadLaneConfig(path, { create })).toBeNull();
    writeFileSync(path, fileText([{ provider: "nope", model: "m", slots: 1 }]));
    const loaded = await loadLaneConfig(path, { create });
    expect(loaded && "error" in loaded ? loaded.error : "").toContain("unknown provider nope");
  });
});

describe("changing the review lane at run time (#1358)", () => {
  test("the next claim follows new providers and priority", async () => {
    const lane = reviewLane(["r1", "r2"], fileText([
      { provider: "pa", model: "m", slots: 1 },
      { provider: "pb", model: "m", slots: 1, priority: 5 },
    ]));
    enqueueReview("r1");
    await until(() => lane.used.length >= 1);
    expect(lane.used).toEqual(["pb/m"]);

    // Priority flips and a new provider appears.
    lane.write(fileText([
      { provider: "pb", model: "m", slots: 1 },
      { provider: "pa", model: "m", slots: 1, priority: 9 },
      { provider: "pc", model: "m", slots: 1, priority: 20 },
    ]));
    expect(await lane.reloader.poll()).toBe("applied");
    enqueueReview("r2");
    await until(() => lane.used.length >= 2);
    expect(lane.used[1]).toBe("pc/m");
    expect(lane.logs.some((l) => l.msg === "review lane providers changed")).toBe(true);
    await lane.stop();
  });

  test("the next claim follows new lane counts, and a shrink stops no running session", async () => {
    const lane = reviewLane(["r1", "r2", "r3", "r4"], fileText([{ provider: "pa", model: "m", slots: 3 }]));
    lane.hold.value = true;
    for (const a of ["r1", "r2", "r3", "r4"]) enqueueReview(a);
    await until(() => lane.used.length >= 3);
    await Bun.sleep(50);
    expect(lane.used).toHaveLength(3);

    lane.write(fileText([{ provider: "pa", model: "m", slots: 1 }]));
    expect(await lane.reloader.poll()).toBe("applied");
    lane.releases.splice(0, 1).forEach((r) => r());
    await Bun.sleep(250);
    // Two sessions still run on a slot that now allows one: the fourth order waits and nothing was killed.
    expect(lane.used).toHaveLength(3);
    expect(lane.peak()).toBe(3);

    lane.releases.splice(0).forEach((r) => r());
    await until(() => lane.used.length >= 4);
    expect(lane.used).toHaveLength(4);
    lane.hold.value = false;
    lane.releases.splice(0).forEach((r) => r());
    await lane.stop();
  });

  test("an invalid file leaves the previous settings in use and logs the error", async () => {
    const lane = reviewLane(["r1", "r2"], fileText([{ provider: "pa", model: "m", slots: 1 }]));
    const bad = [
      "{ not json",
      fileText([{ provider: "pb", model: "m", slots: 0 }]),
      fileText([{ provider: "ghost", model: "m", slots: 2 }]),
    ];
    for (const text of bad) {
      lane.write(text);
      expect(await lane.reloader.poll()).toBe("refused");
    }
    expect(lane.logs.filter((l) => l.level === "error")).toHaveLength(3);
    enqueueReview("r1");
    await until(() => lane.used.length >= 1);
    expect(lane.used).toEqual(["pa/m"]);
    await lane.stop();
  });

  test("an invalid file is reported once, not on every poll", async () => {
    const lane = reviewLane(["r1"], fileText([{ provider: "pa", model: "m", slots: 1 }]));
    lane.write("{ not json");
    expect(await lane.reloader.poll()).toBe("refused");
    expect(await lane.reloader.poll()).toBe("unchanged");
    expect(lane.logs.filter((l) => l.level === "error")).toHaveLength(1);
    await lane.stop();
  });

  test("an absent file keeps the settings in use", async () => {
    const lane = reviewLane(["r1"], fileText([{ provider: "pa", model: "m", slots: 1 }]));
    lane.write(null);
    expect(await lane.reloader.poll()).toBe("unchanged");
    enqueueReview("r1");
    await until(() => lane.used.length >= 1);
    expect(lane.used).toEqual(["pa/m"]);
    await lane.stop();
  });

  test("a file that no longer names the lane changes nothing", async () => {
    const lane = reviewLane(["r1"], fileText([{ provider: "pa", model: "m", slots: 1 }]));
    lane.write(JSON.stringify({ work: [{ provider: "pb", model: "m", slots: 1 }] }));
    expect(await lane.reloader.poll()).toBe("unchanged");
    await lane.stop();
  });
});

/**
 * The slot rule, for both lanes: at every moment the sessions running on a slot key never exceed the count that was
 * configured when that session was claimed. `trace` is a list of events with the cap in force at the time.
 */
type SlotEvent = { kind: "claim" | "finish"; cap: number };
function slotRuleViolations(trace: readonly SlotEvent[]): number {
  let running = 0;
  let violations = 0;
  for (const event of trace) {
    if (event.kind === "claim") {
      if (running >= event.cap) violations += 1;
      running += 1;
    } else {
      running -= 1;
    }
  }
  return violations;
}

describe("slot rule for the work and review lanes (#1358)", () => {
  for (const laneName of ["work", "review"] as const satisfies readonly LaneName[]) {
    test(`${laneName} lane: running sessions never exceed the lanes, including while lanes shrink`, async () => {
      const agents = ["a1", "a2", "a3", "a4"];
      const trace: SlotEvent[] = [];
      let cap = 3;
      let lanes: LaneProvider[] = [{ provider: "pa", model: "m", slots: cap }];
      const releases: Array<() => void> = [];
      let started = 0;
      agents.forEach((agent, i) => {
        if (laneName === "work") queue.enqueue({ kind: "implement", repo: "org/anima", issue: 300 + i, assignee: agent });
        else queue.enqueue({ kind: "review", repo: "org/anima", prNumber: 300 + i, prHead: HEAD, assignee: agent });
      });
      const stop = startWorkOrderWorkerTick({
        queue,
        agents,
        lane: laneName,
        lanes,
        workRootBase,
        resolveRepoSource: () => originDir,
        runOnStart: true,
        intervalMs: 100,
        runSession: async () => {
          trace.push({ kind: "claim", cap });
          started += 1;
          await new Promise<void>((r) => releases.push(r));
          trace.push({ kind: "finish", cap });
          return { status: "done", prNumber: 1, prHead: HEAD };
        },
      });
      await until(() => started >= 3);
      cap = 1;
      lanes = [{ provider: "pa", model: "m", slots: cap }];
      stop.setLaneProviders(lanes);
      releases.splice(0, 1).forEach((r) => r());
      await Bun.sleep(250);
      expect(started).toBe(3);
      releases.splice(0, 1).forEach((r) => r());
      await Bun.sleep(250);
      expect(started).toBe(3);
      releases.splice(0).forEach((r) => r());
      await until(() => started >= 4);
      releases.splice(0).forEach((r) => r());
      await stop();
      expect(started).toBe(4);
      expect(slotRuleViolations(trace)).toBe(0);
    });
  }

  test("negative control: a claim above the cap is counted as a violation", () => {
    expect(slotRuleViolations([
      { kind: "claim", cap: 1 },
      { kind: "claim", cap: 1 },
    ])).toBe(1);
    expect(slotRuleViolations([
      { kind: "claim", cap: 2 },
      { kind: "claim", cap: 2 },
      { kind: "finish", cap: 1 },
      { kind: "claim", cap: 1 },
    ])).toBe(1);
  });
});

describe("kiro entry in the review list (#1466)", () => {
  test("the review list takes a kiro entry; without repos it takes every repository, and it never gets trust", () => {
    const cfg = parseLaneConfig(JSON.stringify({ review: [{ provider: "kiro", model: "auto", slots: 2, priority: 5 }] }));
    expect(cfg).toEqual({ review: [{ kind: "kiro", provider: "kiro", model: "auto", slots: 2, trust: false, anyRepo: true }] });
  });

  test("a repos list is the review allow-list of the slot", () => {
    const cfg = parseLaneConfig(JSON.stringify({ review: [{ provider: "kiro", model: "auto", slots: 1, repos: ["a/b", "A/B", "c/d"] }] }));
    expect(cfg).toEqual({ review: [{ kind: "kiro", provider: "kiro", model: "auto", slots: 1, trust: false, repos: ["a/b", "c/d"] }] });
  });

  test("the work list still refuses kiro, and bad kiro entries refuse the file", () => {
    expect("error" in (parseLaneConfig(JSON.stringify({ work: [{ provider: "kiro", model: "auto", slots: 1 }] })) as object)).toBe(true);
    for (const bad of [
      { provider: "kiro", model: "opus", slots: 1 },
      { provider: "kiro", model: "auto", slots: 1, repos: [] },
      { provider: "kiro", model: "auto", slots: 1, repos: ["../x"] },
      { provider: "claude", model: "opus", slots: 1, repos: ["a/b"] },
    ]) {
      expect("error" in (parseLaneConfig(JSON.stringify({ review: [bad] })) as object)).toBe(true);
    }
  });
});
