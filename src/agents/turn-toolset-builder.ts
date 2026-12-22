import type { McpServerConfig } from "../config/types";
import type { ProviderTool, ProviderToolDefinition } from "../providers/interface";
import type { SkillSessionManager } from "../skills";
import { activationToolDefinition, type SkillCatalog } from "../skills/activation";
import { BACKGROUND_JOB_TOOL_DEFINITIONS, buildToolDefinitions } from "../tools/definitions";
import type { RunAgentSessionOptions } from "./session";
import { ACTIVATE_SKILL_DEFINITION } from "./skill-tool";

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
  const backgroundJobTools = !options.disableTools && bashAllowed && options.backgroundJobs
    ? BACKGROUND_JOB_TOOL_DEFINITIONS
    : [];
  return { mcpManager, tools: [...tools, ...mcpTools, ...skillTools, ...catalogTools, ...backgroundJobTools] };
}
