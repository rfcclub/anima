import type { WebChatClient } from "../web-chat/client";
import { webChatRuntime } from "../web-chat/host";
import { currentToolBoundary } from "../web-chat/tool-boundary";
import { randomUUID } from "node:crypto";
import { createAutoGuard, type AutoGuard } from "./auto-guard";
import { TurnRunner, type TurnContext } from "./turn-runner";
import { bootstrapTurnMemory } from "./turn-memory-bootstrap";
import { assembleTurnMessages, assembleTurnPrompt, historySection } from "./turn-prompt-assembler";
import type { ToolSurfaceHandle } from "./tool-surface";
import { buildTurnToolset, type McpManagerLike, type ToolSurfaceOptions } from "./turn-toolset-builder";
import { ACTIVATE_SKILL_TOOL_NAME, resolveSkillSessionFromConfig } from "./skill-tool";
import type { SkillSessionManager } from "../skills";
export { PRIOR_HISTORY_TOKEN_BUDGET } from "./turn-prompt-assembler";
import type { LoadedAgent } from "./loader";
import type { PermissionMode } from "../config/types";
import type { McpServerConfig } from "../config/types";
import type { MemoryAdapter } from "../memory/adapter";
import type { SessionStore } from "../memory/session-store";
import type { ThreadStore } from "../memory/thread-store";
import type { JsonlEvent, Store } from "../memory/jsonl-store";
import type { Provider, ProviderChunk, ProviderMessage, ProviderResponse, ProviderTool, ProviderToolDefinition } from "../providers/interface";
import { CartridgeLoader } from "../cartridge/loader";
import { CartridgeRegistry } from "../cartridge/registry";
import type { EvaluationPipeline, EvalOutput } from "../evaluation/pipeline";
import type { TrustDomain } from "../evaluation/trust-system";
import { ACTIVATE_TOOL, activationToolDefinition, createSkillCatalogBuilder, type SkillCatalog } from "../skills/activation";
import { BACKGROUND_JOB_TOOL_DEFINITIONS, BACKGROUND_JOB_WAIT_TOOL_DEFINITION } from "../tools/definitions";
import type { ExecuteToolOptions } from "../tools/executor";
import { McpManager } from "../mcp/manager";
import { guardMemoryStore, DEFAULT_WRITE_SCOPES } from "../memory/scoped-store";
import type { ScopedMemoryStore } from "../memory/scoped-store";
import { mintForTurn, ManifestLogger, defaultManifestLogDbPath } from "./manifest-logger";
import type { ProjectionManifest } from "@anima/continuity-core";
import type { IdentityRuntimeJoinClient } from "../identity-runtime/anima-adapter";

// ── Context Engine integration (Phase 3) ──────────
import type { ContextEngine } from "@anima/context-engine";

// ── Memory store (Phase 3b) ────────────────────────
import type { AgentMemoryStore } from "../memory/contract";

const MAX_TOOL_ITERATIONS = 64;
const MAX_SKILL_SESSIONS = 64;
const SKILL_REHYDRATE_EVENT_SCAN = 200;
type LogFields = Record<string, unknown>;

export interface AgentSessionOptions {
  webChatClient?: WebChatClient;
  store: Store;
  provider: Provider;
  cartridgeLoader?: CartridgeLoader;
  cartridgeRegistry?: CartridgeRegistry;
  evaluationPipeline?: EvaluationPipeline;
  mcpManagerFactory?: (configs: McpServerConfig[]) => McpManagerLike;
  log?: (level: "info" | "error", msg: string, fields?: LogFields) => void;
}

