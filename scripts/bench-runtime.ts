/**
 * Runtime overhead baseline (rfcclub/anima#1361): how much of a turn is the runtime, not the model.
 *
 *   bun scripts/bench-runtime.ts [--turns 20] [--budget scripts/bench-runtime-budget.json] [--check]
 *
 * Prints one JSON document. It uses a stub model and throwaway data, so it costs no tokens and touches no real
 * state. The script is fixed (20 turns by default), so a base commit and a head commit run the same work.
 *
 * Metrics:
 * - startup: wall time from spawning `src/server.ts` to its first healthy `/health`, and the server's RSS then.
 *   When the server cannot start (or RSS cannot be read) the metric is `null` with a reason, never an estimate.
 * - turns: per-turn runtime overhead in ms (turn wall time minus time inside the stub model), p50/p95, plus the
 *   share spent in memory recall. A turn covers context assembly, memory recall, the tool loop and database writes.
 * - memory: this process's RSS after setup and after the scripted run (the turn harness, not the server).
 *
 * `--check` exits 1 when a metric is over its budget in the budget file; a metric that is `null` is reported but
 * cannot pass or fail a budget.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession } from "../src/agents/session";
import type { LoadedAgent } from "../src/agents/loader";
import { JsonlStore } from "../src/memory/jsonl-store";
import { SessionStore } from "../src/memory/session-store";
import { NullMemoryAdapter } from "../src/memory/null-adapter";
import { AnimaEntityStore } from "../src/memory/anima-entity-store";
import type { AgentMemoryStore } from "../src/memory/contract";
import type { Provider, ProviderRequest, ProviderResponse } from "../src/providers/interface";

export const DEFAULT_TURNS = 20;
const SEED_MEMORIES = 50;

export interface Stats { p50: number; p95: number; mean: number; max: number }

/** Nearest-rank percentile of a non-empty list. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) throw new Error("percentile of an empty list");
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

export function summarize(values: readonly number[]): Stats {
  return {
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    mean: values.reduce((a, b) => a + b, 0) / values.length,
    max: Math.max(...values),
  };
}

export type Budget = Record<string, number>;

/** Metric name to value, flattened for budget comparison. `null` metrics are left out. */
export function flatMetrics(report: BenchReport): Record<string, number> {
  const out: Record<string, number> = {};
  const put = (k: string, v: number | null | undefined) => { if (typeof v === "number") out[k] = v; };
  put("startupMs", report.startup.startupMs);
  put("serverRssMbAfterStartup", report.startup.serverRssMb);
  put("turnOverheadMsP50", report.turns.overheadMs.p50);
  put("turnOverheadMsP95", report.turns.overheadMs.p95);
  put("harnessRssMbAfterSetup", report.memory.afterSetupMb);
  put("harnessRssMbAfterRun", report.memory.afterRunMb);
  return out;
}

/** Metrics over budget. A metric without a budget, or without a value, is not a violation. */
export function overBudget(metrics: Record<string, number>, budget: Budget): Array<{ metric: string; value: number; budget: number }> {
  const out: Array<{ metric: string; value: number; budget: number }> = [];
  for (const [metric, limit] of Object.entries(budget)) {
    const value = metrics[metric];
    if (value !== undefined && value > limit) out.push({ metric, value, budget: limit });
  }
  return out;
}

export interface StartupResult { startupMs: number | null; serverRssMb: number | null; note?: string }

export interface BenchReport {
  turnsScripted: number;
  startup: StartupResult;
  turns: { count: number; overheadMs: Stats; recallMs: Stats; totalMs: Stats; toolTurns: number };
  memory: { afterSetupMb: number; afterRunMb: number };
}

const mb = (bytes: number) => Math.round((bytes / (1024 * 1024)) * 10) / 10;
const now = () => performance.now();

function rssOfPid(pid: number): number | null {
  const proc = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)], { stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) return null;
  const kb = Number(proc.stdout.toString().trim());
  return Number.isFinite(kb) && kb > 0 ? mb(kb * 1024) : null;
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = probe.port as number;
  await probe.stop(true);
  return port;
}

