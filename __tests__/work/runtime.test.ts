/**
 * castle-work-loop: the assembly of the work loop from its config block.
 */

import { test, expect } from "bun:test";
import { WorkStore } from "../../src/work/store";
import { loadWorkConfig } from "../../src/work/config";
import { buildWorkRuntime, reviewFeedback, validateRevisionFeedback } from "../../src/work/runtime";
import { authorActorFor, authorActorsByAgent } from "../../src/work/evidence";
import type { MeshJobsWorkConfig } from "../../src/mesh-jobs/config";
import { approvedSnapshot } from "../helpers/approved-issue";
import { DEFAULT_PROVIDED_CAPS } from "../../src/work/lane";

const config: MeshJobsWorkConfig = {
  author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn-anima-1@mac", enqueuer: "bruno", base: "master",
  reviewers: [{ agent: "cleo", meshId: "cleo-anima-1@mac", login: "cleo-gotako[bot]" }],
  releaseBackoffMs: 30_000, reconcileIntervalMs: 60_000, perToolCallMs: 120_000, cloneUrl: "https://github.com/{repo}.git",
  providedClaimers: [], providedCaps: DEFAULT_PROVIDED_CAPS,
};

const fakes = (store: WorkStore, logs: string[] = []) => ({
  store,
  executor: { ready: () => ({ ok: true as const }), runSession: async () => { throw new Error("not used"); } },
  github: { pullRequest: async () => { throw new Error("x"); }, diff: async () => "", issue: async () => ({ title: "t", body: "b" }), reviews: async () => [] },
  workGithub: { findPullRequest: async () => null, pullRequest: async () => { throw new Error("x"); }, reviews: async () => [] },
  // The revise job the reconciler reads back before a merge: finished (its author reported) unless a test says otherwise.
  enqueuer: { enqueue: async () => ({ id: "j" }), confirm: async () => {}, getJob: async (id: string) => ({ id, state: "reported", claims: [] }) },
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

test.each([
  { lane: "with the order lane active", skipLegacyRecovery: true, runs: false },
  { lane: "without the order lane", skipLegacyRecovery: false, runs: true },
])("$lane a queued revise job is handled accordingly (rfcclub/anima#983)", async ({ skipLegacyRecovery, runs }) => {
  const { issueDigest12 } = await import("../../src/work/approval");
  const head = "a".repeat(40);
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "work-order-gate-"));
  const store = WorkStore.open(":memory:", { rootBase: root });
  const w = store.createWork({ repo: "a/x", issue: 1, approvedDigest: issueDigest12("b"), config: loadWorkConfig({ author: "finn" }) }).work;
  store.recordPullRequest(w.workId, { number: 12, head, url: "u" });
  store.setState(w.workId, "revising");
  store.appendEvent(w.workId, "revise-dispatched", { jobId: "job-1", head, number: 12 });
  let ran = false;
  const logs: string[] = [];
  const pr = { headSha: head, state: "open", merged: false, title: "t", body: "Closes #1", author: "finn-gotako[bot]" };
  const { handler } = buildWorkRuntime(config, {
    ...fakes(store, logs),
    skipLegacyRecovery,
    executor: {
      ready: () => ({ ok: true as const }),
      runSession: async () => { ran = true; return { stopCause: "max_reached", iterations: 1, execMs: 1, cessation: "proven" }; },
    },
    // The claim-time approval gate reads the issue snapshot before any session is reserved (rfcclub/anima#780),
    // so the reader serves the approval evidence bound to the very text the work was approved for.
    github: {
      issue: async () => ({ title: "t", body: "b" }), issueState: async () => approvedSnapshot("t", "b"),
      pullRequest: async () => pr, diff: async () => "", reviews: async () => [],
    },
    workGithub: {
      findPullRequest: async () => null, pullRequest: async () => pr,
      reviews: async () => [{ id: 1, state: "CHANGES_REQUESTED", commitId: head, authorLogin: "cleo-gotako[bot]", authorType: "Bot", url: "u", submittedAt: "t" }],
    },
  } as never);
  const claim = { id: "claim", jobId: "job-1", worker: "finn-anima-1@mac", state: "active", leaseExpiresAt: Date.now() + 60_000, evidenceRef: null };
  const job = {
    id: "job-1", type: "revise", slots: 1, state: "queued", claims: [], eligible: ["finn-anima-1@mac"],
    target: { repo: "a/x", kind: "pr", number: 12, headSha: head }, workRef: `${w.workId}.${w.approvedDigest.slice(0, 12)}`,
    createdAt: Date.now(), expiresAt: Date.now() + 60_000,
  };
  const outcome = await handler.run({ worker: "finn", claim, job, jobs: { heartbeat: async () => claim } } as never);
  expect([ran, logs.filter((line) => line.startsWith("revision refused"))])
    .toEqual([runs, runs ? [] : ["revision refused: review feedback changed"]]);
  expect(outcome.kind).not.toBe("lease-lost");
  store.close();
  rmSync(root, { recursive: true, force: true });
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
  const reserved = store.reserveSession(w.workId, { jobId: "j", claimId: "c" }, "loop", 0, "revise");
  if (!reserved.ok) throw new Error(reserved.reason);
  buildWorkRuntime(config, { ...fakes(store), baseSha: () => null } as never);
  const rows = store.listSessionTelemetry();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ sessionId: reserved.session.sessionId, kind: "revise" });
  store.close();
});

