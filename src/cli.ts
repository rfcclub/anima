#!/usr/bin/env bun
import { animaPaths } from "./core/paths";
import { existsSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { AgentLoader, SubstrateNotMountedError } from "./agents/loader";
import { headlessAgent } from "./agents/headless";
import { AutoModeNotEnabledError } from "./agents/session";
import { createAutoGuard } from "./agents/auto-guard";
import { buildSystemPrompt } from "./agents/prompter";
import { sharedKnowledgeCatalogText } from "./shared-knowledge/composition";
import { buildSessionMessages, buildSessionMessagesFromTurns } from "./agents/messages";
import { runLoopMode } from "./agents/loop";
import { createTalkProvider, runTalkToolLoop, type TalkProviderDeps } from "./agents/talk-runtime";
import { buildToolDefinitions } from "./tools/definitions";
import type { ExecuteToolOptions } from "./tools/executor";

export { buildSessionMessages } from "./agents/messages";
import { resolveTalkMessage } from "./utils/talk-message";
import type { ModeMap, PermissionMode, ProviderDef, ProviderType, TaskMode } from "./config/types";
import type { Store } from "./memory/jsonl-store";
import { SqliteStore } from "./memory/sqlite-store";
import { SessionStore } from "./memory/session-store";
import { AnthropicProvider } from "./providers/anthropic";
import { OpenAIv1ChatProvider } from "./providers/openai-v1-chat";
import { OpenAIv1ResponseProvider } from "./providers/openai-v1-response";
import { isAsyncGenerator } from "./utils/async-generator";
import { retryTransientProviderQuery } from "./providers/transient-retry";
import { ProviderError, type Provider, type ProviderMessage, type ProviderResponse } from "./providers/interface";
import { ProviderRegistry } from "./providers/registry";
import { compactOverThreshold, compactSession, providerSummarizer } from "./session/castle-compaction";
import type { CompactionResult } from "./session/castle-compaction";
import { SessionManager } from "./session/manager";
import { buildSessionEndHandler } from "./session/cross-session-memory";
import { rotateTalkSession } from "./session/rotate-talk-session";
import type { SessionContext } from "./session/types";
import type { TurnRecord } from "./memory/session-store";
import { MeetingRoom } from "./meeting/room";
import type { MeetingOptions } from "./meeting/types";
import { MailChecker } from "./meeting/daemon";
import { CartridgeRegistry } from "./cartridge/registry";
import { buildHeadlessPromptParts, headlessCacheKey } from "./cartridge/headless-profile";
import { readReviewTree, reviewTurnPolicy } from "./mesh-jobs/review-policy";
import { applyGithubProfileEnv, GITHUB_PROFILE_ENV } from "./tools/github-actions";
import { reviewRound, reviewThread, type ReviewRound } from "./mesh-jobs/review-thread";
import { runCartridgeCli } from "./cartridge/cli";
import { runSkillsCli } from "./skills/cli";
import { runMeshTool } from "./mesh-a2a/agent-tools";
import { rotateBearerToken, BEARER_TOKEN_ENV } from "./services/memory-token";
import { appendBeamEntries, type BeamEntry } from "./dream/light-nap";
import { meterProvider } from "./cost/meter";
import { createReviewSessionCloser } from "./session/review-session-close";

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

export interface ProcessRunner {
  run(cmd: string, args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

const defaultRunner: ProcessRunner = {
  async run(cmd, args) {
    const proc = Bun.spawn([cmd, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdoutBuffer, stderrBuffer] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;
    return { exitCode, stdout: stdoutBuffer, stderr: stderrBuffer };
  },
};

const TASK_MODES: TaskMode[] = ["chatting", "programming", "image", "private", "philosophy", "creative"];
const DEFAULT_TASK_MODE: TaskMode = "chatting";
const DEFAULT_GEMINI_ROUTER_MODEL = "gemini-3.1-flash-lite-preview";

export async function main(argv: string[] = process.argv.slice(2), runner: ProcessRunner = defaultRunner): Promise<void> {
  const [command, ...rest] = argv;

  switch (command) {
    case "talk":
      await talk(parseArgs(rest));
      return;
    case "meet":
      await meetCommand(parseArgs(rest));
      return;
    case "beam":
      await beamCommand(parseArgs(rest));
      return;
    case "mode":
      await modeCommand(parseArgs(rest));
      return;
    case "rotate-memory-token":
      await rotateMemoryTokenCommand();
      return;
    case "send-mail":
      await sendMailCommand(parseArgs(rest));
      return;
    case "check-mail":
      await checkMailCommand(parseArgs(rest));
      return;
    case "status":
      await status();
      return;
    case "budget":
      await budgetCommand(rest);
      return;
    case "work": {
      if (rest[0] === "orders") {
        const { parseWorkOrdersArgs, runWorkOrdersCommand, runWorkOrdersMigrateCommand } = await import("./work/order-cli");
        const { WorkOrderQueue } = await import("./work/order-queue");
        const cmd = parseWorkOrdersArgs(rest);
        const queue = WorkOrderQueue.open();
        try {
          if (cmd.sub === "migrate") {
            const { WorkStore } = await import("./work/store");
            const { spawnGh } = await import("./mesh-jobs/github");
            const { ghOrderScannerGitHub } = await import("./work/gh-adapter");
            const store = WorkStore.open();
            try {
              process.stdout.write(await runWorkOrdersMigrateCommand({
                store,
                queue,
                github: ghOrderScannerGitHub(spawnGh()),
              }, cmd));
            } finally {
              store.close();
            }
          } else {
            process.stdout.write(runWorkOrdersCommand(queue, cmd));
          }
        } finally {
          queue.close();
        }
        return;
      }
      const { WorkStore } = await import("./work/store");
      const { gitInRecoveryTree } = await import("./work/production");
      if (rest[0] === "telemetry") {
        // The lane report (rfcclub/anima#715): per adapter, per author and per model over a window.
        const { readLaneReport, formatLaneReport } = await import("./work/telemetry");
        const { resolveWorkDbPath } = await import("./work/store");
        const flags = parseArgs(rest.slice(1));
        const range = {
          ...(typeof flags.flags.since === "string" ? { since: flags.flags.since } : {}),
          ...(typeof flags.flags.until === "string" ? { until: flags.flags.until } : {}),
        };
        const report = readLaneReport(resolveWorkDbPath(), range);
        process.stdout.write(flags.flags.json === true ? `${JSON.stringify(report, null, 2)}\n` : formatLaneReport(report));
        return;
      }
      if (rest[0] === "retry-revise") {
        const { parseRetryRevisionArgs, runRetryRevisionCommand } = await import("./work/retry-revise");
        // Parse before opening the store or spawning `gh`: a malformed invocation must not touch either.
        parseRetryRevisionArgs(rest);
        const { defaultMeshJobsConfigPath, loadMeshJobsConfig } = await import("./mesh-jobs/config");
        const config = loadMeshJobsConfig(defaultMeshJobsConfigPath())?.work ?? null;
        const { ghReader, spawnGh } = await import("./mesh-jobs/github");
        const { ghWorkGitHub } = await import("./work/gh-adapter");
        if (!config) throw new Error("retry refused: the work loop is not configured");
        const gh = spawnGh();
        const store = WorkStore.open();
        try {
          await runRetryRevisionCommand({
            store, read: gitInRecoveryTree, github: ghWorkGitHub(gh), issue: ghReader(gh).issue, config,
            write: (text) => process.stdout.write(text),
          }, rest);
        } finally {
          store.close();
        }
        return;
      }
      if (rest[0] === "budget") {
        const { parseBudgetArgs, readBudgetReport } = await import("./work/budget-cli");
        const input = parseBudgetArgs(rest);
        const store = WorkStore.open();
        try {
          const report = readBudgetReport(store, input.agent);
          for (const budget of report.budgets) {
            process.stdout.write(`budget ${budget.agent}: ${Math.round(budget.remainingMs / 60_000)}m left of ${Math.round(budget.grantedMs / 60_000)}m (${Math.round(budget.spentMs / 60_000)}m spent, ${Math.round(budget.heldMs / 60_000)}m held)\n`);
          }
          for (const request of report.openRequests) {
            process.stdout.write(`request ${request.requestId} on ${request.workId} by ${request.agent}: ${Math.round(request.requestedMs / 60_000)}m${request.needsPerson ? " (needs a person)" : ""}; done ${request.evidence.done ?? "unstated"}; left ${request.evidence.left ?? "unstated"}; head ${request.evidence.head ?? "unstated"}\n`);
          }
          for (const waiting of report.waitingWorks) {
            process.stdout.write(`waiting ${waiting.workId} (${waiting.agent}): ${waiting.reason}\n`);
          }
        } finally {
          store.close();
        }
        return;
      }
      if (rest[0] === "status") {
        // One read for the orchestrator (rfcclub/anima#801): the slots, every blocked work with its raise status and
        // the candidates the owner can approve from. It never starts or approves anything.
        const { defaultPipelineConfigPath, loadPipelineConfig } = await import("./mesh-jobs/pipeline");
        const { defaultMeshJobsConfigPath, loadMeshJobsConfig } = await import("./mesh-jobs/config");
        const { spawnGh } = await import("./mesh-jobs/github");
        const { formatLaneStatus, laneStatus } = await import("./mesh-jobs/lane-status");
        const { gitInTree } = await import("./work/production");
        const pipeline = loadPipelineConfig(defaultPipelineConfigPath());
        const work = loadMeshJobsConfig(defaultMeshJobsConfigPath())?.work;
        if (!pipeline || !work) throw new Error("work status refused: the pipeline and work loop must be configured");
        const store = WorkStore.open();
        try {
          // The author pool and the tree reader are the same ones the dispatcher uses, so a candidate marked `lane` is
          // one the dispatcher takes on its own, never a retry it would refuse (rfcclub/anima#801 review).
          const status = await laneStatus({
            store, work, readTree: gitInTree, maxStartRedispatch: pipeline.maxStartRedispatch,
            repos: pipeline.repos, gh: spawnGh(),
            issueLabel: pipeline.issueLabel, intentLabel: pipeline.intentLabel, parkedLabel: pipeline.parkedLabel,
            // The dispatcher's own bounds, so this one caller does not read against the defaults (rfcclub/anima#801
            // review): the same stall window it counts slots with, and the same start gates it applies.
            ...(pipeline.laneLabel === undefined ? {} : { laneLabel: pipeline.laneLabel }),
            reviseStallMs: work.reviseStallMs, notBefore: pipeline.notBefore,
            ...(pipeline.dispatchMode === undefined ? {} : { dispatchMode: pipeline.dispatchMode }),
          });
          process.stdout.write(`${formatLaneStatus(status)}\n`);
        } finally {
          store.close();
        }
        return;
      }
      const { parseRecoveryArgs, recoverWork } = await import("./work/recover");
      const input = parseRecoveryArgs(rest);
      const store = WorkStore.open();
      try {
        const work = await recoverWork({ store, read: gitInRecoveryTree }, input);
        process.stdout.write(`Work ${work.workId} recovered to ${work.state}; dispatch is a separate action.\n`);
      } finally {
        store.close();
      }
      return;
    }
    case "session":
      await sessionCommand(parseArgs(rest));
      return;
    case "/cartridge":
      await cartridgeCommand(parseArgs(rest));
      return;
    case "cartridge":
      process.exitCode = await runCartridgeCli(rest);
      break;
    case "skills":
      process.exitCode = await runSkillsCli(rest);
      break;
    case "seed":
      await seed(rest);
      return;
    case "restart":
      {
        const code = await restartCommand(parseArgs(rest), runner);
        if (code !== 0) process.exit(code);
      }
      return;
    default:
      if (isRotateTokenCommand(command)) {
        await rotateMemoryTokenCommand();
        return;
      }
      usage();
  }
}

/** Legacy `rotate-<label>-token` spellings dispatch to memory token rotation. */
export function isRotateTokenCommand(command: string | undefined): boolean {
  return typeof command === "string" && /^rotate-[a-z0-9-]+-token$/.test(command);
}

/** The note a retried talk query leaves on stderr, so a job log shows the outage it recovered from (#1324). */
function talkProviderRetryNote(attempt: number, error: unknown): void {
  const status = error instanceof ProviderError && error.status !== undefined ? ` (HTTP ${error.status})` : "";
  process.stderr.write(`[talk] provider query failed${status}; retry ${attempt + 1}\n`);
}

async function talk(args: ParsedArgs): Promise<void> {
  const agentName = String(args.flags.agent ?? args.flags.a ?? args.positional[0] ?? "");
  const message = await resolveTalkMessage(String(args.flags.message ?? args.flags.m ?? args.positional[1] ?? ""));
  if (!agentName || !message) {
    usage();
  }

  const loopMode = !!args.flags.loop;
  // rfcclub/anima#71: opt-in checkpoint on a non-done exit; --resume implies --checkpoint.
  const resume = !!args.flags.resume;
  const checkpoints = resume || !!args.flags.checkpoint;
  const MAX_CAP = 50;
  const rawMax = parseInt(String(args.flags.max ?? "10"));
  const maxIterations = Math.min(rawMax, MAX_CAP);
  if (rawMax > MAX_CAP) process.stderr.write(`Warning: --max ${rawMax} capped to ${MAX_CAP}\n`);
  const permissionMode = readPermissionMode(args.flags.permission ?? permissionModeFlag(args.flags.mode));
  const taskModeOverride = readTaskMode(args.flags.mode);
  const loader = new AgentLoader();
  const headlessReview = args.flags["headless-review"] === true;
  const reviewRepo = args.flags["review-repo"];
  if (headlessReview && (loopMode || typeof reviewRepo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(reviewRepo))) {
    throw new Error("headless review requires a repository in owner/name form and cannot use loop mode");
  }
  // A read-only checkout of the reviewed head (#725): the reviewer reads the code it reviews through it. The tree
  // comes from the job consumer and only ever grants reads; no path outside it becomes readable.
  const reviewTree = headlessReview ? readReviewTree(args.flags["review-tree"]) : undefined;
  // The pull request under review, so only a review POST for this PR counts as posted (#725).
  const reviewPrFlag = Number(args.flags["review-pr"]);
  const reviewPr = headlessReview && Number.isInteger(reviewPrFlag) && reviewPrFlag > 0 ? reviewPrFlag : undefined;
  const agent = headlessReview
    ? await (async () => {
      const config = await loader.loadConfig(agentName);
      const policy = reviewTurnPolicy(config.policy, reviewTree);
      const roomDir = join(animaPaths().roomsDir, agentName);
      return headlessAgent({ name: config.identity.name, label: config.identity.label }, { ...config, policy }, roomDir);
    })()
    : await (async () => {
      // A job that names its session profile in the environment (#280) gets that profile's GitHub action allowlist,
      // so an intent-review turn can approve or comment and nothing else. The child is where the tool runs.
      const loaded = await loader.load(agentName);
      const policy = applyGithubProfileEnv(loaded.config.policy, process.env[GITHUB_PROFILE_ENV]);
      if (policy === loaded.config.policy) return loaded;
      return { ...loaded, config: { ...loaded.config, policy } };
    })();
  // A review turn's tools resolve repository-relative paths inside the checkout of the reviewed head (#725), so
  // `read src/x.ts` there reads the code under review instead of the agent's room. Ordinary talk keeps the room.
  const turnCwd = reviewTree ?? agent.roomDir;
  const modelOverride = typeof args.flags.model === "string" ? args.flags.model : undefined;
  const providerName = readProvider(args.flags.provider ?? agent.config.provider.type);
  const taskMode = taskModeOverride ?? await readCurrentTaskMode();
  const provider = await createTalkProvider(
    agent.config.provider,
    { providerName, providerFlag: args.flags.provider !== undefined, modelFlag: modelOverride !== undefined, taskMode },
    await talkProviderDeps(),
  );
  const eventStore = await SqliteStore.open();
  const sessionStore = await SessionStore.open(process.env.ANIMA_SESSIONS_DB ?? join(animaHome(), "sessions.db"));
  const sessionManager = new SessionManager({
    store: sessionStore,
    maxTokens: agent.config.session.compactThreshold * 4,
  });

  // Only ordinary talk uses the resettable talk channel; loops use their own
  // `loop`/work session and headless reviews use the `review` channel.
  // A talk session has a bounded life (#631): when it is older than the age limit or holds more
  // turns than the limit, this call closes it — running the session-end summary first — and opens
  // a fresh one, so pulse stages and mesh talks cannot grow one context for weeks.
  if (!headlessReview && !loopMode) {
    const onEnd = agent.memoryStore
      ? buildSessionEndHandler(agent.memoryStore, provider, sessionStore, modelOverride ?? agent.config.provider.model, agent.roomDir)
      : undefined;
    await rotateTalkSession({
      store: sessionStore,
      agent: agent.name,
      maxAgeMs: agent.config.session.talkRotateAgeMs,
      maxTurns: agent.config.session.talkRotateTurns,
      onEnd,
      log: structuredLog,
    });
  }
  const foreground = !headlessReview && !loopMode ? sessionManager.beginForegroundTurn(agent.name, "talk") : null;
  const session = foreground?.session ?? (headlessReview ? sessionStore.createSession(agent.name, "review") : sessionManager.openSession(agent.name, "talk"));
  try {
  const sessionId = session.id;
  // One-shot close (rfcclub/anima#679 review): a throwing endSession marks the close as attempted and is reported,
  // so the exit path cannot close twice or replace an error already being thrown.
  const { close: closeReviewSession } = createReviewSessionCloser({
    enabled: headlessReview === true,
    onError: () => process.stderr.write("Headless review session could not be closed cleanly.\n"),
    close: () => sessionStore.endSession(sessionId),
  });
  const onReviewTerm = () => {
    try {
      closeReviewSession();
    } catch {
      process.stderr.write("Headless review session could not be closed after SIGTERM.\n");
    }
    process.exit(143);
  };
  const finishReview = () => {
    if (!headlessReview) return;
    process.removeListener("SIGTERM", onReviewTerm);
    closeReviewSession();
  };
  if (headlessReview) process.once("SIGTERM", onReviewTerm);
  let priorSummary: string | undefined;
  const { turns, mailContext, effectiveMode, autoGuard } = await (async () => {
    try {
      if (headlessReview) sessionStore.ensureMainBranch(sessionId);
      const turns = headlessReview ? [] : sessionManager.getTurns(sessionId);
      priorSummary = headlessReview ? undefined : sessionStore.getSummary(sessionId)?.summary;

      let mailContext: string | undefined;
      if (!headlessReview) {
        const mailChecker = new MailChecker();
        const lastActivity = turns.length > 0 ? turns[turns.length - 1].ts : "1970-01-01T00:00:00Z";
        const unreadMail = await mailChecker.check(agent.name, lastActivity);
        mailContext = unreadMail.length > 0 ? mailChecker.formatMailContext(unreadMail) : undefined;
        eventStore.append(agent.name, {
          timestamp: new Date().toISOString(), type: "mail_check", sessionId, unread: unreadMail.length,
        });
      }

      const effectiveMode = permissionMode ?? agent.config.session.defaultMode;
      if (effectiveMode === "auto" && !agent.config.session.autoModeOptIn) {
        throw new AutoModeNotEnabledError(agent.name);
      }

      const autoGuard = effectiveMode === "auto" ? createAutoGuard(
        (event) => eventStore.append(agent.name, { timestamp: new Date().toISOString(), ...event, sessionId }),
        agent.config.policy.allowedTools,
        (stats) => structuredLog("info", "auto execution complete", {
          type: "auto_execution_complete", agent: agent.name, sessionId, ...stats,
        }),
      ) : undefined;
      return { turns, mailContext, effectiveMode, autoGuard };
    } catch (error) {
      finishReview();
      throw error;
    }
  })();

  if (loopMode) {
    const result = await runLoopMode(agent, message, provider, sessionManager, sessionStore, {
      maxIterations,
      permissionMode: effectiveMode,
      model: modelOverride ?? agent.config.provider.model,
      mailContext,
      checkpoints,
      resume,
      onTurn: (n, output, signal) => {
        process.stdout.write(`\n--- loop ${n}/${maxIterations} [${signal.type}] ---\n`);
        process.stdout.write(output + "\n");
      },
    });
    if (result.checkpoint) {
      process.stderr.write(`checkpoint ${result.checkpoint.id}: ${result.checkpoint.stopReason} at ${result.checkpoint.iteration} (last step ${result.checkpoint.lastOutcome}); rerun with --resume\n`);
    }
    if (result.exitReason === "max_reached") {
      process.stderr.write(`Loop ended: max iterations (${maxIterations}) reached\n`);
      process.exit(1);
    } else if (result.exitReason === "interrupted") {
      process.stderr.write(`\nLoop interrupted after ${result.iterations} turn(s). Progress saved.\n`);
      process.exit(0);
    } else if (result.exitReason === "error") {
      process.exit(2);
    }
    return;
  }

  try {
    const memoryRecall = headlessReview ? [] : await recallTalkMemory(agent, message, sessionStore, sessionId);
    const toolDefinitions = buildToolDefinitions(agent.config.policy.allowedTools ?? []);
    const prompt = () => {
      if (!headlessReview) {
        return buildSystemPrompt(agent, {
          mode: effectiveMode,
          memoryRecall,
          sharedKnowledgeCatalog: sharedKnowledgeCatalogText(provider),
          provider,
        });
      }
      return buildHeadlessPromptParts({ name: agent.name, label: agent.label, repo: reviewRepo as string, profile: "review" });
    };
    const { full: system, staticPrefix, staticHash } = prompt();
    if (headlessReview) {
      try {
        structuredLog("info", "headless profile", { sessionId, profile: "work-review", promptStaticHash: staticHash });
      } catch {
        // Observability must not change the review session's result.
      }
    }
    // A typed transient provider failure (an HTTP 5xx before any response) is sent again a bounded number of times;
    // nothing of the turn has run yet, so nothing is replayed (#1324).
    const providerResult = (await retryTransientProviderQuery(() => provider.query({
      agent: agent.name,
      sessionId,
      mode: effectiveMode,
      cwd: turnCwd,
      model: modelOverride ?? agent.config.provider.model,
      system,
      cachePrefix: staticPrefix,
      staticHash,
      ...(headlessReview ? { promptCacheKey: headlessCacheKey(staticPrefix, toolDefinitions) } : {}),
      messages: buildSessionMessagesFromTurns(turns, message, mailContext, priorSummary),
      tools: toolDefinitions,
      canUseTool: autoGuard?.handler,
    }) as Promise<ProviderResponse>, { onRetry: (attempt, error) => talkProviderRetryNote(attempt, error) })) as ProviderResponse;
    if (isAsyncGenerator(providerResult)) {
      throw new Error("streaming provider responses are not supported by talk yet");
    }

    sessionManager.appendTurn(sessionId, "user", message);

    const conversation = buildSessionMessagesFromTurns(turns, message, mailContext, priorSummary);
    // The last model response that completed in this turn: if a later tool execution throws, the review keeps the
    // text the model wrote last, not only the first response (rfcclub/anima#729 review).
    let lastResponse: ProviderResponse = providerResult;
    const queryWith = async (messages: ProviderMessage[]): Promise<ProviderResponse> => {
      const { full: sys2, staticPrefix: sp2, staticHash: sh2 } = prompt();
      // Only this model call is repeated on a transient failure, with the same messages: the tool results already in
      // `messages` are never run again (#1324).
      const next = await retryTransientProviderQuery(() => provider.query({
        agent: agent.name,
        sessionId,
        mode: effectiveMode,
        cwd: turnCwd,
        model: modelOverride ?? agent.config.provider.model,
        system: sys2,
        cachePrefix: sp2,
        staticHash: sh2,
        ...(headlessReview ? { promptCacheKey: headlessCacheKey(sp2, toolDefinitions) } : {}),
        messages,
        tools: toolDefinitions,
        canUseTool: autoGuard?.handler,
      }) as Promise<ProviderResponse>, { onRetry: (attempt, error) => talkProviderRetryNote(attempt, error) });
      if (isAsyncGenerator(next)) {
        throw new Error("streaming not supported by talk");
      }
      lastResponse = next;
      return next;
    };
    // Execute tools and send their results back as tool messages (rfcclub/anima#97).
    const runRounds = (first: ProviderResponse, messages: ProviderMessage[]) => runTalkToolLoop({
      first,
      messages,
      canUseTool: autoGuard?.handler,
      execution: { cwd: turnCwd, agentName: agent.name, memoryStore: agent.memoryStore, contextEngine: agent.contextEngine as ExecuteToolOptions["contextEngine"], policy: agent.config.policy },
      onRoundError: (round, err) => {
        process.stderr.write(`[talk] round ${round} failed: ${err instanceof Error ? err.message : String(err)}\n`);
      },
      query: queryWith,
    });

    // A failed tool execution throws out of the talk loop, which is the right exit for an ordinary conversation.
    // A review turn must instead keep the answer it can still report, because a throw here would end the process
    // before the one re-ask and the job would report a tool error where the turn's own outcome belongs (#725).
    const onReviewRoundError = (error: unknown) => {
      process.stderr.write(`[talk] review round failed: ${error instanceof Error ? error.message : String(error)}\n`);
    };
    const first = headlessReview
      ? await reviewRound(
        () => runRounds(providerResult, conversation),
        () => ({ result: lastResponse, toolOutputs: [], toolCalls: [] }),
        onReviewRoundError,
      )
      : await runRounds(providerResult, conversation);
    // One round of the same conversation, as `reviewThread` asks for it: the query, then the tools it calls.
    const round = async (messages: ProviderMessage[]): Promise<ReviewRound> => {
      const next = await runRounds(await queryWith(messages), messages);
      return { text: responseContent(next.result), toolOutputs: next.toolOutputs, toolCalls: next.toolCalls };
    };
    // A reviewer that writes its review as plain text instead of calling the tool loses it (#725). A headless review
    // gets exactly one more round of the same conversation to post it; only a successful review call for this pull
    // request counts as posted, so a GitHub read or a refused submission does not suppress that re-ask.
    const turn = headlessReview
      ? await reviewThread({
        agent: agent.name, repo: reviewRepo as string, pr: reviewPr, conversation,
        first: { text: responseContent(first.result), toolOutputs: first.toolOutputs, toolCalls: first.toolCalls },
        rounds: round,
        onRoundError: onReviewRoundError,
      })
      : { text: responseContent(first.result), toolOutputs: first.toolOutputs, toolCalls: first.toolCalls };

    let finalText = turn.text || turn.toolOutputs.join("\n") || "(no output)";
    sessionManager.appendTurn(sessionId, "assistant", finalText);
    process.stdout.write(finalText + "\n");

    // Auto-compact check — this used to be unreachable (an early `return`
    // sat right before it), so every plain `anima talk` call (mesh-talk,
    // pulse-anima — anything not using --loop) accumulated context forever.
    // Mirrors the same check→summarize→compact sequence agents/loop.ts
    // already runs reachably for --loop mode.
    if (providerResult.usage) {
      const compaction = sessionManager.checkCompaction(sessionId);
      if (compaction.needed) {
        await compactOverThreshold({
          store: sessionStore,
          sessionId,
          agent: agent.name,
          provider,
          model: modelOverride ?? agent.config.provider.model,
          branching: agent.config.contextManagement?.mode === "branching",
        });
        priorSummary = sessionStore.getSummary(sessionId)?.summary;
      }
    }
  } finally {
    try {
      autoGuard?.complete();
    } finally {
      finishReview();
    }
  }
  } finally {
    if (foreground) sessionStore.finishForegroundTurn(foreground.token);
  }
}

async function recallTalkMemory(
  agent: Awaited<ReturnType<AgentLoader["load"]>>,
  message: string,
  sessionStore: SessionStore,
  sessionId: string,
): Promise<string[]> {
  try {
    const entries = await agent.memoryAdapter.recall(message, {
      namespace: agent.name,
      topK: agent.config.memory?.topK ?? 5,
      mode: agent.config.memory?.recallMode,
      recentDays: agent.config.memory?.recentDays,
      sessionStore,
      sessionId,
    });
    return entries.map((entry) => entry.content).filter((content) => content.trim().length > 0);
  } catch (error) {
    process.stderr.write(`[talk] memory recall failed, continuing without memory: ${error instanceof Error ? error.message : String(error)}\n`);
    return [];
  }
}

async function status(): Promise<void> {
  const loader = new AgentLoader();
  const names = await loader.list();
  const rows = await Promise.all(names.map((name) => readStatusRow(loader, name)));
  process.stdout.write(JSON.stringify({ agents: rows }, null, 2) + "\n");
}

async function modeCommand(args: ParsedArgs): Promise<void> {
  const [mode] = args.positional;
  await ensureDefaultAnimaConfig();

  if (mode === undefined) {
    process.stdout.write(`Current mode: ${await readCurrentTaskMode()}\n`);
    return;
  }

  if (!isTaskMode(mode)) {
    throw new Error(`invalid mode: ${mode}. Valid modes: ${TASK_MODES.join(", ")}`);
  }

  await writeCurrentTaskMode(mode);
  process.stdout.write(`Current mode: ${mode}\n`);
}

/** The line `anima session --compact` prints for a compaction result, and whether it is a failure. */
export function describeCompaction(result: CompactionResult, sessionId: string): { message: string; failed: boolean } {
  switch (result.status) {
    case "compacted":
      return { message: `Compacted ${result.summarized} turns for ${sessionId}`, failed: false };
    case "failed":
      return { message: `Compaction failed for ${sessionId}; the session is unchanged`, failed: true };
    case "stale":
      return { message: `Nothing compacted for ${sessionId}: the session changed during compaction`, failed: false };
    case "skipped":
      return { message: `Nothing compacted for ${sessionId}: branching sessions are not compacted`, failed: false };
    default:
      return { message: `Nothing to compact for ${sessionId}`, failed: false };
  }
}

async function sessionCommand(args: ParsedArgs): Promise<void> {
  const positional = args.positional[0] === "status" ? args.positional.slice(1) : args.positional;
  const [agentName] = positional;
  if (!agentName) {
    usage();
  }

  const loader = new AgentLoader();
  const agent = await loader.load(agentName);
  const modelOverride = typeof args.flags.model === "string" ? args.flags.model : undefined;
  const sessionStore = await SessionStore.open(process.env.ANIMA_SESSIONS_DB ?? join(animaHome(), "sessions.db"));
  const sessionManager = new SessionManager({
    store: sessionStore,
    maxTokens: agent.config.session.compactThreshold * 4,
  });

  if (args.flags.reset) {
    const session = sessionManager.openSession(agent.name, "cli");
    sessionManager.resetSession(session.id);
    process.stdout.write(`Reset session ${session.id}\n`);
    return;
  }

  if (args.flags.compact) {
    const session = sessionManager.openSession(agent.name, "cli");
    const turns = sessionManager.getTurns(session.id);
    if (turns.length === 0) {
      process.stdout.write(`No turns to compact for ${session.id}\n`);
      return;
    }

    const providerName = readProvider(args.flags.provider ?? agent.config.provider.type);
    const provider = await createProvider(providerName);
    const result = await compactSession(
      {
        store: sessionStore,
        summarize: providerSummarizer(provider, modelOverride ?? agent.config.provider.model),
        log: (level, msg, fields) => process.stderr.write(`${level}: ${msg} ${JSON.stringify(fields ?? {})}\n`),
      },
      { sessionId: session.id, agent: agent.name, reason: "manual", branching: agent.config.contextManagement?.mode === "branching" },
    ).catch((): CompactionResult => ({ status: "failed", reason: "manual" }));
    const report = describeCompaction(result, session.id);
    process.stdout.write(report.message + "\n");
    if (report.failed) process.exitCode = 1;
    return;
  }

  const session = sessionManager.openSession(agent.name, "cli");
  const turns = sessionManager.getTurns(session.id);
  const mailChecker = new MailChecker();
  const lastActivity = turns.length > 0 ? turns[turns.length - 1].ts : "1970-01-01T00:00:00Z";
  const unreadMail = await mailChecker.check(agent.name, lastActivity);

  process.stdout.write(JSON.stringify({
    agent: agent.name,
    sessionId: session.id,
    turnCount: turns.length,
    unreadMail: unreadMail.length,
    estimatedTokens: estimateTokensFromTurns(turns),
  }, null, 2) + "\n");
}

// ── A2A Mail Commands ─────────────────────────────────────────────────────

export interface SendMailOptions {
  from: string;
  to: string;
  subject: string;
  body: string;
}

/**
 * Send an A2A message and return a human-readable result string.
 * Exported for testing.
 */
export async function sendA2AMail(opts: SendMailOptions): Promise<string> {
  if (!opts.from || !opts.to || !opts.body) {
    return JSON.stringify({
      error: "missing_required_fields",
      detail: "--from, --to and --body are required.",
    });
  }
  // rfcclub/anima#103: by mesh ID, as the sending agent, through its socket (the ANIMA server must be running).
  const content = opts.subject ? `[${opts.subject}] ${opts.body}` : opts.body;
  return runMeshTool("mesh_send", { to: opts.to, content }, opts.from);
}

export interface CheckMailOptions {
  agent: string;
}

/** The mesh mailbox is retired (rfcclub/anima#103). Exported for testing. */
export async function checkA2AMail(opts: CheckMailOptions): Promise<string> {
  return `${opts.agent}: the mesh mailbox is retired; requests now arrive in the agent's session through its A2A inbox`;
}

async function rotateMemoryTokenCommand(): Promise<void> {
  const newToken = rotateBearerToken();
  process.stdout.write(`New ${BEARER_TOKEN_ENV}: ${newToken}\n`);
  process.stdout.write("Add this to your .env file and restart ANIMA for every instance that uses the memory service.\n");
}

async function sendMailCommand(args: ParsedArgs): Promise<void> {
  const from = typeof args.flags.from === "string" ? args.flags.from : "";
  const to = typeof args.flags.to === "string" ? args.flags.to : "";
  const subject = typeof args.flags.subject === "string" ? args.flags.subject : "";
  const body = typeof args.flags.body === "string" ? args.flags.body : "";

  if (!from || !to || !body) {
    console.error("Usage: anima send-mail --from <agent> --to <mesh ID> --body <body> [--subject <subject>]");
    process.exit(1);
  }

  const result = await sendA2AMail({ from, to, subject, body });
  process.stdout.write(result + "\n");
}

async function checkMailCommand(args: ParsedArgs): Promise<void> {
  const loader = new AgentLoader();
  const names = typeof args.flags.agent === "string"
    ? [args.flags.agent]
    : await loader.list();
  const checker = new MailChecker();
  const eventStore = await SqliteStore.open();
  const sessionStore = await SessionStore.open(process.env.ANIMA_SESSIONS_DB ?? join(animaHome(), "sessions.db"));
  const markRead = args.flags["mark-read"] === true;

  for (const name of names) {
    const agent = await loader.load(name);
    const sessionManager = new SessionManager({
      store: sessionStore,
      maxTokens: agent.config.session.compactThreshold * 4,
    });
    const session = sessionManager.openSession(agent.name, "mail");
    const turns = sessionManager.getTurns(session.id);
    const lastActivity = turns.length > 0 ? turns[turns.length - 1].ts : "1970-01-01T00:00:00Z";

    // Check meeting-based mail (backward compat)
    const meetingMessages = await checker.check(agent.name, lastActivity);

    // Mesh requests now arrive in the agent's session through its A2A inbox (rfcclub/anima#103).
    const totalUnread = meetingMessages.length;

    eventStore.append(agent.name, {
      timestamp: new Date().toISOString(),
      type: "mail_check",
      sessionId: session.id,
      unread: totalUnread,
      meetingUnread: meetingMessages.length,
    });

    process.stdout.write(`${agent.name}: ${totalUnread} unread meeting mail (mesh requests arrive in the session)\n`);

    // Handle meeting mail mark-read
    if (markRead) {
      const latestByTopic = new Map<string, string>();
      for (const message of meetingMessages) {
        const previous = latestByTopic.get(message.topic);
        if (previous === undefined || message.timestamp > previous) {
          latestByTopic.set(message.topic, message.timestamp);
        }
      }
      for (const [topic, timestamp] of latestByTopic) {
        await checker.markRead(agent.name, topic, timestamp);
      }
    }
  }
}

async function seed(args: string[]): Promise<void> {
  if (args.length < 2) {
    usage();
  }

  const proc = Bun.spawn({
    cmd: ["bun", "scripts/seed-room.ts", ...args],
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  process.exit(code);
}

async function readStatusRow(loader: AgentLoader, name: string): Promise<Record<string, unknown>> {
  try {
    const agent = await loader.load(name);
    return {
      name: agent.name,
      label: agent.label,
      provider: agent.config.provider.type,
      mount: "ok",
      lastSession: await readLastSessionTimestamp(join(agent.roomDir, "sessions")),
    };
  } catch (error) {
    if (error instanceof SubstrateNotMountedError) {
      return { name, mount: "fail", lastSession: await readLastSessionTimestamp(join(process.cwd(), "rooms", name, "sessions")) };
    }
    return { name, mount: "fail", error: error instanceof Error ? error.message : String(error) };
  }
}

async function readLastSessionTimestamp(sessionsDir: string): Promise<string | null> {
  try {
    const entries = await readdir(sessionsDir, { withFileTypes: true });
    let latest = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) {
        continue;
      }
      latest = Math.max(latest, statSync(join(sessionsDir, entry.name)).mtimeMs);
    }
    return latest > 0 ? new Date(latest).toISOString() : null;
  } catch {
    return null;
  }
}

async function createProvider(provider: ProviderType): Promise<Provider> {
  if (provider === "claude") {
    return meterProvider(new AnthropicProvider({ log: structuredLog }), { path: "cli" });
  }
  const home = animaHome();
  const registry = await ProviderRegistry.load(join(home, "providers.d"));
  const def = registry.get(provider);
  if (def) return createProviderFromDef(def);
  throw new Error(`provider not found: ${provider}`);
}

async function talkProviderDeps(): Promise<TalkProviderDeps> {
  const home = animaHome();
  return {
    registry: await ProviderRegistry.load(join(home, "providers.d")),
    loadModeMap: async () => {
      await ensureDefaultAnimaConfig();
      return loadModeMap(join(home, "mode-map.yaml"));
    },
    createDirect: (name) => createProvider(name),
    createProvider: (_providerId: string, provider: ProviderDef) => createProviderFromDef(provider),
  };
}

function createProviderFromDef(provider: ProviderDef): Provider {
  if (provider.api === "openai-completions") {
    return meterProvider(new OpenAIv1ChatProvider(provider), { path: "cli" });
  }
  if (provider.api === "openai-responses") {
    return meterProvider(new OpenAIv1ResponseProvider(provider), { path: "cli" });
  }
  throw new Error(`provider not implemented: ${provider.id}`);
}

function readPermissionMode(value: string | boolean | undefined): PermissionMode | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "plan" || value === "edit" || value === "auto") {
    return value;
  }
  throw new Error("--permission must be plan, edit, or auto");
}

function permissionModeFlag(value: string | boolean | undefined): string | boolean | undefined {
  return value === "plan" || value === "edit" || value === "auto" ? value : undefined;
}

function readTaskMode(value: string | boolean | undefined): TaskMode | undefined {
  if (value === undefined || value === true || permissionModeFlag(value) !== undefined) {
    return undefined;
  }
  if (typeof value === "string" && isTaskMode(value)) {
    return value;
  }
  throw new Error(`--mode must be one of: ${TASK_MODES.join(", ")}`);
}

function readProvider(value: string | boolean): ProviderType {
  return String(value) as ProviderType;
}

async function ensureDefaultAnimaConfig(home = animaHome()): Promise<void> {
  const providersDir = join(home, "providers.d");
  await mkdir(providersDir, { recursive: true });

  const geminiPath = join(providersDir, "gemini.yaml");
  if (!existsSync(geminiPath)) {
    await writeFile(geminiPath, [
      "id: gemini",
      "label: Gemini",
      "baseUrl: https://generativelanguage.googleapis.com",
      "api: generic",
      `apiKey: ${process.env.GEMINI_API_KEY ?? "GEMINI_API_KEY"}`,
      "models:",
      `  - id: ${DEFAULT_GEMINI_ROUTER_MODEL}`,
      "",
    ].join("\n"));
  }

  const modeMapPath = join(home, "mode-map.yaml");
  if (!existsSync(modeMapPath)) {
    await writeFile(modeMapPath, TASK_MODES.map((mode) => `${mode}: [${DEFAULT_GEMINI_ROUTER_MODEL}@gemini]`).join("\n") + "\n");
  }
}

async function loadModeMap(path: string): Promise<ModeMap> {
  const parsed = yaml.load(await readFile(path, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`invalid mode map: ${path}`);
  }

  const record = parsed as Record<string, unknown>;
  const result = {} as ModeMap;
  for (const mode of TASK_MODES) {
    const refs = record[mode];
    if (!Array.isArray(refs) || refs.some((ref) => typeof ref !== "string")) {
      throw new Error(`invalid mode map: missing ${mode}`);
    }
    result[mode] = refs as ModeMap[TaskMode];
  }
  return result;
}

async function readCurrentTaskMode(): Promise<TaskMode> {
  await ensureDefaultAnimaConfig();
  const path = join(animaHome(), "state.yaml");
  if (!existsSync(path)) {
    return DEFAULT_TASK_MODE;
  }
  const parsed = yaml.load(await readFile(path, "utf8"));
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    const mode = (parsed as Record<string, unknown>).mode;
    if (typeof mode === "string" && isTaskMode(mode)) {
      return mode;
    }
  }
  return DEFAULT_TASK_MODE;
}

async function writeCurrentTaskMode(mode: TaskMode): Promise<void> {
  await ensureDefaultAnimaConfig();
  await writeFile(join(animaHome(), "state.yaml"), yaml.dump({ mode }));
}

function isTaskMode(value: string): value is TaskMode {
  return TASK_MODES.includes(value as TaskMode);
}

function animaHome(): string {
  return process.env.ANIMA_HOME ?? join(homedir(), ".anima");
}

export function lastActivityFromSession(context: SessionContext): string {
  return context.turns.reduce(
    (latest, turn) => turn.timestamp > latest ? turn.timestamp : latest,
    "1970-01-01T00:00:00Z",
  );
}

export function lastActivityFromTurns(turns: TurnRecord[]): string {
  return turns.reduce(
    (latest, turn) => turn.ts > latest ? turn.ts : latest,
    "1970-01-01T00:00:00Z",
  );
}

function estimateTokens(context: SessionContext): number {
  const baselineChars = context.baseline?.summary.length ?? 0;
  const turnChars = context.turns.reduce((sum, turn) => sum + turn.content.length, 0);
  return Math.ceil((baselineChars + turnChars) / 4);
}

function estimateTokensFromTurns(turns: TurnRecord[]): number {
  const turnChars = turns.reduce((sum, turn) => sum + turn.content.length, 0);
  return Math.ceil(turnChars / 4);
}

export function truncateTurnsIfNeeded(context: SessionContext, threshold: number): SessionContext {
  const CHARS_PER_TOKEN = 4;
  const maxChars = threshold * CHARS_PER_TOKEN;
  const baselineChars = context.baseline?.summary.length ?? 0;

  let turns = context.turns;
  let turnChars = turns.reduce((sum, t) => sum + t.content.length, 0);

  // Drop oldest turns in pairs to preserve user/assistant alternation
  while (turns.length >= 2 && baselineChars + turnChars > maxChars) {
    turnChars -= turns[0].content.length;
    turns = turns.slice(1);
  }

  return turns === context.turns ? context : { ...context, turns };
}

export async function restartCommand(args: ParsedArgs, runner: ProcessRunner): Promise<number> {
  const devOnly = args.flags["dev-only"] === true;

  const devResult = await runner.run("pkill", ["-f", "bun src/server.ts"]);
  if (devResult.exitCode === 0) {
    process.stdout.write("[anima] dev server stopped\n");
  } else {
    process.stdout.write("[anima] no dev server found\n");
  }

  if (devOnly) {
    return 0;
  }

  const prodResult = await runner.run("launchctl", ["kickstart", "-k", "gui/501/com.owner.anima"]);
  if (prodResult.exitCode === 0) {
    process.stdout.write("[anima] production restarted\n");
    return 0;
  }

  process.stderr.write(`[anima] production restart failed:\n${prodResult.stderr}\n`);
  return 1;
}


function responseContent(response: ProviderResponse): string {
  return typeof response.message.content === "string" ? response.message.content : JSON.stringify(response.message.content);
}


export function parseArgs(args: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    // Double-dash: --flag or --flag=value
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
        continue;
      }
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next && (next === "-" || !next.startsWith("-"))) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    }
    // Single-dash: -f or -f value
    else if (arg.startsWith("-") && arg.length === 2) {
      const key = arg.slice(1);
      const next = args[i + 1];
      if (next && (next === "-" || !next.startsWith("-"))) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }

  return { positional, flags };
}

