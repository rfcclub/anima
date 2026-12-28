/**
 * Memory delivery probe, scenario S4 (docs/design/memory-baseline.md section 3):
 * a supplementary backend fails, and the local record must still reach the final prompt.
 * Offline and synthetic: no model call, no live network. Only counts are recorded.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendTurnMemory } from "../../src/agents/turn-memory-bootstrap";
import type { MemoryAdapter, MemoryEntry } from "../../src/memory/adapter";
import { HindsightRecallAdapter } from "../../src/memory/hindsight-adapter";
import { HybridMemoryAdapter } from "../../src/memory/hybrid-adapter";
import { UNTRUSTED_MEMORY_END, UNTRUSTED_MEMORY_START } from "../../src/memory/untrusted";

const CASES_PER_CONDITION = 10;
const AGENT = "probe-agent";
const BASE_PROMPT = "You are a probe agent.";
const TIMEOUT_MS = 25;

type LogLine = { level: string; message: string; fields?: Record<string, unknown> };
type Condition = "http-500" | "timeout" | "malformed-json" | "missing-config" | "healthy";
type Counts = { total: number; localDelivered: number; remoteFailureObserved: number; promptCompleted: number };

let dir: string;
let configPath: string;
const counts = new Map<Condition, Counts>();

/** Temporary file-backed local store: one JSON array per adapter. */
class FileLocalAdapter implements MemoryAdapter {
  constructor(private readonly path: string) {
    writeFileSync(path, "[]");
  }
  async store(entry: MemoryEntry): Promise<void> {
    const rows = JSON.parse(readFileSync(this.path, "utf-8")) as MemoryEntry[];
    rows.push(entry);
    writeFileSync(this.path, JSON.stringify(rows));
  }
  async recall(): Promise<MemoryEntry[]> {
    return JSON.parse(readFileSync(this.path, "utf-8")) as MemoryEntry[];
  }
}

function fetchFor(condition: Condition): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    if (condition === "http-500") return new Response("boom", { status: 500 });
    if (condition === "malformed-json") return new Response("{not json", { status: 200 });
    if (condition === "timeout") {
      return await new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort);
      });
    }
    return new Response(JSON.stringify({ results: [{ id: "r1", text: "remote synthetic fact" }] }), { status: 200 });
  }) as unknown as typeof fetch;
}

async function runCase(condition: Condition, n: number) {
  const logs: LogLine[] = [];
  const log = (level: string, message: string, fields?: Record<string, unknown>) => logs.push({ level, message, fields });
  const local = new FileLocalAdapter(join(dir, `${condition}-${n}.json`));
  const localText = `synthetic local record ${condition} #${n}`;
  await local.store({ namespace: AGENT, content: localText, type: "fact", timestamp: "2026-01-01T00:00:00Z" });

  const hindsight = new HindsightRecallAdapter({
    bank: "synthetic-bank",
    namespace: AGENT,
    timeoutMs: TIMEOUT_MS,
    configPath: condition === "missing-config" ? join(dir, "does-not-exist.json") : configPath,
    fetchFn: fetchFor(condition),
    log,
  });
  const adapter = new HybridMemoryAdapter(local, hindsight);
  const options = {
    message: "what do you remember?",
    agent: { name: AGENT, config: { policy: { allowedTools: [] } } },
  } as never;
  const prompt = await appendTurnMemory(BASE_PROMPT, options, `s-${condition}-${n}`, adapter, undefined, log);
  return { prompt, logs, localText };
}

function memorySection(prompt: string): string {
  const start = prompt.indexOf("[Memory Context]");
  if (start < 0) return "";
  const end = prompt.indexOf(UNTRUSTED_MEMORY_END, start);
  return end < 0 ? "" : prompt.slice(start, end + UNTRUSTED_MEMORY_END.length);
}

const failureLog = (logs: LogLine[]) =>
  logs.some((l) => l.message === "hindsight recall" && l.level === "error" && l.fields?.outcome !== "ok");

