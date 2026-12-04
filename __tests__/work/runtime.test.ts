/**
 * castle-work-loop: the assembly of the work loop from its config block.
 */

import { test, expect } from "bun:test";
import { WorkStore } from "../../src/work/store";
import { loadWorkConfig } from "../../src/work/config";
import { buildWorkRuntime, reviewFeedback, validateRevisionFeedback } from "../../src/work/runtime";
import { authorActorFor, authorActorsByAgent } from "../../src/work/evidence";
import { Reconciler } from "../../src/work/reconciler";
import type { MeshJobsWorkConfig } from "../../src/mesh-jobs/config";

const config: MeshJobsWorkConfig = {
  author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn-anima-1@mac", enqueuer: "bruno", base: "master",
  reviewers: [{ agent: "cleo", meshId: "cleo-anima-1@mac", login: "cleo-gotako[bot]" }],
  releaseBackoffMs: 30_000, reconcileIntervalMs: 60_000, perToolCallMs: 120_000, cloneUrl: "https://github.com/{repo}.git",
};

const fakes = (store: WorkStore, logs: string[] = []) => ({
  store,
  executor: { ready: () => ({ ok: true as const }), runSession: async () => { throw new Error("not used"); } },
  github: { pullRequest: async () => { throw new Error("x"); }, diff: async () => "", issue: async () => ({ title: "t", body: "b" }), reviews: async () => [] },
  workGithub: { findPullRequest: async () => null, pullRequest: async () => { throw new Error("x"); }, reviews: async () => [] },
  enqueuer: { enqueue: async () => ({ id: "j" }), confirm: async () => {} },
  heartbeatMs: 1000,
  log: (_l: string, message: string) => { logs.push(message); },
});

test("sessions a dead process left open are charged in full when the runtime is built", () => {
  const store = WorkStore.open(":memory:", { rootBase: "/w" });
  const w = store.createWork({ repo: "a/x", issue: 1, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({}) }).work;
  store.reserveSession(w.workId, { jobId: "j", claimId: "c" });
  const logs: string[] = [];
  buildWorkRuntime(config, fakes(store, logs) as never);
  expect(store.getWork(w.workId)!.execMsUsed).toBe(10 * 60_000);
  expect(logs.join(" ")).toContain("charged in full");
  store.close();
});

test("a runtime from a config pins the author, and a missing evidence source is a refusal, not a pass", async () => {
  const store = WorkStore.open(":memory:", { rootBase: "/w" });
  const { reconciler } = buildWorkRuntime(config, fakes(store) as never);
  const w = store.createWork({ repo: "a/x", issue: 2, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({ author: "finn" }) }).work;
  expect(w.author).toBe("finn");
  expect(await reconciler.collectEvidence(w.workId)).toEqual({ ok: false, reason: expect.stringContaining("no pull request") });
  store.close();
});