async function meetCommand(args: ParsedArgs): Promise<void> {
  // --list: list topic directories
  if (args.flags.list === true) {
    const room = new MeetingRoom();
    const topics = await room.listTopics();
    for (const topic of topics) {
      process.stdout.write(topic + "\n");
    }
    return;
  }

  // --show <topic>: print today's transcript
  if (typeof args.flags.show === "string") {
    const room = new MeetingRoom();
    const transcript = room.readTranscript(args.flags.show);
    if (transcript === null) {
      console.error(`no meeting transcript found for topic: ${args.flags.show}`);
      process.exit(1);
    }
    process.stdout.write(transcript);
    return;
  }

  // Default: run meeting
  const agents = args.positional;
  if (agents.length < 1) {
    usage();
  }

  const topic = args.flags.topic;
  if (typeof topic !== "string" || topic.length === 0) {
    console.error("--topic is required");
    process.exit(1);
  }

  const turns = typeof args.flags.turns === "string" ? parseInt(args.flags.turns, 10) : 3;
  const opts: MeetingOptions = {
    turns: Number.isFinite(turns) && turns > 0 ? turns : 3,
    resume: args.flags.resume === true,
    inject: typeof args.flags.inject === "string" ? args.flags.inject : undefined,
    provider: typeof args.flags.provider === "string" ? args.flags.provider : undefined,
  };

  const room = new MeetingRoom();
  const transcript = await room.run(agents, topic, opts);
  process.stdout.write(transcript);
}

