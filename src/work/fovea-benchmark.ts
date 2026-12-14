/**
 * Offline paired benchmark harness for `code_map` / `fovea` (rfcclub/anima#278, Slice 2A).
 *
 * Runs a fixed task set under identical iteration and wall-time limits both without `code_map`
 * and with `code_map` using fake providers and fake `fovea` binaries/configs only.
 * Zero live model calls, zero network hosts, zero third-party package downloads.
 */

import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { TokenLedger } from "../cost/ledger";
import { meterProvider } from "../cost/meter";
import { CostReporter } from "../cost/reporter";
import { SessionStore } from "../memory/session-store";
import type {
  Provider,
  ProviderMessage,
  ProviderRequest,
  ProviderResponse,
  ProviderToolCall,
  ProviderUsage,
} from "../providers/interface";
import { SessionManager } from "../session/manager";
import { issueDigest12 } from "./approval";
import { loadWorkConfig } from "./config";
import { createSessionExecutor } from "./executor";
import type { FoveaConfig } from "./fovea";
import { WorkStore } from "./store";

export type FoveaBenchmarkProfile = "withoutCodeMap" | "withCodeMap";

export interface FoveaBenchmarkToolCallSpec {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface FoveaBenchmarkStep {
  text: string;
  tools?: FoveaBenchmarkToolCallSpec[];
  usage: ProviderUsage;
}

export interface FoveaBenchmarkTask {
  id: string;
  kind?: "start-work" | "revise";
  issue: number;
  goal: string;
  feedback?: string;
  seed: Record<string, string>;
  limits: {
    maxIterations: number;
    deadlineMs: number;
  };
  codeMapConfig: {
    tokens?: number;
    timeoutMs?: number;
    maxOutputChars?: number;
    useDefaultIgnoreProfile?: boolean;
    ignorePaths?: string[];
  };
  profiles: Record<FoveaBenchmarkProfile, FoveaBenchmarkStep[]>;
  expected: {
    files: Record<string, string>;
    expectCodeMapUsed?: boolean;
  };
}

export interface FoveaBenchmarkSuite {
  version: number;
  description: string;
  tasks: FoveaBenchmarkTask[];
}

export interface FoveaBenchmarkRunRecord {
  taskId: string;
  profile: FoveaBenchmarkProfile;
  passed: boolean;
  stopCause: string;
  limits: {
    maxIterations: number;
    deadlineMs: number;
  };
  iterations: number;
  wallTimeMs: number;
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
    codeMapBudgetedTokens: number;
    codeMapOutputChars: number;
    unknownCalls: number;
    partialCalls: number;
    estimateComplete: boolean;
  };
  codeMapCalls: number;
  codeMapSucceededCalls: number;
  codeMapTimeoutCount: number;
  sawCodeMapError: boolean;
  filesMatch: boolean;
}

export interface FoveaBenchmarkPairDelta {
  taskId: string;
  limitsEqual: boolean;
  withoutPassed: boolean;
  withPassed: boolean;
  iterationDelta: number;
  tokenDelta: number;
  codeMapBudgetedTokens: number;
  codeMapOutputChars: number;
  wallTimeDeltaMs: number;
}

export interface FoveaBenchmarkReport {
  version: number;
  suiteDescription: string;
  provider: {
    name: string;
    model: string;
  };
  summary: {
    taskCount: number;
    withoutPassCount: number;
    withPassCount: number;
    totalIterationDelta: number;
    totalTokenDelta: number;
    totalCodeMapBudgetedTokens: number;
    totalCodeMapOutputChars: number;
    totalWallTimeDeltaMs: number;
  };
  runs: FoveaBenchmarkRunRecord[];
  deltas: FoveaBenchmarkPairDelta[];
}