test("a runtime built without extra authors still pins a work's revise job to its recorded author", async () => {
  // The reviewer's case: the author -> mesh ID map is the only proof a work's author still owns its revise job, so it
  // must carry the primary author even when no extra author is configured. Otherwise a lone configured mesh ID would
  // be taken for the owner and the work would be revised by whichever author is left (anima#716).
  const store = WorkStore.open(":memory:", { rootBase: "/w" });
  const head = "a".repeat(40);
  const enqueued: Array<Record<string, unknown>> = [];
  // Fields included: the refusal names the author only there.
  const logs: string[] = [];
  const pr = { repo: "a/x", number: 12, url: "u", state: "open" as const, merged: false, headSha: head,
    headRef: "work/7-wx", baseRef: "master", body: "Closes #7", authorLogin: config.authorActor };
  const changes = [{ id: 1, state: "CHANGES_REQUESTED", commitId: head, authorLogin: "cleo-gotako[bot]",
    authorType: "Bot", url: "u", submittedAt: "t", body: "please fix" }];
  const { reconciler } = buildWorkRuntime(config, {
    ...fakes(store, logs),
    log: (_level: string, message: string, fields?: unknown) => { logs.push(`${message} ${JSON.stringify(fields ?? {})}`); },
    workGithub: { findPullRequest: async () => pr, pullRequest: async () => pr, reviews: async () => changes },
    enqueuer: { enqueue: async (input: Record<string, unknown>) => { enqueued.push(input); return { id: "j" }; },
      confirm: async () => {} },
  } as never);

  // The map is populated for the primary author even though this config lists no extra authors.
  const runtimeConfig = (reconciler as unknown as { deps: { config: ReconcilerConfig } }).deps.config;
  expect(runtimeConfig.authorMeshIdByAgent).toEqual({ finn: config.authorMeshId });

  // A work pinned to an author the pool no longer names gets no revise job at all: it is never offered to finn.
  // Since #714/#721 such an author has no actor either, so the work is refused one gate earlier than the mesh-ID
  // lookup — the observable promise is the same: no job, and nothing offered to the author that is left.
  const w = store.createWork({ repo: "a/x", issue: 7, approvedDigest: "d1d1d1d1d1d1",
    config: loadWorkConfig({ author: "jade" }) }).work;
  store.recordPullRequest(w.workId, { number: 12, head, url: "u" });
  store.setState(w.workId, "in-review");
  await reconciler.tick();
  expect(enqueued.filter((input) => input.type === "revise")).toEqual([]);
  expect(store.listOutbox(w.workId).filter((entry) => entry.purpose === "revise")).toEqual([]);
  expect(logs.join(" ")).toContain("jade has no GitHub actor");
  store.close();
});

test("the production module loads, and its deny-read list names only credential and state paths that exist", async () => {
  const { mkdtempSync, mkdirSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { defaultDenyReadRoots } = await import("../../src/work/production");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "work-deny-")));
  expect(defaultDenyReadRoots(home)).toEqual([]);
  mkdirSync(join(home, ".ssh"));
  mkdirSync(join(home, ".anima", "secrets"), { recursive: true });
  expect(defaultDenyReadRoots(home)).toEqual([join(home, ".anima", "secrets"), join(home, ".ssh")]);
});

test("reviewFeedback returns the standing changes-requested text on the current head and nothing else", async () => {
  const { reviewFeedback } = await import("../../src/work/runtime");
  const head = "a".repeat(40);
  const github = {
    findPullRequest: async () => null, pullRequest: async () => { throw new Error("x"); },
    reviews: async () => [
      { id: 1, state: "CHANGES_REQUESTED", commitId: head, authorLogin: "cleo-gotako[bot]", authorType: "Bot", url: "u", submittedAt: "t", body: "add a test for the empty case" },
      { id: 2, state: "CHANGES_REQUESTED", commitId: "b".repeat(40), authorLogin: "pia-gotako[bot]", authorType: "Bot", url: "u", submittedAt: "t", body: "old head, ignore" },
      { id: 3, state: "CHANGES_REQUESTED", commitId: head, authorLogin: "stranger", authorType: "User", url: "u", submittedAt: "t", body: "not a reviewer" },
    ],
  };
  const text = await reviewFeedback(github as never, { author: "finn", authorActor: "finn-gotako[bot]", reviewers: config.reviewers })({ author: "finn", repo: "a/x", prNumber: 12, prHead: head });
  expect(text).toContain("add a test for the empty case");
  expect(text).not.toContain("old head");
  expect(text).not.toContain("not a reviewer");
  expect(await reviewFeedback(github as never, config)({ repo: "a/x", prNumber: null, prHead: null })).toBe("");
});