async function cartridgeCommand(args: ParsedArgs): Promise<void> {
  const [name] = args.positional;
  if (!name) {
    usage();
  }
  const agentName = typeof args.flags.agent === "string" ? args.flags.agent : "";

  if (name === "off" || name === "none") {
    process.stdout.write("Cartridge disabled for next session.\nUse `/cartridge <name>` to enable a specific cartridge.\n");
    return;
  }

  const registry = new CartridgeRegistry(process.cwd());
  const entries = await registry.list(agentName);

  if (name === "list") {
    if (entries.length === 0) {
      process.stdout.write("No cartridges found.\n");
      return;
    }
    for (const c of entries) {
      process.stdout.write(`[${c.scope}] ${c.category}/${c.name}\n`);
    }
    return;
  }

  const cartridge = entries.find(e => e.name === name);

  if (!cartridge) {
    console.error(`Cartridge not found: ${name}`);
    process.exit(1);
  }

  process.stdout.write(`Category: ${cartridge.category}\nName: ${cartridge.name}\nScope: ${cartridge.scope}\nPath: ${cartridge.path}\n\n${cartridge.content}\n`);
}

/**
 * Write a single beam entry for an agent's dream pipeline (staging/beams/),
 * without going through the full AgentLoader boot (no gene/soul reads, no
 * extra-action hooks) — this is a lightweight write path, not a session.
 * Exists so external callers (mesh-talk's bash scripts, most immediately)
 * can record a beam the same way pulse-anima-dispatcher.ts does in-process,
 * via `anima beam <agent> --content "..." --source mesh-talk`.
 * Requirement: mesh-talk conversations also produce a beam.
 */
