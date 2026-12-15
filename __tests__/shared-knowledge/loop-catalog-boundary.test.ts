/**
 * Regression (#822, re-review of #835): runLoopMode must gate the
 * shared-knowledge catalog on the provider that receives the *current* turn.
 * A native prewalk swap can replace a local walker with a remote executor
 * between turns; the catalog rendered for the local walker must not reach the
 * remote executor's prompt.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLoopMode } from "../../src/agents/loop";
import type { LoadedAgent } from "../../src/agents/loader";
import { NullMemoryAdapter } from "../../src/memory/null-adapter";
import { SessionStore } from "../../src/memory/session-store";
import { SessionManager } from "../../src/session/manager";
import { refreshKnowledgeIndex } from "../../src/shared-knowledge/knowledge-index";
import type { Provider, ProviderRequest, ProviderResponse } from "../../src/providers/interface";

let dir: string;
let store: SessionStore;
let manager: SessionManager;
let priorIndex: string | undefined;
let priorHome: string | undefined;

beforeEach(() => {
  dir = join(tmpdir(), `anima-loop-catalog-${process.pid}-${Date.now()}`);
  const sharedRoot = join(dir, "shared");
  const notesDir = join(sharedRoot, "notes");
  mkdirSync(notesDir, { recursive: true });
  writeFileSync(join(notesDir, "boundary-note.md"), "# Boundary note\n\nShared knowledge boundary marker.\n");
  const index = join(dir, "index.db");
  refreshKnowledgeIndex({ root: sharedRoot, index });
  store = new SessionStore(join(dir, "sessions.db"));
  manager = new SessionManager({ store, maxTokens: 200_000 });
  priorIndex = Bun.env.ANIMA_KNOWLEDGE_INDEX;
  priorHome = Bun.env.ANIMA_HOME;
  Bun.env.ANIMA_KNOWLEDGE_INDEX = index;
});

afterEach(() => {
  store.close();
  if (priorIndex === undefined) delete Bun.env.ANIMA_KNOWLEDGE_INDEX;
  else Bun.env.ANIMA_KNOWLEDGE_INDEX = priorIndex;
  if (priorHome === undefined) delete Bun.env.ANIMA_HOME;
  else Bun.env.ANIMA_HOME = priorHome;
  rmSync(dir, { recursive: true, force: true });
});

function agent(): LoadedAgent {
  return {
    name: "finn", label: "Finn", roomDir: dir, geneContent: "Core.", soulContent: "Soul.", soulPath: join(dir, "soul.md"),
    sessionContextFiles: [], additionalContent: [], memoryAdapter: new NullMemoryAdapter(),
    config: {
      provider: { type: "local", model: "walk-test", modeMap: {} },
      policy: { allowedRoots: [], readOnlyRoots: [], allowedTools: [] },
      session: { defaultMode: "auto", compactThreshold: 60000 },
      memory: undefined,
    },
  } as unknown as LoadedAgent;
}

type Step = { text: string; tools?: Array<{ id: string; name: string; arguments: string }> };

function fakeProvider(name: string, localOnly: boolean | undefined, steps: Step[]): Provider & { requests: ProviderRequest[] } {
  const requests: ProviderRequest[] = [];
  let i = 0;
  return {
    name,
    ...(localOnly === undefined ? {} : { localOnly }),
    requests,
    async query(request: ProviderRequest): Promise<ProviderResponse> {
      requests.push(request);
      const step = steps[i++] ?? { text: '<DONE reason="finished" />' };
      return {
        message: { role: "assistant", content: step.text },
        ...(step.tools ? { tool_calls: step.tools } : {}),
      };
    },
  };
}

describe("loop catalog boundary across a prewalk swap", () => {
  test("local walker keeps the catalog; remote executor does not receive it", async () => {
    // Walker turn 1: LOOP with a write tool call, so afterToolCall can arm the swap.
    const walker = fakeProvider("local-walker", true, [
      {
        text: 'Working.\n<LOOP reason="planned and wrote" />',
        tools: [{ id: "w1", name: "write", arguments: JSON.stringify({ path: "note.txt", content: "ok" }) }],
      },
    ]);
    const executor = fakeProvider("remote-executor", false, [
      { text: '<DONE reason="verified" />' },
    ]);

    const result = await runLoopMode(agent(), "goal", walker, manager, store, {
      maxIterations: 5,
      host: {
        workId: "w-catalog",
        beginStep: () => "step",
        endStep: () => {},
        openSteps: () => [],
        reconcile: async () => "",
        tools: {
          definitions: [{ name: "write", description: "write a file", parameters: { type: "object", properties: {} } }],
          execute: async () => "written",
          executeWithOutcome: async () => ({ text: "written", ok: true }),
        },
      },
      prewalk: {
        initialPhase: "walker",
        afterToolCall: (_call, phase, _text, ok) => phase === "walker" && ok,
        swapToExecutor: async () => ({ provider: executor, model: "exec-test", steering: "Plan: verify." }),
      },
    });

    expect(result.exitReason).toBe("done");
    expect(walker.requests).toHaveLength(1);
    expect(executor.requests).toHaveLength(1);
    // The local walker legitimately receives the catalog.
    expect(walker.requests[0]!.system).toContain("## Shared Knowledge");
    // The remote executor must not: the catalog is gated on the active provider.
    expect(executor.requests[0]!.system).not.toContain("## Shared Knowledge");
    expect(executor.requests[0]!.system).not.toContain("boundary-note");
  });
});
