import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchPrReviews, type PipelineConfig } from "../../src/mesh-jobs/pipeline";
import type { MeshJobsWorkConfig } from "../../src/mesh-jobs/config";
import { DEFAULT_PROVIDED_CAPS } from "../../src/work/lane";
import { reviewerMarker } from "../../src/mesh-jobs/pr-review-team";
import { HIGH_PRIORITY } from "../../src/work/priority";
import { WorkStore } from "../../src/work/store";

const MIN = 60_000;
const HEAD = "c".repeat(40);
const OLD = "e".repeat(40);
const NEXT = "d".repeat(40);
const names = ["ann", "bea", "cleo", "dot"];
const meshId = (name: string) => `${name}-anima-cab0dbd4@host-1`;
const login = (name: string) => `${name}-gotako[bot]`;

const WORK: MeshJobsWorkConfig = {
  author: "finn",
  authorActor: "finn-gotako[bot]",
  authorMeshId: meshId("finn"),
  enqueuer: "finn",
  ownerMeshId: "owner@host-1",
  base: "master",
  reviewers: names.map((agent) => ({ agent, meshId: meshId(agent), login: login(agent) })),
  releaseBackoffMs: 30_000,
  reconcileIntervalMs: 60_000,
  perToolCallMs: 120_000,
  providedClaimers: [],
  providedCaps: DEFAULT_PROVIDED_CAPS,
  cloneUrl: "/Users/user/work/{repo}",
};

const CONFIG: PipelineConfig = {
  repos: ["rfcclub/anima"], reviewRepos: ["rfcclub/anima"], intervalMs: 300_000,
  issueLabel: "orca:approved", intentLabel: "orca:intent", notBefore: 0,
  maxPerPoll: 3, maxIntentPerPoll: 2, maxReviewPerPoll: 20,
};

interface Pr { commits?: Array<Record<string, unknown>> | "fail"; head?: string; reviews?: Review[]; labels?: string[] }
type Review = ReturnType<typeof review>;

const review = (name: string, state: string, commit = OLD, id = 1) => ({
  id, state, commit_id: commit, user: { login: login(name), type: "Bot" }, html_url: "", submitted_at: "2026-11-01T11:00:00Z", body: "",
});

let dir: string;
let store: WorkStore;
let clock: number;
let jobs: Map<string, { id: string; input: Record<string, any>; createdAt: number; state: string; claims: Array<{ worker: string; state: string }> }>;
let told: Array<{ target: string; text: string }>;
let writes: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-pr-review-"));
  clock = Date.parse("2026-11-01T12:00:00Z");
  store = WorkStore.open(":memory:", { rootBase: dir, now: () => clock });
  jobs = new Map();
  told = [];
  writes = [];
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const mesh = {
  enqueue: async (input: Record<string, any>) => {
    let job = jobs.get(input.idempotencyKey);
    if (!job) {
      job = { id: `job-${jobs.size + 1}`, input, createdAt: clock, state: "queued", claims: [] };
      jobs.set(input.idempotencyKey, job);
    }
    return { id: job.id, state: job.state, createdAt: job.createdAt } as never;
  },
  getJob: async (id: string) => ({ claims: [...jobs.values()].find((job) => job.id === id)!.claims }) as never,
};

/** One poll over these pull requests; returns who got a new job, per pull request number. */
async function dispatch(prs: Record<number, Pr>, busy: string[] = [], work = WORK): Promise<Record<number, string[]>> {
  const before = new Set(jobs.keys());
  await dispatchPrReviews({
    config: CONFIG, work, store, mesh,
    gh: async (args: string[]) => {
      if (args[0] !== "api") {
        return JSON.stringify(Object.entries(prs).map(([number, pr]) => ({
          number: Number(number), headRefOid: pr.head ?? HEAD, isDraft: false, createdAt: "2026-11-01T10:00:00Z",
          author: { login: "rfcclub" }, labels: (pr.labels ?? []).map((name) => ({ name })),
        })));
      }
      if (args.includes("-X")) { writes.push(`${args[2]} ${args[3]}`); return ""; }
      const commitsOf = Number(args.join(" ").match(/pulls\/(\d+)\/commits/)?.[1]);
      if (commitsOf) {
        const list = prs[commitsOf]?.commits ?? [];
        if (list === "fail") throw new Error("boom");
        return list.map((c) => JSON.stringify(c)).join("\n");
      }
      const number = Number(args.join(" ").match(/pulls\/(\d+)\/reviews/)?.[1]);
      return (prs[number]?.reviews ?? []).map((r) => JSON.stringify(r)).join("\n");
    },
    notify: async (input) => { told.push(input); },
    busyReviewers: () => busy.map(meshId),
    now: () => clock,
    log: () => {},
  });
  const asked: Record<number, string[]> = {};
  for (const [key, job] of jobs) {
    if (before.has(key)) continue;
    const number = job.input.target.number as number;
    (asked[number] ??= []).push(...(job.input.eligible as string[]).map((id) => id.split("-")[0]!));
  }
  for (const list of Object.values(asked)) list.sort();
  return asked;
}

