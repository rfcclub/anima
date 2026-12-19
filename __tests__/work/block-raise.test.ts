/**
 * A blocked work always has something waiting: one raise per block, naming the work, the issue, the reason class
 * and one proposed unblock action. The same reason and head are never raised twice, a raise whose send failed is
 * retried with the same message ID, and a later block for another reason or head is new information and is raised.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadWorkConfig } from "../../src/work/config";
import { Reconciler, type MeshEnqueuer, type ReconcilerConfig } from "../../src/work/reconciler";
import { WorkStore } from "../../src/work/store";
import {
  blockRaiseStatus, blockReasonClass, buildBlockRaiseNotice, currentBlockRaiseKey, proposedUnblock, raiseBlockedWorks,
} from "../../src/work/block-raise";
import type { PullRequestInfo, ReviewInfo, WorkGitHub } from "../../src/work/evidence";

const HEAD1 = "a".repeat(40);
const HEAD2 = "b".repeat(40);

let store: WorkStore;
let clock: number;
let workId: string;

const config: ReconcilerConfig = {
  base: "master",
  authorActorByAgent: { finn: "finn-gotako[bot]" },
  authorMeshIds: ["finn@anima"],
  reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }],
  retryBackoffMs: 60_000,
};

beforeEach(() => {
  store = WorkStore.open(":memory:", { rootBase: "/w" });
  clock = 1_000_000;
  workId = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({}) }).work.workId;
  store.setState(workId, "running");
});
afterEach(() => store.close());

function blocked(reason: string, head: string | null = null): void {
  if (head) store.recordPullRequest(workId, { number: 12, head, url: "https://github.com/rfcclub/anima/pull/12" });
  store.setState(workId, "blocked", reason);
}

function raises(): Array<{ kind: string; detail: Record<string, unknown> }> {
  return store.listEvents(workId).filter((event) => event.kind.startsWith("block-raise")) as never;
}

describe("block reason classes", () => {
  test("each block reason maps to one class", () => {
    expect(blockReasonClass("sessions exhausted (3 of 3 used)")).toBe("limit");
    expect(blockReasonClass("execution time limit reached")).toBe("limit");
    expect(blockReasonClass("no progress in 3 revise rounds")).toBe("no-progress");
    expect(blockReasonClass("start job expired 3 times without running")).toBe("start-expired");
    expect(blockReasonClass("approval changed")).toBe("approval-changed");
    expect(blockReasonClass("no verified pull request: pull request author is someone-else[bot], expected finn-gotako[bot]")).toBe("actor-mismatch");
    expect(blockReasonClass("operator stopped the work")).toBe("operator");
    expect(blockReasonClass(null)).toBe("other");
  });

  test("every class proposes exactly one unblock action", () => {
    for (const cls of ["limit", "no-progress", "start-expired", "approval-changed", "actor-mismatch", "fallback-head", "operator", "other"] as const) {
      const action = proposedUnblock(cls);
      expect(action.length).toBeGreaterThan(0);
      expect(action.split(". ").length).toBe(1);
    }
  });

  test("the notice names the work, the issue, the class and the proposed action", () => {
    const text = buildBlockRaiseNotice({
      workId: "w1111111111", repo: "rfcclub/anima", issue: 7,
      reasonClass: "no-progress", reason: "no progress in 3 revise rounds",
      action: proposedUnblock("no-progress"),
    });
    expect(text).toContain("w1111111111");
    expect(text).toContain("rfcclub/anima#7");
    expect(text).toContain("no-progress");
    expect(text).toContain(proposedUnblock("no-progress"));
  });
});

describe("raising a blocked work", () => {
  function raiseDeps(sent: Array<{ target: string; text: string; messageId?: string }>, send: (() => Promise<void>) | null = null) {
    return {
      store, ownerMeshId: "loop@anima", log: () => {},
      contact: send
        ? async () => { await send(); }
        : async (input: { meshId: string; content: string; messageId: string }) => { sent.push({ target: input.meshId, text: input.content, messageId: input.messageId }); },
    };
  }

  test("a blocked work raises once, with its class and one proposed action", async () => {
    blocked("no progress in 3 revise rounds", HEAD1);
    const sent: Array<{ target: string; text: string; messageId?: string }> = [];
    expect(await raiseBlockedWorks(raiseDeps(sent))).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.target).toBe("loop@anima");
    expect(sent[0]!.text).toContain(workId);
    expect(sent[0]!.text).toContain("rfcclub/anima#7");
    expect(sent[0]!.text).toContain("no-progress");
    expect(sent[0]!.text).toContain(proposedUnblock("no-progress"));
    expect(raises().filter((event) => event.kind === "block-raise-delivered")).toHaveLength(1);
  });

  test("a second poll with the same reason and head sends nothing", async () => {
    blocked("no progress in 3 revise rounds", HEAD1);
    const sent: Array<{ target: string; text: string; messageId?: string }> = [];
    await raiseBlockedWorks(raiseDeps(sent));
    expect(await raiseBlockedWorks(raiseDeps(sent))).toBe(0);
    expect(sent).toHaveLength(1);
  });

  test("a failed send is retried with the same message ID, not recorded as raised twice", async () => {
    blocked("no progress in 3 revise rounds", HEAD1);
    const sent: Array<{ target: string; text: string; messageId?: string }> = [];
    let clock = 1_000_000;
    const failing = { ...raiseDeps(sent, async () => { throw new Error("mesh down"); }), now: () => clock };
    expect(await raiseBlockedWorks(failing)).toBe(0);
    expect(sent).toHaveLength(0);
    expect(raises().filter((event) => event.kind === "block-raise-delivered")).toHaveLength(0);
    // The retry waits out the backoff of the failed send, then reuses the same message ID.
    clock += 61_000;
    expect(await raiseBlockedWorks({ ...raiseDeps(sent), now: () => clock })).toBe(1);
    expect(sent).toHaveLength(1);
    const recorded = raises().find((event) => event.kind === "block-raised")!;
    expect(sent[0]!.messageId).toBe(`block-raise:${workId}@${HEAD1}:no-progress:1`);
    expect(recorded.detail).toMatchObject({ reasonClass: "no-progress", head: HEAD1 });
  });

  test("a send failure is recorded, and a prolonged outage is not retried on every poll", async () => {
    blocked("no progress in 3 revise rounds", HEAD1);
    let clock = 1_000_000;
    let attempts = 0;
    const failing = {
      store, ownerMeshId: "loop@anima", log: () => {}, now: () => clock, retryBackoffMs: 60_000,
      contact: async () => { attempts += 1; throw new Error("mesh down"); },
    };
    expect(await raiseBlockedWorks(failing)).toBe(0);
    expect(attempts).toBe(1);
    // The failed attempt is recorded, so a mesh outage is a bounded retry and not a send on every poll.
    expect(raises().filter((event) => event.kind === "block-raise-failed")).toHaveLength(1);
    clock += 30_000;
    expect(await raiseBlockedWorks(failing)).toBe(0);
    expect(attempts).toBe(1);
    // Once the backoff has passed the notice is retried, and it is still the same block.
    clock += 31_000;
    const sent: Array<{ target: string; text: string; messageId?: string }> = [];
    const deps = raiseDeps(sent);
    expect(await raiseBlockedWorks({ ...deps, now: () => clock, retryBackoffMs: 60_000 })).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.messageId).toBe(`block-raise:${workId}@${HEAD1}:no-progress:1`);
    expect(raises().filter((event) => event.kind === "block-raise-failed")).toHaveLength(1);
  });

  test("a later block for another head is new information and is raised", async () => {
    blocked("no progress in 3 revise rounds", HEAD1);
    const sent: Array<{ target: string; text: string; messageId?: string }> = [];
    await raiseBlockedWorks(raiseDeps(sent));
    store.setState(workId, "running");
    blocked("no progress in 3 revise rounds", HEAD2);
    expect(await raiseBlockedWorks(raiseDeps(sent))).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.messageId).toContain(HEAD2);
  });

  test("a second block after a retry is raised again, as a different block", async () => {
    blocked("no progress in 3 revise rounds", HEAD1);
    const sent: Array<{ target: string; text: string; messageId?: string }> = [];
    await raiseBlockedWorks(raiseDeps(sent));
    // The retry ran and blocked again without progress: another block, so it is raised on its own.
    store.setState(workId, "running");
    store.setState(workId, "blocked", "no progress in 3 revise rounds");
    expect(await raiseBlockedWorks(raiseDeps(sent))).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.messageId).not.toBe(sent[0]!.messageId);
  });

  test("a retry and a new session without another state event start a new block", async () => {
    blocked("no progress in 3 revise rounds", HEAD1);
    const sent: Array<{ target: string; text: string; messageId?: string }> = [];
    await raiseBlockedWorks(raiseDeps(sent));
    // The retry re-queues the work and the next session reserves without writing a `state` event in between.
    store.appendEvent(workId, "no-progress-retry", { block: 1, author: "vesta", previousAuthor: "finn" });
    store.appendEvent(workId, "session-reserved", { no: 2, jobId: "j2", claimId: "c2", deadlineMs: 1000, head: HEAD1 });
    store.setState(workId, "blocked", "no progress in 3 revise rounds");
    // Same reason and head, but a new block episode: it is raised on its own.
    expect(await raiseBlockedWorks(raiseDeps(sent))).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.messageId).not.toBe(sent[0]!.messageId);
  });

  test("a delivered send whose receipt failed is not sent again; the receipt is healed", async () => {
    blocked("no progress in 3 revise rounds", HEAD1);
    const sent: Array<{ target: string; text: string; messageId?: string }> = [];
    // The send goes out, but writing the receipt fails: the owner must not be told a second time (rfcclub/anima#801).
    let failReceipt = true;
    const flaky = {
      listWorks: () => store.listWorks(),
      listEvents: (id: string) => store.listEvents(id),
      appendEvent: (id: string, kind: string, detail: unknown) => {
        if (kind === "block-raise-delivered" && failReceipt) {
          failReceipt = false;
          throw new Error("db busy");
        }
        store.appendEvent(id, kind, detail);
      },
    };
    const deps = { store: flaky, ownerMeshId: "loop@anima", log: () => {},
      contact: async (input: { meshId: string; content: string; messageId: string }) => {
        sent.push({ target: input.meshId, text: input.content, messageId: input.messageId });
      } };
    await raiseBlockedWorks(deps);
    expect(sent).toHaveLength(1);
    // The next poll heals the receipt instead of telling the owner again.
    await raiseBlockedWorks(deps);
    expect(sent).toHaveLength(1);
    expect(raises().filter((event) => event.kind === "block-raise-delivered")).toHaveLength(1);
  });

  test("a raise whose receipt never persists is healed later, never sent a second time", async () => {
    blocked("no progress in 3 revise rounds", HEAD1);
    const sent: Array<{ target: string; text: string; messageId?: string }> = [];
    // The store refuses the receipt on every attempt, so the raise is left pending with no receipt at all.
    let broken = true;
    const flaky = {
      listWorks: () => store.listWorks(),
      listEvents: (id: string) => store.listEvents(id),
      appendEvent: (id: string, kind: string, detail: unknown) => {
        if (kind === "block-raise-delivered" && broken) throw new Error("db busy");
        store.appendEvent(id, kind, detail);
      },
    };
    const deps = { store: flaky, ownerMeshId: "loop@anima", log: () => {},
      contact: async (input: { meshId: string; content: string; messageId: string }) => {
        sent.push({ target: input.meshId, text: input.content, messageId: input.messageId });
      } };
    await raiseBlockedWorks(deps);
    expect(sent).toHaveLength(1);
    // The store works again: the missing receipt is written, and the owner is not told the same block twice.
    broken = false;
    await raiseBlockedWorks(deps);
    expect(sent).toHaveLength(1);
    expect(raises().filter((event) => event.kind === "block-raise-delivered")).toHaveLength(1);
    // And a third poll is quiet, because the receipt is now there.
    expect(await raiseBlockedWorks(deps)).toBe(0);
    expect(sent).toHaveLength(1);
  });

  test("a raise recorded before a restart is sent again with the same message ID (rfcclub/anima#801 review)", async () => {
    blocked("no progress in 3 revise rounds", HEAD1);
    const key = `block-raise:${workId}@${HEAD1}:no-progress:1`;
    // An earlier process wrote the raise into the outbox and stopped before reaching the mesh. The claim is only a
    // sendable record: it does not prove the owner was told, so the next process sends it.
    store.appendEvent(workId, "block-raised", {
      key, head: HEAD1, reasonClass: "no-progress", reason: "no progress in 3 revise rounds",
    });
    const sent: Array<{ target: string; text: string; messageId?: string }> = [];
    expect(await raiseBlockedWorks(raiseDeps(sent))).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.messageId).toBe(key);
    expect(sent[0]!.text).toContain(workId);
    expect(sent[0]!.text).toContain("no-progress");
    // The receipt now exists, so the same block is not sent a third time.
    expect(await raiseBlockedWorks(raiseDeps(sent))).toBe(0);
    expect(sent).toHaveLength(1);
  });

  test("a raise the outbox kept survives a restart with its notice text", async () => {
    blocked("no progress in 3 revise rounds", HEAD1);
    const key = `block-raise:${workId}@${HEAD1}:no-progress:1`;
    // The outbox entry carries the exact notice, so a restarted process sends that notice and not a later rewrite.
    store.appendEvent(workId, "block-raised", {
      key, head: HEAD1, reasonClass: "no-progress", reason: "no progress in 3 revise rounds",
      meshId: "owner@anima", content: "the notice the first process wrote",
    });
    const sent: Array<{ target: string; text: string; messageId?: string }> = [];
    expect(await raiseBlockedWorks(raiseDeps(sent))).toBe(1);
    expect(sent[0]!.messageId).toBe(key);
    expect(sent[0]!.target).toBe("owner@anima");
    expect(sent[0]!.text).toBe("the notice the first process wrote");
  });

  test("a claim whose send failed before the restart is sent again", async () => {
    blocked("no progress in 3 revise rounds", HEAD1);
    const key = `block-raise:${workId}@${HEAD1}:no-progress:1`;
    // The earlier process claimed the raise, its send failed, and it recorded neither a receipt nor the failure... it
    // did record the failure, so the next process knows the notice never left and must send it (rfcclub/anima#801).
    store.appendEvent(workId, "block-raised", { key, head: HEAD1, reasonClass: "no-progress", reason: "no progress in 3 revise rounds", attempt: "previous-process" });
    store.appendEvent(workId, "block-raise-failed", { key, head: HEAD1, reasonClass: "no-progress", reason: "no progress in 3 revise rounds", at: clock });
    const sent: Array<{ target: string; text: string; messageId?: string }> = [];
    clock += 61_000;
    expect(await raiseBlockedWorks({ ...raiseDeps(sent), now: () => clock })).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.messageId).toBe(key);
  });

  test("only a delivery receipt ends a raise; a recorded claim alone stays pending", async () => {
    blocked("no progress in 3 revise rounds", HEAD1);
    await raiseBlockedWorks({ ...raiseDeps([]), contact: async () => { throw new Error("mesh down"); } });
    const events = store.listEvents(workId);
    expect(events.filter((event) => event.kind === "block-raise-delivered")).toHaveLength(0);
    const statusKey = currentBlockRaiseKey({ workId, prHead: HEAD1, blockedReason: "no progress in 3 revise rounds" }, events);
    expect(blockRaiseStatus(events, statusKey)).toBe("pending");
  });

  test("an unblocked work is never raised", async () => {
    const sent: Array<{ target: string; text: string; messageId?: string }> = [];
    expect(await raiseBlockedWorks(raiseDeps(sent))).toBe(0);
    expect(sent).toHaveLength(0);
  });

  test("a block seen with no inbox is raised once an inbox is registered", async () => {
    blocked("no progress in 3 revise rounds", HEAD1);
    expect(await raiseBlockedWorks({ store, ownerMeshId: null, log: () => {} } as never)).toBe(0);
    const sent: Array<{ target: string; text: string; messageId?: string }> = [];
    expect(await raiseBlockedWorks(raiseDeps(sent))).toBe(1);
    expect(sent).toHaveLength(1);
  });

  test("without an owner inbox the block is logged once instead of raised on every poll", async () => {
    blocked("no progress in 3 revise rounds", HEAD1);
    const errors: string[] = [];
    const deps = { store, ownerMeshId: null, log: (level: string, message: string) => { if (level === "error") errors.push(message); } };
    expect(await raiseBlockedWorks(deps as never)).toBe(0);
    expect(await raiseBlockedWorks(deps as never)).toBe(0);
    expect(errors).toHaveLength(1);
  });
});

class FakeGitHub implements WorkGitHub {
  async findPullRequest(): Promise<PullRequestInfo | null> { return null; }
  async pullRequest(): Promise<PullRequestInfo> { throw new Error("unused"); }
  async reviews(): Promise<ReviewInfo[]> { return []; }
}

class FakeMesh implements MeshEnqueuer {
  async enqueue(): Promise<{ id: string }> { return { id: "job-1" }; }
  async confirm(): Promise<void> {}
}

describe("the reconciler raises every block it sees", () => {
  test("one raise per block over repeated ticks", async () => {
    blocked("start job expired 3 times without running");
    const sent: Array<{ target: string; text: string; messageId?: string }> = [];
    const reconciler = new Reconciler({
      store, github: new FakeGitHub(), mesh: new FakeMesh(), config, now: () => clock,
      ownerMeshId: "loop@anima",
      contact: async (input) => { sent.push({ target: input.meshId, text: input.content, messageId: input.messageId }); },
    });
    await reconciler.tick();
    await reconciler.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("start-expired");
    expect(sent[0]!.text).toContain(workId);
  });
});
