import { afterEach, beforeEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../src/memory/session-store";
import { compactSession, providerSummarizer } from "../src/session/castle-compaction";
import { describeCompaction } from "../src/cli";
import { buildSessionMessagesFromTurns } from "../src/agents/messages";
import type { Provider } from "../src/providers/interface";

let dir: string;
let store: SessionStore;
beforeEach(() => {
  dir = join(tmpdir(), `anima-session-compact-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  store = new SessionStore(join(dir, "sessions.db"));
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

const provider = (text: string): Provider =>
  ({ name: "fake", query: async () => ({ message: { role: "assistant", content: text } }) }) as unknown as Provider;
const deps = (text: string) => ({ store, summarize: providerSummarizer(provider(text)), log: () => {} });
const fill = (id: string, pairs: number) => {
  for (let i = 0; i < pairs; i++) { store.appendTurn(id, "user", `u${i}`, null); store.appendTurn(id, "assistant", `a${i}`, null); }
};

test("--compact stores the summary and a later turn loads it", async () => {
  const s = store.createSession("pia", "cli");
  fill(s.id, 8);
  const result = await compactSession(deps("kept summary"), { sessionId: s.id, agent: "pia", reason: "manual" });
  expect(result.status).toBe("compacted");
  expect(describeCompaction(result, s.id)).toEqual({ message: `Compacted ${result.summarized} turns for ${s.id}`, failed: false });
  const summary = store.getSummary(s.id)?.summary;
  expect(summary).toBe("kept summary");
  expect(store.getTurns(s.id)).toHaveLength(result.kept!);
  const messages = buildSessionMessagesFromTurns(store.getTurns(s.id), "next", summary);
  expect(JSON.stringify(messages)).toContain("kept summary");
});

test("--compact on a short session says nothing was compacted and does not fail", async () => {
  const s = store.createSession("pia", "cli");
  fill(s.id, 3);
  const result = await compactSession(deps("x"), { sessionId: s.id, agent: "pia", reason: "manual" });
  const report = describeCompaction(result, s.id);
  expect(result.status).toBe("nothing");
  expect(report.failed).toBe(false);
  expect(report.message).not.toContain("Compacted");
  expect(store.getSummary(s.id)).toBeFalsy();
});

test("--compact with an empty summary is a failure and leaves the session unchanged", async () => {
  const s = store.createSession("pia", "cli");
  fill(s.id, 8);
  const result = await compactSession(deps("  "), { sessionId: s.id, agent: "pia", reason: "manual" });
  const report = describeCompaction(result, s.id);
  expect(report.failed).toBe(true);
  expect(report.message).not.toContain("Compacted");
  expect(store.getTurns(s.id)).toHaveLength(16);
  expect(store.getSummary(s.id)).toBeFalsy();
});
