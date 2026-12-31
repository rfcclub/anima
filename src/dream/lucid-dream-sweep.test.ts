import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LucidDreamSweep } from "./lucid-dream-sweep";
import { readInbox } from "./inbox";
import { ProposalInbox } from "../memory/proposal-inbox";
import type { AgentMemoryStore, AgentMemoryEntry } from "../memory/contract";
import type { Provider, ProviderRequest, ProviderResponse } from "../providers/interface";

let roomsDir: string;
let animaHome: string;
let previousAnimaHome: string | undefined;

beforeEach(() => {
  // Reflection backups default to <ANIMA_HOME>/reflection-backups: point it at a
  // temporary home so a sweep test never writes into the real one.
  previousAnimaHome = process.env.ANIMA_HOME;
  animaHome = mkdtempSync(join(tmpdir(), "lucid-sweep-home-"));
  process.env.ANIMA_HOME = animaHome;
  roomsDir = mkdtempSync(join(tmpdir(), "lucid-sweep-"));
  for (const agent of ["lena", "hana"]) {
    mkdirSync(join(roomsDir, agent), { recursive: true });
    writeFileSync(join(roomsDir, agent, "config.yaml"), "identity:\n  name: " + agent + "\n", "utf-8");
  }
});

afterEach(() => {
  rmSync(roomsDir, { recursive: true, force: true });
  rmSync(animaHome, { recursive: true, force: true });
  if (previousAnimaHome === undefined) delete process.env.ANIMA_HOME;
  else process.env.ANIMA_HOME = previousAnimaHome;
});

const fakeProvider: Provider = {
  name: "fake" as Provider["name"],
  async query(_req: ProviderRequest): Promise<ProviderResponse> {
    return { message: { role: "assistant", content: "reflection" } };
  },
};

/** A store holding one supported pattern, so every agent has an inbox to judge. */
function makeMemoryStoreSpy(): { store: AgentMemoryStore; calls: Omit<AgentMemoryEntry, "id" | "createdAt">[] } {
  return seededStore([
    { id: "a", content: "I judge sources before trusting them", tags: ["craft"], confidence: 0.9 },
    { id: "b", content: "I check a source twice before citing it", tags: ["craft"], confidence: 0.85 },
    { id: "c", content: "I name my sources when I write", tags: ["craft"], confidence: 0.8 },
  ]);
}

test("resolveMemoryStore, when provided, is called per agent and its store receives the reflection", async () => {
  const { store, calls } = makeMemoryStoreSpy();
  const resolvedFor: string[] = [];

  const sweep = new LucidDreamSweep();
  await sweep.run({
    roomsDir,
    resolveProvider: async () => fakeProvider,
    resolveMemoryStore: async (roomDir) => {
      resolvedFor.push(roomDir);
      return store;
    },
    prompt: "reflect",
  });

  expect(resolvedFor.sort()).toEqual([join(roomsDir, "hana"), join(roomsDir, "lena")]);
  // the memory store keeps the run's audit note, never the model's whole response
  expect(calls).toHaveLength(2);
  expect(calls.every((c) => c.content.includes("Reflection audit"))).toBe(true);
  expect(calls.some((c) => c.content === "reflection")).toBe(false);
});

test("omitting resolveMemoryStore does not throw and the sweep still completes", async () => {
  const sweep = new LucidDreamSweep();
  await sweep.run({
    roomsDir,
    resolveProvider: async () => fakeProvider,
    prompt: "reflect",
  });

  const state = JSON.parse(
    await Bun.file(join(roomsDir, "staging", ".lucid-sweep-state.json")).text(),
  );
  expect(state.completed).toBe(true);
});

const throwingProvider: Provider = {
  name: "fake" as Provider["name"],
  async query(_req: ProviderRequest): Promise<ProviderResponse> {
    throw new Error("provider unavailable");
  },
};

const statePath = () => join(roomsDir, "staging", ".lucid-sweep-state.json");
const readState = async () => JSON.parse(await Bun.file(statePath()).text());

/** Provider that fails only for the named agents' rooms. */
function failingFor(...failing: string[]) {
  return async (roomDir: string): Promise<Provider> =>
    failing.some((a) => roomDir.endsWith("/" + a)) ? throwingProvider : fakeProvider;
}