const jobsOf = (name: string) => [...jobs.values()].filter((job) => job.input.eligible.includes(meshId(name)));
const claim = (name: string, number?: number) => {
  for (const job of jobsOf(name)) {
    if (number === undefined || job.input.target.number === number) job.claims.push({ worker: meshId(name), state: "active" });
  }
};
const changeRequests = (name: string, numbers: number[], head = HEAD): Record<number, Pr> =>
  Object.fromEntries(numbers.map((number) => [number, { head, reviews: [review(name, "CHANGES_REQUESTED", head, number)] }]));

describe("the reviewer's label", () => {
  test("labels the pull request for a pool reviewer and leaves an outside one unmarked", async () => {
    const calls: string[] = [];
    const mark = reviewerMarker([...WORK.reviewers, { agent: "eli", meshId: meshId("eli"), login: login("eli"), pool: false }], async (args) => {
      calls.push(args.join(" "));
      return "";
    });

    await mark({ repo: "rfcclub/anima", pr: 1, agent: "ann" });
    await mark({ repo: "rfcclub/anima", pr: 1, agent: "eli" });

    expect(calls).toEqual([
      "label create animareview-ann --repo rfcclub/anima",
      "api -X POST repos/rfcclub/anima/issues/1/labels -f labels[]=animareview-ann",
    ]);
  });
});

describe("the review queue", () => {
  test("picks two from the front and sends them to the back", async () => {
    expect(await dispatch({ 1: {} })).toEqual({ 1: ["ann", "bea"] });
    expect(await dispatch({ 1: {}, 2: {} })).toEqual({ 2: ["cleo", "dot"] });
    expect(await dispatch({ 1: {}, 2: {}, 3: {} })).toEqual({ 3: ["ann", "bea"] });
  });

  test("gives each reviewer a job of their own", async () => {
    await dispatch({ 1: {} });

    expect([...jobs.values()].map((job) => [job.input.slots, job.input.eligible.length])).toEqual([[1, 1], [1, 1]]);
  });

  test("three change requests and one review in progress skip the reviewer; an approval frees them", async () => {
    store.addPrReviewer("rfcclub/anima", 4, meshId("ann"));
    store.markPrReviewer("rfcclub/anima", 4, meshId("ann"), { askedHead: HEAD });
    const held = { ...changeRequests("ann", [1, 2, 3]), 4: {} };

    const full = (await dispatch({ ...held, 5: {} }))[5]!;
    expect(full).toHaveLength(2);
    expect(full).not.toContain("ann");

    const approved = { ...held, 4: { reviews: [review("ann", "APPROVED", HEAD)] }, 5: {} };
    const asked = await dispatch({ ...approved, 6: {}, 7: {} });
    expect([...(asked[6] ?? []), ...(asked[7] ?? [])]).toContain("ann");
  });

  test("a change request in place of the approval keeps the reviewer skipped", async () => {
    const asked = await dispatch({ ...changeRequests("ann", [1, 2, 3, 4]), 5: {}, 6: {}, 7: {} });

    for (const number of [5, 6, 7]) expect(asked[number]).not.toContain("ann");
  });

  test("a new head goes back to the change-request holder first, even over the quota", async () => {
    const held = changeRequests("ann", [1, 2, 3, 4]);
    await dispatch(held);
    const moved = { ...held, 1: { head: NEXT, reviews: [review("ann", "CHANGES_REQUESTED", HEAD, 1)] }, 2: { head: NEXT, reviews: [review("ann", "CHANGES_REQUESTED", HEAD, 2)] } };

    const asked = await dispatch(moved);

    expect(asked[1]).toEqual(["ann"]);
    expect(asked[2]).toEqual(["ann"]);
    const mine = jobsOf("ann").filter((job) => job.input.target.headSha === NEXT);
    expect(mine).toHaveLength(2);
    for (const job of mine) expect(job.input.priority).toBeGreaterThan(HIGH_PRIORITY);
  });

  test("a change request the push workflow dismissed still marks its holder", async () => {
    await dispatch({ 1: { reviews: [review("bea", "CHANGES_REQUESTED", HEAD)] } });

    const asked = await dispatch({ 1: { head: NEXT, reviews: [review("bea", "DISMISSED", HEAD)] } });

    expect(asked[1]).toEqual(["bea"]);
  });

  test("two animareview labels close the pull request to anyone new", async () => {
    expect(await dispatch({ 1: { labels: ["animareview-cleo", "animareview-dot"] } })).toEqual({ 1: ["cleo", "dot"] });
  });

  test("one animareview label leaves room for one more from the queue", async () => {
    expect(await dispatch({ 1: { labels: ["animareview-dot"] } })).toEqual({ 1: ["ann", "dot"] });
  });

  test("earlier reviews count like labels", async () => {
    const reviews = [review("ann", "DISMISSED", OLD, 1), review("cleo", "DISMISSED", OLD, 2), review("dot", "DISMISSED", OLD, 3)];

    expect(await dispatch({ 1: { reviews } })).toEqual({ 1: ["cleo", "dot"] });
  });

  test("when nobody is free the pull request waits for a later poll", async () => {
    // Each of these already has its two reviewers: one asked for changes, the other approved.
    const full: Record<number, Pr> = Object.assign({}, ...names.map((name, i) => Object.fromEntries([1, 2, 3, 4].map((n) => [10 * i + n, {
      reviews: [review(name, "CHANGES_REQUESTED", HEAD, 1), review(names[(i + 1) % 4]!, "APPROVED", HEAD, 2)],
    }]))));
    expect((await dispatch({ ...full, 99: {} }))[99]).toBeUndefined();

    delete full[1];
    expect((await dispatch({ ...full, 99: {} }))[99]).toEqual(["ann"]);
  });
});

