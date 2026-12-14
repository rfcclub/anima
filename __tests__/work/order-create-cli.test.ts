import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkOrderQueue } from "../../src/work/order-queue";
import { parseWorkOrdersArgs, runWorkOrdersCommand } from "../../src/work/order-cli";
import { runNextWorkOrder } from "../../src/work/order-runner";
import { HANDOFF_MAX_CHARS } from "../../src/work/work-order";

// The intent of #917 names an orchestrator (Aria inside ANIMA) that turns pull request feedback and unfinished
// attempts into well-formed orders, and that "may write orders on behalf of an agent that cannot". Before this, an
// order could only come from the scan, the blocked-works migration or a handoff, so there was no way to write one
// with a note of its own. `anima work orders create` is that write path, and it reuses the same idempotent enqueue
// the scan uses, so an orchestrator retry never creates the same order twice.

const HEAD1 = "a".repeat(40);

let dir: string;
let queue: WorkOrderQueue;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-order-create-"));
  queue = WorkOrderQueue.open(join(dir, "work.db"));
});

afterEach(() => {
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

const run = (args: string[]) => runWorkOrdersCommand(queue, parseWorkOrdersArgs(args));

describe("an orchestrator writes an order (#917)", () => {
  test("[CR-1] create parses an implement order and a resolve-review order", () => {
    const impl = parseWorkOrdersArgs([
      "orders", "create", "--kind", "implement", "--repo", "org/repo", "--issue", "42",
      "--assignee", "finn", "--priority", "100", "--note", "start with the parser", "--json",
    ]);
    expect(impl).toEqual({
      sub: "create",
      kind: "implement",
      repo: "org/repo",
      issue: 42,
      prNumber: undefined,
      prHead: undefined,
      reviewRound: undefined,
      assignee: "finn",
      priority: 100,
      note: "start with the parser",
      json: true,
    });

    const resolve = parseWorkOrdersArgs([
      "orders", "create", "--kind", "resolve-review", "--repo", "org/repo", "--pr", "7",
      "--head", HEAD1, "--round", "2", "--assignee", "finn",
    ]);
    expect(resolve).toEqual({
      sub: "create",
      kind: "resolve-review",
      repo: "org/repo",
      issue: undefined,
      prNumber: 7,
      prHead: HEAD1,
      reviewRound: 2,
      assignee: "finn",
      priority: undefined,
      note: undefined,
      json: false,
    });
  });

  test("[CR-2] create refuses a malformed order instead of writing a partial one", () => {
    const bad: string[][] = [
      ["orders", "create", "--repo", "org/repo", "--issue", "1"],
      ["orders", "create", "--kind", "merge", "--repo", "org/repo", "--issue", "1"],
      ["orders", "create", "--kind", "implement", "--issue", "1"],
      ["orders", "create", "--kind", "implement", "--repo", "not-a-repo", "--issue", "1"],
      ["orders", "create", "--kind", "implement", "--repo", "org/repo"],
      ["orders", "create", "--kind", "implement", "--repo", "org/repo", "--issue", "0"],
      ["orders", "create", "--kind", "resolve-review", "--repo", "org/repo", "--pr", "7"],
      ["orders", "create", "--kind", "resolve-review", "--repo", "org/repo", "--pr", "7", "--head", "not a sha!"],
      ["orders", "create", "--kind", "implement", "--repo", "org/repo", "--issue", "1", "--priority", "high"],
      ["orders", "create", "--kind", "implement", "--repo", "org/repo", "--issue", "1", "--round", "-1"],
      ["orders", "create", "--kind", "implement", "--repo", "org/repo", "--issue", "1", "extra"],
    ];
    for (const args of bad) {
      expect(() => parseWorkOrdersArgs(args)).toThrow();
    }
    expect(queue.list({})).toEqual([]);
  });

  test("[CR-3] create writes one open order carrying the note, the assignee and the priority", () => {
    const out = JSON.parse(run([
      "orders", "create", "--kind", "implement", "--repo", "org/repo", "--issue", "43",
      "--assignee", "finn", "--priority", "7", "--note", "the previous attempt left the parser half done", "--json",
    ])) as { created: boolean; order: { orderId: string; state: string; assignee: string | null; priority: number; handoffNote: string | null; issue: number | null } };
    expect(out.created).toBe(true);
    expect(out.order.state).toBe("open");
    expect(out.order.issue).toBe(43);
    expect(out.order.assignee).toBe("finn");
    expect(out.order.priority).toBe(7);
    expect(out.order.handoffNote).toBe("the previous attempt left the parser half done");

    // The order the orchestrator wrote is exactly the one the assigned agent pulls next, note and all.
    const orderId = out.order.orderId;
    const pulled = queue.pullAndClaim("finn")!;
    expect(pulled.orderId).toBe(orderId);
    expect(pulled.handoffNote).toBe("the previous attempt left the parser half done");
  });

  test("[CR-4] a repeated create returns the same order instead of a second one", () => {
    const args = ["orders", "create", "--kind", "implement", "--repo", "org/repo", "--issue", "44", "--assignee", "finn", "--json"];
    const first = JSON.parse(run(args)) as { created: boolean; order: { orderId: string } };
    const again = JSON.parse(run(args)) as { created: boolean; order: { orderId: string } };
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.order.orderId).toBe(first.order.orderId);
    expect(queue.list({ state: "open" })).toHaveLength(1);
  });

  test("[CR-5] the plain-text form says what was written and whether it already existed", () => {
    const args = ["orders", "create", "--kind", "implement", "--repo", "org/repo", "--issue", "45"];
    const written = run(args);
    expect(written).toMatch(/created ord_/);
    expect(written).toContain("org/repo#45");
    expect(written).toContain("unassigned");
    expect(run(args)).toMatch(/exists ord_/);

    const resolveText = run([
      "orders", "create", "--kind", "resolve-review", "--repo", "org/repo", "--pr", "8", "--head", HEAD1, "--assignee", "finn",
    ]);
    expect(resolveText).toContain("org/repo#PR-8@");
    expect(resolveText).toContain("assignee=finn");
  });

  test("[CR-6] a note beyond the handoff bound is refused rather than truncated", () => {
    const long = "x".repeat(HANDOFF_MAX_CHARS + 1);
    expect(() => run([
      "orders", "create", "--kind", "implement", "--repo", "org/repo", "--issue", "46", "--note", long,
    ])).toThrow(/handoffNote/);
    expect(queue.list({})).toEqual([]);
  });

  test("[CR-7] an order the orchestrator wrote with no assignee is pulled by a free agent in its own lane", async () => {
    run(["orders", "create", "--kind", "implement", "--repo", "org/repo", "--issue", "47"]);
    // The missing source makes workspace preparation fail, which drops the order; what this pins is that an agent the
    // orchestrator never named still pulled it, so the "may write orders on behalf of an agent" path reaches a worker.
    const res = await runNextWorkOrder({
      agent: "finn",
      queue,
      workRootBase: join(dir, "work-root"),
      resolveRepoSource: () => join(dir, "missing.git"),
      runSession: async () => ({ status: "done" }),
    });
    expect(res.status).not.toBe("empty");
    expect(queue.list({ state: "open", repo: "org/repo" })).toHaveLength(0);

    // A review order the orchestrator writes stays in the review lane: a work-lane pull never sees it.
    run(["orders", "create", "--kind", "review", "--repo", "org/repo", "--pr", "9", "--head", HEAD1]);
    expect(queue.list({ lane: "review", state: "open" })).toHaveLength(1);
    expect(queue.list({ lane: "work", state: "open" })).toHaveLength(0);
    expect(queue.pullAndClaim("finn", "work")).toBeNull();
  });

  test("[CR-8] the usage line documents create", () => {
    expect(() => parseWorkOrdersArgs(["orders"])).toThrow(/create/);
  });
});