const EXPECTED_REASON: Record<Exclude<Condition, "healthy">, (f: Record<string, unknown>) => boolean> = {
  "http-500": (f) => f.outcome === "error" && f.status === 500,
  timeout: (f) => f.outcome === "timeout",
  "malformed-json": (f) => f.outcome === "error",
  "missing-config": (f) => f.outcome === "error" && f.reason === "config-unavailable",
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "delivery-probe-"));
  configPath = join(dir, "hindsight.json");
  writeFileSync(configPath, JSON.stringify({ apiUrl: "http://hindsight.invalid", apiToken: "synthetic-token" }));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  // Counts only; these are delivery counts, not model-correctness metrics.
  console.log("delivery-probe S4 counts", JSON.stringify(Object.fromEntries(counts)));
});

describe("S4: supplementary backend failure keeps local memory in the prompt", () => {
  const failing = ["http-500", "timeout", "malformed-json", "missing-config"] as const;

  for (const condition of failing) {
    test(`${condition}: ${CASES_PER_CONDITION} cases deliver the local record and expose the failure`, async () => {
      const tally: Counts = { total: 0, localDelivered: 0, remoteFailureObserved: 0, promptCompleted: 0 };
      counts.set(condition, tally);
      for (let n = 0; n < CASES_PER_CONDITION; n++) {
        const { prompt, logs, localText } = await runCase(condition, n);
        const section = memorySection(prompt);
        tally.total++;
        if (prompt.startsWith(BASE_PROMPT) && section.includes(UNTRUSTED_MEMORY_START)) tally.promptCompleted++;
        if (section.includes(localText)) tally.localDelivered++;
        const diag = logs.find((l) => l.message === "hindsight recall" && l.fields && EXPECTED_REASON[condition](l.fields));
        if (diag && failureLog(logs)) tally.remoteFailureObserved++;
        // The failure never turns into a turn-level recall error.
        expect(logs.some((l) => l.fields?.type === "memory_recall_error")).toBe(false);
        // No remote text leaks in when the backend failed.
        expect(section).not.toContain("remote synthetic fact");
      }
      expect(tally).toEqual({
        total: CASES_PER_CONDITION,
        localDelivered: CASES_PER_CONDITION,
        remoteFailureObserved: CASES_PER_CONDITION,
        promptCompleted: CASES_PER_CONDITION,
      });
    });
  }

  test("healthy control: the remote leg is wired and adds its row next to the local one", async () => {
    const tally: Counts = { total: 0, localDelivered: 0, remoteFailureObserved: 0, promptCompleted: 0 };
    counts.set("healthy", tally);
    for (let n = 0; n < CASES_PER_CONDITION; n++) {
      const { prompt, logs, localText } = await runCase("healthy", n);
      const section = memorySection(prompt);
      tally.total++;
      if (section.length > 0) tally.promptCompleted++;
      if (section.includes(localText)) tally.localDelivered++;
      if (failureLog(logs)) tally.remoteFailureObserved++;
      expect(section).toContain("remote synthetic fact");
      expect(logs.some((l) => l.message === "hindsight recall" && l.fields?.outcome === "ok")).toBe(true);
    }
    expect(tally).toEqual({
      total: CASES_PER_CONDITION,
      localDelivered: CASES_PER_CONDITION,
      remoteFailureObserved: 0,
      promptCompleted: CASES_PER_CONDITION,
    });
  });

  test("negative control: a prompt without the local record is counted as not delivered", async () => {
    const empty = new HybridMemoryAdapter(
      { async store() {}, async recall() { return []; } },
      new HindsightRecallAdapter({
        bank: "b", namespace: AGENT, timeoutMs: TIMEOUT_MS,
        configPath: join(dir, "does-not-exist.json"), fetchFn: fetchFor("http-500"),
      }),
    );
    const prompt = await appendTurnMemory(
      BASE_PROMPT,
      { message: "q", agent: { name: AGENT, config: { policy: { allowedTools: [] } } } } as never,
      "s-neg", empty, undefined, () => {},
    );
    expect(memorySection(prompt)).toBe("");
  });
});