/** Starts the real server on throwaway directories and waits for `/health`. */
export async function measureStartup(root: string, timeoutMs = 60_000): Promise<StartupResult> {
  const home = join(root, "server-home");
  mkdirSync(join(home, "rooms"), { recursive: true });
  mkdirSync(join(home, "state"), { recursive: true });
  const port = await freePort();
  const started = now();
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "server.ts")], {
    cwd: home,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      PORT: String(port),
      ANIMA_ROOMS_DIR: join(home, "rooms"),
      ANIMA_STATE_DIR: join(home, "state"),
      ANIMA_SESSIONS_DB: join(home, "sessions.db"),
      ANIMA_COST_DB: join(home, "cost.db"),
    },
    stdout: "ignore",
    stderr: "pipe",
  });
  let exited = false;
  void child.exited.then(() => { exited = true; });
  try {
    while (now() - started < timeoutMs) {
      if (exited) {
        const text = await new Response(child.stderr).text();
        const line = text.split("\n").find((l) => l.trim()) ?? `exit code ${child.exitCode}`;
        return { startupMs: null, serverRssMb: null, note: `server exited before it was healthy: ${line.slice(0, 200)}` };
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) {
          const startupMs = Math.round(now() - started);
          const serverRssMb = rssOfPid(child.pid);
          return { startupMs, serverRssMb, ...(serverRssMb === null ? { note: "server RSS could not be read" } : {}) };
        }
      } catch { /* not listening yet */ }
      await Bun.sleep(50);
    }
    return { startupMs: null, serverRssMb: null, note: `server was not healthy within ${timeoutMs} ms` };
  } finally {
    child.kill();
    const gone = await Promise.race([child.exited.then(() => true), Bun.sleep(3000).then(() => false)]);
    if (!gone) {
      child.kill("SIGKILL");
      await Promise.race([child.exited, Bun.sleep(2000)]);
    }
  }
}

function agentFixture(roomDir: string, memoryStore: AgentMemoryStore): LoadedAgent {
  void memoryStore;
  return {
    name: "bench",
    label: "Bench",
    roomDir,
    soulPath: "SOUL.md",
    geneContent: "Core instructions. ".repeat(40),
    soulContent: "You are the benchmark agent. ".repeat(40),
    sessionContextFiles: [],
    additionalContent: [],
    memoryAdapter: new NullMemoryAdapter(),
    config: {
      identity: { name: "bench", label: "Bench" },
      provider: { type: "claude" },
      policy: { allowedRoots: [roomDir], readOnlyRoots: [], allowedTools: ["write", "anima_recall"] },
      session: { defaultMode: "auto", autoModeOptIn: true, compactThreshold: 0 },
      boot: { gene: "SOUL.md", soul: "SOUL.md", sessionContext: [] },
    },
  };
}

/** Every third turn calls a tool, so the loop runs two provider rounds; the others answer at once. */
const isToolTurn = (turn: number) => turn % 3 === 0;

