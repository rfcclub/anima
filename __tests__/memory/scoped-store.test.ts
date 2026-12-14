import { test, expect } from "bun:test";
import type { AgentMemoryEntry, AgentMemoryStore } from "../../src/memory/contract";
import {
  ScopedMemoryStore,
  MemoryScopeViolationError,
  InvalidMemoryScopeError,
  guardAgentWrites,
  guardMemoryStore,
} from "../../src/memory/scoped-store";

function fakeStore() {
  const written: AgentMemoryEntry[] = [];
  const store: AgentMemoryStore = {
    async remember(entry) {
      const full: AgentMemoryEntry = { ...entry, id: `id-${written.length}`, createdAt: new Date().toISOString() };
      written.push(full);
      return full;
    },
    async recall() { return []; },
    async bootstrap() { return []; },
    async forget() {},
  };
  return { store, written };
}

const base = { content: "m", tags: [], confidence: 0.8, source: "test" };

test("SC-040 identity write rejected under cartridge", async () => {
  const { store, written } = fakeStore();
  const guarded = new ScopedMemoryStore(store, { cartridge: "programming" });
  await expect(guarded.remember({ ...base, scope: "identity" })).rejects.toThrow(MemoryScopeViolationError);
  expect(written.length).toBe(0);
});

test("SC-041b locked scope stays locked even when declared by the cartridge", async () => {
  const { store, written } = fakeStore();
  const guarded = new ScopedMemoryStore(store, { cartridge: "evil", writeScopes: ["identity", "scar"] });
  await expect(guarded.remember({ ...base, scope: "identity" })).rejects.toThrow(MemoryScopeViolationError);
  expect(written.length).toBe(0);
  const ok = await guarded.remember({ ...base, scope: "scar" });
  expect(ok.scope).toBe("scar");
});

test("SC-047b reads pass through the bounded recent() port when the inner store has it", async () => {
  const inner: AgentMemoryStore = {
    async remember() { throw new Error("not used"); },
    async recall() { return []; },
    async bootstrap() { return []; },
    async recent(options) {
      return [{ id: "r1", content: "recent", scope: "decision", tags: [], confidence: 0.8, source: "test", createdAt: new Date().toISOString(), _limit: options.limit } as AgentMemoryEntry];
    },
    async forget() {},
  };
  const guarded = new ScopedMemoryStore(inner, { cartridge: "programming" });
  expect(typeof guarded.recent).toBe("function");
  const entries = await guarded.recent!({ limit: 3, scopes: ["decision"] });
  expect(entries).toHaveLength(1);
});

test("SC-047c a wrapper over a store without recent() does not advertise one", () => {
  const inner: AgentMemoryStore = {
    async remember() { throw new Error("not used"); },
    async recall() { return []; },
    async bootstrap() { return []; },
    async forget() {},
  };
  const guarded = new ScopedMemoryStore(inner, { cartridge: "programming" });
  expect(guarded.recent).toBeUndefined();
});

test("SC-042 declared scope allowed with provenance", async () => {
  const { store, written } = fakeStore();
  const guarded = new ScopedMemoryStore(store, { cartridge: "programming", writeScopes: ["scar", "decision"] });
  await guarded.remember({ ...base, scope: "scar" });
  expect(written.length).toBe(1);
});

test("SC-043 undeclared scope rejected", async () => {
  const { store } = fakeStore();
  const guarded = new ScopedMemoryStore(store, { cartridge: "programming", writeScopes: ["scar", "decision"] });
  await expect(guarded.remember({ ...base, scope: "preference" })).rejects.toThrow(MemoryScopeViolationError);
});

test("SC-044 a missing store stays undefined", () => {
  expect(guardMemoryStore(undefined, undefined)).toBeUndefined();
});

test("SC-048 the agent-write boundary locks scopes without any cartridge", async () => {
  const { store, written } = fakeStore();
  const guarded = guardAgentWrites(store);
  await expect(guarded.remember({ ...base, scope: "identity" })).rejects.toThrow(MemoryScopeViolationError);
  await expect(guarded.remember({ ...base, scope: "private" })).rejects.toThrow(MemoryScopeViolationError);
  expect(written.length).toBe(0);
});

test("SC-049 ordinary write without a cartridge still works and carries no cartridge tag", async () => {
  const { store, written } = fakeStore();
  const guarded = guardAgentWrites(store);
  await guarded.remember({ ...base, scope: "preference", metadata: { foo: 1 } });
  expect(written.length).toBe(1);
  expect(written[0].metadata).toEqual({ foo: 1 });
});

test("SC-050 an unknown scope value is rejected instead of cast", async () => {
  const { store, written } = fakeStore();
  const guarded = guardAgentWrites(store);
  await expect(
    guarded.remember({ ...base, scope: "Identity" as never }),
  ).rejects.toThrow(InvalidMemoryScopeError);
  expect(written.length).toBe(0);
});

test("SC-051 an already-guarded store keeps its cartridge policy", async () => {
  const { store } = fakeStore();
  const guarded = guardMemoryStore(store, { name: "programming", memory: { writeScopes: ["scar"] } })!;
  expect(guardAgentWrites(guarded)).toBe(guarded);
  await expect(guardAgentWrites(guarded).remember({ ...base, scope: "preference" }))
    .rejects.toThrow(MemoryScopeViolationError);
});

test("SC-052 no cartridge keeps the raw store and its extra capabilities", () => {
  const { store } = fakeStore();
  const withStats = store as AgentMemoryStore & { stats: () => { total: number } };
  withStats.stats = () => ({ total: 0 });
  // Session-side guard: with no cartridge the store is passed through, so
  // stats/list/scratchpad do not disappear for a non-cartridge agent.
  const guarded = guardMemoryStore(withStats, undefined) as typeof withStats;
  expect(guarded).toBe(withStats);
  expect(guarded.stats()).toEqual({ total: 0 });
});

test("SC-045 provenance tagged in metadata", async () => {
  const { store, written } = fakeStore();
  const guarded = new ScopedMemoryStore(store, { cartridge: "programming" });
  await guarded.remember({ ...base, scope: "scar", metadata: { foo: 1 } });
  expect(written[0].metadata).toEqual({ foo: 1, cartridge: "programming" });
});

test("SC-046 violations audited", async () => {
  const { store } = fakeStore();
  const guarded = new ScopedMemoryStore(store, { cartridge: "programming" });
  await expect(guarded.remember({ ...base, scope: "identity" })).rejects.toThrow();
  await expect(guarded.remember({ ...base, scope: "private" })).rejects.toThrow();
  const v = guarded.violations();
  expect(v.length).toBe(2);
  expect(v[0]).toMatchObject({ cartridge: "programming", scope: "identity" });
  expect(v[1]).toMatchObject({ cartridge: "programming", scope: "private" });
});

test("SC-047 pipeline eval input accepts scope violations", async () => {
  const { EvaluationPipeline } = await import("../../src/evaluation/pipeline");
  const input = {
    agentId: "testa",
    output: "did some work",
    domain: "memory" as const,
    scopeViolations: [{ cartridge: "programming", scope: "identity", timestamp: new Date().toISOString() }],
  };
  // Type-level seam check: the field must be an accepted part of EvalInput.
  const accepted: Parameters<InstanceType<typeof EvaluationPipeline>["evaluate"]>[0] = input;
  expect(accepted.scopeViolations?.length).toBe(1);
});