export async function beamCommand(args: ParsedArgs): Promise<void> {
  const agentName = args.positional[0];
  if (!agentName) {
    process.stderr.write('Usage: anima beam <agent> --content "..." [--source <source>] [--keywords a,b] [--session <id>]\n');
    process.exitCode = 1;
    return;
  }
  const content = typeof args.flags.content === "string" ? args.flags.content : "";
  if (content.trim().length === 0) {
    process.stderr.write("Error: --content is required and must be non-empty\n");
    process.exitCode = 1;
    return;
  }
  const source = typeof args.flags.source === "string" ? args.flags.source : "cli";
  const keywords = typeof args.flags.keywords === "string"
    ? args.flags.keywords.split(",").map((k) => k.trim()).filter((k) => k.length > 0)
    : [source];
  const session = typeof args.flags.session === "string" ? args.flags.session : `cli:${source}`;

  const roomDir = join(animaHome(), "rooms", agentName);
  const beam: BeamEntry = {
    timestamp: new Date().toISOString(),
    agent: agentName,
    session,
    keywords,
    source,
    content,
  };
  await appendBeamEntries(roomDir, [beam]);
  process.stdout.write(`Beam written for ${agentName} (source=${source})\n`);
}

/** `anima budget approve <agent> <usd>`: extra budget for the agent's current day (anima #30). */
async function budgetCommand(rest: string[]): Promise<void> {
  const [sub, agent, amount] = rest;
  const usd = Number(amount);
  if (sub !== "approve" || !agent || !(Number.isFinite(usd) && usd > 0)) usage();
  const { approveBudget } = await import("./cost/budget");
  const result = await approveBudget({ agent, usd, roomsDir: animaPaths().roomsDir });
  process.stdout.write(`${agent}: approved $${usd} more for ${result.day}; today's cap is now $${result.capUsd} ($${result.dailyUsd} configured + $${result.approvedUsd} approved).\n`);
}

