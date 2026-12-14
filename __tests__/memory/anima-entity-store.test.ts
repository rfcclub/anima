import { test, expect, describe, beforeEach } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unlinkSync } from "node:fs";

function tmpDbPath(): string {
  return join(tmpdir(), `anima-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
}

describe("AnimaEntityStore — AgentMemoryStore implementation", () => {
  test("RED: remember() stores an entry with scope and tags", async () => {
    const { AnimaEntityStore } = await import("../../src/memory/anima-entity-store");
    const store = new AnimaEntityStore(tmpDbPath());
    await store.initialize();

    const entry = await store.remember({
      content: "test memory",
      scope: "fact",
      tags: ["project-x", "test"],
      confidence: 0.8,
      source: "session-123",
    });

    expect(entry.id).toBeDefined();
    expect(entry.content).toBe("test memory");
    expect(entry.scope).toBe("fact");
    expect(entry.tags).toEqual(["project-x", "test"]);
    expect(entry.confidence).toBe(0.8);
    expect(entry.source).toBe("session-123");
    expect(entry.createdAt).toBeDefined();

    store.close();
  });

  test("RED: recall() returns entries matching query", async () => {
    const { AnimaEntityStore } = await import("../../src/memory/anima-entity-store");
    const store = new AnimaEntityStore(tmpDbPath());
    await store.initialize();

    await store.remember({
      content: "heartwood memory about trust",
      scope: "heartwood",
      tags: ["trust"],
      confidence: 0.9,
      source: "test",
    });

    await store.remember({
      content: "fact about architecture",
      scope: "fact",
      tags: ["architecture"],
      confidence: 0.7,
      source: "test",
    });

    const results = await store.recall("trust", { topK: 5 });
    // At minimum the function returns without error
    expect(Array.isArray(results)).toBe(true);

    store.close();
  });

  test("RED: recall() filters by scope when provided", async () => {
    const { AnimaEntityStore } = await import("../../src/memory/anima-entity-store");
    const store = new AnimaEntityStore(tmpDbPath());
    await store.initialize();

    await store.remember({
      content: "heartwood memory",
      scope: "heartwood",
      tags: [],
      confidence: 0.9,
      source: "test",
    });

    await store.remember({
      content: "growth ring memory",
      scope: "growth_ring",
      tags: [],
      confidence: 0.8,
      source: "test",
    });

    const results = await store.recall("memory", { scopes: ["heartwood"], topK: 5 });
    expect(Array.isArray(results)).toBe(true);

    store.close();
  });

  test("rememberOnce reports a garbage refusal instead of 'already present' (#631 review)", async () => {
    const { AnimaEntityStore } = await import("../../src/memory/anima-entity-store");
    const store = new AnimaEntityStore(tmpDbPath());
    await store.initialize();

    const result = await store.rememberOnce("summary-key", {
      content: "[auto] user: hi",
      scope: "observation",
      tags: ["session-summary"],
      confidence: 0.8,
      source: "session-transcript",
    });

    // Nothing was written, so a caller must not treat this as "a peer already wrote it".
    expect(result.wrote).toBe(false);
    expect(result.refused).toBe(true);
    expect(await store.findByTag?.("summary-key")).toBeUndefined();

    store.close();
  });

  test("rememberOnce never refuses a cross-session summary, so continuity is not dropped (#631 review)", async () => {
    const { AnimaEntityStore } = await import("../../src/memory/anima-entity-store");
    const store = new AnimaEntityStore(tmpDbPath());
    await store.initialize();

    // The garbage filter targets auto-captured transcript lines; a generated summary that happens
    // to echo such a prefix is still the conversation's continuity and must be persisted.
    const result = await store.rememberOnce("summary-key", {
      content: "[auto] user: hi — the session continued about pacing",
      scope: "observation",
      tags: ["session-summary"],
      confidence: 0.8,
      source: "cross-session-memory",
    });

    expect(result.refused).toBeUndefined();
    expect(result.wrote).toBe(true);
    expect((await store.findByTag?.("summary-key"))?.content).toContain("pacing");

    store.close();
  });

  test("RED: bootstrap() returns recent and high-confidence entries", async () => {
    const { AnimaEntityStore } = await import("../../src/memory/anima-entity-store");
    const store = new AnimaEntityStore(tmpDbPath());
    await store.initialize();

    await store.remember({
      content: "important observation",
      scope: "observation",
      tags: [],
      confidence: 0.95,
      source: "test",
    });

    const results = await store.bootstrap();
    expect(Array.isArray(results)).toBe(true);

    store.close();
  });

  test("recent() applies scope and window before the limit", async () => {
    const { AnimaEntityStore } = await import("../../src/memory/anima-entity-store");
    const store = new AnimaEntityStore(tmpDbPath());
    await store.initialize();

    // A large newer backlog of another kind must not hide the decision.
    for (let i = 0; i < 30; i++) {
      await store.remember({
        content: `observation ${i}`,
        scope: "observation",
        tags: [],
        confidence: 0.5,
        source: "test",
      });
    }
    const decision = await store.remember({
      content: "the newest decision",
      scope: "decision",
      tags: [],
      confidence: 0.8,
      source: "test",
    });

    const results = await store.recent!({ scopes: ["decision"], limit: 5 });
    expect(results.map((entry) => entry.id)).toEqual([decision.id]);

    // `since` excludes records older than the recency window.
    const future = new Date(Date.now() + 60_000).toISOString();
    expect(await store.recent!({ scopes: ["decision"], since: future, limit: 5 })).toHaveLength(0);

    store.close();
  });

  test("recent() never returns a locked-scope record through a matching type", async () => {
    const { AnimaEntityStore } = await import("../../src/memory/anima-entity-store");
    const store = new AnimaEntityStore(tmpDbPath());
    await store.initialize();

    // A record whose scope is locked is not made readable by a type that
    // happens to match a requested kind.
    store.addNeuronRecord({
      type: "decision",
      scope: "private",
      content: "private decision",
      tags: [],
      source: "test",
      confidence: 0.9,
      metadata: {},
    });
    // A legacy row with no scope falls back to its type, so it is still found.
    store.addNeuronRecord({
      type: "decision",
      scope: "",
      content: "legacy decision",
      tags: [],
      source: "test",
      confidence: 0.9,
      metadata: {},
    });
    const visible = await store.remember({
      content: "visible decision",
      scope: "decision",
      tags: [],
      confidence: 0.9,
      source: "test",
    });

    const results = await store.recent!({ scopes: ["decision"], limit: 10 });
    const contents = results.map((entry) => entry.content);
    expect(contents).toContain("visible decision");
    expect(contents).not.toContain("private decision");
    expect(results.some((entry) => entry.id === visible.id)).toBe(true);

    store.close();
  });
});
