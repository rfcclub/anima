import type {
  Provider, ProviderChunk, ProviderMessage, ProviderPermissionHandler, ProviderRequest,
  ProviderResponse, ProviderTool, ProviderToolCall, ProviderToolDefinition,
} from "../providers/interface";
import type { SkillCatalog } from "../skills/activation";
import type { SkillSessionManager } from "../skills";
import { isAsyncGenerator } from "../utils/async-generator";
import { shouldRetryProviderQuery } from "../providers/transient-retry";
import { executeTool, redactCommand, type BackgroundJobHooks, type BashProcessHandle, type ExecuteToolOptions } from "../tools/executor";
import {
  ASYNC_ELIGIBLE_TOOLS, AsyncToolRegistry, formatLateResults,
  type AsyncCallOutcome, type AsyncJobRecord, type AsyncToolJobs, type AsyncToolLimits,
} from "./async-tool-jobs";
import { ACTIVATE_SKILL_TOOL_NAME, executeActivateSkillTool } from "./skill-tool";

export type TurnEvent =
  | { type: "text-delta"; content: string }
  | { type: "tool-call"; call: ProviderToolCall; iteration: number }
  | { type: "tool-result"; call: ProviderToolCall; result: string; iteration: number; blocked: boolean }
  | { type: "provider-chunk"; chunk: ProviderChunk }
  | { type: "tools-disabled"; calls: ProviderToolCall[] }
  | { type: "async-result"; jobs: AsyncJobRecord[]; iteration: number }
  | { type: "done"; response: ProviderResponse }
  | { type: "error"; error: unknown };

/** Execution only: turn preparation, finalization and MCP lifetime belong to the caller. */
export interface TurnContext {
  provider: Provider;
  messages: ProviderMessage[];
  tools: Array<ProviderToolDefinition | ProviderTool>;
  policy: ExecuteToolOptions["policy"];
  agentName: string;
  cwd: string;
  sessionId?: string;
  mode: ProviderRequest["mode"];
  model?: string;
  /** Reasoning effort asked for this turn; forwarded on every provider query of the turn. */
  reasoningEffort?: string;
  system?: string;
  cachePrefix?: string;
  staticHash?: string;
  signal?: AbortSignal;
  /** Backoff before the first retry of a transiently failed provider query (#1324); tests shorten it. */
  providerRetryBackoffMs?: number;
  memoryStore?: ExecuteToolOptions["memoryStore"];
  /** Skills this turn served as catalog lines; the executor answers their activation. */
  skillCatalog?: SkillCatalog;
  contextEngine?: ExecuteToolOptions["contextEngine"];
  webChatClient?: ExecuteToolOptions["webChatClient"];
  backgroundJobs?: ExecuteToolOptions["backgroundJobs"];
  skillSession?: SkillSessionManager;
  /**
   * Opt-in asynchronous tool calls (#1469). Absent: every call runs one after another, as before. Jobs belong to
   * `ownerId` (the chat id where there is a chat, otherwise the session id). Only a chat owner, one whose
   * `backgroundJobs` can adopt a process, lets a bash job outlive the turn; elsewhere the turn waits a bounded time,
   * then cancels the job and reports the outcome.
   */
  asyncTools?: { registry?: AsyncToolRegistry; ownerId?: string; limits?: Partial<AsyncToolLimits> };
  /** Opt-in pinned tool surface: grants are rechecked on every call, even for a pinned tool. */
  toolSurface?: { authorize(name: string): "offered" | "expanded" | "denied"; tools: TurnContext["tools"] };
  guard?: ProviderPermissionHandler;
  mcpManager?: {
    getTools(): ProviderTool[];
    callTool(name: string, input: Record<string, unknown>): Promise<unknown>;
  };
  limits: { maxIterations: number };
  /** Compatibility differences are explicit; changing them requires a behavior-change intent. */
  surface?: { kind: "stream"; disableTools?: boolean } | {
    kind: "talk"; first: ProviderResponse; onRoundError?: (round: number, error: unknown) => void;
  };
  /** Trusted legacy talk adapter seam. Production callers use the real executor below. */
  execute?: (call: ProviderToolCall) => Promise<string>;
  onEvent?: (event: TurnEvent) => void;
}