test("a failing agent does not stop the agents after it, and the failure is recorded", async () => {
  const { store, calls } = makeMemoryStoreSpy();
  const sweep = new LucidDreamSweep();
  await sweep.run({
    roomsDir,
    resolveProvider: failingFor("hana"),
    resolveMemoryStore: async () => store,
    prompt: "reflect",
  });

  // "hana" sorts before "lena": under the old break-on-first-failure behaviour lena was never reached.
  expect(calls).toHaveLength(1);
  const state = await readState();
  expect(state.completed).toBe(true);
  expect(state.failedAgents).toEqual(["hana"]);
});

test("the next run starts fresh and retries the agent that failed", async () => {
  const sweep = new LucidDreamSweep();
  await sweep.run({ roomsDir, resolveProvider: failingFor("hana"), prompt: "reflect" });

  const { store, calls } = makeMemoryStoreSpy();
  await sweep.run({ roomsDir, resolveProvider: async () => fakeProvider, resolveMemoryStore: async () => store, prompt: "reflect" });

  expect(calls).toHaveLength(2); // both agents reflect again, including the one that failed before
  const state = await readState();
  expect(state.completed).toBe(true);
  expect(state.failedAgents).toEqual([]);
});

test("an unfinished state aged just under one week is still discarded: the weekly slot always starts fresh", async () => {
  mkdirSync(join(roomsDir, "staging"), { recursive: true });
  writeFileSync(
    statePath(),
    JSON.stringify({
      startedAt: new Date(Date.now() - (7 * 24 * 3600 * 1000 - 5 * 60 * 1000)).toISOString(),
      completedAgents: ["hana"],
      currentAgent: "lena",
    }),
    "utf-8",
  );
  const { store, calls } = makeMemoryStoreSpy();
  await new LucidDreamSweep().run({ roomsDir, resolveProvider: async () => fakeProvider, resolveMemoryStore: async () => store, prompt: "reflect" });

  expect(calls).toHaveLength(2); // hana is retried, not skipped
});

test("an unfinished state with an unparseable or future startedAt is discarded, not resumed forever", async () => {
  for (const startedAt of ["garbage", new Date(Date.now() + 3 * 3600 * 1000).toISOString()]) {
    mkdirSync(join(roomsDir, "staging"), { recursive: true });
    writeFileSync(statePath(), JSON.stringify({ startedAt, completedAgents: ["hana"], currentAgent: "lena" }), "utf-8");
    const { store, calls } = makeMemoryStoreSpy();
    await new LucidDreamSweep().run({ roomsDir, resolveProvider: async () => fakeProvider, resolveMemoryStore: async () => store, prompt: "reflect" });
    expect(calls).toHaveLength(2); // hana is not skipped
  }
});

test("an unfinished state from the same day is resumed", async () => {
  mkdirSync(join(roomsDir, "staging"), { recursive: true });
  writeFileSync(
    statePath(),
    JSON.stringify({ startedAt: new Date(Date.now() - 3600 * 1000).toISOString(), completedAgents: ["hana"], currentAgent: "lena" }),
    "utf-8",
  );
  const { store, calls } = makeMemoryStoreSpy();
  await new LucidDreamSweep().run({ roomsDir, resolveProvider: async () => fakeProvider, resolveMemoryStore: async () => store, prompt: "reflect" });

  expect(calls).toHaveLength(1); // only lena runs; hana already finished in this run
});

test("an outcome recorded for a removed agent neither blocks finalization nor appears in the failure summary", async () => {
  mkdirSync(join(roomsDir, "staging"), { recursive: true });
  writeFileSync(
    statePath(),
    JSON.stringify({
      startedAt: new Date(Date.now() - 3600 * 1000).toISOString(),
      completedAgents: ["hana"],
      failedAgents: ["gone"],
      currentAgent: "lena",
    }),
    "utf-8",
  );
  await new LucidDreamSweep().run({ roomsDir, resolveProvider: async () => fakeProvider, prompt: "reflect" });

  const state = await readState();
  expect(state.completed).toBe(true);
  expect(state.failedAgents).toEqual([]);
});

