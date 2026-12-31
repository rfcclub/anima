import type { McpServerConfig } from "../config/types";
import type { ProviderTool, ProviderToolDefinition } from "../providers/interface";
import type { SkillSessionManager } from "../skills";
import { activationToolDefinition, type SkillCatalog } from "../skills/activation";
import { BACKGROUND_JOB_TOOL_DEFINITIONS, BACKGROUND_JOB_WAIT_TOOL_DEFINITION, buildToolDefinitions } from "../tools/definitions";
import { ASYNC_ELIGIBLE_TOOLS } from "./async-tool-jobs";
import type { RunAgentSessionOptions } from "./session";
import { ACTIVATE_SKILL_DEFINITION, ACTIVATE_SKILL_TOOL_NAME } from "./skill-tool";
import type { ToolSurfaceHandle, ToolSurfaceMode, ToolSurfaceScope, ToolSurfaceStore } from "./tool-surface";

/** Opt-in (#1140): pin the model-visible tool list across turns. Absent means the full catalog, as before. */
export interface ToolSurfaceOptions {
  store: ToolSurfaceStore;
  mode: ToolSurfaceMode;
  scope: ToolSurfaceScope;
  taskId?: string;
  refresh?: boolean;
  /** Tools always offered when granted, beside activate_skill and the background job tools. */
  required?: readonly string[];
  limit?: number;
}

export type McpManagerLike = {
  start(signal?: AbortSignal): Promise<void>;
  stop(): Promise<void>;
  getTools(): ProviderTool[];
  callTool(name: string, input: Record<string, unknown>): Promise<unknown>;
};

/**
 * Start only the allowed MCP servers and tear them down if preparation is aborted.
 *
 * `skillSession` is the discovered Agent Skills session (gated by the room's
 * policy). `skillCatalog` holds the cartridge skills this turn served as catalog
 * lines: those are offered by the turn itself, exactly because a line without a
 * way to load its body would be inert.
 */
export async function buildTurnToolset(
  options: RunAgentSessionOptions,
  mcpManagerFactory: (configs: McpServerConfig[]) => McpManagerLike,
  skillSession?: SkillSessionManager,
  skillCatalog?: SkillCatalog,
) {
  options.signal?.throwIfAborted();
  const mcpManager = !options.disableTools && options.agent.config.mcp?.servers.length
    ? mcpManagerFactory(options.agent.config.mcp.servers)
    : undefined;
  try {
    options.signal?.throwIfAborted();
    await mcpManager?.start(options.signal);
    options.signal?.throwIfAborted();
  } catch (error) {
    await mcpManager?.stop();
    throw error;
  }

  const allowedTools = options.agent.config.policy.allowedTools;
  const tools: Array<ProviderToolDefinition | ProviderTool> = options.disableTools
    ? []
    : buildToolDefinitions(allowedTools ?? []);
  const mcpTools = mcpManager?.getTools() ?? [];
  const toolsExplicitlyEmpty = Array.isArray(allowedTools) && allowedTools.length === 0;
  const skillTools = !options.disableTools && !toolsExplicitlyEmpty && skillSession && skillSession.getCatalog().length > 0
    ? [ACTIVATE_SKILL_DEFINITION]
    : [];
  // One tool name, one definition: when discovered Agent Skills already offer
  // `activate_skill`, its definition covers both catalogs (the turn runner falls
  // through to the cartridge catalog for names the session does not know).
  const catalogTools = !options.disableTools && skillCatalog && skillTools.length === 0
    ? [activationToolDefinition(skillCatalog)]
    : [];
  const bashAllowed = !allowedTools || allowedTools.includes("bash");
  const asyncOffered = !options.disableTools && options.agent.config.asyncTools?.enabled === true
    && ASYNC_ELIGIBLE_TOOLS.some((name) => !allowedTools || allowedTools.includes(name));
  const backgroundJobTools: ProviderToolDefinition[] = !options.disableTools && bashAllowed && options.backgroundJobs
    ? [...BACKGROUND_JOB_TOOL_DEFINITIONS]
    : [];
  if (asyncOffered) {
    for (const tool of [...BACKGROUND_JOB_TOOL_DEFINITIONS, BACKGROUND_JOB_WAIT_TOOL_DEFINITION]) {
      if (!backgroundJobTools.some((existing) => existing.name === tool.name)) backgroundJobTools.push(tool);
    }
  }
  const granted = [...tools, ...mcpTools, ...skillTools, ...catalogTools, ...backgroundJobTools];
  const surfaceOptions = options.toolSurface;
  if (!surfaceOptions || options.disableTools) return { mcpManager, tools: granted };
  const surface = surfaceOptions.store.acquire(surfaceOptions.scope, {
    mode: surfaceOptions.mode,
    grants: () => granted,
    intent: options.message,
    taskId: surfaceOptions.taskId,
    refresh: surfaceOptions.refresh,
    limit: surfaceOptions.limit,
    required: [
      ACTIVATE_SKILL_TOOL_NAME,
      ...backgroundJobTools.map((tool) => tool.name),
      ...(surfaceOptions.required ?? []),
    ],
  });
  // `tools` stays the full authorized grant set; the narrowed model-visible list
  // lives only in `surface.tools`, so nothing downstream mistakes it for the grant.
  return { mcpManager, tools: granted, surface };
}