export interface RunFoveaBenchmarkOptions {
  suite: FoveaBenchmarkSuite;
  /** Optional explicit path to a fake `fovea` executable. */
  foveaBinary?: string;
  /** Optional shell script body used to create a disposable fake `fovea` executable. */
  foveaScript?: string;
  /** Optional hook to adjust or stub `FoveaConfig` per task. */
  buildCodeMapConfig?: (task: FoveaBenchmarkTask, defaultConfig: FoveaConfig) => FoveaConfig;
  /** Optional observer invoked with each task run's `work.root` before execution. */
  onWorkDir?: (workRoot: string, task: FoveaBenchmarkTask, profile: FoveaBenchmarkProfile) => void;
  /** Optional observer invoked with each `code_map` tool output captured during the run. */
  onCodeMapOutput?: (output: string, workRoot: string, task: FoveaBenchmarkTask) => void;
  /** Optional clock override for deterministic wall-time testing (defaults to `() => performance.now()`). */
  now?: () => number;
  providerName?: string;
  model?: string;
  perToolCallMs?: number;
  parentEnv?: Record<string, string | undefined>;
}

const LIVE_PROVIDER_NAMES = new Set([
  "claude",
  "gemini",
  "minimax",
  "deepseek",
  "qwen",
  "xiaomi",
  "openai",
  "codex",
  "exampleprov",
  "openrouter",
  "neuralwatt",
  "supergrok",
  "opencode_go",
]);

const DEFAULT_FAKE_PROVIDER = "fake-bench";
const DEFAULT_FAKE_MODEL = "fake-bench-1";
const DEFAULT_CODE_MAP_TOKENS = 900;
const MIN_CODE_MAP_TOKENS = 256;
const MAX_CODE_MAP_TOKENS = 4_000;

const DEFAULT_FAKE_FOVEA_SCRIPT = [
  "#!/bin/sh",
  "action=\"$1\"",
  "target=\"$2\"",
  "case \"$action\" in",
  "  sketch)",
  "    find -L \"$target\" -maxdepth 4 -type f 2>/dev/null | sed \"s|^$target||; s|^/||\" | sort",
  "    ;;",
  "  focus)",
  "    query=\"$3\"",
  "    grep -rnR \"$query\" \"$target\" 2>/dev/null | head -n 20 || true",
  "    ;;",
  "  impact)",
  "    git -C \"$target\" status --short 2>/dev/null || true",
  "    ;;",
  "  *)",
  "    echo \"unknown action: $action\" >&2",
  "    exit 2",
  "    ;;",
  "esac",
].join("\n");

/** Reject any live/non-fake provider name before running benchmark sessions. */
export function assertFakeBenchmarkProvider(providerName: string): void {
  const normalized = providerName.trim().toLowerCase();
  if (!normalized.startsWith("fake-") || LIVE_PROVIDER_NAMES.has(normalized)) {
    throw new Error(`Live provider "${providerName}" is forbidden in fake-provider fovea benchmarks`);
  }
}

function runGit(cwd: string, envHome: string, ...args: string[]): string {
  const res = Bun.spawnSync(
    ["git", "-c", "user.name=bench", "-c", "user.email=bench@example.invalid", ...args],
    {
      cwd,
      env: { PATH: process.env.PATH ?? "", HOME: envHome, GIT_CONFIG_GLOBAL: "/dev/null" },
    },
  );
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
  }
  return res.stdout.toString().trim();
}

