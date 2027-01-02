import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noChangeCountFromNote, withNoChangeCount } from "../../src/work/no-change-hold";
import { countNoChange } from "../../src/work/no-change-rule";
import { WorkOrderQueue } from "../../src/work/order-queue";
import { scanWorkOrders, type ApprovedIssueCandidate, type OrderScannerGitHub } from "../../src/work/order-scanner";
import { INFRA_DROP_CAP } from "../../src/work/infra-drop-rule";

const REPO = "org/anima";
const INFRA = "dropped: kiro requested approval without a question (exit code 3, status asked)";
let dir: string;
let queue: WorkOrderQueue;
let issue: ApprovedIssueCandidate;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-infra-drop-"));
  queue = WorkOrderQueue.open(join(dir, "work.db"));
  issue = { repo: REPO, number: 7, labels: ["orca:approved"], comments: [] };
});

afterEach(() => {
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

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
});

/** Orders the issue once and ends the order with the note, as the runner would. Returns the new order's start note. */
async function orderEnds(note: (startNote: string | null) => string): Promise<string | null> {
  const res = await scan();
  expect(res.created).toHaveLength(1);
  const order = res.created[0]!;
  expect(queue.claim(order.orderId, "finn").ok).toBe(true);
  queue.drop(order.orderId, note(order.handoffNote));
  return order.handoffNote;
}

const later = () => new Date(Date.now() + 60_000).toISOString();

describe("infrastructure drops keep the no-change count (#1529)", () => {
  test("no change, infrastructure drop, no change ends held", async () => {
    const res = await scan();
    const first = res.created[0]!;
    queue.claim(first.orderId, "finn");
    queue.drop(first.orderId, withNoChangeCount(INFRA, 1));
    const next = (await scan()).created[0]!;
    expect(noChangeCountFromNote(next.handoffNote)).toBe(1);
    expect(countNoChange(noChangeCountFromNote(next.handoffNote), "unchanged")).toBe(2);
  });

  test("a person's comment drops the carried count", async () => {
    const first = (await scan()).created[0]!;
    queue.claim(first.orderId, "finn");
    queue.drop(first.orderId, withNoChangeCount(INFRA, 1));
    issue = { ...issue, comments: [{ author: "owner-login", createdAt: later() }] };
    const next = (await scan()).created[0]!;
    expect(noChangeCountFromNote(next.handoffNote)).toBe(0);
  });

  test("another kind of drop does not carry the count", async () => {
    const first = (await scan()).created[0]!;
    queue.claim(first.orderId, "finn");
    queue.drop(first.orderId, withNoChangeCount("dropped: blocked: no token", 1));
    const next = (await scan()).created[0]!;
    expect(noChangeCountFromNote(next.handoffNote)).toBe(0);
  });

  test("the mark stays within the note limit and on the first line", () => {
    const note = withNoChangeCount(`dropped: ${"x".repeat(20000)}\nsecond line`, 2);
    expect(noChangeCountFromNote(note)).toBe(2);
    expect(note.length).toBeLessThanOrEqual(16_384);
    expect(withNoChangeCount("dropped: x", 0)).toBe("dropped: x");
  });
});

describe("infrastructure drop cap (#1529)", () => {
  test("ten drops in a row create no order after the limit and flag the issue", async () => {
    let created = 0;
    for (let i = 0; i < 10; i += 1) {
      const res = await scan();
      if (res.created.length === 0) {
        expect(res.infraStoppedIssues).toEqual([{ repo: REPO, issue: 7 }]);
        continue;
      }
      created += 1;
      queue.claim(res.created[0]!.orderId, "finn");
      queue.drop(res.created[0]!.orderId, INFRA);
    }
    expect(created).toBe(INFRA_DROP_CAP);
  });

  test("a person's comment clears the count", async () => {
    for (let i = 0; i < INFRA_DROP_CAP; i += 1) await orderEnds(() => INFRA);
    expect((await scan()).created).toHaveLength(0);
    issue = { ...issue, comments: [{ author: "owner-login", createdAt: later() }] };
    expect((await scan()).created).toHaveLength(1);
  });

  test("a finished order clears the count", async () => {
    for (let i = 0; i < INFRA_DROP_CAP - 1; i += 1) await orderEnds(() => INFRA);
    const res = await scan();
    queue.claim(res.created[0]!.orderId, "finn");
    queue.complete(res.created[0]!.orderId, "finn");
    for (let i = 0; i < INFRA_DROP_CAP - 1; i += 1) await orderEnds(() => INFRA);
    expect((await scan()).created).toHaveLength(1);
  });
});

describe("infrastructure drop laws (gdp-wired)", () => {
  const check = (file: string) => {
    const run = Bun.spawnSync([join("node_modules", ".bin", "gdp-wired"), "check", "--no-propose", file], {
      cwd: join(import.meta.dir, "..", ".."),
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
  };

  test("the real counting function proves all five laws", () => {
    const res = check("src/work/infra-drop-rule.ts");
    expect(res.out).toContain("5 of 5 stated laws proven");
    expect(res.code).toBe(0);
  }, 60_000);

  test("negative control: a count that passes the cap or clears on other events is refused", () => {
    const res = check("test/fixtures/gdp/infra-drop-broken.ts");
    expect(res.out).toContain("2 broken");
    expect(res.code).toBe(1);
  }, 60_000);

  test("negative control: a carry that clears on an infrastructure drop is refused", () => {
    const res = check("test/fixtures/gdp/no-change-carry-broken.ts");
    expect(res.out).toContain("2 broken");
    expect(res.code).toBe(1);
  }, 60_000);
});