export async function measureTurns(root: string, turns: number): Promise<BenchReport["turns"] & { afterSetupMb: number; afterRunMb: number }> {
  const roomDir = join(root, "rooms", "bench");
  mkdirSync(join(roomDir, "staging"), { recursive: true });
  const memory = new AnimaEntityStore(join(root, "memory.db"));
  await memory.initialize();
  for (let i = 0; i < SEED_MEMORIES; i++) {
    await memory.remember({ content: `Fixed benchmark memory ${i}: the colony prefers small steps.`, scope: "fact", tags: ["bench"], confidence: 0.8, source: "bench" });
  }
  let recallMs = 0;
  const timedMemory: AgentMemoryStore = new Proxy(memory, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function" || (prop !== "bootstrap" && prop !== "recall")) return typeof value === "function" ? value.bind(target) : value;
      return async (...args: unknown[]) => {
        const t = now();
        try { return await (value as (...a: unknown[]) => unknown).apply(target, args); } finally { recallMs += now() - t; }
      };
    },
  });

  let modelMs = 0;
  let rounds = 0;
  const provider: Provider = {
    name: "claude",
    query: async (req: ProviderRequest): Promise<ProviderResponse> => {
      const t = now();
      rounds++;
      const afterTool = req.messages.some((m) => m.role === "tool");
      const turn = Number(/turn (\d+)/.exec(String(req.messages.at(-1)?.content ?? req.messages.find((m) => m.role === "user")?.content ?? ""))?.[1] ?? -1);
      const out: ProviderResponse = !afterTool && isToolTurn(turn)
        ? { message: { role: "assistant", content: "writing" }, tool_calls: [{ id: `call_${rounds}`, name: "write", arguments: JSON.stringify({ path: join(roomDir, `note-${turn}.txt`), content: `note ${turn}` }) }] }
        : { message: { role: "assistant", content: "done" } };
      modelMs += now() - t;
      return out;
    },
  };

  const sessionStore = new SessionStore(join(root, "sessions.db"));
  const session = new AgentSession({
    store: new JsonlStore(root),
    provider,
    log: () => {},
    mcpManagerFactory: () => ({ start: async () => {}, stop: async () => {}, getTools: () => [], callTool: async () => ({ content: [] }) }),
  });
  const agent = agentFixture(roomDir, timedMemory);
  const afterSetupMb = mb(process.memoryUsage().rss);

  const overhead: number[] = [];
  const recall: number[] = [];
  const total: number[] = [];
  let toolTurns = 0;
  const prior: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (let turn = 0; turn < turns; turn++) {
    modelMs = 0;
    recallMs = 0;
    const message = `Scripted request, turn ${turn}: please recall what the colony prefers.`;
    const t = now();
    const result = await session.run({
      agent,
      message,
      mode: "auto",
      sessionId: "bench-session",
      continuityDbPath: join(root, "continuity.db"),
      memoryStore: timedMemory,
      sessionStore,
      priorMessages: prior.slice(-12),
    });
    const wall = now() - t;
    prior.push({ role: "user", content: message }, { role: "assistant", content: String(result.response.message.content ?? "") });
    if (isToolTurn(turn)) toolTurns++;
    total.push(wall);
    recall.push(recallMs);
    overhead.push(Math.max(0, wall - modelMs));
  }
  if (rounds !== turns + toolTurns) throw new Error(`scripted run drifted: ${rounds} provider rounds for ${turns} turns and ${toolTurns} tool turns`);
  const written = [...Array(turns).keys()].filter((t) => isToolTurn(t) && existsSync(join(roomDir, `note-${t}.txt`))).length;
  if (written !== toolTurns) throw new Error(`the tool loop wrote ${written} of ${toolTurns} files`);
  const afterRunMb = mb(process.memoryUsage().rss);
  sessionStore.close();
  memory.close();
  return { count: turns, overheadMs: summarize(overhead), recallMs: summarize(recall), totalMs: summarize(total), toolTurns, afterSetupMb, afterRunMb };
}

/** Rejects a budget file whose values are not finite numbers, so a typo cannot silently disable a limit. */
export function parseBudget(raw: unknown): Budget {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("budget must be a JSON object");
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`budget value ${key} must be a finite number`);
  }
  return raw as Budget;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

export async function main(): Promise<number> {
  const turns = Number(arg("--turns") ?? DEFAULT_TURNS);
  const root = mkdtempSync(join(tmpdir(), "anima-bench-runtime-"));
  try {
    const startup = await measureStartup(root);
    const run = await measureTurns(root, turns);
    const { afterSetupMb, afterRunMb, ...turnStats } = run;
    const report: BenchReport = { turnsScripted: turns, startup, turns: turnStats, memory: { afterSetupMb, afterRunMb } };
    const metrics = flatMetrics(report);
    const budgetPath = arg("--budget") ?? join(import.meta.dir, "bench-runtime-budget.json");
    const budget: Budget = existsSync(budgetPath) ? parseBudget(JSON.parse(readFileSync(budgetPath, "utf-8"))) : {};
    const violations = overBudget(metrics, budget);
    console.log(JSON.stringify({ ...report, metrics, budget, overBudget: violations }, null, 2));
    return process.argv.includes("--check") && violations.length > 0 ? 1 : 0;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) process.exit(await main());