test("a checkpoint write error does not turn a finished reflection into a failed one", async () => {
  const { store, calls } = makeMemoryStoreSpy();
  // While the first agent reflects, replace the state file with a directory so the checkpoint write fails.
  const sabotage: Provider = {
    name: "fake" as Provider["name"],
    async query(): Promise<ProviderResponse> {
      rmSync(statePath(), { force: true });
      mkdirSync(statePath(), { recursive: true });
      return { message: { role: "assistant", content: "reflection" } };
    },
  };
  let first = true;
  const logged: string[] = [];
  const realError = console.error;
  console.error = (line: unknown) => { logged.push(String(line)); };
  try {
    await new LucidDreamSweep().run({
      roomsDir,
      resolveProvider: async () => {
        if (first) { first = false; return sabotage; }
        return fakeProvider;
      },
      resolveMemoryStore: async () => store,
      prompt: "reflect",
    });
  } finally {
    console.error = realError;
  }

  expect(calls).toHaveLength(2); // both agents reflected
  // the write error is reported as a checkpoint error, never as a failed reflection
  expect(logged.some((l) => l.includes("checkpoint write failed"))).toBe(true);
  expect(logged.some((l) => l.includes("lucid dream sweep failed for agent"))).toBe(false);
});

test("an unfinished state older than one week is discarded instead of resumed", async () => {
  mkdirSync(join(roomsDir, "staging"), { recursive: true });
  writeFileSync(
    statePath(),
    JSON.stringify({
      startedAt: new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString(),
      completedAgents: ["hana"],
      currentAgent: "lena",
    }),
    "utf-8",
  );
  const { store, calls } = makeMemoryStoreSpy();
  await new LucidDreamSweep().run({ roomsDir, resolveProvider: async () => fakeProvider, resolveMemoryStore: async () => store, prompt: "reflect" });

  expect(calls).toHaveLength(2); // hana is not skipped: the stale state no longer counts
});

test("consecutive failing runs raise the failure streak recorded for that agent", async () => {
  const sweep = new LucidDreamSweep();
  for (let i = 0; i < 3; i++) {
    await sweep.run({ roomsDir, resolveProvider: failingFor("hana"), prompt: "reflect" });
  }
  expect((await readState()).failureStreak).toEqual({ hana: 3 });

  await sweep.run({ roomsDir, resolveProvider: async () => fakeProvider, prompt: "reflect" });
  expect((await readState()).failureStreak).toEqual({});
});

/** A memory store whose bootstrap() returns the given entries, recording remember() calls. */
function seededStore(entries: Array<{ id: string; content: string; tags: string[]; confidence: number }>): {
  store: AgentMemoryStore;
  calls: Omit<AgentMemoryEntry, "id" | "createdAt">[];
} {
  const calls: Omit<AgentMemoryEntry, "id" | "createdAt">[] = [];
  const store: AgentMemoryStore = {
    async remember(entry) {
      calls.push(entry);
      return { ...entry, id: "fake-id", createdAt: new Date().toISOString() };
    },
    async recall() { return []; },
    async bootstrap() {
      return entries.map((e, index) => ({
        ...e, scope: "observation" as const, source: "pulse",
        createdAt: `2026-01-01T00:00:0${index}.000Z`,
      }));
    },
    async forget() {},
  };
  return { store, calls };
}

test("extraction fills the inbox from the agent's memory and the reflection turn judges it", async () => {
  const { store, calls } = seededStore([
    { id: "a", content: "I judge sources before trusting them", tags: ["craft"], confidence: 0.9 },
    { id: "b", content: "I check a source twice before citing it", tags: ["craft"], confidence: 0.85 },
    { id: "c", content: "I name my sources when I write", tags: ["craft"], confidence: 0.8 },
  ]);

  await new LucidDreamSweep().run({
    roomsDir,
    resolveProvider: async () => fakeProvider,
    resolveMemoryStore: async () => store,
    prompt: "reflect",
  });

  // the inbox now exists for each agent, and only the audit note reaches memory
  const inbox = await Bun.file(join(roomsDir, "hana", "staging", "INBOX.md")).text();
  expect(inbox).toContain("I name my sources when I write");
  expect(calls).toHaveLength(2);
  expect(calls.every((c) => c.content.includes("Reflection audit"))).toBe(true);
  expect(calls.some((c) => c.content === "reflection")).toBe(false);
});