test("through the runtime, the configured deadline applies and the silent reviewer is contacted once (#731)", async () => {
  const store = WorkStore.open(":memory:", { rootBase: "/w" });
  const head = "a".repeat(40);
  const w = store.createWork({ repo: "a/x", issue: 2, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({ author: "finn" }) }).work;
  store.setState(w.workId, "running");
  const pr = {
    repo: "a/x", number: 12, url: "u", state: "open" as const, merged: false, headSha: head,
    headRef: w.branch, baseRef: "master", body: "Closes #2", authorLogin: "finn-gotako[bot]", mergeable: true,
  };
  const merges: string[] = [];
  const workGithub = {
    findPullRequest: async () => pr,
    pullRequest: async () => pr,
    reviews: async () => [
      { id: 1, state: "CHANGES_REQUESTED" as const, commitId: head, authorLogin: "cleo-gotako[bot]", authorType: "Bot", url: "u", submittedAt: "1970-01-01T00:00:00Z" },
      { id: 2, state: "APPROVED" as const, commitId: head, authorLogin: "pia-gotako[bot]", authorType: "Bot", url: "u", submittedAt: "1970-01-01T00:00:00Z" },
    ],
    checks: async () => [{ name: "ci", state: "SUCCESS" }],
    unresolvedThreads: async () => 0,
    merge: async (_repo: string, _number: number, merged: string) => { merges.push(merged); },
  };
  let clock = 1_000_000;
  const contacts: string[] = [];
  const configured: MeshJobsWorkConfig = {
    ...config,
    reviewers: [
      { agent: "cleo", meshId: "cleo-anima-1@mac", login: "cleo-gotako[bot]" },
      { agent: "pia", meshId: "pia-anima-1@mac", login: "pia-gotako[bot]" },
    ],
    staleChangeRequestMs: 60_000,
  };
  const { reconciler } = buildWorkRuntime(configured, {
    ...fakes(store), workGithub, now: () => clock, ownerMeshId: "loop-anima-1@mac",
    contact: async ({ meshId }) => { contacts.push(meshId); },
  } as never);
  expect((await reconciler.collectEvidence(w.workId)).ok).toBe(true);
  store.setState(w.workId, "in-review");
  // The standing request is put to its reviewer directly; only that confirmed delivery starts the clock.
  await reconciler.tick();
  expect(merges).toEqual([]);
  expect(contacts).toEqual(["cleo-anima-1@mac"]);
  // Before the deadline nothing is waived, whatever the age of the review.
  await reconciler.tick();
  expect(merges).toEqual([]);
  clock += 60_000;
  await reconciler.tick();
  // The deadline has passed since the delivery: the owner is told once, then the waiver lets the gate merge.
  expect(contacts).toEqual(["cleo-anima-1@mac", "loop-anima-1@mac"]);
  expect(merges).toEqual([head]);
  clock += 10 * 60_000;
  await reconciler.tick();
  expect(contacts).toEqual(["cleo-anima-1@mac", "loop-anima-1@mac"]);
  store.close();
});

