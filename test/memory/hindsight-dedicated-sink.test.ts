import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DedicatedEpisodicStore } from "../../src/memory/dedicated-episodic-store";
import { createDedicatedHindsightSink } from "../../src/memory/hindsight-dedicated-sink";
import { syncHindsightBank } from "../../src/memory/hindsight-neuron-sync";

let testDir: string;
let store: DedicatedEpisodicStore;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), "hindsight-dedicated-sink-"));
  store = new DedicatedEpisodicStore({
    dbPath: join(testDir, "episodic.db"),
    agentName: "fixture-agent",
  });
});

afterEach(() => {
  try {
    store.close();
  } catch {
    // closed by a test
  }
  if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
});

/** A stub Hindsight API that answers one page then reports the total. */
function hindsightFetch(items: unknown[]): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ items, total: items.length }), {
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;
}

describe("createDedicatedHindsightSink", () => {
  test("a Hindsight sync lands in the dedicated backend only", async () => {
    const sink = createDedicatedHindsightSink(store);
    const report = await syncHindsightBank({
      bank: "fixture-bank",
      agent: "fixture-agent",
      apiUrl: "http://fixture.invalid",
      sink,
      apply: true,
      fetchFn: hindsightFetch([
        { id: "h1", text: "the ferry runs at dawn", entities: "harbor" },
        { id: "h2", text: "the harbor bell is bronze", entities: "harbor" },
      ]),
    });

    expect(report.created).toBe(2);
    expect(report.synapses).toBe(1);

    const recalled = await store.recall("ferry");
    expect(recalled).toHaveLength(1);
    expect(recalled[0]!.content).toBe("the ferry runs at dawn");
    expect(recalled[0]!.source).toBe('hindsight-v2:["fixture-bank","h1"]');
    expect(recalled[0]!.tags).toEqual(["hindsight", "experience", "episodic", "migrated"]);

    const stats = store.stats();
    expect(stats.total_neurons).toBe(2);
    expect(stats.total_synapses).toBe(1);
  });

  test("a second sync skips memories the dedicated backend already holds", async () => {
    const sink = createDedicatedHindsightSink(store);
    const items = [{ id: "h1", text: "the ferry runs at dawn", entities: "harbor" }];
    const run = (apply: boolean) =>
      syncHindsightBank({
        bank: "fixture-bank",
        agent: "fixture-agent",
        apiUrl: "http://fixture.invalid",
        sink,
        apply,
        fetchFn: hindsightFetch(items),
      });

    expect((await run(true)).created).toBe(1);
    const second = await run(true);
    expect(second.created).toBe(0);
    expect(store.stats().total_neurons).toBe(1);
  });

  test("existing() exposes hindsight ids so the sync can match them", async () => {
    const sink = createDedicatedHindsightSink(store);
    sink.addNeuron({
      type: "hindsight-sync",
      scope: "observation",
      content: "already synced",
      tags: ["hindsight"],
      source: "hindsight:h9",
      confidence: 0.9,
      metadata: {},
    });

    expect([...sink.existing("fixture-bank").keys()]).toEqual(["h9"]);
  });

  test("a synced neuron keeps its exact scope, not the legacy memory type", async () => {
    const sink = createDedicatedHindsightSink(store);
    sink.addNeuron({
      type: "hindsight-sync",
      scope: "private",
      content: "held in confidence",
      tags: ["hindsight"],
      source: "hindsight:h10",
      confidence: 0.9,
      metadata: {},
    });

    // `private` maps to the legacy type `behavior`; without the scope column
    // the sync would silently reclassify the memory on the way back out.
    const recalled = await store.recall("confidence");
    expect(recalled).toHaveLength(1);
    expect(recalled[0]!.scope).toBe("private");
  });
});
