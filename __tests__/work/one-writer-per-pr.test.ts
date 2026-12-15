import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { WorkStore } from "../../src/work/store";
import { loadWorkConfig } from "../../src/work/config";
import { Reconciler, type MeshEnqueuer, type ReconcilerConfig } from "../../src/work/reconciler";
import type { PullRequestInfo, ReviewInfo, WorkGitHub } from "../../src/work/evidence";
import { orderLaneRevision } from "../../src/work/runtime";

// With the order lane active, its resolve-review orders are the only writer that answers a change request
// (rfcclub/anima#983). The work loop must not send a revise round of its own.

const HEAD = "a".repeat(40);
const config: ReconcilerConfig = {
  base: "master",
  authorActorByAgent: { finn: "finn-gotako[bot]" },
  authorMeshIds: ["finn@anima"],
  reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }],
  retryBackoffMs: 60_000,
};

const pr: PullRequestInfo = {
  repo: "rfcclub/anima", number: 12, url: "https://github.com/rfcclub/anima/pull/12", state: "open", merged: false,
  headSha: HEAD, headRef: "work/7", baseRef: "master", body: "Closes #7", authorLogin: "finn-gotako[bot]", mergeable: true,
};
const changes: ReviewInfo = {
  id: 1, state: "CHANGES_REQUESTED", commitId: HEAD, authorLogin: "cleo-gotako[bot]", authorType: "Bot",
  url: pr.url, submittedAt: "2026-10-22T13:00:00Z",
};

let store: WorkStore;
let workId: string;

beforeEach(() => {
  store = WorkStore.open(":memory:", { rootBase: "/w" });
  workId = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({}) }).work.workId;
  store.setState(workId, "running");
});
afterEach(() => store.close());

function world() {
  const enqueued: Array<Record<string, any>> = [];
  const merged: number[] = [];
  const standing = { reviews: [changes] };
  const github: WorkGitHub = {
    findPullRequest: async () => ({ ...pr, headRef: store.getWork(workId)!.branch }),
    pullRequest: async () => ({ ...pr, headRef: store.getWork(workId)!.branch }),
    reviews: async () => standing.reviews,
    checks: async () => [],
    unresolvedThreads: async () => 0,
    merge: async (_repo, number) => { merged.push(number); },
  };
  const mesh: MeshEnqueuer = {
    enqueue: async (input: Record<string, any>) => { enqueued.push(input); return { id: `job-${enqueued.length}` }; },
    confirm: async () => {},
    // Every job sent earlier has ended with a report that changed nothing: the loop alone would park or block on it.
    getJob: async (id: string) => {
      const input = enqueued[Number(id.slice(4)) - 1]!;
      return { ...input, id, state: "reported", claims: [{ jobId: id, worker: "finn@anima", state: "reported" }] } as any;
    },
  };
  const build = (orderLaneRevises: boolean) =>
    new Reconciler({ store, github, mesh, config, now: () => 1_000_000, orderLaneRevises });
  return { build, enqueued, merged, standing, revisions: () => enqueued.filter((job) => job.type === "revise") };
}

async function inReview(reconciler: Reconciler) {
  expect((await reconciler.collectEvidence(workId)).ok).toBe(true);
  store.setState(workId, "in-review");
}

describe("one writer per pull request", () => {
  test("a change request starts no revise round while the order lane is active", async () => {
    const ctx = world();
    const reconciler = ctx.build(true);
    await inReview(reconciler);

    await reconciler.tick();
    await reconciler.tick();

    expect(ctx.revisions()).toEqual([]);
    expect(store.listOutbox(workId).filter((entry) => entry.purpose === "revise")).toEqual([]);
    expect(store.getWork(workId)!.state).toBe("in-review");
    expect(ctx.merged).toEqual([]);
  });

  test("without the order lane the loop still sends the revise round", async () => {
    const ctx = world();
    const reconciler = ctx.build(false);
    await inReview(reconciler);

    await reconciler.tick();

    expect(ctx.revisions()).toHaveLength(1);
  });

  test("a round already sent never blocks the work once the order lane is active", async () => {
    const ctx = world();
    const before = ctx.build(false);
    await inReview(before);
    await before.tick();
    expect(store.getWork(workId)!.state).toBe("revising");

    const after = ctx.build(true);
    await after.tick();
    await after.tick();
    expect(store.getWork(workId)!.state).toBe("revising");

    ctx.standing.reviews = [];
    await after.tick();
    expect(store.getWork(workId)!.state).toBe("in-review");
    expect(ctx.revisions()).toHaveLength(1);
  });

  test("a revise job still in the queue runs no session, unless an operator asked for it", async () => {
    const validated: string[] = [];
    const gate = orderLaneRevision(store, async () => { validated.push("checked"); return { ok: true }; });
    const work = () => ({ ...store.getWork(workId)!, prHead: HEAD });

    expect(await gate(work())).toEqual({ ok: false, reason: "the order lane revises this pull request" });
    expect(validated).toEqual([]);

    store.appendEvent(workId, "operator-revise-retry", { head: HEAD });
    expect(await gate(work())).toEqual({ ok: true });

    store.appendEvent(workId, "session-reserved", {});
    expect((await gate(work())).ok).toBe(false);
  });

  test("a revise round queued before the switch is not sent, and the work goes back to review", async () => {
    const ctx = world();
    await inReview(ctx.build(false));
    store.enqueueOutbox({
      key: `revise:${workId}@${HEAD}`, workId, purpose: "revise",
      payload: { repo: "rfcclub/anima", number: 12, head: HEAD, reviews: [1] },
    });
    store.setState(workId, "revising");

    await ctx.build(true).tick();

    expect(ctx.revisions()).toEqual([]);
    expect(store.listOutbox(workId).filter((entry) => entry.purpose === "revise").map((entry) => entry.status)).toEqual(["done"]);
    expect(store.getWork(workId)!.state).toBe("in-review");
  });
});