function usage(): never {
  process.stderr.write([
    'Usage:',
    '  anima talk <agent> "<msg>"',
    '  anima talk -a <agent> -m "<msg>" [--mode task-mode] [--permission plan|edit|auto]',
    '  anima session [status] <agent> [--reset] [--compact]',
    '  anima send-mail --from <agent> --to <mesh ID> --body <msg> [--subject <subj>]',
    '  anima rotate-memory-token',
    '  anima check-mail [--agent <agent>] [--mark-read]',
    '  anima meet <agent> [agent...] --topic <topic> [--turns N] [--resume]',
    '  anima meet --list',
    '  anima meet --show <topic>',
    '  anima beam <agent> --content "<text>" [--source <source>] [--keywords a,b] [--session <id>]',
    '  anima mode [chatting|programming|image|private|philosophy|creative]',
    '  anima status',
    '  anima budget approve <agent> <usd>',
    '  anima work telemetry [--since <ISO>] [--until <ISO>] [--json]',
    '  anima work recover <workId> --base <full SHA> [--caps key=value ...] [--quarantine <path> ...]',
    '  anima work budget list [--agent <agent>]',
    '  Budget decisions use /work-budget in the authenticated Mesh work-loop inbox.',
    '  anima work retry-revise <workId> --job <failed-job-id> --head <full-sha> [--reviewer <login> ...]',
    '  anima cartridge <validate|expand <name>|list|preview <agent> [--message <text>] [--mode <plan|edit|auto>]>',
    '  anima skills eval <skill> --eval-set <path> --agent <room> [--runs N] [--budget N] [--tool <name>] [--description <text>] [--dry-run]',
    '  anima work orders <create|list|pull|claim|complete|handoff|drop|cleanup|stats|migrate> [options]',
    '  anima seed <agent> <path>',
    '  anima restart [--dev-only]',
  ].join("\n") + "\n");
  process.exit(1);
}

function structuredLog(level: "info" | "warn" | "error", msg: string, fields: Record<string, unknown> = {}): void {
  console.error(JSON.stringify({ level, ts: new Date().toISOString(), msg, ...fields }));
}

if (import.meta.main) {
  main().catch((error) => {
    if (error instanceof AutoModeNotEnabledError || error instanceof ProviderError) {
      console.error(error.message);
    } else {
      console.error(error instanceof Error ? error.message : String(error));
    }
    process.exit(1);
  });
}
