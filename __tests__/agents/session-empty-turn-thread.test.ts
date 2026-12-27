import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession } from "../../src/agents/session";
import type { LoadedAgent } from "../../src/agents/loader";
import { JsonlStore } from "../../src/memory/jsonl-store";
import { ThreadStore } from "../../src/memory/thread-store";
import type { Provider } from "../../src/providers/interface";

let tempDir: string;
let roomDir: string;
let originalHome: string | undefined;

beforeEach(() => {
  tempDir = join(tmpdir(), `anima-empty-turn-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  roomDir = join(tempDir, "rooms", "jade");
  mkdirSync(join(roomDir, "staging"), { recursive: true });
  originalHome = process.env.HOME;
  process.env.HOME = tempDir;
});

afterEach(() => {
  process.env.HOME = originalHome;
  rmSync(tempDir, { recursive: true, force: true });
});

function agent(): LoadedAgent {
  return {
    name: "jade",
    label: "Jade",
    roomDir,
    soulPath: "SOUL.md",
    geneContent: "Core instructions.",
    soulContent: "You are Jade.",
    sessionContextFiles: [],
    additionalContent: [],
    memoryAdapter: { store: async () => {}, recall: async () => [] },
    config: {
      identity: { name: "jade", label: "Jade" },
      provider: { type: "claude" },
      policy: { allowedRoots: [roomDir], readOnlyRoots: [], allowedTools: [] },
      session: { defaultMode: "plan", autoModeOptIn: false, compactThreshold: 0 },
      boot: { gene: "SOUL.md", soul: "SOUL.md", sessionContext: [] },
    },
  };
}

async function runTurn(reply: string, threads: ThreadStore, message: string) {
  const provider: Provider = {
    name: "claude",
    query: async () => ({ message: { role: "assistant", content: reply } }),
  };
  const session = new AgentSession({ store: new JsonlStore(tempDir), provider, log: () => {} });
  await session.run({ agent: agent(), message, mode: "plan", channelId: "chan", threadStore: threads });
}

test("an empty assistant turn is not stored in the thread, so a retry never sends it", async () => {
  const threads = new ThreadStore();
  await runTurn("", threads, "first");
  await runTurn("   ", threads, "second");
  const stored = threads.getThread("chan", "jade") as Array<{ role: string; content: string }>;
  expect(stored.filter((m) => m.role === "assistant")).toEqual([]);
  expect(stored.map((m) => m.content)).toEqual(["first", "second"]);

  await runTurn("hello", threads, "third");
  const after = threads.getThread("chan", "jade") as Array<{ role: string; content: string }>;
  expect(after.at(-1)).toMatchObject({ role: "assistant", content: "hello" });
});