export interface RunAgentSessionOptions {
  agent: LoadedAgent;
  message: string;
  /** Aborts the turn: passed to every provider call, and no further call or tool run starts once it is aborted. */
  signal?: AbortSignal;
  /** Override the model from agent config at runtime. */
  modelOverride?: string;
  /** Reasoning effort for this turn's provider queries (OpenAI-compatible models that list the value). */
  reasoningEffort?: string;
  mode?: PermissionMode;
  sessionId?: string;
  recentEventCount?: number;
  channelId?: string;
  memoryAdapter?: MemoryAdapter;
  sessionStore?: SessionStore;
  threadStore?: ThreadStore;
  cartridgeOverride?: string | null;
  lifecycleContext?: string;
  /** Phase 3: DAG context engine for conversation continuity. */
  contextEngine?: ContextEngine;
  /** Phase 3: Conversation ID for the context engine (shared across turns). */
  contextConversationId?: string;
  /** Phase 3b: Per-agent memory store for explicit anima_* tool calls. */
  memoryStore?: AgentMemoryStore;
  /** Optional base64 image data URL to inject into the user message. */
  imageData?: string;
  /** Prior turns for this session, oldest first — prepended to the new message. */
  priorMessages?: ProviderMessage[];
  /** Stored summary of the earlier conversation (castle compaction, #127): sent first, never trimmed. */
  priorSummary?: string;
  /** Estimated-token budget for the summary pair plus prior messages; default PRIOR_HISTORY_TOKEN_BUDGET. */
  priorHistoryTokenBudget?: number;
  /**
   * runStream only: offer no tools, start no MCP servers, and neither yield nor
   * execute a tool call the provider returns anyway. Used by the remote talk
   * listener, whose caller is outside this machine's trust domain.
   */
  disableTools?: boolean;
  /** Phase 0 (`continuity-ports`): which peer surface is joining (cc | anima | openclaw | ...). Default "anima". */
  surfaceId?: string;
  /** Phase 0 (`continuity-ports`): minted once per run()/runStream() call, before prepareTurn(). Internal. */
  turnId?: string;
  /** Phase 0 (`continuity-ports`): overrides the per-agent continuity.db path. Tests only — defaults to `~/.anima/agents/<agent>/continuity.db`. */
  continuityDbPath?: string;
  /** Opt-in remote runtime client. The ANIMA surface never receives the authority or raw store. */
  identityRuntime?: IdentityRuntimeJoinClient;
  /** Optional Agent Skills session manager (persists activated skills across turns and compaction). */
  skillSession?: SkillSessionManager;
  /** Optional host-gated background bash job hooks (e.g. Telegram when enabled). */
  backgroundJobs?: ExecuteToolOptions["backgroundJobs"];
  /** Opt-in: keep the model-visible tool list stable across turns (#1140). */
  toolSurface?: ToolSurfaceOptions;
  /** Automated background command output data placed in system context (never role:'user'). */
  backgroundJobOutput?: string;
}

export interface AgentSessionResult {
  sessionId: string;
  response: ProviderResponse;
}

interface PreparedTurnContext {
  sessionId: string;
  mode: PermissionMode;
  system: string;
  staticPrefix: string;
  staticHash: string;
  messages: ProviderMessage[];
  memoryStore: AgentMemoryStore | undefined;
  adapter: MemoryAdapter;
  mcpManager: McpManagerLike | undefined;
  autoGuard: AutoGuard | undefined;
  tools: Array<ProviderToolDefinition | ProviderTool>;
  surface?: ToolSurfaceHandle;
  /** The skills served as catalog lines this turn; present only when the turn can activate them. */
  skillCatalog?: SkillCatalog;
  skillSession?: SkillSessionManager;
  backgroundJobs?: ExecuteToolOptions["backgroundJobs"];
  /** Phase 0 (`continuity-ports`): present only when `continuity.incarnationPort` is on. */
  manifest?: ProjectionManifest;
  leaseId?: string;
}

export class AutoModeNotEnabledError extends Error {
  constructor(agent: string) {
    super(`auto mode not enabled for this agent: ${agent}`);
    this.name = "AutoModeNotEnabledError";
  }
}

/**
 * AgentSession — runs a single message through the provider's tool-use loop.
 *
 * This is the core execution engine for an agent turn. It builds the system
 * prompt from the LoadedAgent (including cartridges, memory context, identity
 * anchors), invokes the provider with tools (built-in + MCP), executes tool
 * calls in a loop (up to 64 iterations), gates memory writes through the
 * evaluation pipeline, and logs every event to the JSONL store. Both manual
 * and auto permission modes are supported.
 */
export class AgentSession {
  private static activeSet = new Set<string>();
  private static endListeners = new Map<string, Array<() => void>>();

  static isActive(agentId: string): boolean {
    return AgentSession.activeSet.has(agentId);
  }

