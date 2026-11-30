/**
 * castle-work-loop: the assembly of the work loop from its config block.
 */

import { test, expect } from "bun:test";
import { WorkStore } from "../../src/work/store";
import { loadWorkConfig } from "../../src/work/config";
import { buildWorkRuntime, reviewFeedback, validateRevisionFeedback } from "../../src/work/runtime";
import { authorActorFor, authorActorsByAgent } from "../../src/work/evidence";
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
});

test("a session a restart closed is recorded with the adapter it ran, not the loop default", () => {
  const store = WorkStore.open(":memory:", { rootBase: "/w" });
  const w = store.createWork({ repo: "a/x", issue: 4, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({ externalAdapter: "low" }) }).work;
  const reserved = store.reserveSession(w.workId, { jobId: "j", claimId: "c" }, "low");
  if (!reserved.ok) throw new Error(reserved.reason);
  // The host dies mid-session: recovery closes it and the runtime records it (rfcclub/anima#715).
  buildWorkRuntime(config, { ...fakes(store), baseSha: () => null } as never);
  const rows = store.listSessionTelemetry();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ sessionId: reserved.session.sessionId, adapter: "low", stopCause: "unknown" });
  store.close();
});

test("a revise session a restart closed is recorded as revise, not start-work", () => {
  const store = WorkStore.open(":memory:", { rootBase: "/w" });
  const w = store.createWork({ repo: "a/x", issue: 3, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({}) }).work;
  const reserved = store.reserveSession(w.workId, { jobId: "j", claimId: "c", kind: "revise" }, "loop");
  if (!reserved.ok) throw new Error(reserved.reason);
  buildWorkRuntime(config, { ...fakes(store), baseSha: () => null } as never);
  const rows = store.listSessionTelemetry();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ sessionId: reserved.session.sessionId, kind: "revise" });
  store.close();
});