test("without proposals there is nothing to judge and the inbox says so", async () => {
  const seen: string[] = [];
  const probing: Provider = {
    name: "fake" as Provider["name"],
    async query(req: ProviderRequest): Promise<ProviderResponse> {
      seen.push(String(req.messages[0]?.content ?? ""));
      return { message: { role: "assistant", content: "reflection" } };
    },
  };
  const { store } = seededStore([
    { id: "a", content: "one mention", tags: ["weather"], confidence: 0.9 },
  ]);

  await new LucidDreamSweep().run({
    roomsDir,
    resolveProvider: async () => probing,
    resolveMemoryStore: async () => store,
    prompt: "reflect",
  });

  const inbox = await Bun.file(join(roomsDir, "lena", "staging", "INBOX.md")).text();
  expect(inbox).toContain("(no proposals this pass)");
  // with nothing to judge no reflection turn is started at all
  expect(seen).toHaveLength(0);
});

test("a reflection turn that fails is recorded as a failed agent, and its writes are rolled back", async () => {
  const { store } = seededStore([
    { id: "a", content: "I judge sources before trusting them", tags: ["craft"], confidence: 0.9 },
    { id: "b", content: "I check a source twice before citing it", tags: ["craft"], confidence: 0.85 },
    { id: "c", content: "I name my sources when I write", tags: ["craft"], confidence: 0.8 },
  ]);
  let turn = 0;
  const halfThenFail: Provider = {
    name: "fake" as Provider["name"],
    async query(): Promise<ProviderResponse> {
      if (turn++ % 2 === 0) {
        return {
          message: { role: "assistant", content: null },
          tool_calls: [{
            id: "call-0",
            name: "write",
            arguments: JSON.stringify({ path: "SOUL.md", content: "- half applied\n" }),
          }],
        };
      }
      throw new Error("provider went away");
    },
  };

  await new LucidDreamSweep().run({
    roomsDir,
    resolveProvider: async () => halfThenFail,
    resolveMemoryStore: async () => store,
    prompt: "reflect",
  });

  expect((await readState()).failedAgents).toEqual(["hana", "lena"]);
  // The room had no SOUL.md, so the file the failed run created is removed.
  expect(existsSync(join(roomsDir, "lena", "SOUL.md"))).toBe(false);
});

test("a failed reflection turn restores a file that existed before the run", async () => {
  const { store } = seededStore([
    { id: "a", content: "I judge sources before trusting them", tags: ["craft"], confidence: 0.9 },
    { id: "b", content: "I check a source twice before citing it", tags: ["craft"], confidence: 0.85 },
    { id: "c", content: "I name my sources when I write", tags: ["craft"], confidence: 0.8 },
  ]);
  writeFileSync(join(roomsDir, "lena", "SOUL.md"), "- original\n", "utf-8");
  let turn = 0;
  const halfThenFail: Provider = {
    name: "fake" as Provider["name"],
    async query(): Promise<ProviderResponse> {
      if (turn++ % 2 === 0) {
        return {
          message: { role: "assistant", content: null },
          tool_calls: [{ id: "call-0", name: "write", arguments: JSON.stringify({ path: "SOUL.md", content: "- half applied\n" }) }],
        };
      }
      throw new Error("provider went away");
    },
  };

  await new LucidDreamSweep().run({
    roomsDir,
    resolveProvider: async () => halfThenFail,
    resolveMemoryStore: async () => store,
    prompt: "reflect",
  });

  expect(readFileSync(join(roomsDir, "lena", "SOUL.md"), "utf-8")).toBe("- original\n");
});