function createScriptedProvider(
  name: string,
  model: string,
  steps: FoveaBenchmarkStep[],
): Provider & { requests: ProviderRequest[] } {
  assertFakeBenchmarkProvider(name);
  const requests: ProviderRequest[] = [];
  let idx = 0;

  return {
    name,
    requests,
    async query(req: ProviderRequest): Promise<ProviderResponse> {
      requests.push(req);
      const step = steps[idx++] ?? {
        text: '<DONE reason="script exhausted" />',
        usage: {
          model,
          input_tokens: 100,
          output_tokens: 10,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
        },
      };
      const toolCalls: ProviderToolCall[] | undefined = step.tools?.map((t) => ({
        id: t.id,
        name: t.name,
        arguments: JSON.stringify(t.arguments),
      }));
      return {
        message: { role: "assistant", content: step.text },
        ...(toolCalls && toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        usage: { ...step.usage, model },
      };
    },
  };
}

function messageText(msg: ProviderMessage): string {
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  return msg.content
    .filter((b): b is { type: string; text?: string } => typeof b === "object" && b !== null)
    .map((b) => (typeof b.text === "string" ? b.text : ""))
    .join("");
}

function collectCodeMapMetrics(
  steps: FoveaBenchmarkStep[],
  requests: ProviderRequest[],
  defaultTokens: number | undefined,
): {
  codeMapCalls: number;
  codeMapSucceededCalls: number;
  codeMapTimeoutCount: number;
  sawCodeMapError: boolean;
  codeMapBudgetedTokens: number;
  codeMapOutputChars: number;
  codeMapOutputs: string[];
} {
  const callBudgets = new Map<string, number>();
  const knownHeaders: string[] = [];
  const fallbackBudget =
    typeof defaultTokens === "number" && Number.isInteger(defaultTokens) && defaultTokens >= MIN_CODE_MAP_TOKENS && defaultTokens <= MAX_CODE_MAP_TOKENS
      ? defaultTokens
      : DEFAULT_CODE_MAP_TOKENS;

  for (const step of steps) {
    for (const tc of step.tools ?? []) {
      knownHeaders.push(`\n\n#${tc.id} ${tc.name} `);
      if (tc.name !== "code_map" || callBudgets.has(tc.id)) continue;
      const rawTokens = tc.arguments.tokens;
      const tokens =
        typeof rawTokens === "number" && Number.isInteger(rawTokens)
          ? rawTokens
          : fallbackBudget;
      callBudgets.set(tc.id, tokens);
    }
  }

  const seenReplyIds = new Set<string>();
  let codeMapSucceededCalls = 0;
  let codeMapTimeoutCount = 0;
  let sawCodeMapError = false;
  let codeMapBudgetedTokens = 0;
  let codeMapOutputChars = 0;
  const codeMapOutputs: string[] = [];

  for (const req of requests) {
    for (const msg of req.messages) {
      if (msg.role !== "user") continue;
      const text = messageText(msg);
      const markerIdx = text.indexOf("Tool results:\n");
      if (markerIdx === -1) continue;
      const tail = text.slice(markerIdx + "Tool results:\n".length);
      const endMarker = tail.indexOf("\n\nContinue. Previous step:");
      const resultsBlock = endMarker === -1 ? tail : tail.slice(0, endMarker);

      for (const [callId, budget] of callBudgets) {
        if (seenReplyIds.has(callId)) continue;
        const headerPrefix = `#${callId} code_map `;
        const startIdx = resultsBlock.startsWith(headerPrefix)
          ? 0
          : resultsBlock.indexOf(`\n\n${headerPrefix}`) !== -1
            ? resultsBlock.indexOf(`\n\n${headerPrefix}`) + 2
            : -1;
        if (startIdx === -1) continue;
        const afterHeader = resultsBlock.indexOf("\n", startIdx);
        if (afterHeader === -1) continue;
        const rest = resultsBlock.slice(afterHeader + 1);
        let nextBoundary = -1;
        for (const marker of knownHeaders) {
          if (marker === `\n\n${headerPrefix}`) continue;
          const idx = rest.indexOf(marker);
          if (idx !== -1 && (nextBoundary === -1 || idx < nextBoundary)) {
            nextBoundary = idx;
          }
        }
        const reply = (nextBoundary === -1 ? rest : rest.slice(0, nextBoundary)).trim();

        seenReplyIds.add(callId);
        codeMapOutputs.push(reply);
        if (/^Error:/i.test(reply)) {
          sawCodeMapError = true;
          if (/code_map timed out/i.test(reply)) codeMapTimeoutCount += 1;
        } else {
          codeMapSucceededCalls += 1;
          codeMapBudgetedTokens += budget;
          codeMapOutputChars += reply.length;
        }
      }
    }
  }

  return {
    codeMapCalls: callBudgets.size,
    codeMapSucceededCalls,
    codeMapTimeoutCount,
    sawCodeMapError,
    codeMapBudgetedTokens,
    codeMapOutputChars,
    codeMapOutputs,
  };
}

async function runSingleProfile(
  task: FoveaBenchmarkTask,
  profile: FoveaBenchmarkProfile,
  opts: {
    foveaBinary: string;
    providerName: string;
    model: string;
    perToolCallMs: number;
    parentEnv: Record<string, string | undefined>;
    buildCodeMapConfig?: RunFoveaBenchmarkOptions["buildCodeMapConfig"];
    onWorkDir?: RunFoveaBenchmarkOptions["onWorkDir"];
    onCodeMapOutput?: RunFoveaBenchmarkOptions["onCodeMapOutput"];
    now: () => number;
  },
): Promise<FoveaBenchmarkRunRecord> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `fovea-bm-${task.id}-${profile}-`)));
  const sourceRepo = join(dir, "source");
  const ledgerDb = new Database(join(dir, "ledger.db"));
  const store = WorkStore.open(":memory:", { rootBase: join(dir, "roots") });
  const sessions = new SessionStore(join(dir, "sessions.db"));

  try {
    mkdirSync(sourceRepo, { recursive: true });
    for (const [relPath, content] of Object.entries(task.seed)) {
      const fullPath = join(sourceRepo, relPath);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content, "utf-8");
    }
    runGit(sourceRepo, dir, "init", "-q", "-b", "main");
    runGit(sourceRepo, dir, "add", ".");
    runGit(sourceRepo, dir, "commit", "-q", "-m", "seed");

    const ledger = new TokenLedger(ledgerDb);
    const reporter = new CostReporter(ledgerDb, {
      [opts.providerName]: {
        [opts.model]: { input: 1.0, output: 2.0, cacheRead: 0.1, cacheWrite: 0.5 },
      },
    });
    const manager = new SessionManager({ store: sessions, maxTokens: 200_000 });

    const leafProvider = createScriptedProvider(opts.providerName, opts.model, task.profiles[profile]);
    const meteredProvider = meterProvider(leafProvider, { ledger });

    const defaultCodeMap: FoveaConfig = {
      enabled: true,
      binary: opts.foveaBinary,
      ...(task.codeMapConfig.timeoutMs !== undefined ? { timeoutMs: task.codeMapConfig.timeoutMs } : {}),
      ...(task.codeMapConfig.maxOutputChars !== undefined ? { maxOutputChars: task.codeMapConfig.maxOutputChars } : {}),
      ...(task.codeMapConfig.useDefaultIgnoreProfile !== undefined
        ? { useDefaultIgnoreProfile: task.codeMapConfig.useDefaultIgnoreProfile }
        : {}),
      ...(task.codeMapConfig.ignorePaths !== undefined ? { ignorePaths: task.codeMapConfig.ignorePaths } : {}),
    };
    const codeMapConfig =
      profile === "withCodeMap"
        ? (opts.buildCodeMapConfig ? opts.buildCodeMapConfig(task, defaultCodeMap) : defaultCodeMap)
        : undefined;

    const config = loadWorkConfig({
      author: "bench-agent",
      provider: opts.providerName,
      model: opts.model,
      caps: {
        maxIterationsPerSession: task.limits.maxIterations,
        sessionWallMs: task.limits.deadlineMs,
      },
    });

    const { work } = store.createWork({
      repo: "rfcclub/anima",
      issue: task.issue,
      approvedDigest: issueDigest12(task.goal),
      config,
    });
    opts.onWorkDir?.(work.root, task, profile);

    const executor = createSessionExecutor({
      store,
      sessionStore: sessions,
      sessionManager: manager,
      createProvider: async (w) => {
        assertFakeBenchmarkProvider(w.provider);
        return meteredProvider;
      },
      loadIdentity: async () => ({ name: "bench-agent", label: "Bench Agent" }),
      issue: async () => ({ title: task.id, body: task.goal }),
      ...(task.feedback !== undefined ? { reviewFeedback: async () => task.feedback! } : {}),
      cloneSource: () => sourceRepo,
      publish: async (_w, args) => `ok ${String(args.action)}`,
      perToolCallMs: opts.perToolCallMs,
      parentEnv: opts.parentEnv,
      handoffTurns: 0,
      ...(codeMapConfig ? { codeMap: codeMapConfig } : {}),
    });

    const reserved = store.reserveSession(work.workId, {
      jobId: `job-${task.id}-${profile}`,
      claimId: `claim-${task.id}-${profile}`,
    });
    if (!reserved.ok) throw new Error(`Could not reserve benchmark session: ${reserved.reason}`);

    const startedAt = opts.now();
    const res = await executor.runSession({
      work: store.getWork(work.workId)!,
      session: reserved.session,
      maxIterations: task.limits.maxIterations,
      deadlineMs: task.limits.deadlineMs,
      signal: new AbortController().signal,
      claim: { id: `claim-${task.id}-${profile}`, jobId: `job-${task.id}-${profile}` },
      kind: task.kind ?? "start-work",
    });
    const wallTimeMs = Math.max(0, Math.round((opts.now() - startedAt) * 100) / 100);

    let filesMatch = true;
    for (const [relPath, expectedContent] of Object.entries(task.expected.files)) {
      const fullPath = join(work.root, "tree", relPath);
      if (!existsSync(fullPath) || readFileSync(fullPath, "utf-8") !== expectedContent) {
        filesMatch = false;
      }
    }

    const receipt = reporter.workReceipt(work.workId);
    const totalTokens =
      receipt.totalInputTokens +
      receipt.totalOutputTokens +
      receipt.cacheReadTokens +
      receipt.cacheWriteTokens;
    const cm = collectCodeMapMetrics(task.profiles[profile], leafProvider.requests, task.codeMapConfig.tokens);
    if (profile === "withCodeMap" && opts.onCodeMapOutput) {
      for (const out of cm.codeMapOutputs) opts.onCodeMapOutput(out, work.root, task);
    }
    const codeMapUsedOk =
      !task.expected.expectCodeMapUsed ||
      profile === "withoutCodeMap" ||
      cm.codeMapSucceededCalls > 0;

    return {
      taskId: task.id,
      profile,
      passed: res.stopCause === "done" && filesMatch && codeMapUsedOk,
      stopCause: res.stopCause,
      limits: { ...task.limits },
      iterations: res.iterations,
      wallTimeMs,
      tokens: {
        input: receipt.totalInputTokens,
        output: receipt.totalOutputTokens,
        cacheRead: receipt.cacheReadTokens,
        cacheWrite: receipt.cacheWriteTokens,
        total: totalTokens,
        codeMapBudgetedTokens: cm.codeMapBudgetedTokens,
        codeMapOutputChars: cm.codeMapOutputChars,
        unknownCalls: receipt.unknownCalls,
        partialCalls: receipt.partialCalls,
        estimateComplete: receipt.estimateComplete,
      },
      codeMapCalls: cm.codeMapCalls,
      codeMapSucceededCalls: cm.codeMapSucceededCalls,
      codeMapTimeoutCount: cm.codeMapTimeoutCount,
      sawCodeMapError: cm.sawCodeMapError,
      filesMatch,
    };
  } finally {
    store.close();
    sessions.close();
    ledgerDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Run a fixed task set across `withoutCodeMap` and `withCodeMap` using fake providers only,
 * returning per-run measurements and paired `withCodeMap - withoutCodeMap` deltas.
 */
export async function runFoveaBenchmark(options: RunFoveaBenchmarkOptions): Promise<FoveaBenchmarkReport> {
  const providerName = options.providerName ?? DEFAULT_FAKE_PROVIDER;
  const model = options.model ?? DEFAULT_FAKE_MODEL;
  assertFakeBenchmarkProvider(providerName);

  const perToolCallMs = options.perToolCallMs ?? 10_000;
  const parentEnv = options.parentEnv ?? { PATH: process.env.PATH };
  const now = options.now ?? (() => performance.now());

  let tempBinDir: string | null = null;
  let foveaBinary = options.foveaBinary;
  if (!foveaBinary) {
    tempBinDir = realpathSync(mkdtempSync(join(tmpdir(), "fovea-bm-bin-")));
    foveaBinary = join(tempBinDir, "fake-fovea.sh");
    writeFileSync(foveaBinary, options.foveaScript ?? DEFAULT_FAKE_FOVEA_SCRIPT, "utf-8");
    chmodSync(foveaBinary, 0o755);
  }

  const runs: FoveaBenchmarkRunRecord[] = [];
  const deltas: FoveaBenchmarkPairDelta[] = [];

  try {
    for (const task of options.suite.tasks) {
      const withoutRun = await runSingleProfile(task, "withoutCodeMap", {
        foveaBinary,
        providerName,
        model,
        perToolCallMs,
        parentEnv,
        buildCodeMapConfig: options.buildCodeMapConfig,
        onWorkDir: options.onWorkDir,
        onCodeMapOutput: options.onCodeMapOutput,
        now,
      });
      const withRun = await runSingleProfile(task, "withCodeMap", {
        foveaBinary,
        providerName,
        model,
        perToolCallMs,
        parentEnv,
        buildCodeMapConfig: options.buildCodeMapConfig,
        onWorkDir: options.onWorkDir,
        onCodeMapOutput: options.onCodeMapOutput,
        now,
      });

      runs.push(withoutRun, withRun);
      deltas.push({
        taskId: task.id,
        limitsEqual:
          withoutRun.limits.maxIterations === withRun.limits.maxIterations &&
          withoutRun.limits.deadlineMs === withRun.limits.deadlineMs,
        withoutPassed: withoutRun.passed,
        withPassed: withRun.passed,
        iterationDelta: withRun.iterations - withoutRun.iterations,
        tokenDelta: withRun.tokens.total - withoutRun.tokens.total,
        codeMapBudgetedTokens: withRun.tokens.codeMapBudgetedTokens,
        codeMapOutputChars: withRun.tokens.codeMapOutputChars,
        wallTimeDeltaMs: Math.round((withRun.wallTimeMs - withoutRun.wallTimeMs) * 100) / 100,
      });
    }
  } finally {
    if (tempBinDir) rmSync(tempBinDir, { recursive: true, force: true });
  }

  return {
    version: options.suite.version,
    suiteDescription: options.suite.description,
    provider: { name: providerName, model },
    summary: {
      taskCount: options.suite.tasks.length,
      withoutPassCount: runs.filter((r) => r.profile === "withoutCodeMap" && r.passed).length,
      withPassCount: runs.filter((r) => r.profile === "withCodeMap" && r.passed).length,
      totalIterationDelta: deltas.reduce((sum, d) => sum + d.iterationDelta, 0),
      totalTokenDelta: deltas.reduce((sum, d) => sum + d.tokenDelta, 0),
      totalCodeMapBudgetedTokens: deltas.reduce((sum, d) => sum + d.codeMapBudgetedTokens, 0),
      totalCodeMapOutputChars: deltas.reduce((sum, d) => sum + d.codeMapOutputChars, 0),
      totalWallTimeDeltaMs: Math.round(deltas.reduce((sum, d) => sum + d.wallTimeDeltaMs, 0) * 100) / 100,
    },
    runs,
    deltas,
  };
}

export interface FormatFoveaBenchmarkReportOptions {
  /** Include live `wallTimeMs` / `wallTimeDeltaMs` measurements (default `true`; set `false` for deterministic golden JSON). */
  includeWallTime?: boolean;
}

/**
 * Serialize a benchmark report as structured JSON.
 * Wall-time fields reflect `performance.now()` (or `options.now`) unless `includeWallTime: false` is set,
 * which normalizes wall-time fields to `0` so two runs of the same suite produce byte-identical JSON.
 */
export function formatFoveaBenchmarkReport(
  report: FoveaBenchmarkReport,
  options: FormatFoveaBenchmarkReportOptions = {},
): string {
  if (options.includeWallTime === false) {
    const normalized: FoveaBenchmarkReport = {
      ...report,
      summary: {
        ...report.summary,
        totalWallTimeDeltaMs: 0,
      },
      runs: report.runs.map((r) => ({ ...r, wallTimeMs: 0 })),
      deltas: report.deltas.map((d) => ({ ...d, wallTimeDeltaMs: 0 })),
    };
    return `${JSON.stringify(normalized, null, 2)}\n`;
  }
  return `${JSON.stringify(report, null, 2)}\n`;
}
