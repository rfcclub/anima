import { describe, expect, test } from "bun:test";
import { flushWriteTimeEmbeddings, runEmbeddingBackfill } from "../../src/memory/embedding-backfill-job";
import type { AgentMemoryStore } from "../../src/memory/contract";

function fakeStore(overrides: Record<string, unknown> = {}): AgentMemoryStore {
  return {
    async remember() { throw new Error("not used"); },
    async recall() { return []; },
    async bootstrap() { return []; },
    async forget() {},
    ...overrides,
  } as unknown as AgentMemoryStore;
}

describe("runEmbeddingBackfill", () => {
  test("backfills every store that supports it and reports the filled ids", async () => {
    const calls: string[] = [];
    const first = fakeStore({
      async backfillEmbeddings() { calls.push("first"); return ["n1"]; },
    });
    const second = fakeStore({
      async backfillEmbeddings() { calls.push("second"); return []; },
    });

    const result = await runEmbeddingBackfill([
      { agentId: "bruno", store: first },
      { agentId: "cleo", store: second },
    ]);

    expect(calls).toEqual(["first", "second"]);
    expect(result).toEqual({ agents: 2, filled: 1 });
  });

  test("skips stores without a backfill (a store that cannot embed)", async () => {
    const result = await runEmbeddingBackfill([
      { agentId: "bruno", store: fakeStore() },
    ]);

    expect(result).toEqual({ agents: 0, filled: 0 });
  });

  test("one failing store does not stop the others", async () => {
    const errors: string[] = [];
    const failing = fakeStore({
      async backfillEmbeddings() { throw new Error("provider down"); },
    });
    const working = fakeStore({
      async backfillEmbeddings() { return ["n2"]; },
    });

    const result = await runEmbeddingBackfill(
      [
        { agentId: "bruno", store: failing },
        { agentId: "cleo", store: working },
      ],
      (_agent, error) => errors.push(error.message),
    );

    expect(result).toEqual({ agents: 1, filled: 1 });
    expect(errors).toEqual(["provider down"]);
  });
});

describe("flushWriteTimeEmbeddings", () => {
  test("waits for every store that can finish an in-flight write-time embedding", async () => {
    const finished: string[] = [];
    const first = fakeStore({
      async flushEmbeddings() {
        await Bun.sleep(5);
        finished.push("first");
      },
    });
    const second = fakeStore({
      async flushEmbeddings() { finished.push("second"); },
    });

    await flushWriteTimeEmbeddings([
      { agentId: "bruno", store: first },
      { agentId: "cleo", store: second },
    ]);

    expect(finished.sort()).toEqual(["first", "second"]);
  });

  test("skips a store whose embeddings are unavailable and cannot flush", async () => {
    // A store with no flushEmbeddings at all must not be called or counted.
    const plain = fakeStore();
    await flushWriteTimeEmbeddings([{ agentId: "bruno", store: plain }]);
  });

  test("one failing store does not stop the others and is reported", async () => {
    const finished: string[] = [];
    const failures: string[] = [];
    const broken = fakeStore({ async flushEmbeddings() { throw new Error("flush failed"); } });
    const healthy = fakeStore({ async flushEmbeddings() { finished.push("cleo"); } });

    await flushWriteTimeEmbeddings(
      [{ agentId: "bruno", store: broken }, { agentId: "cleo", store: healthy }],
      (agent) => { failures.push(agent); },
    );

    expect(finished).toEqual(["cleo"]);
    expect(failures).toEqual(["bruno"]);
  });
});
