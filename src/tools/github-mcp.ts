import type { ToolPolicy } from "../config/types";
import { handleGithubTool, hasGithubApp, type GithubDeps } from "./github-app";

/**
 * A stdio MCP server that exposes the `anima_github` tool to a harness that is not ANIMA's own agent loop.
 * The call goes straight to handleGithubTool, so every guard of the in-loop tool applies unchanged. The agent
 * identity and the directories `push` may use are fixed by the process that starts the server, never by a call.
 */

const TOOL = "anima_github";
const ACTIONS = ["issue_create", "issue_comment", "pr_create", "push", "review", "review_threads", "review_reply", "review_resolve", "approve_intent"];
const DEFAULT_PROTOCOL = "2024-11-05";

const TOOL_DEFINITION = {
  name: TOOL,
  description: "Act on GitHub as this agent's own GitHub App: create issues, comment, push a branch, open a pull request, review. The same tool ANIMA agents use; repo defaults to rfcclub/anima.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ACTIONS },
      repo: { type: "string", description: "rfcclub/<name>" },
      url: { type: "string", description: "https://github.com/<owner>/<repo>/(pull|issues)/<n>, instead of repo and pr/issue" },
      pr: { type: "integer" },
      issue: { type: "integer" },
      title: { type: "string" },
      body: { type: "string" },
      head: { type: "string" },
      base: { type: "string" },
      branch: { type: "string" },
      dir: { type: "string", description: "Directory to push from; must be inside the roots this server was started with" },
      draft: { type: "boolean" },
      labels: { type: "array", items: { type: "string" } },
      event: { type: "string", enum: ["APPROVE", "REQUEST_CHANGES", "COMMENT"] },
      comments: { type: "array", items: { type: "object" } },
      commit_id: { type: "string" },
      thread: { type: "string" },
      comment: { type: "string" },
    },
    required: ["action"],
    additionalProperties: true,
  },
};

export interface GithubMcpOptions {
  agent: string;
  /** Directories `push` may run from. Unset or empty: every push is refused. */
  allowedRoots?: string[];
  deps?: Partial<GithubDeps>;
}

export interface GithubMcp {
  /** One JSON-RPC message in, the reply out. Null for a notification, which gets no reply. */
  handle(line: string): Promise<string | null>;
}

type Id = string | number | null;

const reply = (id: Id, result: unknown): string => JSON.stringify({ jsonrpc: "2.0", id, result });
const failure = (id: Id, code: number, message: string): string => JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });

export function createGithubMcp(options: GithubMcpOptions): GithubMcp {
  if (!hasGithubApp(options.agent)) throw new Error(`no GitHub App registered for agent "${options.agent}"`);
  const policy = { allowedRoots: options.allowedRoots ?? [], allowedTools: [TOOL] } as ToolPolicy;

  return {
    async handle(line) {
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        return failure(null, -32700, "parse error");
      }
      if (!message || typeof message !== "object" || typeof message.method !== "string") return failure(message?.id ?? null, -32600, "invalid request");
      const hasId = message.id !== undefined && message.id !== null;
      if (!hasId) return null;
      const id = message.id as Id;

      switch (message.method) {
        case "initialize":
          return reply(id, {
            protocolVersion: typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : DEFAULT_PROTOCOL,
            capabilities: { tools: {} },
            serverInfo: { name: "anima-github", version: "1" },
          });
        case "ping":
          return reply(id, {});
        case "tools/list":
          return reply(id, { tools: [TOOL_DEFINITION] });
        case "tools/call": {
          if (message.params?.name !== TOOL) return failure(id, -32602, `unknown tool: ${String(message.params?.name)}`);
          const args = message.params.arguments && typeof message.params.arguments === "object" ? message.params.arguments : {};
          const text = await handleGithubTool(args, { agentName: options.agent, policy, deps: options.deps });
          return reply(id, { content: [{ type: "text", text }], isError: text.startsWith("Error:") });
        }
        default:
          return failure(id, -32601, `method not found: ${message.method}`);
      }
    },
  };
}

/** Reads newline-delimited messages from `input` (chunks may split a line anywhere) and writes each reply as one line, in order. */
export async function serveLines(server: GithubMcp, input: AsyncIterable<string | Uint8Array>, write: (line: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  const run = async (line: string): Promise<void> => {
    if (!line.trim()) return;
    const out = await server.handle(line);
    if (out !== null) write(out);
  };
  for await (const chunk of input) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      await run(line);
      newline = buffer.indexOf("\n");
    }
  }
  await run(buffer);
}
