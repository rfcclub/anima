/**
 * Reproducible paired evaluation harness for native prewalk (SC-4, #276 slice 2).
 *
 * Fake providers only: no live spend, no network hosts, no `gh`.
 * Runs the fixed task set in `__tests__/work/fixtures/prewalk-evaluation.json`
 * under identical limits for both a single-model baseline profile and the
 * prewalk walker+executor profile through the real `createSessionExecutor`
 * and `meterProvider` -> `TokenLedger` -> `CostReporter` pipeline.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { TokenLedger } from "../../src/cost/ledger";
import { meterProvider } from "../../src/cost/meter";
import type { PricingConfig } from "../../src/cost/pricing";
import { CostReporter } from "../../src/cost/reporter";
import { SessionStore } from "../../src/memory/session-store";
import type { Provider, ProviderRequest, ProviderResponse, ProviderToolCall, ProviderUsage } from "../../src/providers/interface";
import { SessionManager } from "../../src/session/manager";
import { loadWorkConfig } from "../../src/work/config";
import { createSessionExecutor, type ExecutorDeps } from "../../src/work/executor";
import { SANDBOX_BINARY } from "../../src/work/sandbox";
import { WorkStore } from "../../src/work/store";

interface FixtureTask {
  id: string;
  kind: "start-work" | "revise";
  issue: number;
  goal: string;
  feedback?: string;
  seed: Record<string, string>;
  limits: {
    maxIterations: number;
    deadlineMs: number;
  };
  expected: {
    files: Record<string, string>;
    prewalkEvents: string[];
    swapCount: number;
  };
}

interface EvaluationFixture {
  version: number;
  description: string;
  tasks: FixtureTask[];
}

type EvalProfile = "baseline" | "prewalk";

interface EvaluationRecord {
  taskId: string;
  profile: EvalProfile;
  kind: "start-work" | "revise";
  passed: boolean;
  stopCause: string;
  limits: { maxIterations: number; deadlineMs: number };
  wallTimeMs: number;
  turns: { walker: number; executor: number; total: number };
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    unknownCalls: number;
    partialCalls: number;
    estimateComplete: boolean;
  };
  estimatedCost: number;
  sawFailedToolResult: boolean;
}

interface PairedTaskDiff {
  taskId: string;
  limitsEqual: boolean;
  baselinePassed: boolean;
  prewalkPassed: boolean;
  costDelta: number;
  tokenDelta: number;
  wallTimeDeltaMs: number;
}

const FIXTURE_PATH = join(import.meta.dir, "fixtures", "prewalk-evaluation.json");
const FIXTURE = JSON.parse(readFileSync(FIXTURE_PATH, "utf-8")) as EvaluationFixture;

const LIVE_PROVIDER_NAMES = new Set([
  "claude",
  "gemini",
  "minimax",
  "deepseek",
  "qwen",
  "xiaomi",
  "exampleprov",
  "openrouter",
  "neuralwatt",
  "supergrok",
  "opencode_go",
]);

/** CI discipline guardrail: evaluation runs must fail immediately if any live provider is requested. */
function assertFakeProviderOnly(providerName: string): void {
  const normalized = providerName.trim().toLowerCase();
  if (!normalized.startsWith("fake-") || LIVE_PROVIDER_NAMES.has(normalized)) {
    throw new Error(`Live provider "${providerName}" is forbidden in SC-4 fake-provider evaluation`);
  }
}