/** The skill name an activation call asks for, or undefined when the arguments are unusable. */
function skillNameArg(raw: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const name = (parsed as Record<string, unknown>).name;
    return typeof name === "string" && name.trim().length > 0 ? name.trim() : undefined;
  } catch {
    return undefined;
  }
}

const TOOL_CAP_WRAPUP = "The tool-call limit for this turn is reached and tools are now off. Reply with no tool calls: "
  + "state what you checked, what you did not check, and your findings so far. Give a verdict only if you already have one, "
  + "and say it is provisional.";

/** One sequential execution loop for response, stream and CLI talk adapters. */
export class TurnRunner {
  async *run(context: TurnContext): AsyncGenerator<TurnEvent> {
    const messages = [...context.messages];
    const mcpToolNames = new Set(context.mcpManager?.getTools().map((tool) => tool.name) ?? []);
    const activateSkillOffered = context.tools.some((tool) => tool.name === ACTIVATE_SKILL_TOOL_NAME);
    const emit = (event: TurnEvent): TurnEvent => { context.onEvent?.(event); return event; };
    const surface = context.surface;
    const toolsDisabled = surface?.kind === "stream" && Boolean(surface.disableTools);
    let toolsDisabledAfterBackground = false;
    const talk = surface?.kind === "talk";
    const jobs: AsyncToolJobs | undefined = context.asyncTools && !toolsDisabled
      ? (context.asyncTools.registry ?? new AsyncToolRegistry(context.asyncTools.limits))
        .forOwner(context.asyncTools.ownerId ?? context.sessionId ?? context.agentName)
      : undefined;
    const deliverLate = (iteration: number): TurnEvent | undefined => {
      const late = jobs?.drainFinished() ?? [];
      if (late.length === 0) return undefined;
      // Untrusted tool output as a new entry, never a second result for one call id and never the user role.
      messages.push({ role: "system", content: formatLateResults(late) });
      return emit({ type: "async-result", jobs: late, iteration });
    };
    let lastResponse: ProviderResponse | undefined;
    const runCall = (call: ProviderToolCall, signal: AbortSignal | undefined, backgroundJobs: BackgroundJobHooks | undefined) =>
      context.execute ? context.execute(call) : executeTool(call, {
        cwd: context.cwd, agentName: context.agentName, sessionId: context.sessionId,
        signal, webChatClient: context.webChatClient,
        memoryStore: context.memoryStore, contextEngine: context.contextEngine, policy: context.policy,
        skillCatalog: context.skillCatalog, backgroundJobs,
      });
    const jobTool = async (call: ProviderToolCall): Promise<string> => {
      if (!jobs) return `Error: unknown tool: ${call.name}`;
      if (call.name === "background_jobs_cancel") return jobs.cancel(jobIdArg(call.arguments));
      if (call.name === "background_jobs_list") {
        let chat: unknown[] = [];
        try { chat = (JSON.parse(context.backgroundJobs?.list() ?? "{}") as { jobs?: unknown[] }).jobs ?? []; } catch {}
        return JSON.stringify({ jobs: [...jobs.list(), ...chat] });
      }
      const args = jobArgs(call.arguments);
      const ids = Array.isArray(args.job_ids) ? args.job_ids.filter((id): id is string => typeof id === "string") : undefined;
      const seconds = typeof args.max_seconds === "number" ? args.max_seconds : undefined;
      await jobs.wait(ids, seconds === undefined ? undefined : seconds * 1000, context.signal);
      const done = jobs.drainFinished();
      const lost = (ids ?? []).filter((id) => !jobs.has(id) && !done.some((job) => job.id === id));
      const parts = [
        ...(done.length > 0 ? [formatLateResults(done)] : []),
        ...(jobs.list().length > 0 ? [`Still running: ${jobs.list().map((job) => job.id).join(", ")}`] : []),
        ...lost.map((id) => `Job ${id} is not known here. It was lost, not finished.`),
      ];
      return parts.join("\n\n") || "No jobs are running.";
    };
    /** Starts a run of eligible calls together; results come back in call order. */
    async function* runEligibleGroup(group: ProviderToolCall[], iteration: number): AsyncGenerator<TurnEvent> {
      type Slot = { call: ProviderToolCall; blocked?: string; started?: Promise<AsyncCallOutcome> };
      const slots: Slot[] = [];
      for (const call of group) {
        yield emit({ type: "tool-call", call, iteration });
        if (context.toolSurface && context.toolSurface.authorize(call.name) === "denied") {
          slots.push({ call, blocked: "Error: tool blocked — not granted" }); continue;
        }
        if (context.guard) {
          let input: Record<string, unknown> = {};
          try { input = JSON.parse(call.arguments); } catch {}
          const decision = await context.guard(call.name, input);
          if (!decision.allow) {
            slots.push({ call, blocked: `Error: tool blocked — ${decision.message ?? "not allowed"}` }); continue;
          }
        }
        const meta: { handle?: BashProcessHandle; command?: string; startedAt?: number } = {};
        const hooks: BackgroundJobHooks | undefined = call.name === "bash"
          ? {
            runBash: async ({ command, start }) => {
              const handle = start();
              if ("error" in handle) return handle.error;
              Object.assign(meta, { handle, command, startedAt: Date.now() });
              return (await handle.promise).output;
            },
            list: () => context.backgroundJobs?.list() ?? JSON.stringify({ jobs: [] }),
            cancel: async (id) => context.backgroundJobs?.cancel(id) ?? "Error: no such job.",
          }
          : context.backgroundJobs;
        const started = jobs!.start({
          callId: call.id, tool: call.name, label: redactCommand(`${call.name} ${call.arguments}`).slice(0, 200),
          run: (signal) => runCall(call, signal, hooks),
          onStop: () => meta.handle?.kill(),
          handOver: () => meta.handle && meta.command !== undefined
            ? context.backgroundJobs?.adopt?.({ command: meta.command, handle: meta.handle, startedAt: meta.startedAt ?? Date.now() })
            : undefined,
        }, context.signal);
        slots.push({ call, started });
      }
      for (const slot of slots) {
        let text: string;
        if (slot.blocked !== undefined) text = slot.blocked;
        else if (slot.started) text = (await slot.started).text;
        else text = await runCall(slot.call, context.signal, context.backgroundJobs); // window full: one after another
        yield emit({ type: "tool-result", call: slot.call, result: text, iteration, blocked: slot.blocked !== undefined });
        messages.push({ role: "tool", tool_call_id: slot.call.id, content: text });
      }
    }
    let limitWarned = false;
    // At most 10 rounds left, but never before a third of the rounds are used.
    const limitWarnAt = Math.min(10, context.limits.maxIterations - Math.ceil(context.limits.maxIterations / 3));
    try {
      for (let iteration = 0; iteration < context.limits.maxIterations + (talk ? 1 : 0); iteration++) {
        if (context.signal?.aborted) {
          if (lastResponse) { yield emit({ type: "done", response: lastResponse }); return; }
          throw new Error("the turn was aborted before the provider was called");
        }
        if (iteration > 0) { const late = deliverLate(iteration); if (late) yield late; }
        if (!limitWarned && iteration > 0 && iteration < context.limits.maxIterations && context.limits.maxIterations - iteration <= limitWarnAt) {
          limitWarned = true;
          messages.push({ role: "system", content: `[limit] ${context.limits.maxIterations - iteration} tool rounds remain in this turn. Stop investigating now: send anything that must be sent and answer with what you have.` });
        }
        const queryContext = toolsDisabledAfterBackground
          ? {
            ...context,
            tools: [],
            toolSurface: undefined,
            ...(surface?.kind === "stream" ? { surface: { ...surface, disableTools: true } } : {}),
          }
          : context;
        let response: ProviderResponse;
        try {
          response = talk && iteration === 0 ? surface.first : yield* queryTurn(queryContext, messages, emit);
        } catch (error) {
          // Talk historically recovers only post-tool query failures, never execution failures.
          if (!talk || !lastResponse) throw error;
          surface.onRoundError?.(iteration, error);
          yield emit({ type: "done", response: lastResponse }); return;
        }
        lastResponse = response;
        if (!response.tool_calls?.length || context.signal?.aborted || (talk && iteration >= context.limits.maxIterations)) {
          if (jobs && !context.signal?.aborted && jobs.mustSettleBeforeEnd()) {
            // A turn never ends silently with jobs pending: wait, hand over or cancel, then report.
            const settled = await jobs.settleAtTurnEnd(context.signal);
            const note = [
              ...(settled.outcomes.length > 0 ? [formatLateResults(settled.outcomes)] : []),
              ...settled.handedOver.map((job) => `Job ${job.id} (${job.tool}) is still running. ${job.output ?? ""}`),
            ].join("\n\n");
            if (note) {
              const canContinue = iteration + 1 < context.limits.maxIterations + (talk ? 1 : 0);
              if (canContinue && !response.tool_calls?.length) {
                messages.push({ role: "assistant", content: response.message.content ?? "" });
                messages.push({ role: "system", content: note });
                if (settled.outcomes.length > 0) yield emit({ type: "async-result", jobs: settled.outcomes, iteration });
                continue;
              }
              const text = typeof response.message.content === "string" ? response.message.content : "";
              yield emit({
                type: "done",
                response: { ...response, message: { ...response.message, content: `${text}\n\n[Asynchronous jobs at the end of the turn]\n${note}`.trim() } },
              });
              return;
            }
          }
          yield emit({ type: "done", response }); return;
        }
        if ((surface?.kind === "stream" && surface.disableTools) || toolsDisabledAfterBackground) {
          yield emit({ type: "tools-disabled", calls: response.tool_calls });
          yield emit({ type: "done", response }); return;
        }
        messages.push({
          role: "assistant", content: surface?.kind === "stream" ? response.message.content || null : response.message.content ?? null,
          tool_calls: response.tool_calls.map((tc) => ({
            id: tc.id, type: "function" as const,
            function: { name: tc.name, arguments: tc.arguments },
          })),
        });
        const batch = response.tool_calls;
        for (let index = 0; index < batch.length; index++) {
          const call = batch[index]!;
          if (context.signal?.aborted) break;
          if (toolsDisabledAfterBackground) {
            const skipped = "Skipped: turn yielded to a background job.";
            messages.push({ role: "tool", tool_call_id: call.id, content: skipped });
            yield emit({ type: "tool-result", call, result: skipped, iteration, blocked: true });
            continue;
          }
          if (jobs && isAsyncEligible(call, mcpToolNames)) {
            let last = index;
            while (last + 1 < batch.length && isAsyncEligible(batch[last + 1]!, mcpToolNames)) last++;
            yield* runEligibleGroup(batch.slice(index, last + 1), iteration);
            index = last;
            continue;
          }
          yield emit({ type: "tool-call", call, iteration });
          if (context.signal?.aborted) break;
          const requestedSkill = call.name === ACTIVATE_SKILL_TOOL_NAME ? skillNameArg(call.arguments) : undefined;
          const servedBySession = Boolean(
            context.skillSession && requestedSkill && context.skillSession.hasSkill(requestedSkill),
          );
          // A served catalog line whose body the executor can read stays for the
          // executor; only names the discovered session knows are answered here.
          if (context.skillSession && !toolsDisabled && activateSkillOffered && call.name === ACTIVATE_SKILL_TOOL_NAME
            && (servedBySession || !context.skillCatalog || !requestedSkill)) {
            const outcome = await executeActivateSkillTool(context.skillSession, call.arguments);
            yield emit({ type: "tool-result", call, result: outcome.text, iteration, blocked: false });
            messages.push({ role: "tool", tool_call_id: call.id, content: outcome.text });
            continue;
          }
          if (context.toolSurface && context.toolSurface.authorize(call.name) === "denied") {
            const result = "Error: tool blocked — not granted";
            messages.push({ role: "tool", tool_call_id: call.id, content: result });
            yield emit({ type: "tool-result", call, result, iteration, blocked: true });
            continue;
          }
          if (context.guard) {
            let input: Record<string, unknown> = {};
            try { input = JSON.parse(call.arguments); } catch {}
            const decision = await context.guard(call.name, input);
            if (context.signal?.aborted) break;
            if (!decision.allow) {
              const result = `Error: tool blocked — ${decision.message ?? "not allowed"}`;
              messages.push({ role: "tool", tool_call_id: call.id, content: result });
              yield emit({ type: "tool-result", call, result, iteration, blocked: true });
              continue;
            }
          }
          let result: string;
          if (jobs && (call.name === "background_jobs_wait" || call.name === "background_jobs_list"
            || (call.name === "background_jobs_cancel" && jobIdArg(call.arguments).startsWith("aj_")))) {
            result = await jobTool(call);
          } else if (context.mcpManager && mcpToolNames.has(call.name)) {
            let input: Record<string, unknown> = {};
            try { input = JSON.parse(call.arguments); } catch {}
            result = formatMcpToolResult(await context.mcpManager.callTool(call.name, input));
          } else {
            result = context.execute ? await context.execute(call) : await executeTool(call, {
              cwd: context.cwd, agentName: context.agentName, sessionId: context.sessionId,
              signal: context.signal, webChatClient: context.webChatClient,
              memoryStore: context.memoryStore, contextEngine: context.contextEngine, policy: context.policy,
              skillCatalog: context.skillCatalog,
              backgroundJobs: context.backgroundJobs,
              onBackgroundStarted: () => { toolsDisabledAfterBackground = true; },
            });
          }
          yield emit({ type: "tool-result", call, result, iteration, blocked: false });
          messages.push({ role: "tool", tool_call_id: call.id, content: result });
        }
      }
      if (talk) {
        yield emit({ type: "done", response: lastResponse ?? surface.first }); return;
      }
      if (context.signal?.aborted) {
        if (lastResponse) { yield emit({ type: "done", response: lastResponse }); return; }
        throw new Error("the turn was aborted before the provider was called");
      }
      // Cap reached: one last round without tools, so the work already read is reported, not lost.
      const limit = context.limits.maxIterations;
      const marker = `[INCOMPLETE: the tool-call limit of ${limit} was reached; this is not a verdict or approval.]`;
      // Jobs still pending at the cap are settled and reported, never cancelled silently.
      let jobNote = "";
      if (jobs && jobs.mustSettleBeforeEnd()) {
        const settled = await jobs.settleAtTurnEnd(context.signal);
        jobNote = [
          ...(settled.outcomes.length > 0 ? [formatLateResults(settled.outcomes)] : []),
          ...settled.handedOver.map((job) => `Job ${job.id} (${job.tool}) is still running. ${job.output ?? ""}`),
        ].join("\n\n");
        if (settled.outcomes.length > 0) yield emit({ type: "async-result", jobs: settled.outcomes, iteration: limit });
        if (jobNote) messages.push({ role: "system", content: jobNote });
      }
      messages.push({ role: "user", content: TOOL_CAP_WRAPUP });
      let wrapUp: ProviderResponse | undefined;
      try {
        wrapUp = yield* queryTurn(
          { ...context, tools: [], toolSurface: undefined, surface: { kind: "stream", disableTools: true } }, messages, emit,
        );
      } catch (wrapUpError) {
        if (context.signal?.aborted) throw wrapUpError;
      }
      const body = typeof wrapUp?.message.content === "string" ? wrapUp.message.content.trim() : "";
      const text0 = body ? `${marker}\n\n${body}` : `${marker} Nothing was reported before the limit.`;
      const text = jobNote ? `${text0}\n\n[Asynchronous jobs at the end of the turn]\n${jobNote}` : text0;
      const base: ProviderResponse = wrapUp ?? lastResponse ?? { message: { role: "assistant", content: "" }, tool_calls: [] };
      yield emit({ type: "done", response: { ...base, tool_calls: [], message: { ...base.message, content: text } } });
      return;
    } catch (error) {
      yield emit({ type: "error", error });
    } finally {
      jobs?.cancelAll();
    }
  }
}