test("the audit notes of earlier runs never come back as proposals", async () => {
  // Every judged run stores a confidence-1 note tagged "reflection-audit". A
  // store that also returns those notes (as bootstrap does by recency) must not
  // let the reflection's own output meet the extraction thresholds.
  const audit = "# Reflection audit — lena\n- Proposals judged: 3\n- Files touched: SOUL.md";
  const store: AgentMemoryStore = {
    async remember(entry) {
      return { ...entry, id: "audit", createdAt: new Date().toISOString() };
    },
    async recall() { return []; },
    async bootstrap() {
      return [0, 1, 2, 3].map((index) => ({
        id: `audit-${index}`,
        content: audit,
        scope: "observation" as const,
        tags: ["reflection-audit"],
        confidence: 1,
        source: "reflection-turn",
        createdAt: `2026-01-01T00:00:0${index}.000Z`,
      }));
    },
    async forget() {},
  };
  const seen: string[] = [];
  const probing: Provider = {
    name: "fake" as Provider["name"],
    async query(req: ProviderRequest): Promise<ProviderResponse> {
      seen.push(String(req.messages[0]?.content ?? ""));
      return { message: { role: "assistant", content: "nothing to keep" } };
    },
  };

  await new LucidDreamSweep().run({
    roomsDir,
    resolveProvider: async () => probing,
    resolveMemoryStore: async () => store,
    prompt: "reflect",
  });

  const inbox = await Bun.file(join(roomsDir, "lena", "staging", "INBOX.md")).text();
  expect(inbox).toContain("(no proposals this pass)");
  expect(inbox).not.toContain("Reflection audit");
  expect(seen).toHaveLength(0);
});

test("a run's audit notes never come back as proposals on later runs", async () => {
  // A store that keeps what it is told, like the real one: bootstrap returns
  // recent entries, so the audit note a run stores is visible to the next run.
  const remembered: AgentMemoryEntry[] = [];
  const store: AgentMemoryStore = {
    async remember(entry) {
      const stored: AgentMemoryEntry = {
        ...entry, id: `note-${remembered.length}`, createdAt: new Date().toISOString(),
      } as AgentMemoryEntry;
      remembered.push(stored);
      return stored;
    },
    async recall() { return []; },
    async bootstrap() {
      return [
        ...remembered,
        ...["a", "b", "c"].map((id, index) => ({
          id, content: `I keep my notes ${id}`, tags: ["craft"], confidence: 0.9,
          scope: "observation" as const, source: "pulse", createdAt: `2026-01-01T00:00:0${index}.000Z`,
        })),
      ];
    },
    async forget() {},
  };

  let turn = 0;
  const judging: Provider = {
    name: "fake" as Provider["name"],
    async query(): Promise<ProviderResponse> {
      if (turn++ % 2 === 0) {
        return {
          message: { role: "assistant", content: null },
          tool_calls: [{
            id: "call-0",
            name: "write",
            arguments: JSON.stringify({ path: "VALUES.md", content: "- I keep my notes\n" }),
          }],
        };
      }
      return { message: { role: "assistant", content: "kept one" } };
    },
  };

  // Three consecutive weekly runs: by the third there are audit notes aplenty.
  for (let run = 0; run < 3; run++) {
    await new LucidDreamSweep().run({
      roomsDir,
      resolveProvider: async () => judging,
      resolveMemoryStore: async () => store,
      prompt: "reflect",
    });
  }

  expect(remembered.length).toBeGreaterThanOrEqual(6); // two agents, three runs
  const inbox = await Bun.file(join(roomsDir, "lena", "staging", "INBOX.md")).text();
  expect(inbox).toContain("I keep my notes");
  // the reflection's own notes are bookkeeping, never evidence
  expect(inbox).not.toContain("Reflection audit");
  expect(inbox).not.toContain("Proposals judged");
  const proposals = inbox.split("## Proposal").length - 1;
  expect(proposals).toBe(1);
});

test("reflection backups never land among the agent rooms the sweep scans", async () => {
  // A room the agent actually edits: SOUL.md is changed by the reflection turn,
  // so a rollback copy is written somewhere. It must not be inside roomsDir,
  // where the sweep (and other room scanners) would see it as an agent room.
  writeFileSync(join(roomsDir, "lena", "SOUL.md"), "- I keep my notes close.\n", "utf-8");
  const editingProvider: Provider = {
    name: "fake" as Provider["name"],
    async query(req: ProviderRequest): Promise<ProviderResponse> {
      if (!req.messages.some((m) => m.role === "tool")) {
        return {
          message: { role: "assistant", content: null },
          tool_calls: [{
            id: "call-0",
            name: "write",
            arguments: JSON.stringify({ path: "SOUL.md", content: "- I keep my notes exact.\n" }),
          }],
        };
      }
      return { message: { role: "assistant", content: "kept one" } };
    },
  };

  const { store } = makeMemoryStoreSpy();
  await new LucidDreamSweep().run({
    roomsDir,
    resolveProvider: async () => editingProvider,
    resolveMemoryStore: async () => store,
    prompt: "reflect",
  });

  expect(readFileSync(join(roomsDir, "lena", "SOUL.md"), "utf-8")).toContain("exact");
  expect(readdirSync(roomsDir).sort()).toEqual(["hana", "lena", "staging"]);
  // the copy is under the home, per agent
  expect(readdirSync(join(animaHome, "reflection-backups")).some((name) => name.startsWith("lena-"))).toBe(true);
});

