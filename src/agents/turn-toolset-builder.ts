import type { McpServerConfig } from "../config/types";
import type { ProviderTool, ProviderToolDefinition } from "../providers/interface";
import type { SkillSessionManager } from "../skills";
import { buildToolDefinitions } from "../tools/definitions";
import type { RunAgentSessionOptions } from "./session";
import { ACTIVATE_SKILL_DEFINITION } from "./skill-tool";

export type McpManagerLike = {
  start(signal?: AbortSignal): Promise<void>;
  stop(): Promise<void>;
  getTools(): ProviderTool[];
  callTool(name: string, input: Record<string, unknown>): Promise<unknown>;
};

/** Start only the allowed MCP servers and tear them down if preparation is aborted. */
export async function buildTurnToolset(
  options: RunAgentSessionOptions,
  mcpManagerFactory: (configs: McpServerConfig[]) => McpManagerLike,
  skillSession?: SkillSessionManager,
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
  return { mcpManager, tools: [...tools, ...mcpTools, ...skillTools] };
}