function isAsyncEligible(call: ProviderToolCall, mcpToolNames: Set<string>): boolean {
  return ASYNC_ELIGIBLE_TOOLS.includes(call.name) && !mcpToolNames.has(call.name);
}

function jobArgs(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function jobIdArg(raw: string): string {
  const id = jobArgs(raw).job_id;
  return typeof id === "string" ? id.trim() : "";
}

/**
 * One provider query of the turn, sent again after a typed transient failure (an HTTP 5xx) while nothing of its
 * response has been emitted, the turn is not cancelled and the retry cap is not spent (#1324). Only this model call
 * is repeated, with the same messages, so tool calls that already completed are never replayed. The talk surface's
 * provider is the CLI's own query, which retries itself, so it is not retried again here.
 */
async function* queryTurn(
  context: TurnContext, messages: ProviderMessage[], emit: (event: TurnEvent) => TurnEvent,
): AsyncGenerator<TurnEvent, ProviderResponse> {
  for (let attempt = 0; ; attempt += 1) {
    let emitted = false;
    const tracked = (event: TurnEvent): TurnEvent => { emitted = true; return emit(event); };
    try {
      return yield* queryTurnOnce(context, messages, tracked);
    } catch (error) {
      if (context.surface?.kind === "talk") throw error;
      const retry = await shouldRetryProviderQuery(error, attempt, {
        signal: context.signal,
        emitted: () => emitted,
        ...(context.providerRetryBackoffMs !== undefined ? { backoffMs: context.providerRetryBackoffMs } : {}),
      });
      if (!retry) throw error;
    }
  }
}

/** Native chunks remain transport events, distinct from fatal execution errors. */
async function* queryTurnOnce(
  context: TurnContext, messages: ProviderMessage[], emit: (event: TurnEvent) => TurnEvent,
): AsyncGenerator<TurnEvent, ProviderResponse> {
  const result = context.provider.query({
    agent: context.agentName, sessionId: context.sessionId, mode: context.mode,
    cwd: context.cwd, model: context.model, system: context.system,
    ...(context.reasoningEffort ? { reasoningEffort: context.reasoningEffort } : {}),
    cachePrefix: context.cachePrefix, staticHash: context.staticHash,
    messages, tools: liveTools(context).length > 0 ? liveTools(context) : undefined,
    canUseTool: context.guard, signal: context.signal,
  });
  if (context.surface?.kind === "stream") {
    let rawText = "";
    const calls: ProviderToolCall[] = [];
    let usage: ProviderResponse["usage"];
    // Inspect the original query return, just like the former streamProviderQuery.
    if (isAsyncGenerator<ProviderChunk>(result)) {
      for await (const chunk of result) {
        if (!(context.surface.disableTools && chunk.type === "tool_call")) {
          yield emit({ type: "provider-chunk", chunk });
        }
        if (chunk.type === "text" && chunk.content) rawText += chunk.content;
        if (chunk.type === "tool_call" && chunk.tool_call) calls.push(chunk.tool_call);
        if (chunk.usage) usage = chunk.usage;
      }
      return { message: { role: "assistant", content: rawText }, tool_calls: calls, usage };
    }
    const response = await result as ProviderResponse;
    rawText = typeof response.message.content === "string" ? response.message.content
      : response.message.content == null ? "" : JSON.stringify(response.message.content);
    yield emit({ type: "provider-chunk", chunk: { type: "text", content: rawText } });
    return { ...response, message: { ...response.message, content: rawText } };
  }
  const response = await result;
  if (isAsyncGenerator(response)) {
    throw new Error("streaming provider responses are not supported by AgentSession.runToolLoop");
  }
  if (context.surface?.kind !== "talk" && typeof response.message.content === "string") {
    yield emit({ type: "text-delta", content: response.message.content });
  }
  return response;
}

function formatMcpToolResult(result: unknown): string {
  if (typeof result === "string") return result;
  if (isRecord(result) && Array.isArray(result.content)) {
    const text = result.content
      .filter((item): item is { type: string; text: string } => isRecord(item) && item.type === "text" && typeof item.text === "string")
      .map((item) => item.text).join("\n");
    if (text.length > 0) return text;
  }
  return JSON.stringify(result);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The pinned surface can grow mid-turn (a missing granted tool), so read it at query time. */
function liveTools(context: TurnContext): TurnContext["tools"] {
  return context.toolSurface?.tools ?? context.tools;
}