// rfcclub/anima#664 — reflections reach the agent's own Hindsight bank, opt-in and failure-soft.

function hindsightConfig(): string {
  const dir = mkdtempSync(join(tmpdir(), "lucid-sweep-hs-"));
  const path = join(dir, "coding-agent.json");
  writeFileSync(path, JSON.stringify({ apiUrl: "http://hs.test:8891", apiToken: "tok-SECRET" }), "utf-8");
  return path;
}

/** A reflection that states its conclusion the way the prompt asks, beside private context it echoed. */
const concludingProvider: Provider = {
  name: "fake" as Provider["name"],
  async query(_req: ProviderRequest): Promise<ProviderResponse> {
    return {
      message: {
        role: "assistant",
        content: "PRIVATE-CONTEXT-ECHO from the prompt\n\n## Conclusion\nI carry the migration forward.\n",
      },
    };
  },
};

test("with a bank consented to for an agent, a completed reflection retains one conclusion to her own bank", async () => {
  const seen: Array<{ url: string; body: { mode: string; items: Array<{ content: string; context: string }> } }> = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    seen.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ success: true, items_count: 1, async: false }), { status: 200 });
  }) as unknown as typeof fetch;

  await new LucidDreamSweep().run({
    roomsDir,
    resolveProvider: async () => concludingProvider,
    prompt: "reflect",
    resolveHindsightBank: async (roomDir) => (roomDir.endsWith("/lena") ? "anima-lena" : undefined),
    hindsight: { configPath: hindsightConfig(), fetchFn },
  });

  expect(seen).toHaveLength(1); // lena is the only opted-in agent
  expect(seen[0]!.url).toBe("http://hs.test:8891/v1/default/banks/anima-lena/memories");
  expect(seen[0]!.body.mode).toBe("concise");
  expect(seen[0]!.body.items).toHaveLength(1);
  // Only the conclusion leaves the process; the echoed context never does.
  expect(seen[0]!.body.items[0]!.content).toBe("I carry the migration forward.");
  expect(seen[0]!.body.items[0]!.context).toBe("lucid dream reflection");
  expect(JSON.stringify(seen)).not.toContain("PRIVATE-CONTEXT-ECHO");
});

test("a reflection that states no conclusion retains nothing: the raw answer is never sent instead", async () => {
  let calls = 0;
  const fetchFn = (async () => {
    calls++;
    return new Response(JSON.stringify({ success: true, items_count: 1 }), { status: 200 });
  }) as unknown as typeof fetch;

  await new LucidDreamSweep().run({
    roomsDir,
    resolveProvider: async () => fakeProvider, // answers "reflection", with no `## Conclusion`
    prompt: "reflect",
    resolveHindsightBank: async () => "anima-lena",
    hindsight: { configPath: hindsightConfig(), fetchFn },
  });

  expect(calls).toBe(0);
  expect((await readState()).completed).toBe(true);
});

test("without a configured bank no network call is made", async () => {
  let calls = 0;
  const fetchFn = (async () => {
    calls++;
    return new Response(JSON.stringify({ success: true, items_count: 1 }), { status: 200 });
  }) as unknown as typeof fetch;

  await new LucidDreamSweep().run({
    roomsDir,
    resolveProvider: async () => concludingProvider,
    prompt: "reflect",
    resolveHindsightBank: async () => undefined,
    hindsight: { configPath: hindsightConfig(), fetchFn },
  });

  expect(calls).toBe(0);
  expect((await readState()).completed).toBe(true);
});

