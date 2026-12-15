import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActivationCandidate } from "./activation-candidate";
import { ActivationBroker } from "./activation-broker";
import { ActivationBudget } from "./activation-budget";
import { ActivationExecutor } from "./activation-executor";
import { ActivationStore } from "./activation-store";
import { __resetActivationLayer, getOrCreateActivationLayer } from "./activation-layer";

const NOW = 10_000;

function candidate(agentId: string, n: number, executor = "mesh-session"): ActivationCandidate {
  return {
    key: `${agentId}:${n}`, agentId, sourceKind: "mesh", sourceRef: `mesh:${n}`, sourceVersion: 1,
    occurrenceKey: `mesh:${n}`, urgency: 5, dueAt: n, costClass: "T1", executor, summary: "s", reasonRef: `mesh:${n}`,
  } as ActivationCandidate;
}

/** A broker with a real store, whose timer drives dispatchNext the way the activation layer does. */
function harness(meshConcurrency: number) {
  const dir = mkdtempSync(join(tmpdir(), "activation-concurrency-"));
  const store = new ActivationStore(join(dir, "memory.db"));
  const running: string[] = [];
  const started: string[] = [];
  const finish = new Map<string, () => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const broker: ActivationBroker = new ActivationBroker({
    meshConcurrency,
    armTimer: (at) => {
      if (timer) clearTimeout(timer);
      if (at === null) return;
      timer = setTimeout(() => {
        void broker.dispatchNext(NOW, (claim) => new Promise<string>((resolve) => {
          const key = claim.candidate.key!;
          running.push(claim.candidate.agentId);
          started.push(key);
          finish.set(key, () => { running.splice(running.indexOf(claim.candidate.agentId), 1); resolve("effect"); });
        }));
      }, 0);
    },
    store,
    budget: new ActivationBudget(store, { colonyDailyLimit: Number.POSITIVE_INFINITY, agentDailyLimit: Number.POSITIVE_INFINITY }),
    executor: new ActivationExecutor(store),
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
  const close = () => { if (timer) clearTimeout(timer); store.close(); rmSync(dir, { recursive: true, force: true }); };
  return { broker, running, started, finish, settle, close };
}

test("a backlog runs at most the colony limit at once and one session per agent", async () => {
  const h = harness(2);
  try {
    for (const [agent, n] of [["a", 1], ["b", 2], ["c", 3], ["d", 4], ["a", 5]] as const) h.broker.enqueue(candidate(agent, n));
    await h.settle();
    expect([...h.running].sort()).toEqual(["a", "b"]);
    expect(h.broker.pendingCount()).toBe(3);
  } finally { h.close(); }
});

test("every finished session starts the next waiting one until the backlog is drained", async () => {
  const h = harness(2);
  try {
    for (const [agent, n] of [["a", 1], ["a", 2], ["b", 3], ["c", 4], ["c", 5]] as const) h.broker.enqueue(candidate(agent, n));
    await h.settle();
    for (let round = 0; round < 6; round += 1) {
      for (const [key, done] of [...h.finish]) { h.finish.delete(key); done(); }
      await h.settle();
      expect(h.running.length).toBeLessThanOrEqual(2);
      expect(new Set(h.running).size).toBe(h.running.length);
    }
    expect([...h.started].sort()).toEqual(["a:1", "a:2", "b:3", "c:4", "c:5"]);
    expect(h.broker.pendingCount()).toBe(0);
  } finally { h.close(); }
});

test("a direct wake for an agent already in a session is refused and stays queued", async () => {
  const h = harness(4);
  try {
    h.broker.enqueue(candidate("a", 1));
    await h.settle();
    h.broker.enqueue(candidate("a", 2));
    const result = await h.broker.dispatchCandidate("a:2", NOW, async () => "effect");
    expect(result).toEqual({ ok: false, reason: "busy" });
    expect(h.broker.pendingCount()).toBe(1);
  } finally { h.close(); }
});

test("a reflection claim is not held back by the mesh session limit", async () => {
  const h = harness(1);
  try {
    h.broker.enqueue(candidate("a", 1));
    await h.settle();
    h.broker.enqueue(candidate("a", 2, "reflection"));
    expect(h.broker.claimCandidate("a:2", NOW).ok).toBe(true);
  } finally { h.close(); }
});

test("the activation layer sets no daily ceiling", () => {
  const dir = mkdtempSync(join(tmpdir(), "activation-ceiling-"));
  __resetActivationLayer();
  const layer = getOrCreateActivationLayer({ activationMode: "gate", roomsDir: dir, log: () => {} })!;
  try {
    const refused: string[] = [];
    for (let i = 0; i < 250; i += 1) {
      const result = layer.budget.reserve({ leaseId: `lease-${i}`, agentId: "a", executor: "mesh-session", costClass: "T1", now: NOW });
      if (!result.ok) refused.push(result.reason);
    }
    expect(refused).toEqual([]);
  } finally {
    layer.store.close();
    __resetActivationLayer();
    rmSync(dir, { recursive: true, force: true });
  }
});
