/**
 * Guarded blocker decisions (rfcclub/anima#828), observe-only slice, exercised through the reconciler tick: rule-handled
 * blocks never call the adapter, every refusal records a fallback reason, nothing is executed, a duplicate poll or a
 * crash after dispatch does not repeat the call, and the intervention bound holds across a restart.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadWorkConfig } from "../../src/work/config";
import { Reconciler, type MeshEnqueuer, type ReconcilerConfig } from "../../src/work/reconciler";
import { WorkStore } from "../../src/work/store";
import type { PullRequestInfo, ReviewInfo, WorkGitHub } from "../../src/work/evidence";
import {
  buildSnapshot, enumerateActions, fakeDecisionAdapter, reportBlockerDecisions, type DecisionAdapter, type DecisionRequest,
} from "../../src/work/blocker-decision";

class FakeGitHub implements WorkGitHub {
  async findPullRequest(): Promise<PullRequestInfo | null> { return null; }
  async pullRequest(): Promise<PullRequestInfo> { throw new Error("unused"); }
  async reviews(): Promise<ReviewInfo[]> { return []; }
}
class FakeMesh implements MeshEnqueuer {
  async enqueue(): Promise<{ id: string }> { return { id: "job-1" }; }
  async confirm(): Promise<void> {}
}

const config: ReconcilerConfig = {
  base: "master", authorActorByAgent: { finn: "finn-gotako[bot]" }, authorMeshIds: ["finn@anima"],
  reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }], retryBackoffMs: 60_000,
};

let store: WorkStore;
let workId: string;
beforeEach(() => {
  store = WorkStore.open(":memory:", { rootBase: "/w" });
  workId = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({}) }).work.workId;
  store.setState(workId, "running");
});
afterEach(() => store.close());

function tickWith(blockerDecision: ConstructorParameters<typeof Reconciler>[0]["blockerDecision"]): Reconciler {
  return new Reconciler({ store, github: new FakeGitHub(), mesh: new FakeMesh(), config, now: () => 1_000_000, blockerDecision });
}
const decisions = () => store.listEvents(workId).filter((e) => e.kind === "blocker-decision") as Array<{ detail: Record<string, unknown> }>;
const validAnswer = (r: DecisionRequest) => ({ actionId: r.actions[0]!.id, evidenceRefs: ["reason"] });

describe("blocker decisions", () => {
  test("rule-handled classes make no decision call and no record", async () => {
    const adapter = fakeDecisionAdapter(validAnswer);
    for (const reason of ["sessions exhausted (3 of 3 used)", "approval changed", "operator stopped the work",
      "dirty tree at done: the revise session left uncommitted edits and published no new head", "revise job stalled"]) {
      store.setState(workId, "blocked", reason);
      await tickWith({ mode: "observe", adapter }).tick();
      store.setState(workId, "running");
    }
    expect(adapter.calls).toHaveLength(0);
    expect(decisions()).toHaveLength(0);
  });

  test("an unknown blocker records one proposal, executes nothing and leaves the work blocked", async () => {
    store.setState(workId, "blocked", "something odd");
    const adapter = fakeDecisionAdapter(validAnswer);
    const reconciler = tickWith({ mode: "observe", adapter });
    await reconciler.tick();
    await reconciler.tick();
    expect(adapter.calls).toHaveLength(1);
    expect(decisions().map((e) => e.detail.outcome)).toEqual(["proposed", "fallback"]);
    expect(decisions().every((e) => e.detail.executed === false)).toBe(true);
    expect(store.getWork(workId)!.state).toBe("blocked");
  });

  test("off mode and an absent setting never call the adapter", async () => {
    store.setState(workId, "blocked", "something odd");
    const adapter = fakeDecisionAdapter(validAnswer);
    await tickWith({ mode: "off", adapter }).tick();
    await tickWith(undefined).tick();
    expect(adapter.calls).toHaveLength(0);
  });

  test.each([
    ["unknown action", { actionId: "run-shell:x", evidenceRefs: ["reason"] }, "unknown-action"],
    ["malformed output", "retry please", "invalid-response"],
    ["absent evidence", (r: DecisionRequest) => ({ actionId: r.actions[0]!.id, evidenceRefs: [] }), "no-evidence"],
    ["invented evidence", (r: DecisionRequest) => ({ actionId: r.actions[0]!.id, evidenceRefs: ["quarantine/path"] }), "unknown-evidence"],
    ["explanation the adapter does not support", (r: DecisionRequest) => ({ ...validAnswer(r), explanation: "x" }), "unsupported-field"],
    ["probabilities the adapter does not support", (r: DecisionRequest) => ({ ...validAnswer(r), probabilities: { a: 1 } }), "unsupported-field"],
  ])("%s falls back with a reason", async (_name, answer, reason) => {
    store.setState(workId, "blocked", "something odd");
    await tickWith({ mode: "observe", adapter: fakeDecisionAdapter(answer as never) }).tick();
    expect(decisions()[0]!.detail).toMatchObject({ outcome: "fallback", reason, executed: false });
  });

  test("a throwing adapter and a timeout fall back", async () => {
    store.setState(workId, "blocked", "something odd");
    const failing: DecisionAdapter = { name: "bad", decide: async () => { throw new Error("boom"); } };
    await tickWith({ mode: "observe", adapter: failing }).tick();
    store.setState(workId, "running");
    store.setState(workId, "blocked", "another odd thing");
    const hung: DecisionAdapter = { name: "hung", decide: () => new Promise(() => {}) };
    await tickWith({ mode: "observe", adapter: hung, timeoutMs: 5 }).tick();
    expect(decisions().map((e) => e.detail.reason)).toEqual(["adapter-error", "timeout"]);
  });

  test("a supported explanation is kept; a missing adapter is a recorded fallback", async () => {
    store.setState(workId, "blocked", "something odd");
    await tickWith({ mode: "observe" }).tick();
    expect(decisions()[0]!.detail.reason).toBe("no-adapter");
    const adapter = fakeDecisionAdapter((r: DecisionRequest) => ({ ...validAnswer(r), explanation: "why", probabilities: { a: 0.9 } }),
      { supportsExplanation: true, supportsProbabilities: true });
    await tickWith({ mode: "observe", adapter }).tick();
    expect(decisions().at(-1)!.detail).toMatchObject({ outcome: "proposed", explanation: "why", probabilities: { a: 0.9 } });
  });

  test("a crash after dispatch is reconciled without a second call", async () => {
    store.setState(workId, "blocked", "something odd");
    const snapshot = buildSnapshot(store.getWork(workId)!, store.listEvents(workId));
    store.appendEvent(workId, "blocker-decision-requested", { key: `blocker-decision:${workId}@${snapshot.revision}#1`, revision: snapshot.revision });
    const adapter = fakeDecisionAdapter(validAnswer);
    const reconciler = tickWith({ mode: "observe", adapter });
    await reconciler.tick();
    await reconciler.tick();
    expect(adapter.calls).toHaveLength(0);
    expect(decisions().map((e) => e.detail.reason)).toEqual(["dispatch-unresolved", "intervention-bound"]);
  });

  test("unchanged evidence reaches the bound once, and a restart does not reset it", async () => {
    store.setState(workId, "blocked", "something odd");
    const adapter = fakeDecisionAdapter(validAnswer);
    // A fresh reconciler per tick stands for a restart: only the store carries the history.
    for (let i = 0; i < 4; i += 1) await tickWith({ mode: "observe", adapter, maxInterventions: 2 }).tick();
    expect(adapter.calls).toHaveLength(2);
    expect(decisions().filter((e) => e.detail.reason === "intervention-bound")).toHaveLength(1);
  });

  test("the snapshot offers only typed actions, none that name a command or path", () => {
    store.setState(workId, "blocked", "something odd");
    const actions = enumerateActions(buildSnapshot(store.getWork(workId)!, store.listEvents(workId)));
    expect(actions.map((a) => a.kind)).toEqual(["diagnose-readonly", "wait-evidence", "escalate"]);
    store.setState(workId, "running");
    store.setState(workId, "blocked", "approval changed");
    expect(enumerateActions(buildSnapshot(store.getWork(workId)!, store.listEvents(workId)))).toEqual([]);
  });

  test("the report does not count the intervention-bound record as a decision", async () => {
    store.setState(workId, "blocked", "something odd");
    const adapter = fakeDecisionAdapter(validAnswer);
    const reconciler = tickWith({ mode: "observe", adapter });
    await reconciler.tick();
    await reconciler.tick();
    const report = reportBlockerDecisions(store.listEvents(workId));
    expect(report).toMatchObject({ decisions: 1, calls: 1 });
  });

  test("the report counts calls, fallbacks and latency and withholds a verdict on few decisions", async () => {
    store.setState(workId, "blocked", "something odd");
    await tickWith({ mode: "observe", adapter: fakeDecisionAdapter(validAnswer) }).tick();
    const report = reportBlockerDecisions(store.listEvents(workId));
    expect(report).toMatchObject({ decisions: 1, proposed: 1, calls: 1, recommendation: "insufficient-data" });
  });
});