describe("the quota on a new head", () => {
  const held = (name: string, numbers: number[]): Record<number, Pr> => Object.fromEntries(numbers.map((number) => [number, {
    reviews: [review(name, "CHANGES_REQUESTED", HEAD, 1), review("bea", "APPROVED", HEAD, 2)],
  }]));

  test("a full reviewer who did not ask for changes waits, and nobody takes a third place", async () => {
    await dispatch({ 1: {} });

    const asked = await dispatch({ ...held("ann", [11, 12, 13, 14]), 1: { head: NEXT, reviews: [review("ann", "DISMISSED", HEAD, 3)] } });

    expect(asked[1]).toEqual(["bea"]);
  });

  test("re-reviewing a change request GitHub dismissed still counts toward the four", async () => {
    await dispatch({ 1: { reviews: [review("ann", "CHANGES_REQUESTED", HEAD, 7)] } });

    const asked = await dispatch({ ...held("ann", [11, 12, 13]), 1: { head: NEXT, reviews: [review("ann", "DISMISSED", HEAD, 7)] }, 99: {} });

    expect(asked[1]).toEqual(["ann"]);
    expect(asked[99]).not.toContain("ann");
  });
});

describe("handing a review on", () => {
  test("after 10 minutes the next in the queue takes over; the old label and change request go", async () => {
    await dispatch({ 1: { reviews: [review("ann", "CHANGES_REQUESTED", HEAD, 7)] } });
    const moved = { 1: { head: NEXT, labels: ["animareview-ann"], reviews: [review("ann", "CHANGES_REQUESTED", HEAD, 7)] } };
    await dispatch(moved);
    clock += 9 * MIN;
    expect(await dispatch(moved)).toEqual({});
    expect(writes).toEqual([]);

    clock += 2 * MIN;
    const asked = await dispatch(moved);

    expect(asked[1]).toHaveLength(1);
    expect(asked[1]).not.toContain("ann");
    expect(writes).toContain("DELETE repos/rfcclub/anima/issues/1/labels/animareview-ann");
    expect(writes).toContain("PUT repos/rfcclub/anima/pulls/1/reviews/7/dismissals");
  });

  test("the older caps and re-review deadline in the config change neither the quota nor the 10 minutes", async () => {
    const older = { ...WORK, reviewerLoadCap: 1, reviewersPerPullRequestCap: 1, rereviewFirstDeadlineMs: 2 * 60 * MIN };
    const held = changeRequests("ann", [1, 2]);
    expect((await dispatch({ ...held, 9: {} }, [], older))[9]).toHaveLength(2);

    clock += 11 * MIN;
    expect((await dispatch({ ...held, 9: {} }, [], older))[9]).toHaveLength(2);
  });

  test("a reviewer busy with another review keeps the job; the 10 minutes start when they are free", async () => {
    await dispatch({ 1: {} });
    claim("bea");
    clock += 30 * MIN;
    expect(await dispatch({ 1: {} }, ["ann"])).toEqual({});

    clock += 9 * MIN;
    expect(await dispatch({ 1: {} })).toEqual({});

    clock += 2 * MIN;
    expect((await dispatch({ 1: {} }))[1]).toHaveLength(1);
  });

  test("the stand-in is the next reviewer who is not reviewing something else right now", async () => {
    await dispatch({ 1: {} });
    claim("bea");
    clock += 11 * MIN;

    expect((await dispatch({ 1: {} }, ["cleo"]))[1]).toEqual(["dot"]);
  });

  test("a busy stand-in is still used when nobody else is left", async () => {
    await dispatch({ 1: {} });
    claim("bea");
    clock += 11 * MIN;

    expect((await dispatch({ 1: {} }, ["cleo", "dot"]))[1]).toEqual(["cleo"]);
  });

  test("a change request on the current head is never dismissed", async () => {
    const prs = { 1: { reviews: [review("ann", "CHANGES_REQUESTED", HEAD, 7)] } };
    await dispatch(prs);
    clock += 30 * MIN;
    await dispatch(prs);

    expect(writes).toEqual([]);
  });

  test("with nobody to take over, nothing is dismissed", async () => {
    const full = Object.assign({}, ...["bea", "cleo", "dot"].map((name, i) => changeRequests(name, [10 * i + 10, 10 * i + 11, 10 * i + 12, 10 * i + 13])));
    await dispatch({ ...full, 1: { reviews: [review("ann", "CHANGES_REQUESTED", HEAD, 7)] } });
    const moved = { ...full, 1: { head: NEXT, labels: ["animareview-ann"], reviews: [review("ann", "CHANGES_REQUESTED", HEAD, 7)] } };
    await dispatch(moved);
    clock += 30 * MIN;
    await dispatch(moved);

    expect(writes).toEqual([]);
  });

  test("a head that has an approval keeps its reviewers", async () => {
    await dispatch({ 1: {} });
    const approved = { 1: { reviews: [review("ann", "APPROVED", HEAD)] } };
    clock += 30 * MIN;

    expect(await dispatch(approved)).toEqual({});
  });

  test("nobody taking it for 45 minutes tells the owner once", async () => {
    for (let i = 0; i < 6; i++) {
      await dispatch({ 1: {} });
      clock += 16 * MIN;
    }

    expect(told.map((notice) => notice.target)).toEqual(["owner@host-1"]);
  });

  test("an expired job nobody took does not count as taken", async () => {
    await dispatch({ 1: {} });
    for (const job of jobs.values()) job.state = "expired";
    clock += 46 * MIN;
    await dispatch({ 1: {} });

    expect(told).toHaveLength(1);
  });
  describe("a reviewer that wrote a commit of the pull request", () => {
    const by = (name: string, message = "work") => ({ author: { login: login(name) }, committer: { login: "web-flow" }, commit: { message } });

    test("is not asked, and an unrelated reviewer still is", async () => {
      expect(await dispatch({ 1: { commits: [by("ann")] } })).toEqual({ 1: ["bea", "cleo"] });
    });

    test("is not asked when named only in a co-author trailer", async () => {
      const commits = [{ author: null, committer: null, commit: { message: `x\n\nCo-authored-by: Ann <1+${login("ann")}@users.noreply.github.com>` } }];
      expect(await dispatch({ 1: { commits } })).toEqual({ 1: ["bea", "cleo"] });
    });

    test("is not asked after an approval from it either", async () => {
      const prs = { 1: { commits: [by("ann")], reviews: [review("ann", "APPROVED", HEAD)] } };
      expect(await dispatch(prs)).toEqual({ 1: ["bea", "cleo"] });
    });

    test("keeps its change request on an older head when the hand-over runs", async () => {
      await dispatch({ 1: { reviews: [review("ann", "CHANGES_REQUESTED", HEAD, 7)] } });
      const moved = {
        1: { head: NEXT, labels: ["animareview-ann"], commits: [by("ann")], reviews: [review("ann", "CHANGES_REQUESTED", HEAD, 7)] },
      };
      await dispatch(moved);
      clock += 11 * MIN;
      await dispatch(moved);
      clock += 11 * MIN;
      await dispatch(moved);

      expect(writes.filter((write) => write.includes("/dismissals"))).toEqual([]);
      expect(writes.filter((write) => write.includes("labels/animareview-ann"))).toEqual([]);
    });

    test("an unreadable commit list leaves nobody independent", async () => {
      expect(await dispatch({ 1: { commits: "fail" } })).toEqual({});
    });
  });
});