/** Fake pricing table (plumbing proof only — not real-world model pricing). */
const EVAL_PRICING: PricingConfig = {
  "fake-walk": {
    "walk-strong": { input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  },
  "fake-exec": {
    "exec-mini": { input: 0.5, output: 2.0, cacheRead: 0.05, cacheWrite: 0.625 },
  },
};

const call = (id: string, name: string, args: Record<string, unknown>): ProviderToolCall => ({
  id,
  name,
  arguments: JSON.stringify(args),
});

interface ScriptedStep {
  text: string;
  tools?: ProviderToolCall[];
  usage: ProviderUsage;
}

function scriptedProvider(name: string, model: string, steps: ScriptedStep[]): Provider & { requests: ProviderRequest[] } {
  assertFakeProviderOnly(name);
  const requests: ProviderRequest[] = [];
  let idx = 0;
  return {
    name,
    requests,
    async query(req: ProviderRequest): Promise<ProviderResponse> {
      requests.push(req);
      if (req.agent === "compactor") {
        return {
          message: { role: "assistant", content: "Compact summary of evaluated session." },
          usage: {
            model,
            input_tokens: 400,
            output_tokens: 120,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            cache_categories_reported: true,
          },
        };
      }
      const step = steps[idx++] ?? {
        text: '<DONE reason="finished" />',
        usage: {
          model,
          input_tokens: 200,
          output_tokens: 50,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          cache_categories_reported: true,
        },
      };
      return {
        message: { role: "assistant", content: step.text },
        ...(step.tools ? { tool_calls: step.tools } : {}),
        usage: { ...step.usage, model },
      };
    },
  };
}

function usage(input: number, output: number, cacheRead = 0, cacheWrite = 0): ProviderUsage {
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    cache_categories_reported: true,
  };
}

function scriptsForTask(taskId: string, profile: EvalProfile): { walker: ScriptedStep[]; executor: ScriptedStep[] } {
  if (taskId === "explore-plan-write") {
    if (profile === "baseline") {
      return {
        walker: [],
        executor: [
          { text: '<LOOP reason="read" />', tools: [call("r1", "read", { path: "src/greet.ts" })], usage: usage(1200, 150) },
          {
            text: '<LOOP reason="write" />',
            tools: [call("w1", "write", { path: "src/farewell.ts", content: 'export const bye = () => "bye";\n' })],
            usage: usage(1800, 260, 400),
          },
          { text: '<DONE reason="added src/farewell.ts" />', usage: usage(1400, 100, 600) },
        ],
      };
    }
    return {
      walker: [
        { text: '<LOOP reason="read" />', tools: [call("r1", "read", { path: "src/greet.ts" })], usage: usage(1200, 140) },
        {
          text: '<LOOP reason="plan and write" />',
          tools: [
            call("p1", "record_plan", {
              outcome: "Add src/farewell.ts exporting bye()",
              steps: ["Read src/greet.ts", "Write src/farewell.ts"],
              verification: "Read src/farewell.ts",
            }),
            call("w1", "write", { path: "src/farewell.ts", content: 'export const bye = () => "bye";\n' }),
          ],
          usage: usage(1600, 240, 300),
        },
      ],
      executor: [
        { text: '<DONE reason="verified src/farewell.ts" />', usage: usage(900, 90, 500) },
      ],
    };
  }

  if (taskId === "failed-mutation-recovery") {
    if (profile === "baseline") {
      return {
        walker: [],
        executor: [
          {
            text: '<LOOP reason="first edit attempt" />',
            tools: [call("e1", "edit", { path: "src/counter.ts", old_string: "nonexistent", new_string: "export const n = 2;" })],
            usage: usage(1100, 140),
          },
          {
            text: '<LOOP reason="recovered edit" />',
            tools: [call("e2", "edit", { path: "src/counter.ts", old_string: "export const n = 1;", new_string: "export const n = 2;" })],
            usage: usage(1500, 180, 300),
          },
          { text: '<DONE reason="updated counter" />', usage: usage(1000, 80, 400) },
        ],
      };
    }
    return {
      walker: [
        {
          text: '<LOOP reason="plan and failed edit" />',
          tools: [
            call("p1", "record_plan", {
              outcome: "Set counter n to 2",
              steps: ["Edit src/counter.ts"],
              verification: "Read src/counter.ts",
            }),
            call("e1", "edit", { path: "src/counter.ts", old_string: "nonexistent", new_string: "export const n = 2;" }),
          ],
          usage: usage(1300, 210),
        },
        {
          text: '<LOOP reason="recovered edit" />',
          tools: [call("e2", "edit", { path: "src/counter.ts", old_string: "export const n = 1;", new_string: "export const n = 2;" })],
          usage: usage(1500, 170, 400),
        },
      ],
      executor: [
        { text: '<DONE reason="verified counter" />', usage: usage(850, 85, 450) },
      ],
    };
  }

  if (taskId === "revise-on-executor") {
    const reviseSteps: ScriptedStep[] = [
      {
        text: '<LOOP reason="apply review fix" />',
        tools: [
          call("e1", "edit", {
            path: "src/check.ts",
            old_string: "export const ok = (x: unknown) => Boolean(x);",
            new_string: "export const ok = (x: unknown) => x !== null && Boolean(x);",
          }),
        ],
        usage: usage(1000, 160),
      },
      { text: '<DONE reason="addressed review feedback" />', usage: usage(900, 80, 400) },
    ];
    return { walker: [], executor: reviseSteps };
  }

  throw new Error(`No scripted steps defined for fixture task "${taskId}"`);
}