test("a Hindsight failure does not change the sweep outcome and is logged without the conclusion", async () => {
  const logged: string[] = [];
  await new LucidDreamSweep().run({
    roomsDir,
    resolveProvider: async () => concludingProvider,
    prompt: "reflect",
    resolveHindsightBank: async () => "anima-lena",
    hindsight: {
      configPath: hindsightConfig(),
      fetchFn: (async () => { throw new Error("hindsight down"); }) as unknown as typeof fetch,
      log: (_level, msg, fields) => logged.push(`${msg} ${JSON.stringify(fields)}`),
    },
  });

  const state = await readState();
  expect(state.completed).toBe(true);
  expect(state.failedAgents).toEqual([]);
  const atHindsight = logged.filter((line) => line.includes("hindsight retain conclusion"));
  expect(atHindsight).toHaveLength(2);
  expect(atHindsight.every((line) => line.includes('"outcome":"error"'))).toBe(true);
  expect(logged.join("\n")).not.toContain("migration forward"); // never the content
  expect(logged.join("\n")).not.toContain("PRIVATE-CONTEXT-ECHO");
});

test("a reflection for agent A is never retained into agent B's bank or the repository bank", async () => {
  const seen: string[] = [];
  const fetchFn = (async (url: string) => {
    seen.push(url);
    return new Response(JSON.stringify({ success: true, items_count: 1 }), { status: 200 });
  }) as unknown as typeof fetch;

  const logged: string[] = [];
  await new LucidDreamSweep().run({
    roomsDir,
    resolveProvider: async () => concludingProvider,
    prompt: "reflect",
    // A misconfigured room: lena's bank is hana's, hana's bank is the repository bank.
    resolveHindsightBank: async (roomDir) => (roomDir.endsWith("/lena") ? "anima-hana" : "coding-agent::anima"),
    hindsight: { configPath: hindsightConfig(), fetchFn, log: (_l, msg, fields) => logged.push(`${msg} ${JSON.stringify(fields)}`) },
  });

  expect(seen).toEqual([]); // neither bank is reachable for either agent
  expect(logged.join("\n")).toContain("not-agent-bank");
  expect(logged.join("\n")).toContain("repository-bank");
  expect((await readState()).completed).toBe(true);
});

test("the judged reflection turn's own conclusion is what is retained, never its audit note", async () => {
  // No memory store means the legacy free reflection runs; with a store the judged turn
  // runs instead and its closing note carries the same `## Conclusion` section. Either
  // way only that section may reach the bank: the audit note holds the proposals and the
  // file list the model was shown.
  const seen: Array<{ items: Array<{ content: string }> }> = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    seen.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ success: true, items_count: 1 }), { status: 200 });
  }) as unknown as typeof fetch;

  let turn = 0;
  const judging: Provider = {
    name: "fake" as Provider["name"],
    async query(): Promise<ProviderResponse> {
      if (turn++ === 0) {
        return {
          message: { role: "assistant", content: null },
          tool_calls: [{
            id: "call-0",
            name: "write",
            arguments: JSON.stringify({ path: "VALUES.md", content: "- I keep my notes exact\n" }),
          }],
        };
      }
      return {
        message: {
          role: "assistant",
          content: "I kept one note.\n\n## Conclusion\nI judge sources before trusting them.\n",
        },
      };
    },
  };

  const { store } = makeMemoryStoreSpy();
  await new LucidDreamSweep().run({
    roomsDir,
    resolveProvider: async () => judging,
    resolveMemoryStore: async () => store,
    prompt: "reflect",
    resolveHindsightBank: async (roomDir) => (roomDir.endsWith("/lena") ? "anima-lena" : undefined),
    hindsight: { configPath: hindsightConfig(), fetchFn },
  });

  expect(seen).toHaveLength(1);
  expect(seen[0]!.items).toHaveLength(1);
  expect(seen[0]!.items[0]!.content).toBe("I judge sources before trusting them.");
  expect(JSON.stringify(seen)).not.toContain("I keep my notes");
});

function dispositionProvider(list: (ids: string[]) => string, fail = false): Provider {
  return {
    name: "fake" as Provider["name"],
    async query(req: ProviderRequest): Promise<ProviderResponse> {
      if (fail) throw new Error("provider down");
      const text = JSON.stringify(req.messages);
      const ids = [...text.matchAll(/- sources: ([0-9a-f-]{36})/g)].map((m) => m[1]!);
      return {
        message: { role: "assistant", content: `note\n\n## Dispositions\n\`\`\`json\n${list(ids)}\n\`\`\`\n\n## Conclusion\nDone.\n` },
      };
    },
  };
}

