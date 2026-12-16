import { beforeEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentSession } from "../src/agents/session";
import type { LoadedAgent } from "../src/agents/loader";
import { JsonlStore } from "../src/memory/jsonl-store";
import type { Provider, ProviderRequest, ProviderResponse } from "../src/providers/interface";

// A reasoning effort given to the session must reach every provider query of the turn,
// including the query that follows a tool round.

let tempDir: string;
let store: JsonlStore;

beforeEach(() => {
  tempDir = join(tmpdir(), `anima-session-effort-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tempDir, { recursive: true });
  store = new JsonlStore(tempDir);
});

function toolThenAnswer(seen: ProviderRequest[]): Provider {
  return {
    name: "claude",
    async query(req: ProviderRequest): Promise<ProviderResponse> {
      seen.push(req);
      if (seen.length === 1) {
        return {
          message: { role: "assistant", content: "" },
          tool_calls: [{ id: "call-1", name: "read", arguments: JSON.stringify({ path: "AGENTS.md" }) }],
        };
      }
      return { message: { role: "assistant", content: "done" } };
    },
  };
}

test("run: every query of a turn, including the one after a tool round, carries reasoningEffort", async () => {
  const seen: ProviderRequest[] = [];
  const session = new AgentSession({ store, provider: toolThenAnswer(seen), log: () => {} });
  await session.run({ agent: testAgent(), message: "hello", sessionId: "e1", reasoningEffort: "minimal" });

  expect(seen.length).toBeGreaterThanOrEqual(2);
  expect(seen.every((req) => req.reasoningEffort === "minimal")).toBe(true);
});

test("runStream: the stream path forwards reasoningEffort too", async () => {
  const seen: ProviderRequest[] = [];
  const session = new AgentSession({ store, provider: toolThenAnswer(seen), log: () => {} });
  for await (const _chunk of session.runStream({ agent: testAgent(), message: "hello", sessionId: "e2", reasoningEffort: "minimal" })) { /* drain */ }

  expect(seen.length).toBeGreaterThanOrEqual(1);
  expect(seen.every((req) => req.reasoningEffort === "minimal")).toBe(true);
});

test("without reasoningEffort no query carries one", async () => {
  const seen: ProviderRequest[] = [];
  const session = new AgentSession({ store, provider: toolThenAnswer(seen), log: () => {} });
  await session.run({ agent: testAgent(), message: "hello", sessionId: "e3" });

  expect(seen.length).toBeGreaterThanOrEqual(1);
  expect(seen.every((req) => req.reasoningEffort === undefined)).toBe(true);
});

function testAgent(): LoadedAgent {
  return {
    name: "cleo",
    label: "Bodega Owner",
    roomDir: join(tempDir, "rooms", "cleo"),
    soulPath: "PREFACE.md",
    geneContent: "Core instructions.",
    soulContent: "You are Cleo.",
    sessionContextFiles: [{ path: "AGENTS.md", content: "Session context." }],
    additionalContent: [],
    config: {
      identity: { name: "cleo", label: "Bodega Owner" },
      provider: { type: "claude" },
      policy: {
        allowedRoots: [join(tempDir, "rooms", "cleo", "staging")],
        readOnlyRoots: [join(tempDir, "rooms", "cleo", "mount")],
        allowedTools: [],
      },
      session: { defaultMode: "plan", autoModeOptIn: false },
      boot: { gene: "PREFACE.md", soul: "PREFACE.md", sessionContext: [{ path: "AGENTS.md" }] },
    },
  };
}