describe("prewalk SC-4 evaluation guardrails", () => {
  test("rejects any live provider backend before constructing a provider or making a query", () => {
    for (const live of ["claude", "gemini", "deepseek", "openrouter", "opencode_go", "custom-live"]) {
      expect(() => assertFakeProviderOnly(live)).toThrow(/forbidden in SC-4/i);
    }
    expect(() => assertFakeProviderOnly("fake-walk")).not.toThrow();
    expect(() => assertFakeProviderOnly("fake-exec")).not.toThrow();
  });

  test("records unreported ProviderUsage as unknownCalls and SQL NULL rather than zero-filling", async () => {
    const db = new Database(":memory:");
    try {
      const ledger = new TokenLedger(db);
      const reporter = new CostReporter(db, { loadPricing: () => EVAL_PRICING });

      const omittedUsageLeaf: Provider = {
        name: "fake-walk",
        async query(): Promise<ProviderResponse> {
          return { message: { role: "assistant", content: "ok" } };
        },
      };
      const unreportedFlagLeaf: Provider = {
        name: "fake-exec",
        async query(): Promise<ProviderResponse> {
          return {
            message: { role: "assistant", content: "ok" },
            usage: { input_tokens: 0, output_tokens: 0, input_reported: false, output_reported: false },
          };
        },
      };

      const meteredWalk = meterProvider(omittedUsageLeaf, { ledger });
      const meteredExec = meterProvider(unreportedFlagLeaf, { ledger });

      await meteredWalk.query({
        agent: "finn",
        sessionId: "sess-unknown",
        model: "walk-strong",
        mode: "default",
        messages: [{ role: "user", content: "hi" }],
        work: { workId: "work-unknown", jobId: "j1", claimId: "c1", sessionNo: 1, phase: "walker" },
      });
      await meteredExec.query({
        agent: "finn",
        sessionId: "sess-unknown",
        model: "exec-mini",
        mode: "default",
        messages: [{ role: "user", content: "hi" }],
        work: { workId: "work-unknown", jobId: "j1", claimId: "c1", sessionNo: 1, phase: "executor" },
      });

      const receipt = reporter.workReceipt("work-unknown");
      expect(receipt.calls).toBe(2);
      expect(receipt.unknownCalls).toBe(2);
      expect(receipt.estimateComplete).toBe(false);
      expect(receipt.complete).toBe(false);

      const rows = db
        .query("SELECT input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM token_usage")
        .all() as Array<{ input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; cache_write_tokens: number | null }>;
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.input_tokens).toBeNull();
        expect(row.output_tokens).toBeNull();
        expect(row.cache_read_tokens).toBeNull();
        expect(row.cache_write_tokens).toBeNull();
      }
    } finally {
      db.close();
    }
  });

  test("fixture defines fixed tasks covering explore-plan-write, failed-mutation-recovery, and revise-on-executor", () => {
    expect(FIXTURE.version).toBe(1);
    expect(FIXTURE.tasks.map((t) => t.id)).toEqual([
      "explore-plan-write",
      "failed-mutation-recovery",
      "revise-on-executor",
    ]);
    for (const task of FIXTURE.tasks) {
      expect(task.limits.maxIterations).toBeGreaterThan(0);
      expect(task.limits.deadlineMs).toBeGreaterThan(0);
      expect(Object.keys(task.seed).length).toBeGreaterThan(0);
      expect(Object.keys(task.expected.files).length).toBeGreaterThan(0);
    }
  });
});

