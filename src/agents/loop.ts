import type { LoadedAgent } from "./loader";
import { headlessCacheKey } from "../cartridge/headless-profile";
import type { Provider, ProviderToolCall, ProviderToolDefinition, WorkCallLink } from "../providers/interface";
import type { SessionManager } from "../session/manager";
import { buildSystemPrompt } from "./prompter";
import { sharedKnowledgeCatalogText } from "../shared-knowledge/composition";

import { buildSessionMessagesFromTurns } from "./messages";
import type { ProviderChunk, ProviderResponse } from "../providers/interface";
import type { TurnRecord } from "../memory/session-store";
import type { SessionTurn } from "../session/types";
import { compactOverThreshold, keptTailStart } from "../session/castle-compaction";
import type { SessionStore } from "../memory/session-store";
import { STALE_AFTER_MS, buildResumeMessage, classifyStopError, goalHash, type RunCheckpoint, type StepOutcome, type StopReason } from "./run-checkpoint";
import type { ProviderError } from "../providers/interface";
import { isRateLimitFailure } from "../providers/transient-retry";
import type { SkillSessionManager } from "../skills";
import {
  ACTIVATE_SKILL_DEFINITION,
  ACTIVATE_SKILL_TOOL_NAME,
  executeActivateSkillTool,
  formatSkillsPromptSection,
  resolveSkillSessionFromConfig,
} from "./skill-tool";

function responseContent(r: ProviderResponse): string {
  const c = r.message.content;
  if (typeof c === "string") return c;
  return (c as Array<{type:string;text?:string}>).filter(b => b.type === "text").map(b => b.text ?? "").join("");
}

function isAsyncGen(v: unknown): v is AsyncGenerator<ProviderChunk> {
  return typeof (v as AsyncGenerator<ProviderChunk>)?.[Symbol.asyncIterator] === "function";
}

export interface LoopSignal {
  type: "loop" | "done" | "none";
  reason: string;
}

export function parseLoopSignal(output: string): LoopSignal {
  const match = output.match(/<(LOOP|DONE)[^>]*\/?>/i);
  if (match) {
    const reasonMatch = match[0].match(/reason="([^"]*)"/i);
    return { type: match[1].toLowerCase() as "loop" | "done", reason: reasonMatch?.[1] ?? "" };
  }
  return { type: "none", reason: "" };
}

export const LOOP_DIRECTIVE = `## Loop Mode Active

You are running in autonomous loop mode. Work until the task is fully complete.
At the end of EVERY response, output exactly one signal on its own line:
  <LOOP reason="what you did and what remains" />
  <DONE reason="why the task is complete" />

Rules:
- Never ask the user for confirmation or choices mid-task
- Never stop and keep working
- If you hit a blocker you cannot resolve: <DONE reason="blocked: <description>" />
- Max iterations are enforced externally — focus on completing the task`;

/** One marker around a provider or compaction call: opened before it, closed after it. */
export interface LoopHostStep { id: string; seq: number; kind: string }

/**
 * Tools the host runs for the model (anima #135). `execute` is supervised and sandboxed by the caller and reports
 * a failing command as text rather than throwing; if it does throw, the loop turns that into an error result.
 */
export interface LoopHostTools {
  definitions: ProviderToolDefinition[];
  execute(call: ProviderToolCall, signal?: AbortSignal): Promise<string>;
  executeWithOutcome?(call: ProviderToolCall, signal?: AbortSignal): Promise<{ text: string; ok: boolean }>;
}

const TOOL_RESULT_CAP = 8_000;

/**
 * Consecutive tool calls that each returned nothing before the session is judged degenerate (rfcclub/anima#883). Empty
 * output is sometimes legitimate (`git add -A`, `mkdir -p`), so one tool is not enough either: the streak must also
 * span more than one tool kind. A model whose tools return nothing at all reaches this within a few iterations instead
 * of burning a whole session and ending as `blocked`.
 */
const EMPTY_TOOL_RESULT_STREAK = 5;

/**
 * A worker that says its own tools return nothing is describing a tool/provider fault, not a blocked task
 * (rfcclub/anima#883). The tool word must be the subject of the empty-result clause — `tools return empty results`,
 * `tool results are empty` — so a genuine blocker that merely mentions a tool and a separate `no output`
 * ("the edit command is blocked, no output from CI") still blocks.
 */
const REPORTED_EMPTY_TOOL_RESULTS = /\b(?:tool|command)s?(?:\s+(?:results?|outputs?))?\s+(?:is|are|was|were|return|returns|returned|returning|produce|produces|produced|give|gives|gave)\s+(?:empty|nothing|blank|no\s+(?:results?|outputs?))\b/i;