test("the runtime hands the process's busy agents to the reconciler, so a review job names the ready reviewers (rfcclub/anima#736)", async () => {
  const reviewers = [
    { agent: "cleo", meshId: "cleo-anima-1@mac", login: "cleo-gotako[bot]" },
    { agent: "pia", meshId: "pia-anima-1@mac", login: "pia-gotako[bot]" },
    { agent: "rio", meshId: "rio-anima-1@mac", login: "rio-gotako[bot]" },
  ];
  const multi: MeshJobsWorkConfig = { ...config, reviewers };
  const oldHead = "a".repeat(40);
  const newHead = "b".repeat(40);
  const run = async (busyAgents: string[]) => {
    const store = WorkStore.open(":memory:", { rootBase: "/w" });
    const w = store.createWork({ repo: "a/x", issue: 4, approvedDigest: "d9d9d9d9d9d9", config: loadWorkConfig({ author: "finn" }) }).work;
    store.recordPullRequest(w.workId, { number: 12, head: oldHead, url: "u" });
    store.setState(w.workId, "in-review");
    const jobs: Array<Record<string, never>> = [];
    const deps = {
      ...fakes(store),
      workGithub: {
        findPullRequest: async () => null,
        pullRequest: async () => ({
          repo: "a/x", number: 12, url: "u", state: "open" as const, merged: false, headSha: newHead,
          headRef: w.branch, baseRef: "master", body: "Closes #4", authorLogin: "finn-gotako[bot]", mergeable: true,
        }),
        // cleo holds a standing change request on this pull request
        reviews: async () => [
          { id: 1, state: "CHANGES_REQUESTED", commitId: oldHead, authorLogin: "cleo-gotako[bot]", authorType: "Bot", url: "u", submittedAt: "t", body: "fix it" },
        ],
      },
      // The consumer's own busy set names agents, not Mesh IDs: the mapping goes through the configured reviewers.
      enqueuer: { enqueue: async (input: Record<string, never>) => { jobs.push(input); return { id: "j" }; }, confirm: async () => {} },
      busyAgents: () => busyAgents,
    };
    const { reconciler } = buildWorkRuntime(multi, deps as never);
    await reconciler.tick();
    const event = store.listEvents(w.workId).filter((e) => e.kind === "review-assignment").at(-1)!;
    const detail = event.detail as {
      chosen: Array<{ meshId: string; level: number; reserved?: true }>;
      skipped: Array<{ meshId: string; level: number }>;
    };
    const result = { job: jobs.at(-1) as Record<string, never> | undefined, detail };
    store.close();
    return result;
  };

  // A busy change-request holder keeps a reserved slot; a busy ordinary reviewer is level 3; the free
  // independent reviewer takes the other slot.
  const { job, detail } = await run(["cleo", "pia"]);
  expect(job!.eligible).toEqual(["cleo-anima-1@mac", "rio-anima-1@mac"]);
  expect(detail.chosen.find((c) => c.meshId === "cleo-anima-1@mac")).toMatchObject({ level: 1, reserved: true });
  expect(detail.chosen.find((c) => c.meshId === "rio-anima-1@mac")).toMatchObject({ level: 2 });
  expect(detail.skipped.find((s) => s.meshId === "pia-anima-1@mac")).toMatchObject({ level: 3 });

  // With nobody busy from the process record the holder is free, so it is asked first with no reserved slot.
  const free = await run([]);
  expect(free.job!.eligible[0]).toBe("cleo-anima-1@mac");
  expect(free.detail.chosen.find((c) => c.meshId === "cleo-anima-1@mac")).toMatchObject({ level: 1 });
  expect(free.detail.chosen.find((c) => c.meshId === "cleo-anima-1@mac")!.reserved).toBeUndefined();
});