  static onSessionEnd(agentId: string, cb: () => void): void {
    const list = AgentSession.endListeners.get(agentId) ?? [];
    list.push(cb);
    AgentSession.endListeners.set(agentId, list);
  }

  static notifySessionEnd(agentId: string): void {
    const listeners = AgentSession.endListeners.get(agentId);
    if (listeners) {
      for (const cb of listeners) cb();
      AgentSession.endListeners.delete(agentId);
    }
  }
  private readonly store: Store;
  private readonly provider: Provider;
  private readonly cartridgeLoader?: CartridgeLoader;
  private readonly cartridgeRegistry?: CartridgeRegistry;
  private readonly evaluationPipeline?: EvaluationPipeline;
  private readonly webChatClient?: WebChatClient;
  private readonly mcpManagerFactory: (configs: McpServerConfig[]) => McpManagerLike;
  private readonly log: (level: "info" | "error", msg: string, fields?: LogFields) => void;
  private readonly skillSessions = new Map<string, SkillSessionManager>();
  private sessionEvents: JsonlEvent[] = [];

  constructor(options: AgentSessionOptions) {
    this.store = options.store;
    this.provider = options.provider;
    this.webChatClient = options.webChatClient;
    this.cartridgeLoader = options.cartridgeLoader;
    this.cartridgeRegistry = options.cartridgeRegistry;
    this.evaluationPipeline = options.evaluationPipeline;
    this.mcpManagerFactory = options.mcpManagerFactory ?? ((configs) => new McpManager(configs));
    this.log = options.log ?? structuredLog;
  }

  /**
   * Evaluate a high-stakes action through the evaluation pipeline.
   * Call before memory writes, code changes, external sends.
   */
  async evaluateAction(
    agentId: string,
    output: string,
    domain: TrustDomain,
    actionId?: string,
    paths?: string[],
  ): Promise<EvalOutput | null> {
    if (!this.evaluationPipeline) return null;
    return this.evaluationPipeline.evaluate({
      agentId,
      output,
      domain,
      actionId,
      paths,
    });
  }

  async run(options: RunAgentSessionOptions): Promise<AgentSessionResult> {
    const turnId = options.turnId ?? randomUUID();
    const ctx = await this.prepareTurn({ ...options, turnId });
    let outcome: "ok" | "error" = "ok";
    try {
      const response = await this.runToolLoop(this.executionContext(options, ctx));

      const rawResponseText = typeof response.message.content === "string"
        ? response.message.content
        : response.message.content == null
          ? ""
          : JSON.stringify(response.message.content);
      const responseText = this.safetyFallback(rawResponseText, options, ctx.sessionId);

      await this.finalizeTurn(options, ctx, responseText, response.usage);

      return { sessionId: ctx.sessionId, response: { ...response, message: { ...response.message, content: responseText } } };
    } catch (err) {
      outcome = "error";
      throw err;
    } finally {
      this.recordManifestLog(ctx, turnId, outcome, options.continuityDbPath);
      await ctx.mcpManager?.stop();
      ctx.autoGuard?.complete();
      AgentSession.activeSet.delete(options.agent.name);
      AgentSession.notifySessionEnd(options.agent.name);
    }
  }

  /**
   * Phase 0 (`continuity-ports`) completion-write hook — called exactly once
   * per turn attempt, from the `finally` block in `run()`/`runStream()`.
   * No-op when the continuity flag was off for this turn (ctx.manifest absent).
   */
  private recordManifestLog(
    ctx: PreparedTurnContext,
    turnId: string,
    outcome: "ok" | "error",
    dbPathOverride?: string,
  ): void {
    if (!ctx.manifest) return;
    // This runs from the `finally` block in run()/runStream() — an exception
    // thrown here would supersede the try block's return value or error
    // (standard JS finally semantics), turning a SQLite hiccup in an opt-in
    // provenance log into a fake failure of an otherwise-successful turn.
    // Swallow and log instead (Codex review finding).
    try {
      const logger = new ManifestLogger(dbPathOverride ?? defaultManifestLogDbPath(ctx.manifest.agentId));
      try {
        logger.record(turnId, ctx.manifest, outcome);
      } finally {
        logger.close();
      }
    } catch (err) {
      this.log("error", "manifest_log write failed — turn result unaffected", {
        agent: ctx.manifest.agentId,
        turnId,
        error: String(err),
      });
    }
  }