function capToolResult(text: string): string {
  return text.length > TOOL_RESULT_CAP ? `${text.slice(0, TOOL_RESULT_CAP)}\n…[truncated ${text.length - TOOL_RESULT_CAP} characters]` : text;
}

/**
 * Watches the results of the ordinary tool calls of one run (rfcclub/anima#883). A session whose tools keep returning
 * nothing is a broken model/provider, not a blocked task: the run stops as `tool_fault` so the lane can try another
 * model instead of blocking the work. Empty output is legitimate occasionally, so the streak must be long and must
 * involve more than one tool kind (a model stuck on one idempotent command is a different problem).
 */
function emptyResultStreak() {
  let streak = 0;
  let tools = new Set<string>();
  return {
    observe(toolName: string, text: string) {
      if (text.trim() !== "") {
        streak = 0;
        tools = new Set();
        return;
      }
      streak += 1;
      tools.add(toolName);
    },
    /** True once enough consecutive empty results, across more than one tool, were seen. */
    degenerate(): boolean {
      return streak >= EMPTY_TOOL_RESULT_STREAK && tools.size > 1;
    },
  };
}

/**
 * What the castle work loop (anima #135) plugs into `runLoopMode`. The host persists a marker before each
 * provider call so that a session that dies mid-call leaves a durable "outcome unknown" record, and it
 * reconciles such markers against the workspace and GitHub before the next session repeats anything.
 */
export interface LoopHost {
  workId: string;
  /** Stamped on every provider and compaction call of this session so the work's cost can be summed. */
  link?: WorkCallLink;
  /** Persist an in-progress marker. If this throws the provider is not called. */
  beginStep(info: { seq: number; kind: "provider" | "compaction" | "tool"; sessionId: string; toolName?: string }): string;
  /** `completed` when the call returned; `unknown` when it threw (it may have partly run). */
  endStep(id: string, outcome: "completed" | "unknown"): void;
  /** Tools the host runs for the model. Without them no tools are offered. */
  tools?: LoopHostTools;
  /**
   * One record per tool call, after it ran (rfcclub/anima#883): its outcome and duration, so a degenerate session is
   * visible from the work store. Never receives the untrusted tool name beyond the host's own sanitising.
   */
  recordToolResult?(info: { stepId?: string; toolName: string; outcome: "ok" | "error" | "empty"; durationMs: number }): void;
  /** Optional advisory observation after a tool marker has been closed. */
  observeTool?(entry: { call: ProviderToolCall; result: string; iteration: number; completed: boolean }): Promise<{ warning?: string; warningKey?: string; clearWarningKey?: string; stop?: boolean }>;
  /** Markers still open from earlier sessions of this work, oldest first. */
  openSteps(): LoopHostStep[];
  /** Check what the open steps left behind and mark them verified; returns text for the model's first message. */
  reconcile(steps: LoopHostStep[], context: { stale: boolean; checkpoint: RunCheckpoint | null }): Promise<string>;
}

