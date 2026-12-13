import type { McpServerConfig } from "../config/types";
import type { ProviderTool } from "../providers/interface";
import { buildToolDefinitions } from "../tools/definitions";
import type { RunAgentSessionOptions } from "./session";

export type McpManagerLike = {
  start(signal?: AbortSignal): Promise<void>;
  stop(): Promise<void>;
  getTools(): ProviderTool[];
  callTool(name: string, input: Record<string, unknown>): Promise<unknown>;
};

/** Start only the allowed MCP servers and tear them down if preparation is aborted. */
export async function buildTurnToolset(
  options: RunAgentSessionOptions, mcpManagerFactory: (configs: McpServerConfig[]) => McpManagerLike,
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

  const tools = options.disableTools ? [] : buildToolDefinitions(options.agent.config.policy.allowedTools ?? []);
  const mcpTools = mcpManager?.getTools() ?? [];
  return { mcpManager, tools: [...tools, ...mcpTools] };
}
