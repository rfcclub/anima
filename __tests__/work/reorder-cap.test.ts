import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ghOrderScannerGitHub } from "../../src/work/gh-adapter";
import { WorkOrderQueue } from "../../src/work/order-queue";
import { scanWorkOrders, type ApprovedIssueCandidate, type OrderScannerGitHub } from "../../src/work/order-scanner";

const REPO = "org/anima";
let dir: string;
let queue: WorkOrderQueue;
let issue: ApprovedIssueCandidate;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-reorder-cap-"));
  queue = WorkOrderQueue.open(join(dir, "work.db"));
  issue = { repo: REPO, number: 7, labels: ["orca:approved"], comments: [] };
  ownerActor = {};
});

afterEach(() => {
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

let ownerActor: Record<string, string> = {};
const scan = () => scanWorkOrders({
  queue,
  github: {
    listApprovedIssues: async () => [issue],
    listOpenPrs: async () => [],
    readPrFeedback: async () => { throw new Error("no pull request"); },
    readPrReviews: async () => [],
  } as OrderScannerGitHub,
  repos: [REPO],
  knownAgents: new Set(["finn", "cleo"]),
  actorToAgent: { "finn-bot": "finn", "cleo-bot": "cleo", ...ownerActor },
  automationLogins: ["outside-lane-app"],
});

/** Orders the issue once and drops the order with `note`, as a chain that ended without a pull request. */
async function chainEnds(note: string): Promise<void> {
  const res = await scan();
  expect(res.created).toHaveLength(1);
  const id = res.created[0]!.orderId;
  expect(queue.claim(id, "finn").ok).toBe(true);
  queue.drop(id, note);
}

const later = () => new Date(Date.now() + 60_000).toISOString();

describe("attempt cap for approved issues (#1326)", () => {
  test("three chains that end without a pull request stop new orders and flag the issue", async () => {
    for (let i = 0; i < 3; i += 1) await chainEnds("dropped: blocked");
    const res = await scan();
    expect(res.created).toHaveLength(0);
    expect(res.cappedIssues).toEqual([{ repo: REPO, issue: 7 }]);
  });

  test("a chain that hits the handoff depth cap counts once, whatever its continuations", async () => {
    const first = (await scan()).created[0]!;
    let id = first.orderId;
    for (let depth = 0; depth < 8; depth += 1) {
      expect(queue.claim(id, "finn").ok).toBe(true);
      const handed = queue.handoff(id, "finn", "[host] stop=done verification failed: no verified open PR", { nextAssignee: "finn", maxDepth: 4 });
      if (!handed.ok) {
        expect(handed.reason).toBe("depth-cap-reached");
        break;
      }
      id = handed.next.orderId;
    }
    const res = await scan();
    expect(res.cappedIssues).toHaveLength(0);
    expect(res.created).toHaveLength(1);
  });

  test("three chains that each hit the handoff depth cap stop new orders", async () => {
    for (let chain = 0; chain < 3; chain += 1) {
      const res = await scan();
      expect(res.created).toHaveLength(1);
      let id = res.created[0]!.orderId;
      for (let depth = 0; depth < 8; depth += 1) {
        expect(queue.claim(id, "finn").ok).toBe(true);
        const handed = queue.handoff(id, "finn", "[host] stop=done verification failed: no verified open PR", { nextAssignee: "finn", maxDepth: 4 });
        if (!handed.ok) break;
        id = handed.next.orderId;
      }
    }
    const res = await scan();
    expect(res.created).toHaveLength(0);
    expect(res.cappedIssues).toEqual([{ repo: REPO, issue: 7 }]);
  });

  test("the repository owner counts as a person even when a lane author uses that account", async () => {
    ownerActor = { org: "finn" };
    for (let i = 0; i < 3; i += 1) await chainEnds("dropped: blocked");
    issue = { ...issue, comments: [{ author: "org", createdAt: later() }] };
    expect((await scan()).created).toHaveLength(1);
  });

  test("drops caused by infrastructure do not count", async () => {
    for (const note of ["dropped: error", "dropped: tool_fault", "dropped: workspace preparation failed: disk", "dropped: error"]) {
      await chainEnds(note);
    }
    expect((await scan()).created).toHaveLength(1);
  });

  test("a comment from a person starts the count again", async () => {
    for (let i = 0; i < 3; i += 1) await chainEnds("dropped: blocked");
    issue = { ...issue, comments: [{ author: "owner-login", createdAt: later() }] };
    const res = await scan();
    expect(res.created).toHaveLength(1);
    expect(res.cappedIssues).toHaveLength(0);
  });

  test("a comment from a lane actor or an automation account does not", async () => {
    for (let i = 0; i < 3; i += 1) await chainEnds("dropped: blocked");
    issue = {
      ...issue,
      comments: [
        { author: "finn-bot", createdAt: later() },
        { author: "app/cleo-bot", createdAt: later() },
        { author: "github-actions", createdAt: later() },
        { author: "agora-colony-bot", createdAt: later() },
        { author: "outside-lane-app", createdAt: later() },
      ],
    };
    const res = await scan();
    expect(res.created).toHaveLength(0);
    expect(res.cappedIssues).toHaveLength(1);
  });

  test("a finished order starts the count again", async () => {
    await chainEnds("dropped: blocked");
    await chainEnds("dropped: blocked");
    const next = (await scan()).created[0]!;
    queue.claim(next.orderId, "finn");
    queue.complete(next.orderId, "finn");
    await chainEnds("dropped: blocked");
    await chainEnds("dropped: blocked");
    expect((await scan()).created).toHaveLength(1);
  });

  test("the gh adapter reports who commented and when", async () => {
    const gh = ghOrderScannerGitHub(async (args: string[]) =>
      args[0] === "issue"
        ? JSON.stringify([{ number: 7, labels: [{ name: "orca:approved" }], comments: [{ createdAt: "2026-01-02T00:00:00Z", author: { login: "owner-login" } }] }])
        : "[]");
    const [first] = await gh.listApprovedIssues(REPO);
    expect(first!.comments).toEqual([{ author: "owner-login", createdAt: "2026-01-02T00:00:00Z" }]);
  });
});

describe("attempt cap laws (gdp-wired)", () => {
  const check = (file: string) => {
    const run = Bun.spawnSync([join("node_modules", ".bin", "gdp-wired"), "check", "--no-propose", file], {
      cwd: join(import.meta.dir, "..", ".."),
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
  };

  test("the real counting function proves all five laws", () => {
    const res = check("src/work/reorder-count.ts");
    expect(res.out).toContain("5 of 5 stated laws proven");
    expect(res.code).toBe(0);
  }, 60_000);

  test("negative control: a count that passes the cap or forgets on a continuation is refused", () => {
    const res = check("test/fixtures/gdp/reorder-cap-broken.ts");
    expect(res.out).toContain("2 broken");
    expect(res.code).toBe(1);
  }, 60_000);
});