const sbx = existsSync(SANDBOX_BINARY) ? describe : describe.skip;

sbx("prewalk SC-4 paired evaluation harness (fake providers)", () => {
  let dir: string;
  let store: WorkStore;
  let sessions: SessionStore;
  let manager: SessionManager;
  let ledgerDb: Database;
  let ledger: TokenLedger;
  let reporter: CostReporter;

  function git(cwd: string, ...args: string[]): string {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      env: { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  }

  function createSeedRepo(task: FixtureTask, profile: EvalProfile): string {
    const repoDir = join(dir, `source-${task.id}-${profile}`);
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, "init", "-q", "-b", "main");
    for (const [relPath, content] of Object.entries(task.seed)) {
      const fullPath = join(repoDir, relPath);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content);
    }
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-q", "-m", `seed ${task.id}`);
    return repoDir;
  }

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "work-prewalk-eval-")));
    store = WorkStore.open(":memory:", { rootBase: join(dir, "roots") });
    sessions = new SessionStore(join(dir, "sessions.db"));
    manager = new SessionManager({ store: sessions, maxTokens: 200_000 });
    ledgerDb = new Database(":memory:");
    ledger = new TokenLedger(ledgerDb);
    reporter = new CostReporter(ledgerDb, { loadPricing: () => EVAL_PRICING });
  });

  afterEach(() => {
    store.close();
    sessions.close();
    ledgerDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function runTaskProfile(task: FixtureTask, profile: EvalProfile): Promise<EvaluationRecord> {
    const sourceRepo = createSeedRepo(task, profile);
    const config = profile === "prewalk"
      ? loadWorkConfig({
          provider: "fake-exec",
          model: "exec-mini",
          walker: { provider: "fake-walk", model: "walk-strong" },
        })
      : loadWorkConfig({
          provider: "fake-exec",
          model: "exec-mini",
        });

    const issueNo = profile === "baseline" ? task.issue : task.issue + 1000;
    const work = store.createWork({
      repo: "rfcclub/anima",
      issue: issueNo,
      approvedDigest: issueNo.toString(16).padStart(12, "a"),
      config,
    }).work;

    const scripts = scriptsForTask(task.id, profile);
    const walkerLeaf = scriptedProvider("fake-walk", "walk-strong", scripts.walker);
    const execLeaf = scriptedProvider("fake-exec", "exec-mini", scripts.executor);
    const meteredWalk = meterProvider(walkerLeaf, { ledger });
    const meteredExec = meterProvider(execLeaf, { ledger });

    const createProvider: ExecutorDeps["createProvider"] = async (w) => {
      assertFakeProviderOnly(w.provider);
      if (w.provider === "fake-walk" && w.model === "walk-strong") return meteredWalk;
      if (w.provider === "fake-exec" && w.model === "exec-mini") return meteredExec;
      throw new Error(`Unexpected provider/model in evaluation harness: ${w.provider}/${w.model}`);
    };

    const executor = createSessionExecutor({
      store,
      sessionStore: sessions,
      sessionManager: manager,
      createProvider,
      loadIdentity: async () => ({ name: "finn", label: "Finn" }),
      issue: async () => ({ title: task.id, body: task.goal }),
      ...(task.feedback !== undefined ? { reviewFeedback: async () => task.feedback! } : {}),
      cloneSource: () => sourceRepo,
      publish: async (_w, args) => `ok ${String(args.action)}`,
      perToolCallMs: 10_000,
      parentEnv: { PATH: process.env.PATH },
      handoffTurns: 0,
    });

    const reserved = store.reserveSession(work.workId, { jobId: `job-${task.id}-${profile}`, claimId: `claim-${task.id}-${profile}` });
    if (!reserved.ok) throw new Error(`not reserved: ${reserved.reason}`);

    const startedAt = performance.now();
    const res = await executor.runSession({
      work: store.getWork(work.workId)!,
      session: reserved.session,
      maxIterations: task.limits.maxIterations,
      deadlineMs: task.limits.deadlineMs,
      signal: new AbortController().signal,
      claim: { id: `claim-${task.id}-${profile}`, jobId: `job-${task.id}-${profile}` },
      kind: task.kind,
    });
    const wallTimeMs = Math.max(0, performance.now() - startedAt);

    // Evaluate final tree files + profile event predicates.
    let filesMatch = true;
    for (const [relPath, expectedContent] of Object.entries(task.expected.files)) {
      const fullPath = join(work.root, "tree", relPath);
      if (!existsSync(fullPath) || readFileSync(fullPath, "utf-8") !== expectedContent) {
        filesMatch = false;
      }
    }

    const events = store.listEvents(work.workId);
    const spendEvent = events.find((e) => e.kind === "prewalk-spend")?.detail as
      | { walkerTurns: number; executorTurns: number }
      | undefined;

    let eventsMatch = true;
    if (profile === "prewalk") {
      for (const requiredEvent of task.expected.prewalkEvents) {
        if (!events.some((e) => e.kind === requiredEvent)) eventsMatch = false;
      }
      if (events.filter((e) => e.kind === "prewalk-swap").length !== task.expected.swapCount) {
        eventsMatch = false;
      }
    } else {
      if (events.some((e) => e.kind.startsWith("prewalk-"))) eventsMatch = false;
    }

    const receipt = reporter.workReceipt(work.workId);
    const walkerTurns = profile === "prewalk" ? (spendEvent?.walkerTurns ?? 0) : 0;
    const executorTurns = profile === "prewalk" ? (spendEvent?.executorTurns ?? 0) : execLeaf.requests.length;

    const allRequests = [...walkerLeaf.requests, ...execLeaf.requests];
    const sawFailedToolResult = allRequests.some((req) =>
      req.messages.some((m) => /Error: old_string not found/i.test(m.content)),
    );

    return {
      taskId: task.id,
      profile,
      kind: task.kind,
      passed: res.stopCause === "done" && filesMatch && eventsMatch,
      stopCause: res.stopCause,
      limits: { ...task.limits },
      wallTimeMs,
      turns: {
        walker: walkerTurns,
        executor: executorTurns,
        total: walkerTurns + executorTurns,
      },
      tokens: {
        input: receipt.totalInputTokens,
        output: receipt.totalOutputTokens,
        cacheRead: receipt.cacheReadTokens,
        cacheWrite: receipt.cacheWriteTokens,
        unknownCalls: receipt.unknownCalls,
        partialCalls: receipt.partialCalls,
        estimateComplete: receipt.estimateComplete,
      },
      estimatedCost: receipt.estimatedCost,
      sawFailedToolResult,
    };
  }

  test("runs fixed task set across baseline and prewalk under identical limits and emits paired report", async () => {
    const records: EvaluationRecord[] = [];
    const pairedDiffs: PairedTaskDiff[] = [];

    for (const task of FIXTURE.tasks) {
      const baseline = await runTaskProfile(task, "baseline");
      const prewalk = await runTaskProfile(task, "prewalk");
      records.push(baseline, prewalk);

      const baselineTokens = baseline.tokens.input + baseline.tokens.output + baseline.tokens.cacheRead + baseline.tokens.cacheWrite;
      const prewalkTokens = prewalk.tokens.input + prewalk.tokens.output + prewalk.tokens.cacheRead + prewalk.tokens.cacheWrite;

      pairedDiffs.push({
        taskId: task.id,
        limitsEqual:
          baseline.limits.maxIterations === prewalk.limits.maxIterations
          && baseline.limits.deadlineMs === prewalk.limits.deadlineMs,
        baselinePassed: baseline.passed,
        prewalkPassed: prewalk.passed,
        costDelta: Math.round((prewalk.estimatedCost - baseline.estimatedCost) * 10000) / 10000,
        tokenDelta: prewalkTokens - baselineTokens,
        wallTimeDeltaMs: prewalk.wallTimeMs - baseline.wallTimeMs,
      });
    }

    expect(records).toHaveLength(FIXTURE.tasks.length * 2);
    expect(pairedDiffs).toHaveLength(FIXTURE.tasks.length);

    const baselineRecords = records.filter((r) => r.profile === "baseline");
    const prewalkRecords = records.filter((r) => r.profile === "prewalk");
    const baselinePassRate = baselineRecords.filter((r) => r.passed).length / baselineRecords.length;
    const prewalkPassRate = prewalkRecords.filter((r) => r.passed).length / prewalkRecords.length;
    expect(baselinePassRate).toBe(1);
    expect(prewalkPassRate).toBe(1);

    for (const diff of pairedDiffs) {
      expect(diff.limitsEqual).toBe(true);
      expect(diff.baselinePassed).toBe(true);
      expect(diff.prewalkPassed).toBe(true);
      expect(Number.isFinite(diff.costDelta)).toBe(true);
      expect(Number.isFinite(diff.tokenDelta)).toBe(true);
      expect(Number.isFinite(diff.wallTimeDeltaMs)).toBe(true);
    }

    for (const rec of records) {
      expect(rec.passed).toBe(true);
      expect(rec.stopCause).toBe("done");
      expect(Number.isFinite(rec.wallTimeMs)).toBe(true);
      expect(rec.wallTimeMs).toBeGreaterThanOrEqual(0);
      expect(rec.tokens.unknownCalls).toBe(0);
      expect(rec.tokens.partialCalls).toBe(0);
      expect(rec.tokens.estimateComplete).toBe(true);
      expect(rec.tokens.input).toBeGreaterThan(0);
      expect(rec.tokens.output).toBeGreaterThan(0);
      expect(rec.estimatedCost).toBeGreaterThan(0);
    }

    // Verify exact phase-attributed pricing and cache-read accounting on explore-plan-write:
    // baseline (exec-mini): 4400*0.5 + 510*2.0 + 1000*0.05 = 3270 / 1e6 => 0.0033
    // prewalk (walk-strong 2800/380/300 + exec-mini+compactor 1300/210/500): (23650 + 1095) / 1e6 => 0.0247
    const epwBaseline = baselineRecords.find((r) => r.taskId === "explore-plan-write")!;
    const epwPrewalk = prewalkRecords.find((r) => r.taskId === "explore-plan-write")!;
    const epwDiff = pairedDiffs.find((d) => d.taskId === "explore-plan-write")!;
    expect(epwBaseline.tokens).toMatchObject({ input: 4400, output: 510, cacheRead: 1000, cacheWrite: 0 });
    expect(epwBaseline.estimatedCost).toBe(0.0033);
    expect(epwPrewalk.tokens).toMatchObject({ input: 4100, output: 590, cacheRead: 800, cacheWrite: 0 });
    expect(epwPrewalk.estimatedCost).toBe(0.0247);
    expect(epwDiff.costDelta).toBe(0.0214);

    // Verify failed-mutation-recovery actually observed a failed edit tool result before succeeding.
    const recoveryBaseline = baselineRecords.find((r) => r.taskId === "failed-mutation-recovery")!;
    const recoveryPrewalk = prewalkRecords.find((r) => r.taskId === "failed-mutation-recovery")!;
    expect(recoveryBaseline.sawFailedToolResult).toBe(true);
    expect(recoveryPrewalk.sawFailedToolResult).toBe(true);

    // Verify phase split invariants across prewalk tasks.
    const prewalkStartWork = prewalkRecords.filter((r) => r.kind === "start-work");
    for (const rec of prewalkStartWork) {
      expect(rec.turns.walker).toBeGreaterThan(0);
      expect(rec.turns.executor).toBeGreaterThan(0);
    }
    const prewalkRevise = prewalkRecords.find((r) => r.taskId === "revise-on-executor")!;
    expect(prewalkRevise.turns.walker).toBe(0);
    expect(prewalkRevise.turns.executor).toBeGreaterThan(0);

    // Verify provider_calls captured prewalk_role splits in SQLite ledger.
    const roles = ledgerDb
      .query("SELECT DISTINCT prewalk_role FROM provider_calls WHERE prewalk_role IS NOT NULL")
      .all() as Array<{ prewalk_role: string }>;
    expect(roles.map((r) => r.prewalk_role).sort()).toEqual(["executor", "walker"]);
  });
});