  /**
   * Streaming variant of `run` — returns an async generator of provider chunks.
   * The caller is responsible for persisting the final text to its own session store.
   */
  async *runStream(options: RunAgentSessionOptions): AsyncGenerator<ProviderChunk> {
    const turnId = options.turnId ?? randomUUID();
    const ctx = await this.prepareTurn({ ...options, turnId });
    let outcome: "ok" | "error" = "ok";
    try {
      let rawResponseText = "";
      let finalUsage: ProviderResponse["usage"];
      const context = this.executionContext(options, ctx);
      context.surface = { kind: "stream", disableTools: options.disableTools };
      for await (const event of new TurnRunner().run(context)) {
        if (event.type === "error") throw event.error;
        if (event.type === "provider-chunk") yield event.chunk;
        if (event.type === "tool-call") yield { type: "tool_call", tool_call: event.call };
        if (event.type === "tools-disabled") {
          this.log("info", "tool calls ignored — tools disabled for this turn", {
            agent: options.agent.name, tools: event.calls.map((call) => call.name),
          });
        }
        if (event.type === "done") {
          rawResponseText = event.response.message.content as string;
          finalUsage = event.response.usage;
        }
      }

      const responseText = this.safetyFallback(rawResponseText, options, ctx.sessionId);
      await this.finalizeTurn(options, ctx, responseText, finalUsage);
    } catch (err) {
      outcome = "error";
      throw err;
    } finally {
      this.recordManifestLog(ctx, turnId, outcome, options.continuityDbPath);
      await ctx.mcpManager?.stop();
      ctx.autoGuard?.complete();
      AgentSession.activeSet.delete(options.agent.name);
      AgentSession.notifySessionEnd(options.agent.name);
    }
  }

  private resolveBackgroundJobs(options: RunAgentSessionOptions): ExecuteToolOptions["backgroundJobs"] | undefined {
    if (options.disableTools || !options.backgroundJobs) return undefined;
    const allowed = options.agent.config.policy.allowedTools;
    return !allowed || allowed.includes("bash") ? options.backgroundJobs : undefined;
  }

  private executionContext(options: RunAgentSessionOptions, ctx: PreparedTurnContext): TurnContext {
    const toolStartTimes = new Map<string, number>();
    return {
      provider: this.provider, messages: ctx.messages, tools: ctx.tools,
      policy: options.agent.config.policy, agentName: options.agent.name,
      cwd: options.agent.roomDir, sessionId: ctx.sessionId, mode: ctx.mode,
      model: options.modelOverride ?? options.agent.config.provider.model,
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      system: ctx.system, cachePrefix: ctx.staticPrefix, staticHash: ctx.staticHash,
      signal: options.signal, memoryStore: ctx.memoryStore, contextEngine: options.contextEngine,
      webChatClient: this.webChatClient,
      ...(ctx.backgroundJobs ? { backgroundJobs: ctx.backgroundJobs } : {}),
      ...(options.agent.config.asyncTools?.enabled === true && !options.disableTools
        ? { asyncTools: { ownerId: ctx.sessionId, limits: options.agent.config.asyncTools } } : {}),
      ...(ctx.skillSession ? { skillSession: ctx.skillSession } : {}),
      guard: ctx.autoGuard?.handler, mcpManager: ctx.mcpManager,
      skillCatalog: ctx.skillCatalog,
      ...(ctx.surface ? { toolSurface: ctx.surface } : {}),
      limits: { maxIterations: MAX_TOOL_ITERATIONS },
      onEvent: (event) => {
        if (event.type === "tool-call") {
          toolStartTimes.set(`${event.iteration}:${event.call.id}`, Date.now());
          return;
        }
        if (event.type !== "tool-result") return;
        const startKey = `${event.iteration}:${event.call.id}`;
        const startedAt = toolStartTimes.get(startKey);
        toolStartTimes.delete(startKey);
        if (event.blocked) return;
        const durationMs = startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined;
        this.log("info", "tool executed", {
          agent: options.agent.name, tool: event.call.name,
          iteration: event.iteration, outputLen: event.result.length,
          ...(durationMs !== undefined ? { durationMs } : {}),
        });
        if (event.call.name.startsWith("anima_") && !event.result.startsWith("Error:") && !event.result.includes('"status":"error"')) {
          this.append(options.agent.name, {
            type: "memory_tool_call" as JsonlEvent["type"],
            sessionId: ctx.sessionId, tool: event.call.name,
          } as unknown as JsonlEvent);
        }
        if (event.call.name === ACTIVATE_SKILL_TOOL_NAME && event.result.startsWith("<skill ")) {
          try {
            const parsed = JSON.parse(event.call.arguments) as Record<string, unknown>;
            const skillName = typeof parsed.name === "string" ? parsed.name.trim() : "";
            if (skillName) {
              this.append(options.agent.name, {
                type: "skill_activated",
                sessionId: ctx.sessionId,
                skillName,
              });
            }
          } catch {
            // Malformed arguments already produced an Error result.
          }
        }
      },
    };
  }