async function sweepTwo(provider: Provider): Promise<{ ids: string[]; statuses: () => string[] }> {
  const inboxDbPath = join(animaHome, "lena-two.db");
  const seeded = new ProposalInbox(inboxDbPath, () => 1_000);
  const meta = { kind: "remote-session" as const, source: "codex" };
  const a = seeded.append("lena", "Claim alpha about readiness.", meta);
  const b = seeded.append("lena", "Claim beta about retries.", meta);
  seeded.close();
  const { store } = makeMemoryStoreSpy();
  await new LucidDreamSweep().run({
    roomsDir,
    resolveProvider: async () => provider,
    resolveMemoryStore: async (dir) => (dir.endsWith("/lena") ? store : undefined),
    openProposalInbox: (agent) => (agent === "lena" ? new ProposalInbox(inboxDbPath) : undefined),
    prompt: "reflect",
  });
  return {
    ids: [a.proposalId, b.proposalId],
    statuses: () => {
      const box = new ProposalInbox(inboxDbPath);
      const rows = box.list("lena", "all").map((p) => `${p.proposalId}:${p.status}:${p.disposition}`);
      box.close();
      return rows;
    },
  };
}

test("one explicit rejection retires only that proposal, and it stays retired after reopen", async () => {
  let target = "";
  const run = await sweepTwo(dispositionProvider((ids) => {
    target = ids[0]!;
    return JSON.stringify([{ id: target, disposition: "reject" }]);
  }));
  const rows = run.statuses();
  expect(rows).toContain(`${target}:reviewed:reject`);
  expect(rows.filter((row) => row.includes(":pending:"))).toHaveLength(1);
});

test("defer, absent, malformed, duplicate, unknown and failed output never retire a proposal", async () => {
  const cases: Provider[] = [
    dispositionProvider((ids) => JSON.stringify([{ id: ids[0], disposition: "defer" }])),
    dispositionProvider(() => "not json"),
    dispositionProvider((ids) => JSON.stringify([{ id: ids[0], disposition: "keep" }, { id: ids[0], disposition: "reject" }])),
    dispositionProvider((ids) => JSON.stringify([{ id: ids[0], disposition: "keep" }, { id: "unknown-id", disposition: "reject" }])),
    concludingProvider,
    dispositionProvider(() => "[]", true),
  ];
  for (const provider of cases) {
    rmSync(join(animaHome, "lena-two.db"), { force: true });
    const run = await sweepTwo(provider);
    expect(run.statuses().every((row) => row.includes(":pending:null"))).toBe(true);
  }
});

test("pending ProposalInbox entries from remote consolidation / hindsight curation are written to INBOX.md and marked reviewed", async () => {
  const inboxDbPath = join(animaHome, "lena-inbox.db");
  const seeded = new ProposalInbox(inboxDbPath, () => 1_000);
  const seededId = seeded.append("lena", "Wait for health check before declaring readiness.", {
    kind: "remote-session",
    source: "codex",
    sessionId: "remote-s1",
    sequence: 0,
    evidence: "verified locally",
    confidence: 0.8,
  }).proposalId;
  seeded.close();

  const { store } = makeMemoryStoreSpy();
  await new LucidDreamSweep().run({
    roomsDir,
    resolveProvider: async () => dispositionProvider(() => JSON.stringify([{ id: seededId, disposition: "keep" }])),
    resolveMemoryStore: async (dir) => (dir.endsWith("/lena") ? store : undefined),
    openProposalInbox: (agent) => (agent === "lena" ? new ProposalInbox(inboxDbPath) : undefined),
    prompt: "reflect",
  });

  const written = await readInbox(join(roomsDir, "lena"));
  expect(written?.map((p) => p.claim)).toContain("Wait for health check before declaring readiness.");

  const verifyInbox = new ProposalInbox(inboxDbPath);
  expect(verifyInbox.list("lena", "pending")).toEqual([]);
  expect(verifyInbox.list("lena", "all")).toHaveLength(1);
  expect(verifyInbox.list("lena", "all")[0]!.status).toBe("reviewed");
  verifyInbox.close();
});
