import { expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoadedAgent } from "../../src/agents/loader";
import { AgentSession } from "../../src/agents/session";
import type { AgentMemoryEntry, AgentMemoryStore } from "../../src/memory/contract";
import { JsonlStore } from "../../src/memory/jsonl-store";
import type { ProviderRequest } from "../../src/providers/interface";

for (const path of ["adapter recall", "bootstrap fallback"] as const) {
  test(`prepared provider prompt stays byte-identical with ${path}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "anima-prompt-fixture-"));
    const date = "2026-01-02T03:04:05.000Z";
    setSystemTime(new Date(date));
    try {
      const agent: LoadedAgent = {
        name: "prompt-fixture", label: "Prompt fixture", roomDir: dir, soulPath: "SOUL.md",
        geneContent: "Keep the fixture instructions.", soulContent: "Fixture identity.",
        sessionContextFiles: [], additionalContent: [],
        config: {
          identity: { name: "prompt-fixture", label: "Prompt fixture" },
          provider: { type: "claude", model: "fixture-model" },
          policy: { allowedRoots: [], readOnlyRoots: [], allowedTools: ["anima_recall"] },
          session: { defaultMode: "plan", autoModeOptIn: false, compactThreshold: 0 },
          boot: { gene: "GENE.md", soul: "SOUL.md", sessionContext: [] },
        },
      };
      const entry: AgentMemoryEntry = {
        id: "bootstrap", content: "Bootstrap fixture fact.", scope: "observation",
        tags: [], confidence: 1, source: "fixture", createdAt: date,
      };
      let bootstrapCalls = 0;
      const memoryStore: AgentMemoryStore = {
        remember: async () => { throw Error("unexpected write"); },
        recall: async () => [],
        bootstrap: async () => { bootstrapCalls++; return [entry]; },
        forget: async () => { throw Error("unexpected deletion"); },
      };
      const requests: Array<Pick<ProviderRequest, "system" | "cachePrefix" | "staticHash" | "messages">> = [];
      const session = new AgentSession({
        store: new JsonlStore(dir), log: () => {},
        provider: {
          name: "fixture",
          query: async ({ system, cachePrefix, staticHash, messages }) => {
            requests.push({ system, cachePrefix, staticHash, messages });
            return { message: { role: "assistant", content: "OK" } };
          },
        },
      });
      await session.run({
        agent, sessionId: "prompt-fixture-session", message: "What changed?",
        lifecycleContext: "Fixture host context.", priorSummary: "Earlier fixture summary.",
        priorMessages: [{ role: "user", content: "Previous question." }, { role: "assistant", content: "Previous answer." }],
        memoryStore,
        memoryAdapter: {
          store: async () => { throw Error("unexpected write"); },
          recall: async () => path === "adapter recall"
            ? [{ namespace: agent.name, content: "Recalled fixture fact.", type: "fact", timestamp: date }]
            : [],
        },
      });
      expect(bootstrapCalls).toBe(path === "bootstrap fallback" ? 1 : 0);
      expect(requests).toHaveLength(1);
      // Serialize once so the snapshot captures the exact bytes without incidental formatter whitespace.
      expect(JSON.stringify(requests[0])).toMatchSnapshot();
    } finally {
      setSystemTime();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