export interface LoopRunOptions {
  maxIterations?: number;
  permissionMode?: string;
  model?: string;
  onTurn?: (n: number, output: string, signal: LoopSignal) => void;
  signal?: AbortSignal;
  mailContext?: string;
  /** Text appended to the next continuation message, for example a notice that the session is nearly out of time. */
  windDown?: (iteration: number, lastIteration: number) => string | undefined;
  /** Write a checkpoint when the run ends for any reason other than `done` (rfcclub/anima#71). */
  checkpoints?: boolean;
  /** Continue from the latest open checkpoint for this agent and goal, if any. */
  resume?: boolean;
  /** Work-scoped recovery, step markers and signal-aware calls for the castle work loop. */
  host?: LoopHost;
  /**
   * Per-session context appended to the first message and kept out of the goal the checkpoint hashes
   * (rfcclub/anima#420): a refreshed substrate view must not read as a changed task on resume.
   */
  taskContext?: string;
  /** A work host's technical prompt; starts a new conversation while continuing its checkpoint. */
  cleanWorkPrompt?: { full: string; staticPrefix: string; staticHash: string };
  /** Allows the host to close the fresh work conversation without running agent memory hooks. */
  onWorkConversationStarted?: (sessionId: string) => void;
  now?: () => number;
  /**
   * Opt-in shadow observer for tool-output shaping (rfcclub/anima#1090). Called with the final result text of an
   * ordinary tool call; it is not awaited and cannot change what the model receives.
   */
  shadowToolOutput?: (info: { toolName: string; text: string; signal?: AbortSignal }) => void;
  /**
   * The handoff as its own task (owner, 2026-11-27). When `due()` turns true between turns, or the iteration limit
   * is reached, the run is not cut off: the turn in flight finishes, then the model gets up to `turns` more turns
   * in the same conversation, offered only `tools`, whose only job is the handoff note. After each of those turns
   * `check()` returns null once the note is usable, which ends the run, or the problem, which is sent back. A DONE
   * in these turns ends the handoff, never the work. The run then ends as `deadline` (time) or `max_reached`.
   */
  handoff?: {
    due: () => boolean;
    turns: number;
    prompt: string;
    tools: LoopHostTools;
    check: () => string | null;
  };
  /** Native two-model prewalk lifecycle (rfcclub/anima#276): walker reads/plans, executor edits. */
  prewalk?: {
    initialPhase: "walker" | "executor";
    walkerTools?: ProviderToolDefinition[];
    beforeToolCall?(call: ProviderToolCall, phase: "walker" | "executor"): { blockReason?: string; handleText?: string; ok?: boolean } | void;
    afterToolCall?(call: ProviderToolCall, phase: "walker" | "executor", text: string, ok: boolean): boolean;
    swapToExecutor(): Promise<{ provider: Provider; model: string; steering?: string } | null>;
    compactOnSettle?: boolean;
    onSettleCompactionError?(error: unknown): void;
  };
  /** Optional Agent Skills session manager (persists activated skills across loop iterations and compaction). */
  skillSession?: SkillSessionManager;
}

export interface LoopRunResult {
  iterations: number;
  exitReason: "done" | "max_reached" | "error" | "interrupted" | "blocked" | "deadline" | "tool_fault";
  interruptionSource?: "abort" | "sigint";
  checkpoint?: RunCheckpoint;
  /** Set when the run stopped on a rate-limit answer: how long the endpoint asked to wait, in ms (0 when it did not say). */
  rateLimitedMs?: number;
}

function turnsToSessionTurns(turns: TurnRecord[]): SessionTurn[] {
  return turns.map(t => ({ timestamp: t.ts, role: t.role, content: t.content, type: "turn" as const, sessionId: t.sessionId }));
}