test("the runtime hands the configured stall limit to the reconciler, which parks a silent revise job (#781)", async () => {
  let clock = 1_700_000_000_000;
  const store = WorkStore.open(":memory:", { rootBase: "/w", now: () => clock });
  const head = "a".repeat(40);
  const w = store.createWork({ repo: "a/x", issue: 5, approvedDigest: "d7d7d7d7d7d7", config: loadWorkConfig({ author: "finn" }) }).work;
  store.recordPullRequest(w.workId, { number: 12, head, url: "u" });
  // The form the reconciler leaves a work in when a standing change request has queued and dispatched its revise job.
  const key = `revise:${w.workId}@${head}`;
  store.enqueueOutbox({ key, workId: w.workId, purpose: "revise", payload: { repo: w.repo, number: 12, head, reviews: [1] } });
  store.completeOutbox(key);
  store.setState(w.workId, "revising");
  store.appendEvent(w.workId, "revise-dispatched", { jobId: "job-silent", head, number: 12 });
  clock += 90_000;
  const pr = {
    repo: w.repo, number: 12, url: "u", state: "open" as const, merged: false, headSha: head,
    headRef: w.branch, baseRef: "master", body: "Closes #5", authorLogin: "finn-gotako[bot]", mergeable: true,
  };
  const deps = {
    ...fakes(store),
    workGithub: {
      findPullRequest: async () => pr,
      pullRequest: async () => pr,
      // A standing change request whose revise job never came back.
      reviews: async () => [{
        id: 1, state: "CHANGES_REQUESTED", commitId: head, authorLogin: "cleo-gotako[bot]",
        authorType: "Bot", url: "u", submittedAt: "2026-12-06T00:00:00Z", body: "please fix",
      }],
    },
    now: () => clock,
  } as never;
  // Under the two-hour default this is still in progress; only a limit the config actually carries parks it.
  const { reconciler } = buildWorkRuntime({ ...config, reviseStallMs: 60_000 }, deps);
  await reconciler.tick();
  expect(store.getWork(w.workId)!.state).toBe("blocked");
  store.close();
});

test("assignee mode's runtime forwards the skipped claim-time gate to the handler (#780 review)", async () => {
  // The dispatcher applies no review gate in assignee mode, so the work handler it feeds must not either: an assigned
  // issue carries no approval label, and the label-mode gate would block every assignee-mode start as "approval changed".
  const { mkdtempSync, realpathSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { issueDigest12 } = await import("../../src/work/approval");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "work-gate-skip-")));
  const store = WorkStore.open(":memory:", { rootBase: root });
  try {
    for (const skipApprovalGate of [true, false]) {
      const w = store.createWork({
        repo: "a/x", issue: 4, approvedDigest: issueDigest12("b"), config: loadWorkConfig({ author: "finn" }),
      }).work;
      let ran = 0;
      const { handler } = buildWorkRuntime(config, {
        ...fakes(store),
        ...(skipApprovalGate ? { skipApprovalGate: true } : {}),
        // No approval evidence at all: no label, no owner grant, no quorum.
        github: {
          issue: async () => ({ title: "t", body: "b" }),
          issueState: async () => ({ title: "t", body: "b", labels: [], authorLogin: "author", comments: [] }),
          pullRequest: async () => { throw new Error("x"); }, diff: async () => "", reviews: async () => [],
        },
        executor: {
          ready: () => ({ ok: true as const }),
          runSession: async () => { ran += 1; return { stopCause: "max_reached", iterations: 1, execMs: 1, cessation: "proven" as const }; },
        },
      } as never);
      const job = {
        id: "job-a", type: "start-work", slots: 1, state: "queued", claims: [], eligible: ["finn-anima-1@mac"],
        target: { repo: "a/x", kind: "issue", number: 4 }, workRef: `${w.workId}.${w.approvedDigest.slice(0, 12)}`,
        createdAt: Date.now(), expiresAt: Date.now() + 60_000,
      };
      const claim = { id: "claim-a", jobId: "job-a" };
      await handler.run({ worker: "finn", claim, job, jobs: { pending: async () => 0 } } as never);
      if (skipApprovalGate) {
        // The skipped gate spends a session despite the missing label.
        expect(ran).toBe(1);
      } else {
        // Without the skip the same start is refused: the gate is only bypassed when the dispatcher bypassed it.
        expect(ran).toBe(0);
        expect(store.getWork(w.workId)).toMatchObject({ state: "blocked", blockedReason: "approval changed" });
      }
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