test("a work carried by an extra author is verified against that author's actor (rfcclub/anima#714)", async () => {
  const head = "a".repeat(40);
  const store = WorkStore.open(":memory:", { rootBase: "/w" });
  const w = store.createWork({ repo: "a/x", issue: 2, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({ author: "jade" }) }).work;
  const many: MeshJobsWorkConfig = {
    ...config,
    extraAuthors: [{ agent: "jade", meshId: "jade-anima-1@mac", actor: "jade-gotako[bot]" }],
  };
  const deps = {
    ...fakes(store),
    workGithub: {
      findPullRequest: async () => ({
        repo: "a/x", number: 12, url: "u", state: "open" as const, merged: false, headSha: head,
        headRef: w.branch, baseRef: "master", body: "Closes #2", authorLogin: "jade-gotako[bot]", mergeable: true,
      }),
      pullRequest: async () => { throw new Error("x"); },
      reviews: async () => [],
    },
  };
  const { reconciler } = buildWorkRuntime(many, deps as never);
  expect(await reconciler.collectEvidence(w.workId)).toEqual({ ok: true, url: "u" });
  expect(store.getWork(w.workId)!.prNumber).toBe(12);

  // An extra author that names no actor: the work fails closed instead of being checked against the primary one.
  const noActor: MeshJobsWorkConfig = { ...config, extraAuthors: [{ agent: "jade", meshId: "jade-anima-1@mac" }] };
  const other = store.createWork({ repo: "a/x", issue: 3, approvedDigest: "d2d2d2d2d2d2", config: loadWorkConfig({ author: "jade" }) }).work;
  const closed = buildWorkRuntime(noActor, deps as never).reconciler;
  expect(await closed.collectEvidence(other.workId)).toEqual({
    ok: false, reason: "the work's author jade has no GitHub actor",
  });
  expect(store.getWork(other.workId)!.prNumber).toBeNull();
  store.close();
});

test("one resolver: only the primary author and an extra author that names an actor have one (rfcclub/anima#714)", () => {
  const byAgent = authorActorsByAgent({
    author: "finn", authorActor: "finn-gotako[bot]",
    extraAuthors: [{ agent: "jade", meshId: "jade-anima-1@mac", actor: "jade-gotako[bot]" }, { agent: "kai", meshId: "kai-anima-1@mac" }],
  });
  expect(byAgent).toEqual({ finn: "finn-gotako[bot]", jade: "jade-gotako[bot]" });
  expect(["finn", "jade", "kai", "removed", undefined].map((author) => authorActorFor(byAgent, author)))
    .toEqual(["finn-gotako[bot]", "jade-gotako[bot]", null, null, null]);
});

test("a work pinned to an extra author since removed from the config resolves no actor anywhere (rfcclub/anima#714)", async () => {
  const head = "a".repeat(40);
  const store = WorkStore.open(":memory:", { rootBase: "/w" });
  const w = store.createWork({ repo: "a/x", issue: 2, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({ author: "jade" }) }).work;
  store.recordPullRequest(w.workId, { number: 12, head, url: "u" });
  const workGithub = {
    // A pull request carrying the primary author's actor must not pass as the removed author's.
    findPullRequest: async () => ({
      repo: "a/x", number: 12, url: "u", state: "open" as const, merged: false, headSha: head,
      headRef: w.branch, baseRef: "master", body: "Closes #2", authorLogin: "finn-gotako[bot]", mergeable: true,
    }),
    pullRequest: async () => { throw new Error("x"); },
    reviews: async () => [
      { id: 1, state: "CHANGES_REQUESTED", commitId: head, authorLogin: "cleo-gotako[bot]", authorType: "Bot", url: "u", submittedAt: "t", body: "fix it" },
    ],
  };
  const kai = { agent: "kai", meshId: "kai-anima-1@mac", actor: "kai-gotako[bot]" };
  for (const removed of [config, { ...config, extraAuthors: [kai] }] as MeshJobsWorkConfig[]) {
    const work = store.getWork(w.workId)!;
    expect(await validateRevisionFeedback(workGithub as never, removed, store)(work))
      .toEqual({ ok: false, reason: "the work's author jade has no GitHub actor" });
    expect(await reviewFeedback(workGithub as never, removed, store)(work)).toBe("");
    const { reconciler } = buildWorkRuntime(removed, { ...fakes(store), workGithub } as never);
    expect(await reconciler.collectEvidence(w.workId)).toEqual({ ok: false, reason: "the work's author jade has no GitHub actor" });
  }
  store.close();
});