export async function runLoopMode(
  agent: LoadedAgent,
  goal: string,
  provider: Provider,
  sessionManager: SessionManager,
  store: SessionStore,
  options: LoopRunOptions = {},
): Promise<LoopRunResult> {
  if (options.cleanWorkPrompt !== undefined && !options.host) throw new Error("clean work prompt requires a work host");
  const max = options.maxIterations ?? 10;
  const now = options.now ?? Date.now;
  const hash = goalHash(goal);
  const resolvedSkills = options.skillSession
    ? undefined
    : await resolveSkillSessionFromConfig(agent.config.skills);
  const skillSession = options.skillSession ?? resolvedSkills?.session;
  if (skillSession) {
    await skillSession.activateFromUserText(goal);
  }
  let currentMessage = goal;
  let interrupted = false;
  let interruptionSource: LoopRunResult["interruptionSource"];
  let first = 1;
  let resumedSessionId: string | undefined;
  let resumedRemaining = "";

  let resumedCheckpointId: string | undefined;
  let startFresh = false;
  if (options.host) {
    // Work-scoped recovery: found by work id, never hidden by a resumed flag, and a stale checkpoint is
    // reconciled and continued in a fresh session instead of being refused.
    const host = options.host;
    const checkpoint = options.resume ? store.getLatestRunCheckpointForWork(host.workId) : null;
    const steps = host.openSteps();
    if (checkpoint || steps.length > 0) {
      const session = checkpoint ? store.getSession(checkpoint.sessionId) : null;
      const stale = checkpoint !== null && (
        !session || (options.cleanWorkPrompt === undefined && Boolean(session.ended)) ||
        now() - Date.parse(checkpoint.createdAt) > STALE_AFTER_MS
      );
      const note = steps.length > 0 || stale || (checkpoint !== null && options.cleanWorkPrompt !== undefined)
        ? await host.reconcile(steps, { stale, checkpoint }) : "";
      const lines: string[] = [];
      if (checkpoint) {
        resumedCheckpointId = checkpoint.id;
        lines.push(buildResumeMessage(checkpoint, { includeGoal: options.cleanWorkPrompt === undefined }));
        if (options.cleanWorkPrompt !== undefined) {
          lines.push(checkpoint.goalHash !== hash
            ? `[goal changed] The current goal below supersedes all earlier goals, including any earlier <review>.\nCurrent work goal:\n${goal}`
            : `Current work goal:\n${goal}`);
        } else if (checkpoint.goalHash !== hash) {
          lines.push(`[goal changed] The current goal below supersedes the goal above, including any earlier <review>.\nCurrent work goal:\n${goal}`);
        }
        if (!stale) {
          if (options.cleanWorkPrompt === undefined) resumedSessionId = checkpoint.sessionId;
          first = checkpoint.iteration + 1;
          resumedRemaining = checkpoint.remaining;
        } else {
          startFresh = true;
        }
      } else {
        lines.push(goal);
      }
      if (steps.length > 0) {
        lines.push(
          `[recovery] An earlier session of this work stopped while ${steps.length === 1 ? "a step was" : `${steps.length} steps were`} in progress ` +
          `(${steps.map((step) => `${step.kind} ${step.seq}`).join(", ")}). Their outcome is unknown: they may have partly run. ` +
          "Do not repeat their side effects; verify what they changed first.",
        );
      }
      if (note) lines.push(`Reconciliation${stale ? " (the checkpoint is older than 24 hours)" : ""}: ${note}`);
      currentMessage = lines.join("\n");
    }
  } else if (options.resume) {
    const checkpoint = store.getLatestOpenRunCheckpoint(agent.name, hash);
    if (checkpoint) {
      const session = store.getSession(checkpoint.sessionId);
      if (!session || session.ended || now() - Date.parse(checkpoint.createdAt) > STALE_AFTER_MS) {
        // Close it so the next resume of this goal starts fresh instead of refusing forever.
        store.setRunCheckpointStatus(checkpoint.id, "expired");
        throw new Error(`stale checkpoint ${checkpoint.id}: created ${checkpoint.createdAt}, session ${session ? (session.ended ? "ended" : "open") : "missing"}`);
      }
      store.setRunCheckpointStatus(checkpoint.id, "resumed");
      resumedSessionId = checkpoint.sessionId;
      first = checkpoint.iteration + 1;
      resumedRemaining = checkpoint.remaining;
      currentMessage = buildResumeMessage(checkpoint);
    }
  }
  const last = first + max - 1;
  const initialHint = options.windDown?.(first - 1, last);
  if (initialHint) currentMessage += `\n\n${initialHint}`;
  // Context that changes between sessions of the same work never enters `goal` or its hash; it is only the first
  // message's tail. The checkpoint still records the stable goal.
  if (options.taskContext) currentMessage += `\n\n${options.taskContext}`;
  let remaining = resumedRemaining;

  const sigintHandler = () => { interrupted = true; interruptionSource ??= "sigint"; };
  const abortHandler = () => { interrupted = true; interruptionSource ??= "abort"; };
  process.on("SIGINT", sigintHandler);
  const cleanup = () => {
    process.off("SIGINT", sigintHandler);
    options.signal?.removeEventListener("abort", abortHandler);
  };

  if (options.signal?.aborted) abortHandler();
  else options.signal?.addEventListener("abort", abortHandler, { once: true });

  // Open session for this agent (a resumed run continues in the checkpoint's session)
  // A work keeps its own conversation (channel `work:<id>`), never the agent's shared loop session.
  const channel = options.host ? `work:${options.host.workId}` : "loop";
  const sessionId = options.cleanWorkPrompt !== undefined
    ? store.createSession(agent.name, channel).id
    : resumedSessionId ?? (startFresh ? sessionManager.newSession(agent.name, channel).id : sessionManager.openSession(agent.name, channel).id);
  if (options.cleanWorkPrompt !== undefined) {
    options.onWorkConversationStarted?.(sessionId);
    store.ensureMainBranch(sessionId);
  }

  let rateLimitedMs: number | undefined;
  const finish = (exitReason: LoopRunResult["exitReason"], iterations: number, stop?: { reason: StopReason; outcome: StepOutcome }): LoopRunResult => {
    cleanup();
    if (!stop && resumedCheckpointId && exitReason === "done") store.setRunCheckpointStatus(resumedCheckpointId, "done");
    if (!options.checkpoints || !stop) return { iterations, exitReason, ...(rateLimitedMs !== undefined ? { rateLimitedMs } : {}), ...(interruptionSource ? { interruptionSource } : {}) };
    const checkpoint = store.saveRunCheckpoint({
      agent: agent.name, sessionId, goal, goalHash: hash, stopReason: stop.reason, iteration: iterations,
      maxIterations: last, lastOutcome: stop.outcome, remaining, createdAt: new Date(now()).toISOString(),
      ...(options.host ? { workId: options.host.workId } : {}),
    });
    // The resumed checkpoint is consumed only now that its successor is durable.
    if (resumedCheckpointId) store.setRunCheckpointStatus(resumedCheckpointId, "resumed");
    return { iterations, exitReason, checkpoint, ...(rateLimitedMs !== undefined ? { rateLimitedMs } : {}), ...(interruptionSource ? { interruptionSource } : {}) };
  };

  let warnedAtIteration: number | undefined;
  // The handoff task's first and last iteration, and what ended the working part of the run.
  let handoffFrom: number | undefined;
  let handoffLast = 0;
  let handoffCause: "deadline" | "max_reached" = "deadline";
  let activeProvider = provider;
  let activeModel = options.model ?? agent.config.provider.model;
  let activePhase = options.prewalk?.initialPhase;
  let pendingSwap = false;
  let swappedToExecutor = false;
  let pendingSteering: string | undefined;
  const degenerate = emptyResultStreak();
  for (let i = first; ; i++) {
    if (handoffFrom === undefined) {
      const overLimit = i > last;
      if (options.handoff && (overLimit || options.handoff.due())) {
        handoffFrom = i;
        handoffLast = i + Math.max(1, options.handoff.turns) - 1;
        handoffCause = overLimit ? "max_reached" : "deadline";
        currentMessage = `${currentMessage}\n\n${options.handoff.prompt}`;
      } else if (overLimit) {
        break;
      }
    } else if (i > handoffLast) {
      return finish(handoffCause, i - 1, { reason: handoffCause, outcome: "completed" });
    }
    const inHandoff = handoffFrom !== undefined;
    const baseTools = inHandoff ? options.handoff!.tools : options.host?.tools;
    let turnTools = !inHandoff && baseTools && activePhase === "walker" && options.prewalk?.walkerTools?.length
      ? { ...baseTools, definitions: [...baseTools.definitions, ...options.prewalk.walkerTools] }
      : baseTools;
    if (!inHandoff && skillSession && skillSession.getCatalog().length > 0) {
      if (turnTools) {
        if (!turnTools.definitions.some((d) => d.name === ACTIVATE_SKILL_TOOL_NAME)) {
          turnTools = { ...turnTools, definitions: [...turnTools.definitions, ACTIVATE_SKILL_DEFINITION] };
        }
      } else {
        turnTools = {
          definitions: [ACTIVATE_SKILL_DEFINITION],
          execute: async (call) => (await executeActivateSkillTool(skillSession, call.arguments)).text,
          executeWithOutcome: (call) => executeActivateSkillTool(skillSession, call.arguments),
        };
      }
    }
    const turns = sessionManager.getTurns(sessionId);

    let output: string;
    let stepId: string | undefined;
    const toolCalls: ProviderToolCall[] = [];
    try {
      const { full: baseSys, staticPrefix, staticHash } = options.cleanWorkPrompt !== undefined
        ? options.cleanWorkPrompt
        : buildSystemPrompt(agent, {
          mode: (options.permissionMode as never) ?? agent.config.session.defaultMode,
          loop: true,
          // Gate on the provider that receives this turn: a prewalk swap can
          // replace a local walker with a remote executor between turns, and
          // the catalog must never follow the initial provider to a remote one.
          sharedKnowledgeCatalog: sharedKnowledgeCatalogText(activeProvider),
          provider: activeProvider,
        });
      const skillsSection = !inHandoff ? formatSkillsPromptSection(skillSession) : "";
      const sys = skillsSection ? `${baseSys}\n\n${skillsSection}` : baseSys;
      if (options.host) stepId = options.host.beginStep({ seq: i, kind: "provider", sessionId });
      const callLink = options.host?.link
        ? { ...options.host.link, ...(activePhase ? { phase: activePhase } : {}) }
        : undefined;
      const result = await activeProvider.query({
        agent: agent.name,
        sessionId,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(callLink ? { work: callLink } : {}),
        mode: (options.permissionMode as never) ?? agent.config.session.defaultMode,
        cwd: agent.roomDir,
        ...(turnTools ? { tools: turnTools.definitions } : {}),
        model: activeModel,
        system: sys,
        cachePrefix: staticPrefix,
        staticHash,
        ...(options.cleanWorkPrompt !== undefined
          ? { promptCacheKey: headlessCacheKey(staticPrefix, turnTools?.definitions ?? []) } : {}),
        messages: buildSessionMessagesFromTurns(turns, currentMessage, options.mailContext, store.getSummary(sessionId)?.summary),
      });

      if (isAsyncGen(result)) {
        const parts: string[] = [];
        for await (const chunk of result) {
          if (chunk.type === "text") parts.push(chunk.content ?? "");
          else if ((chunk.type === "tool_call" || chunk.type === "tool_use") && (chunk.tool_call ?? chunk.tool_use)) toolCalls.push((chunk.tool_call ?? chunk.tool_use)!);
        }
        output = parts.join("");
      } else {
        const r = result as ProviderResponse;
        output = responseContent(r);
        if (r.tool_calls) toolCalls.push(...r.tool_calls);
      }
      if (stepId) options.host!.endStep(stepId, "completed");
    } catch (err) {
      if (stepId) {
        try { options.host!.endStep(stepId, "unknown"); } catch { /* the marker stays open, which is the safe state */ }
      }
      options.onTurn?.(i, String(err), { type: "none", reason: String(err) });
      // The provider may have acted before failing, so this step's outcome is unknown.
      rateLimitedMs = !interrupted && isRateLimitFailure(err) ? (err as ProviderError).retryAfterMs ?? 0 : undefined;
      return finish("error", i, { reason: interrupted ? "interrupted" : classifyStopError(err), outcome: "unknown" });
    }

    // Host-run tools: each call has its own marker, runs one after another, and its result goes into the next message.
    let toolResults = "";
    const progressWarnings = new Map<string, string>();
    let progressStop = false;
    const hostTools = turnTools;
    if (hostTools && toolCalls.length > 0) {
      const sections: string[] = [];
      for (const toolCall of toolCalls) {
        if (interrupted) break;
        // Working time ran out during this turn: the remaining ordinary calls (publish included) are not run.
        // The handoff turns that follow get only the handoff tools.
        if (!inHandoff && options.handoff?.due()) {
          sections.push(`#${toolCall.id} ${toolCall.name}\nnot run: working time is over`);
          continue;
        }
        let toolStep: string | undefined;
        let text: string;
        let rawResult: string | undefined;
        let completed = false;
        const callStartedAt = now();
        const recordResult = (outcome: "ok" | "error" | "empty") => {
          if (!toolStep || !options.host!.recordToolResult) return;
          try {
            options.host!.recordToolResult({ stepId: toolStep, toolName: toolCall.name, outcome, durationMs: Math.max(0, now() - callStartedAt) });
          } catch {
            // Observability must not change the session's result.
          }
        };
        if (!inHandoff && skillSession && toolCall.name === ACTIVATE_SKILL_TOOL_NAME) {
          try {
            toolStep = options.host?.beginStep({ seq: i, kind: "tool", sessionId, toolName: toolCall.name });
            const outcome = await executeActivateSkillTool(skillSession, toolCall.arguments);
            text = outcome.text;
            if (toolStep) options.host!.endStep(toolStep, "completed");
            recordResult(outcome.text.trim() === "" ? "empty" : "ok");
          } catch (error) {
            text = `Error: ${error instanceof Error ? error.message : String(error)}`;
            recordResult("error");
            if (toolStep) {
              try { options.host!.endStep(toolStep, "unknown"); } catch { /* left open */ }
            }
          }
          sections.push(`#${toolCall.id} ${toolCall.name} ${toolCall.arguments.slice(0, 300)}\n${text}`);
          continue;
        }
        const preDecision = !inHandoff && activePhase ? options.prewalk?.beforeToolCall?.(toolCall, activePhase) : undefined;
        if (preDecision?.handleText !== undefined) {
          try {
            toolStep = options.host!.beginStep({ seq: i, kind: "tool", sessionId, toolName: toolCall.name });
            text = capToolResult(preDecision.handleText);
            options.host!.endStep(toolStep, "completed");
            recordResult(preDecision.ok === false ? "error" : "ok");
            if (preDecision.ok !== false && activePhase && options.prewalk?.afterToolCall?.(toolCall, activePhase, text, true)) {
              pendingSwap = true;
            }
          } catch (error) {
            text = `Error: ${error instanceof Error ? error.message : String(error)}`;
            if (toolStep) {
              try { options.host!.endStep(toolStep, "unknown"); } catch { /* left open */ }
            }
          }
        } else if (preDecision?.blockReason) {
          text = `Error: ${preDecision.blockReason}`;
        } else {
          try {
            toolStep = options.host!.beginStep({ seq: i, kind: "tool", sessionId, toolName: toolCall.name });
            let ok = true;
            if (hostTools.executeWithOutcome) {
              const outcome = await hostTools.executeWithOutcome(toolCall, options.signal);
              rawResult = outcome.text;
              text = capToolResult(rawResult);
              ok = outcome.ok;
            } else {
              rawResult = await hostTools.execute(toolCall, options.signal);
              text = capToolResult(rawResult);
              const trimmed = text.trim();
              ok = !/^Error:/i.test(trimmed) && !/(?:^|\n)(?:\[exit code [1-9]\d*\]|\[timed out after \d+s and stopped\]|\[aborted:[^\n]*\])$/.test(trimmed);
            }
            options.host!.endStep(toolStep, "completed");
            completed = true;
            recordResult(ok ? (text.trim() === "" ? "empty" : "ok") : "error");
            if (!inHandoff && activePhase && options.prewalk?.afterToolCall?.(toolCall, activePhase, text, ok)) {
              pendingSwap = true;
            }
          } catch (error) {
            text = `Error: ${error instanceof Error ? error.message : String(error)}`;
            recordResult("error");
            if (toolStep) {
              try { options.host!.endStep(toolStep, "unknown"); } catch { /* left open */ }
            }
          }
        }
        if (!inHandoff) degenerate.observe(toolCall.name, text);
        if (!inHandoff && options.shadowToolOutput && rawResult !== undefined) {
          try { options.shadowToolOutput({ toolName: toolCall.name, text: rawResult, signal: options.signal }); } catch { /* advisory only */ }
        }
        sections.push(`#${toolCall.id} ${toolCall.name} ${toolCall.arguments.slice(0, 300)}\n${text}`);
        // Handoff is a separate, bounded task: ordinary loop enforcement must not interrupt its note.
        if (inHandoff) continue;
        try {
          const progress = await options.host?.observeTool?.({ call: toolCall, result: rawResult ?? text, iteration: i, completed });
          if (progress?.clearWarningKey !== undefined) progressWarnings.delete(progress.clearWarningKey);
          if (progress?.warning) {
            progressWarnings.set(progress.warningKey ?? "", progress.warning);
            warnedAtIteration ??= i;
          }
          // Never stop until the warning appeared in the message for a subsequent provider turn.
          if (progress?.stop && warnedAtIteration !== undefined && i > warnedAtIteration) {
            progressStop = true;
            break;
          }
        } catch {
          // Telemetry is advisory and must not turn a completed tool into a failure.
        }
      }
      toolResults = sections.join("\n\n");
    }

    sessionManager.appendTurn(sessionId, "user", currentMessage);
    sessionManager.appendTurn(sessionId, "assistant", toolCalls.length > 0 && hostTools
      ? `${output}\n[tool calls: ${toolCalls.map((c) => c.name).join(", ")}]`
      : output);

    const signal = parseLoopSignal(output);
    if (signal.type === "loop") remaining = signal.reason;
    options.onTurn?.(i, output, signal);

    // Several consecutive calls across different tools returned nothing: no tool can serve this session, so stop it
    // now and let the lane try the fallback provider rather than run the whole session out (rfcclub/anima#883).
    if (!inHandoff && toolCalls.length > 0 && degenerate.degenerate()) {
      remaining = `the ${EMPTY_TOOL_RESULT_STREAK} most recent tool calls returned empty output`;
      return finish("tool_fault", i, { reason: "tool_fault", outcome: "completed" });
    }

    if (interrupted) {
      return finish("interrupted", i, { reason: "interrupted", outcome: "completed" });
    }
    if (progressStop) {
      remaining = "repeated unchanged tool call after progress warning";
      return finish("blocked", i, { reason: "blocked", outcome: "completed" });
    }

    if (inHandoff) {
      // Only the note counts here: DONE, LOOP or silence end the handoff once the note is usable, and a problem is sent back.
      const problem = options.handoff!.check();
      if (problem === null || signal.type === "done" || i >= handoffLast) {
        return finish(handoffCause, i, { reason: handoffCause, outcome: "completed" });
      }
      currentMessage = `${toolResults ? `Tool results:\n${toolResults}\n\n` : ""}The handoff note is not usable yet: ${problem}. ` +
        `Fix it with the tools you have (${options.handoff!.tools.definitions.map((d) => d.name).join(", ")}).`;
      continue;
    }

    // A done signal that came with tool calls is not final: the results have not been seen yet.
    if (signal.type === "done" && !toolResults) {
      const blocker = options.cleanWorkPrompt !== undefined && /^blocked\s*:/i.test(signal.reason)
        ? signal.reason.replace(/^blocked\s*:\s*/i, "").replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 500) || "unspecified blocker"
        : "";
      // A worker reporting that its tools return nothing is describing a broken model/provider, not a blocked task
      // (rfcclub/anima#883): the work must reach a fallback session instead of being blocked on its say-so.
      if (blocker && REPORTED_EMPTY_TOOL_RESULTS.test(blocker)) {
        remaining = blocker;
        return finish("tool_fault", i, { reason: "tool_fault", outcome: "completed" });
      }
      if (blocker) {
        remaining = blocker;
        return finish("blocked", i, { reason: "blocked", outcome: "completed" });
      }
      if (options.prewalk?.compactOnSettle && activePhase === "executor" && swappedToExecutor) {
        const settleTurns = sessionManager.getTurns(sessionId);
        if (settleTurns.length > 0) {
          const settleStep = options.host?.beginStep({ seq: i, kind: "compaction", sessionId });
          try {
            const settleLink = options.host?.link ? { ...options.host.link, phase: activePhase } : undefined;
            const settled = await compactOverThreshold({
              store,
              sessionId,
              agent: agent.name,
              provider: activeProvider,
              model: activeModel,
              branching: agent.config.contextManagement?.mode === "branching",
              ...(settleLink ? { work: settleLink } : {}),
            });
            if (settled.status === "failed") throw new Error("settle compaction failed");
            if (settleStep) options.host!.endStep(settleStep, "completed");
          } catch (err) {
            if (settleStep) {
              try { options.host!.endStep(settleStep, "unknown"); } catch { /* left open */ }
            }
            try { options.prewalk?.onSettleCompactionError?.(err); } catch { /* error logging must not fail done */ }
          }
        }
      }
      return finish("done", i);
    }

    if (pendingSwap && activePhase === "walker" && options.prewalk) {
      pendingSwap = false;
      try {
        const swapped = await options.prewalk.swapToExecutor();
        if (swapped) {
          activeProvider = swapped.provider;
          activeModel = swapped.model;
          activePhase = "executor";
          swappedToExecutor = true;
          pendingSteering = swapped.steering;
        }
      } catch {
        // Swap failure keeps walker active cleanly; caller persists prewalk-swap-failed event.
      }
    }

    // Compact if needed
    const compaction = sessionManager.checkCompaction(sessionId);
    if (compaction.needed) {
      const currentTurns = sessionManager.getTurns(sessionId);
      const compactLink = options.host?.link
        ? { ...options.host.link, ...(activePhase ? { phase: activePhase } : {}) }
        : undefined;
      const compactionStep = keptTailStart(currentTurns) > 0
        ? options.host?.beginStep({ seq: i, kind: "compaction", sessionId })
        : undefined;
      let compacted: Awaited<ReturnType<typeof compactOverThreshold>>;
      try {
        compacted = await compactOverThreshold({
          store,
          sessionId,
          agent: agent.name,
          provider: activeProvider,
          model: activeModel,
          branching: agent.config.contextManagement?.mode === "branching",
          ...(compactLink ? { work: compactLink } : {}),
        });
      } catch (error) {
        if (compactionStep) {
          try { options.host!.endStep(compactionStep, "unknown"); } catch { /* left open */ }
        }
        throw error;
      }
      if (compactionStep) {
        try { options.host!.endStep(compactionStep, compacted.status === "failed" ? "unknown" : "completed"); } catch { /* left open */ }
      }
      // Size compaction is needed but did not happen: another request would grow the prompt past the window (#1488).
      // Stop like a limit stop, so the work is handed off and requeued.
      if (compacted.status === "failed" || compacted.retryWait) {
        return finish("max_reached", i, { reason: "max_reached", outcome: "completed" });
      }
    }

    // Build continuation prompt for next iteration
    const reason = signal.reason || "continuing";
    currentMessage = toolResults
      ? `[loop:${i}/${last}] Tool results:\n${toolResults}\n\nContinue. Previous step: ${reason}`
      : `[loop:${i}/${last}] Continue. Previous step: ${reason}`;
    if (pendingSteering) {
      currentMessage += `\n\n${pendingSteering}`;
      pendingSteering = undefined;
    }
    if (progressWarnings.size) currentMessage += `\n\n${[...progressWarnings.values()].join("\n\n")}`;
    const hint = options.windDown?.(i, last);
    if (hint) currentMessage += `\n\n${hint}`;
  }

  return finish("max_reached", last, { reason: "max_reached", outcome: "completed" });
}
