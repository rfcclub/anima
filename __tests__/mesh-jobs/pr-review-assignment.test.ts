import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchPrReviews, type PipelineConfig } from "../../src/mesh-jobs/pipeline";
import type { MeshJobsWorkConfig } from "../../src/mesh-jobs/config";
import { chooseReviewers } from "../../src/work/review-assignees";
import { WorkStore } from "../../src/work/store";

const MIN = 60_000;
const HEAD = "c".repeat(40);
const OLD = "e".repeat(40);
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
  cloneUrl: "/Users/user/work/{repo}",
};

const CONFIG: PipelineConfig = {
  repos: ["rfcclub/anima"], reviewRepos: ["rfcclub/anima"], intervalMs: 300_000,
  issueLabel: "orca:approved", intentLabel: "orca:intent", notBefore: 0,
  maxPerPoll: 3, maxIntentPerPoll: 2, maxReviewPerPoll: 3,
};

let dir: string;
let store: WorkStore;
let clock: number;
let jobs: Map<string, { id: string; input: Record<string, any>; createdAt: number; claims: Array<{ worker: string; state: string }> }>;
let told: Array<{ target: string; text: string }>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-pr-review-"));
  clock = Date.parse("2026-11-01T12:00:00Z");
  store = WorkStore.open(":memory:", { rootBase: dir, now: () => clock });
  jobs = new Map();
  told = [];
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const mesh = {
  enqueue: async (input: Record<string, any>) => {
    let job = jobs.get(input.idempotencyKey);
    if (!job) {
      job = { id: `job-${jobs.size + 1}`, input, createdAt: clock, claims: [] };
      jobs.set(input.idempotencyKey, job);
    }
    return { id: job.id, state: "queued", createdAt: job.createdAt } as never;
  },
  getJob: async (id: string) => ({ claims: [...jobs.values()].find((job) => job.id === id)!.claims }) as never,
};

const review = (name: string, state: string, commit = OLD, id = 1) => ({
  id, state, commit_id: commit, user: { login: login(name), type: "Bot" }, html_url: "", submitted_at: "2026-11-01T11:00:00Z", body: "",
});

async function dispatch(options: { head?: string; reviews?: unknown[]; busy?: string[] } = {}): Promise<string[]> {
  const before = new Set(jobs.keys());
  const pr = { number: 230, headRefOid: options.head ?? HEAD, isDraft: false, createdAt: "2026-11-01T10:00:00Z", author: { login: "rfcclub" } };
  await dispatchPrReviews({
    config: CONFIG, work: WORK, store, mesh,
    gh: async (args: string[]) => args[0] === "api" ? (options.reviews ?? []).map((r) => JSON.stringify(r)).join("\n") : JSON.stringify([pr]),
    notify: async (input) => { told.push(input); },
    busyReviewers: () => (options.busy ?? []).map(meshId),
    random: () => 0,
    now: () => clock,
    log: () => {},
  });
  return [...jobs.entries()].filter(([key]) => !before.has(key)).flatMap(([, job]) => job.input.eligible as string[]).map((id) => id.split("-")[0]!).sort();
}

const claim = (name: string) => {
  for (const job of jobs.values()) if (job.input.eligible.includes(meshId(name))) job.claims.push({ worker: meshId(name), state: "active" });
};

