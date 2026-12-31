import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLoopMode } from "../src/agents/loop";
import type { LoadedAgent } from "../src/agents/loader";
import type { Provider, ProviderRequest, ProviderResponse } from "../src/providers/interface";
import { ProviderError } from "../src/providers/interface";
import { SessionStore } from "../src/memory/session-store";
import { SessionManager } from "../src/session/manager";
import { NullMemoryAdapter } from "../src/memory/null-adapter";
import { compactOverThreshold } from "../src/session/castle-compaction";
import { OpenAIv1ChatProvider } from "../src/providers/openai-v1-chat";

let tempDir = "";
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  rmSync(tempDir, { recursive: true, force: true });
});

const BIG = "x".repeat(400);

/** Counts loop requests apart from compaction requests; the summary answer is configurable. */
function countingProvider(summary: string): { provider: Provider; loopCalls: () => number } {
  let loopCalls = 0;
  return {
    loopCalls: () => loopCalls,
    provider: {
      name: "claude",
      query(req: ProviderRequest): Promise<ProviderResponse> {
        if (req.agent === "compactor") return Promise.resolve({ message: { role: "assistant", content: summary } });
        loopCalls++;
        return Promise.resolve({ message: { role: "assistant", content: `${BIG}\n<LOOP reason="more" />` } });
      },
    },
  };
}

function agent(): LoadedAgent {
  return {
    name: "test-agent",
    label: "Test Agent",
    roomDir: "/tmp",
    geneContent: "Core instructions.",
    soulContent: "You are a test agent.",
    soulPath: "/tmp/soul.md",
    sessionContextFiles: [],
    additionalContent: [],
    memoryAdapter: new NullMemoryAdapter(),
    config: {
      provider: { type: "claude", model: "claude-test", modeMap: {} },
      policy: { allowedRoots: [], readOnlyRoots: [], allowedTools: [] },
      session: { defaultMode: "auto", autoModeOptIn: false, compactThreshold: 60000 },
      memory: undefined,
    } as any,
  };
}

function setup(): { store: SessionStore; manager: SessionManager } {
  tempDir = join(tmpdir(), `anima-loop-compact-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const store = new SessionStore(join(tempDir, "sessions.db"));
  return { store, manager: new SessionManager({ store, maxTokens: 500 }) };
}

test("loop stops like a limit stop when size compaction fails", async () => {
  const { store, manager } = setup();
  const { provider, loopCalls } = countingProvider("");
  const result = await runLoopMode(agent(), "goal", provider, manager, store, { maxIterations: 50 });
  expect(result.exitReason).toBe("max_reached");
  // Compaction first runs once more than 10 turns exist; a stopped loop must not keep going to the iteration cap.
  expect(loopCalls()).toBeLessThan(10);
  store.close();
});

test("loop stops when compaction is skipped for the retry wait", async () => {
  const { store, manager } = setup();
  const session = manager.openSession("test-agent", "loop");
  for (let n = 0; n < 12; n++) store.appendTurn(session.id, n % 2 === 0 ? "user" : "assistant", BIG);
  const failing = countingProvider("");
  const first = await compactOverThreshold({ store, sessionId: session.id, agent: "test-agent", provider: failing.provider, log: () => {} });
  expect(first.status).toBe("failed");
  const { provider, loopCalls } = countingProvider("a summary");
  const result = await runLoopMode(agent(), "goal", provider, manager, store, { maxIterations: 50 });
  expect(result.exitReason).toBe("max_reached");
  expect(loopCalls()).toBe(1);
  store.close();
});

test("compactOverThreshold marks the retry wait", async () => {
  const { store } = setup();
  const failures = new Map<string, number>([["s1", 1000]]);
  const result = await compactOverThreshold({ store, sessionId: "s1", agent: "a", provider: countingProvider("").provider, failures, now: () => 2000 });
  expect(result).toEqual({ status: "nothing", retryWait: true });
  store.close();
});

test("a compaction that succeeds does not stop the loop", async () => {
  const { store, manager } = setup();
  const { provider } = countingProvider("a short summary");
  const result = await runLoopMode(agent(), "goal", provider, manager, store, { maxIterations: 14 });
  expect(result.exitReason).toBe("max_reached");
  expect(result.iterations).toBe(14);
  store.close();
});

test("an HTTP 400 context-length answer is not a server error", async () => {
  tempDir = join(tmpdir(), `anima-ctx-${Date.now()}`);
  globalThis.fetch = (() => Promise.resolve(new Response(
    JSON.stringify({ error: { message: "This model's maximum context length is 128000 tokens", code: "context_length_exceeded" } }),
    { status: 400 },
  ))) as unknown as typeof fetch;
  const provider = new OpenAIv1ChatProvider({
    id: "exampleprov", label: "T", baseUrl: "https://provider.test/v1", api: "openai-completions", apiKey: "k", models: [{ id: "m" }],
  });
  const error = await provider.query({ agent: "a", mode: "plan", model: "m", system: "s", messages: [{ role: "user", content: "hi" }] } as ProviderRequest)
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ProviderError);
  expect((error as ProviderError).code).toBe("CONTEXT_LENGTH");
  expect((error as ProviderError).retryable).toBe(false);
});
