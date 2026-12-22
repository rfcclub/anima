import { expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoadedAgent } from "../../src/agents/loader";
import { AgentSession } from "../../src/agents/session";
import { JsonlStore } from "../../src/memory/jsonl-store";
import { NullMemoryAdapter } from "../../src/memory/null-adapter";
import { SessionStore } from "../../src/memory/session-store";
import type { ProviderRequest } from "../../src/providers/interface";
import { estimateTokens } from "../../src/utils/tokens";

const agent = (dir: string): LoadedAgent => ({
  name: "breakdown-fixture", label: "Breakdown fixture", roomDir: dir, soulPath: "SOUL.md",
  geneContent: "Keep the fixture instructions.", soulContent: "Fixture identity.",
  sessionContextFiles: [], additionalContent: [], memoryAdapter: new NullMemoryAdapter(),
  config: {
    identity: { name: "breakdown-fixture", label: "Breakdown fixture" },
    provider: { type: "claude", model: "claude-fixture" },
    policy: { allowedRoots: [], readOnlyRoots: [], allowedTools: [] },
    session: { defaultMode: "plan", autoModeOptIn: false, compactThreshold: 0 },
    boot: { gene: "GENE.md", soul: "SOUL.md", sessionContext: [] },
  },
});

async function runOnce(dir: string, sessionStore: SessionStore | undefined, sessionId: string) {
  const requests: Array<Pick<ProviderRequest, "system" | "cachePrefix" | "staticHash" | "messages">> = [];
  const session = new AgentSession({
    store: new JsonlStore(join(dir, sessionStore ? "with" : "without")), log: () => {},
    provider: {
      name: "fixture",
      query: async ({ system, cachePrefix, staticHash, messages }) => {
        requests.push({ system, cachePrefix, staticHash, messages });
        return { message: { role: "assistant", content: "OK" } };
      },
    },
  });
  await session.run({
    agent: agent(dir), sessionId, message: "What changed?",
    lifecycleContext: "Fixture host context of known size.",
    priorMessages: [{ role: "user", content: "Previous question." }, { role: "assistant", content: "Previous answer." }],
    sessionStore,
  });
  expect(requests).toHaveLength(1);
  return requests[0]!;
}

test("recording the context breakdown leaves the provider prompt byte-identical and stores the section sizes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "anima-breakdown-"));
  setSystemTime(new Date("2026-01-02T03:04:05.000Z"));
  const store = new SessionStore(join(dir, "sessions.db"));
  try {
    const sessionId = store.createSession("breakdown-fixture", "ui").id;
    const without = await runOnce(dir, undefined, sessionId);
    const withRecording = await runOnce(dir, store, sessionId);
    expect(JSON.stringify(withRecording)).toBe(JSON.stringify(without));

    const recorded = store.getContextBreakdown(sessionId);
    expect(recorded).not.toBeNull();
    expect(recorded!.model).toBe("claude-fixture");
    const byName = Object.fromEntries(recorded!.sections.map((s) => [s.name, s.tokens]));
    expect(byName["Host context"]).toBe(estimateTokens("Fixture host context of known size."));
    expect(byName["System prompt"]).toBeGreaterThan(0);
    const historyText = ["Previous question.", "Previous answer.", "What changed?"];
    expect(byName["History"]).toBe(historyText.reduce((sum, t) => sum + estimateTokens(t), 0));
  } finally {
    store.close();
    setSystemTime();
    rmSync(dir, { recursive: true, force: true });
  }
});