  private recentTasksFromEvents(events: JsonlEvent[]): string[] {
    const tasks: string[] = [];
    for (const event of events) {
      const e = event as unknown as Record<string, unknown>;
      if (e.type === "cartridge_activated" && typeof e.name === "string" && e.kind === "task") {
        tasks.push(e.name);
      }
    }
    return tasks;
  }

  private safetyFallback(rawResponseText: string, options: RunAgentSessionOptions, sessionId: string): string {
    // Strict safety fallback: only trigger on a short, standalone refusal-like message
    // (not a legitimate answer that happens to mention a policy phrase).
    // "kh\u00f4ng \u0111\u01b0\u1ee3c ph\u00e9p" ("not allowed") is a Vietnamese refusal marker (written as \u escapes).
    const refusalMarkers = /high[- ]risk|request was rejected|content policy|safety filter|violates our|kh\u00f4ng \u0111\u01b0\u1ee3c ph\u00e9p/i;
    const standaloneRefusalPrefix = /^(I('m| am)? (unable|sorry|cannot|can't)|Request rejected|I cannot|I'm not able)/i;
    const isSafetyRejection = rawResponseText.length < 300
      && refusalMarkers.test(rawResponseText)
      && (standaloneRefusalPrefix.test(rawResponseText) || rawResponseText.split(/[.!?]/).filter(Boolean).length <= 1);
    if (isSafetyRejection) {
      this.log("error", "safety rejection detected — using fallback", {
        type: "safety_rejection",
        agent: options.agent.name,
        sessionId,
        raw: rawResponseText.slice(0, 120),
      });
      return `*(${options.agent.name} hit a content limit with this message — try asking another way)*`;
    }
    return rawResponseText;
  }

  private async finalizeTurn(
    options: RunAgentSessionOptions,
    ctx: PreparedTurnContext,
    responseText: string,
    usage: ProviderResponse["usage"],
  ): Promise<void> {
    const scopeViolations = (ctx.memoryStore as ScopedMemoryStore | undefined)?.violations?.() ?? [];
    if (scopeViolations.length > 0) {
      this.append(options.agent.name, { type: "memory_scope_violations", sessionId: ctx.sessionId, count: scopeViolations.length, violations: scopeViolations });
    }

    this.append(options.agent.name, {
      type: "assistant_message",
      sessionId: ctx.sessionId,
      mode: ctx.mode,
      body: responseText,
      usage,
    });

    const evalResult = await this.evaluateResponse(options, responseText, ctx.sessionId);
    const shouldAutoApply = !evalResult || evalResult.decision === "auto_apply";

    if (shouldAutoApply) {
      try {
        await ctx.adapter.store({
          namespace: options.agent.name,
          content: `User: ${options.message}\nAssistant: ${responseText}`,
          type: "message",
          timestamp: new Date().toISOString(),
        });
      } catch (err) {
        this.log("error", "memory store failed — result still returned", {
          type: "memory_store_error",
          agent: options.agent.name,
          sessionId: ctx.sessionId,
          error: String(err),
        });
      }
    } else {
      this.log("info", "memory store held by evaluation pipeline", {
        type: "eval_held",
        agent: options.agent.name,
        sessionId: ctx.sessionId,
        decision: evalResult?.decision,
      });
    }

    if (options.contextEngine && options.contextConversationId) {
      try {
        await options.contextEngine.ingest({
          conversationId: options.contextConversationId,
          message: {
            id: randomUUID(),
            conversation_id: options.contextConversationId,
            seq: Date.now(),
            role: 'user',
            content: options.message,
            created_at: new Date().toISOString(),
            token_count: Math.ceil(options.message.length / 4),
          },
        });
        await options.contextEngine.ingest({
          conversationId: options.contextConversationId,
          message: {
            id: randomUUID(),
            conversation_id: options.contextConversationId,
            seq: Date.now() + 1,
            role: 'assistant',
            content: responseText,
            created_at: new Date().toISOString(),
            token_count: Math.ceil(responseText.length / 4),
          },
        });
        this.log("info", "context ingested", { conversationId: options.contextConversationId });
      } catch (err) {
        this.log("error", "context ingest failed", { error: String(err) });
      }
    }

    // Always record the exchange in the thread so history matches what the user saw,
    // even when evaluation pipeline holds memory writes.
    if (options.channelId && options.threadStore) {
      options.threadStore.add(options.channelId, options.agent.name, "user", options.message);
      if (responseText.trim().length > 0) {
        options.threadStore.add(options.channelId, options.agent.name, "assistant", responseText);
      }
    }

    const animaCallEvents = this.sessionEvents.filter(
      (e) => (e as unknown as Record<string, unknown>).type === "memory_tool_call",
    );
    if (ctx.memoryStore && animaCallEvents.length > 0) {
      const toolNames = animaCallEvents.map((e) => (e as unknown as Record<string, unknown>).tool as string).join(", ");
      ctx.memoryStore.remember({
        content: `Session: called ${toolNames}; response length ${responseText.length} chars`,
        scope: "episode",
        confidence: 0.7,
        source: "anima-session",
        tags: ["session", ctx.sessionId],
      }).catch((err) => this.log("error", "on_session_end episode write failed", { error: String(err) }));
    }
  }

  private async prepareTurn(options: RunAgentSessionOptions): Promise<PreparedTurnContext> {
    options.signal?.throwIfAborted();
    try {
      return await this.prepareTurnInner(options);
    } catch (error) {
      if (options.signal?.aborted) {
        AgentSession.activeSet.delete(options.agent.name);
        AgentSession.notifySessionEnd(options.agent.name);
      }
      throw error;
    }
  }

  private async prepareTurnInner(options: RunAgentSessionOptions): Promise<PreparedTurnContext> {
    const { mode, sessionId } = await this.initializeTurn(options);
    const recentEvents = this.store.readRecent(options.agent.name, options.recentEventCount ?? 12);
    const runtimeEnabled = options.agent.config.continuity?.identityRuntime === true;
    const incarnationPortEnabled = Boolean(options.agent.config.continuity?.incarnationPort);
    if (runtimeEnabled && incarnationPortEnabled) {
      throw new Error("identityRuntime and incarnationPort cannot both be enabled");
    }
    // A skill is only served as a catalog line when this turn can answer the
    // activation tool for it: the builder collects the lines the expansion serves.
    const skillCatalogBuilder = createSkillCatalogBuilder();
    const turnModel = options.modelOverride ?? options.agent.config.provider.model;
    // Provider identity for the on-demand gate: a stored eval is keyed by provider too,
    // since two providers may expose the same model name.
    const turnProvider = options.agent.config.provider.type;
    const hooks = {
      log: this.log,
      append: this.append.bind(this),
      cartridgeLoader: this.cartridgeLoader,
      cartridgeRegistry: this.cartridgeRegistry,
      provider: this.provider,
    };
    const memory = await bootstrapTurnMemory(options, {
      mode,
      sessionId,
      recentEvents,
      runtimeEnabled,
      model: turnModel,
      provider: turnProvider,
      catalog: skillCatalogBuilder,
    }, hooks);
    const { adapter, guardEntry, executionPlan } = memory;
    const backgroundJobs = this.resolveBackgroundJobs(options);
    // The activation tool is offered by the turn itself when a catalog line was
    // served, never by the room's policy list; in auto mode that tool must not be
    // blocked as undeclared. Other undeclared tools stay blocked.
    const extraAllowedTools = [
      ...(skillCatalogBuilder.empty ? [] : [ACTIVATE_TOOL]),
      ...(backgroundJobs ? BACKGROUND_JOB_TOOL_DEFINITIONS.map((tool) => tool.name) : []),
      ...(options.agent.config.asyncTools?.enabled === true && !options.disableTools
        ? [...BACKGROUND_JOB_TOOL_DEFINITIONS.map((tool) => tool.name), BACKGROUND_JOB_WAIT_TOOL_DEFINITION.name] : []),
    ];
    const autoGuard = mode === "auto" ? createAutoGuard(
      (event) => this.append(options.agent.name, { ...event, sessionId }),
      [...(options.agent.config.policy.allowedTools ?? []), ...extraAllowedTools],
      (stats) => this.log("info", "auto execution complete", {
        type: "auto_execution_complete", agent: options.agent.name, sessionId, ...stats,
      }),
    ) : undefined;
    const memoryStore = runtimeEnabled ? undefined : guardMemoryStore(options.memoryStore, guardEntry);
    let skillSession = options.skillSession;
    if (!skillSession && options.agent.config.skills?.enabled === true) {
      skillSession = this.skillSessions.get(sessionId);
      if (skillSession) {
        this.cacheSkillSession(sessionId, skillSession);
      } else {
        const resolved = await resolveSkillSessionFromConfig(options.agent.config.skills);
        if (resolved) {
          for (const warning of resolved.warnings) {
            this.log("info", "agent skill warning", { agent: options.agent.name, sessionId, ...warning });
          }
          for (const collision of resolved.collisions) {
            this.log("info", "agent skill collision", { agent: options.agent.name, sessionId, ...collision });
          }
          skillSession = resolved.session;
          await this.rehydrateActivatedSkills(options.agent.name, sessionId, skillSession);
          this.cacheSkillSession(sessionId, skillSession);
        }
      }
    }
    if (skillSession) {
      const activated = await skillSession.activateFromUserText(options.message);
      for (const result of activated) {
        if (result.ok && !result.alreadyActive && result.skill) {
          this.append(options.agent.name, {
            type: "skill_activated",
            sessionId,
            skillName: result.skill.name,
          });
        }
      }
    }
    const { system, staticPrefix, staticHash, substrateView, sections } = await assembleTurnPrompt(options, {
      mode, sessionId, recentEvents, runtimeEnabled, incarnationPortEnabled, memory, memoryStore, skillSession,
    }, hooks);
    const messages = assembleTurnMessages(options, this.log);
    // Best-effort, read-only record of the section sizes for the Town panel; never alters the prompt.
    try {
      options.sessionStore?.recordContextBreakdown?.(sessionId, [...sections, historySection(messages)], options.modelOverride ?? options.agent.config.provider.model);
    } catch (err) {
      this.log("error", "context breakdown not recorded", { error: String(err) });
    }

    // Phase 0 (`continuity-ports`) mint hook — manifest + lease over the prompt
    // just finalized above. Default off; a join() failure never blocks the turn.
    let manifest: ProjectionManifest | undefined;
    let leaseId: string | undefined;
    if (incarnationPortEnabled) {
      try {
        const writeScopesForLease = guardEntry?.memory?.writeScopes ?? [...DEFAULT_WRITE_SCOPES];
        const joined = await mintForTurn({
          agent: options.agent,
          surfaceId: options.surfaceId ?? "anima",
          executionPlan,
          prompt: { full: system, staticPrefix, staticHash },
          substrateView,
          writeScopes: writeScopesForLease,
          dbPath: options.continuityDbPath,
        });
        manifest = joined.manifest;
        leaseId = joined.lease.leaseId;
      } catch (err) {
        this.log("error", "incarnation join failed — continuing without continuity manifest", {
          agent: options.agent.name,
          error: String(err),
        });
      }
    }

    this.append(options.agent.name, {
      type: "user_message",
      sessionId,
      mode,
      body: options.message,
    });
    // A catalog line is only ever served together with the tool that loads its body.
    const skillCatalog = skillCatalogBuilder.build();
    const toolset = await buildTurnToolset({ ...options, backgroundJobs }, this.mcpManagerFactory, skillSession, skillCatalog);
    return {
      sessionId, mode, system, staticPrefix, staticHash, messages, memoryStore, adapter, autoGuard,
      ...toolset, backgroundJobs, skillSession, skillCatalog, manifest, leaseId,
    };
  }

  private async initializeTurn(options: RunAgentSessionOptions): Promise<{ mode: PermissionMode; sessionId: string }> {
    if (currentToolBoundary() && (this.provider.sharedSafe !== true || (!options.disableTools && options.agent.config.mcp?.servers.length))) {
      throw Error("web chat isolation requires an explicitly safe API carrier without MCP/native tools");
    }
    const agentId = options.agent.name;
    AgentSession.activeSet.add(agentId);
    this.sessionEvents = [];

    const mode = options.mode ?? options.agent.config.session.defaultMode;
    if (mode === "auto" && !options.agent.config.session.autoModeOptIn) {
      throw new AutoModeNotEnabledError(options.agent.name);
    }

    const sessionId = options.sessionId ?? randomUUID();
    const bridge = this.webChatClient ?? webChatRuntime();
    if (bridge && options.agent.config.policy.allowedTools?.includes("anima_web_chat")) {
      const privateBoot = [
        options.agent.geneContent,
        options.agent.soulContent,
        ...options.agent.sessionContextFiles.map(f => f.content),
        ...options.agent.additionalContent.map(f => f.content),
      ].filter((s): s is string => typeof s === "string");
      await bridge.registerPrivateContent({ agent: agentId, session: sessionId }, privateBoot, options.signal);
    }
    return { mode, sessionId };
  }

  private async runToolLoop(context: TurnContext): Promise<ProviderResponse> {
    for await (const event of new TurnRunner().run(context)) {
      if (event.type === "done") return event.response;
      if (event.type === "error") throw event.error;
    }
    throw new Error("turn runner ended without a response");
  }

  private async evaluateResponse(
    options: RunAgentSessionOptions,
    responseText: string,
    sessionId: string,
  ): Promise<EvalOutput | null> {
    if (!this.evaluationPipeline) return null;

    const responseStr = typeof responseText === "string" ? responseText : JSON.stringify(responseText);
    try {
      return await this.evaluationPipeline.evaluate({
        agentId: options.agent.name,
        output: responseStr,
        domain: "communication",
        actionId: "telegram_send",
        recentStatements: [options.message],
        allowedTasks: options.agent.config.policy.allowedTools,
      });
    } catch (err) {
      this.log("error", "evaluation pipeline failed — allowing by default", {
        type: "eval_error",
        agent: options.agent.name,
        sessionId,
        error: String(err),
      });
      return null; // fail-open: allow action on pipeline error
    }
  }

  private cacheSkillSession(sessionId: string, manager: SkillSessionManager): void {
    if (this.skillSessions.has(sessionId)) {
      this.skillSessions.delete(sessionId);
    }
    this.skillSessions.set(sessionId, manager);
    while (this.skillSessions.size > MAX_SKILL_SESSIONS) {
      const oldestKey = this.skillSessions.keys().next().value;
      if (oldestKey === undefined) break;
      this.skillSessions.delete(oldestKey);
    }
  }

  private async rehydrateActivatedSkills(
    agentName: string,
    sessionId: string,
    skillSession: SkillSessionManager,
  ): Promise<void> {
    const events = this.store.readRecent(agentName, SKILL_REHYDRATE_EVENT_SCAN);
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i] as unknown as Record<string, unknown>;
      if (e.type === "skill_activated" && e.sessionId === sessionId && typeof e.skillName === "string") {
        if (!skillSession.isActivated(e.skillName)) {
          await skillSession.activate(e.skillName, "tool");
        }
      }
    }
  }

  private append(agent: string, event: Record<string, unknown> & { type: string; sessionId: string }): void {
    const fullEvent: JsonlEvent = {
      timestamp: new Date().toISOString(),
      ...event,
    } as JsonlEvent;
    this.store.append(agent, fullEvent);
    this.sessionEvents.push(fullEvent);
  }
}

function structuredLog(level: "info" | "error", msg: string, fields: LogFields = {}): void {
  console[level === "error" ? "error" : "log"](
    JSON.stringify({
      level,
      ts: new Date().toISOString(),
      msg,
      ...fields,
    }),
  );
}