describe("who is asked to review a pull request", () => {
  test("a new pull request asks exactly two, the least loaded who are free", async () => {
    store.addPrReviewer("rfcclub/anima", 1, meshId("ann"));
    store.addPrReviewer("rfcclub/anima", 2, meshId("ann"));
    store.addPrReviewer("rfcclub/anima", 3, meshId("bea"));

    expect(await dispatch({ busy: ["cleo"] })).toEqual(["bea", "dot"]);
  });

  test("a new head asks only whoever requested changes, nobody new", async () => {
    await dispatch();
    claim("ann");

    expect(await dispatch({ head: "d".repeat(40), reviews: [review("bea", "CHANGES_REQUESTED", HEAD)] })).toEqual(["bea"]);
  });

  test("a new head after approvals, or dismissed reviews, asks the same two", async () => {
    const first = await dispatch();

    const again = await dispatch({ head: "d".repeat(40), reviews: first.map((name, i) => review(name, "DISMISSED", HEAD, i + 1)) });

    expect(again).toEqual(first);
  });

  test("a dismissed review ends that reviewer's standing, even with an older change request behind it", async () => {
    const first = await dispatch();
    const holder = first[0]!;

    const again = await dispatch({
      head: "d".repeat(40),
      reviews: [review(holder, "CHANGES_REQUESTED", OLD, 1), review(holder, "DISMISSED", HEAD, 2)],
    });

    expect(again).toEqual(first);
  });

  test("a stand-in does not become a third reviewer on later heads", async () => {
    const first = await dispatch();
    claim(first[0]!);
    clock += 16 * MIN;
    const standIn = (await dispatch())[0]!;
    claim(standIn);

    for (const head of ["d", "f", "a"]) {
      const asked = await dispatch({ head: head.repeat(40), reviews: [first[0]!, standIn].map((name, i) => review(name, "DISMISSED", HEAD, i + 1)) });
      expect(asked).toEqual([first[0]!, standIn].sort());
    }
  });

  test("a head that has an approval gets no stand-in", async () => {
    const first = await dispatch();
    const approved = [review(first[0]!, "APPROVED", HEAD)];
    await dispatch({ reviews: approved });
    clock += 30 * MIN;

    expect(await dispatch({ reviews: approved })).toEqual([]);
  });

  test("a pull request already under review keeps the last two who reviewed it", async () => {
    const reviews = [review("ann", "DISMISSED", OLD, 1), review("cleo", "DISMISSED", OLD, 2), review("dot", "DISMISSED", OLD, 3)];

    expect(await dispatch({ reviews })).toEqual(["cleo", "dot"]);
  });

  test("when everyone is busy the pull request still gets its two", async () => {
    expect(await dispatch({ busy: names })).toHaveLength(2);
  });

  test("a pull request with one reviewer so far is given a second", async () => {
    const asked = await dispatch({ reviews: [review("cleo", "DISMISSED")] });

    expect(asked).toContain("cleo");
    expect(asked).toHaveLength(2);
  });

  test("a reviewer who does not take the job in 15 minutes is replaced once; one who took it is not", async () => {
    const first = await dispatch();
    claim(first[0]!);
    clock += 14 * MIN;
    expect(await dispatch()).toEqual([]);

    clock += 2 * MIN;
    const replacement = await dispatch();

    expect(replacement).toHaveLength(1);
    expect(first).not.toContain(replacement[0]);
    claim(replacement[0]!);
    clock += 20 * MIN;
    expect(await dispatch()).toEqual([]);
  });

  test("nobody taking it for 45 minutes tells the owner once", async () => {
    for (let i = 0; i < 6; i++) {
      await dispatch();
      clock += 16 * MIN;
    }

    expect(told.map((notice) => notice.target)).toEqual(["owner@host-1"]);
    expect(told[0]!.text).toContain("230");
  });
});

describe("chooseReviewers load order", () => {
  test("free reviewers holding the least are picked first", () => {
    const choice = chooseReviewers({
      reviewers: WORK.reviewers, slots: 2, authorMeshIds: [], authorActor: null, standingChangeLogins: [], busy: [],
      reviewerLoad: { [meshId("ann")]: 3, [meshId("bea")]: 0, [meshId("cleo")]: 2, [meshId("dot")]: 1 },
      leastLoadedFirst: true,
      random: () => 0,
    });

    expect(choice.chosen.map((pick) => pick.meshId)).toEqual([meshId("bea"), meshId("dot")]);
  });
});
