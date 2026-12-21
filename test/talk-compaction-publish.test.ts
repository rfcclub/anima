import { afterEach, beforeEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../src/memory/session-store";
import { SessionManager } from "../src/session/manager";
import { compactOverThreshold } from "../src/session/castle-compaction";
import { buildSessionMessagesFromTurns } from "../src/agents/messages";
import type { Provider, ProviderRequest } from "../src/providers/interface";

let dir: string;
let store: SessionStore;
beforeEach(() => {
  dir = join(tmpdir(), `anima-talk-compaction-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  store = new SessionStore(join(dir, "sessions.db"));
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

function fakeProvider(requests: ProviderRequest[]): Provider {
  return {
    name: "fake",
    query: async (req: ProviderRequest) => {
      requests.push(req);
      return { message: { role: "assistant", content: "merged summary" } };
    },
  } as unknown as Provider;
}

function fill(sessionId: string, pairs: number, size: number) {
  for (let i = 0; i < pairs; i++) {
    store.appendTurn(sessionId, "user", "u".repeat(size), null);
    store.appendTurn(sessionId, "assistant", "a".repeat(size), null);
  }
}

test("one call per crossing, stored summary replaces folded turns, no repeat on next turn", async () => {
  const session = store.createSession("pia", "talk");
  const manager = new SessionManager({ store, maxTokens: 1000 }); // 4000 chars
  const requests: ProviderRequest[] = [];
  const provider = fakeProvider(requests);
  const run = () => compactOverThreshold({ store, sessionId: session.id, agent: "pia", provider, work: { workId: "w1" } as never, failures: new Map() });

  fill(session.id, 8, 200); // 3200 chars = 80% -> soft
  expect(manager.checkCompaction(session.id)).toEqual({ needed: true, level: "soft" });
  expect((await run()).status).toBe("compacted");
  expect(requests).toHaveLength(1);
  expect(requests[0].agent).toBe("compactor");
  expect((requests[0] as { work?: unknown }).work).toEqual({ workId: "w1" });
  expect(store.getSummary(session.id)?.summary).toBe("merged summary");
  expect(store.getTurns(session.id)).toHaveLength(10);

  // Next turn: below threshold, so no further call.
  fill(session.id, 1, 200);
  expect(manager.checkCompaction(session.id).needed).toBe(false);

  // Prompt starts from the stored summary plus live turns.
  const messages = buildSessionMessagesFromTurns(store.getTurns(session.id), "hi", undefined, store.getSummary(session.id)!.summary);
  expect(messages[0].content).toContain("merged summary");
  expect(messages).toHaveLength(2 + 12 + 1);

  // Crossing again with new turns: exactly one more call, summary version 2.
  fill(session.id, 8, 200);
  expect(manager.checkCompaction(session.id).needed).toBe(true);
  await run();
  expect(requests).toHaveLength(2);
  expect(store.getSummary(session.id)?.version).toBe(2);
});

test("a compaction with nothing eligible makes no model call", async () => {
  const session = store.createSession("pia", "talk");
  fill(session.id, 2, 10);
  const requests: ProviderRequest[] = [];
  const result = await compactOverThreshold({ store, sessionId: session.id, agent: "pia", provider: fakeProvider(requests), failures: new Map() });
  expect(result.status).toBe("nothing");
  expect(requests).toHaveLength(0);
});

test("a failed compaction is not retried and loses no turns", async () => {
  const session = store.createSession("pia", "talk");
  fill(session.id, 8, 200);
  let calls = 0;
  const provider = { name: "x", query: async () => { calls++; throw new Error("boom"); } } as unknown as Provider;
  const failures = new Map<string, number>();
  const log = () => {};
  expect((await compactOverThreshold({ store, sessionId: session.id, agent: "pia", provider, failures, log })).status).toBe("failed");
  expect((await compactOverThreshold({ store, sessionId: session.id, agent: "pia", provider, failures, log })).status).toBe("nothing");
  expect(calls).toBe(1);
  expect(store.getTurns(session.id)).toHaveLength(16);
  expect(store.getSummary(session.id)).toBeNull();
});
