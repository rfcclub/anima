import type { ToolPolicy } from "../config/types";
import { handleGithubTool, hasGithubApp, type GithubDeps } from "./github-app";

/**
 * A stdio MCP server that exposes the `anima_github` tool to a harness that is not ANIMA's own agent loop.
 * The call goes straight to handleGithubTool, so every guard of the in-loop tool applies unchanged. The agent
 * identity is fixed by the process that starts the server, never by a call.
 *
 * Two actions are off unless the operator who starts the server turns them on: `push` runs Git with App credentials
 * inside a checkout, and `approve_intent` records an approval. A harness that is not given them cannot call them;
 * the operator names them in `allow` (and the directories `push` may use in `allowedRoots`) at startup, never a call.
 */

const TOOL = "anima_github";
const BASE_ACTIONS = ["issue_create", "issue_comment", "pr_create", "pr_edit", "review", "review_threads", "review_reply", "review_resolve"];
export const OPT_IN_ACTIONS = ["push", "approve_intent"] as const;
export type OptInAction = (typeof OPT_IN_ACTIONS)[number];
const DEFAULT_PROTOCOL = "2024-11-05";

const toolDefinition = (actions: string[]) => ({
  name: TOOL,
  description: "Act on GitHub as this agent's own GitHub App: create issues, comment, open a pull request, review"
    + (actions.includes("push") ? ", push a branch" : "")
    + (actions.includes("approve_intent") ? ", approve an intent" : "")
    + ". The same tool ANIMA agents use; repo defaults to rfcclub/anima.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: actions },
      repo: { type: "string", description: "rfcclub/<name>" },
      url: { type: "string", description: "https://github.com/<owner>/<repo>/(pull|issues)/<n>, instead of repo and pr/issue" },
      pr: { type: "integer" },
      issue: { type: "integer" },
      title: { type: "string" },
      body: { type: "string" },
      head: { type: "string" },
      base: { type: "string" },
      branch: { type: "string" },
      draft: { type: "boolean" },
      labels: { type: "array", items: { type: "string" } },
      event: { type: "string", enum: ["APPROVE", "REQUEST_CHANGES", "COMMENT"] },
      comments: { type: "array", items: { type: "object" } },
      commit_id: { type: "string" },
      thread: { type: "string" },
      comment: { type: "integer", description: "id of the review comment to reply to" },
      ...(actions.includes("push") ? { dir: { type: "string", description: "Directory to push from; must be inside the roots this server was started with" } } : {}),
    },
    required: ["action"],
    additionalProperties: true,
  },
});

export interface GithubMcpOptions {
  agent: string;
  /** Opt-in actions this server offers. Default: none. */
  allow?: OptInAction[];
  /** Directories `push` may run from. Unset or empty: every push is refused even when `push` is allowed. */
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
  const actions = [...BASE_ACTIONS, ...OPT_IN_ACTIONS.filter((a) => options.allow?.includes(a))];
  const definition = toolDefinition(actions);

  const dispatch = async (message: any, id: Id): Promise<string> => {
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
        return reply(id, { tools: [definition] });
      case "tools/call": {
        if (message.params?.name !== TOOL) return failure(id, -32602, `unknown tool: ${String(message.params?.name)}`);
        const args = message.params.arguments && typeof message.params.arguments === "object" ? message.params.arguments : {};
        if (!actions.includes(String(args.action))) {
          return reply(id, { content: [{ type: "text", text: `Error: action "${String(args.action)}" is not available through this server (use one of: ${actions.join(", ")}).` }], isError: true });
        }
        let text: string;
        try {
          text = await handleGithubTool(args, { agentName: options.agent, policy, deps: options.deps });
        } catch (error) {
          text = `Error: ${error instanceof Error ? error.message : String(error)}`;
        }
        return reply(id, { content: [{ type: "text", text }], isError: text.startsWith("Error:") });
      }
      default:
        return failure(id, -32601, `method not found: ${message.method}`);
    }
  };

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

      try {
        return await dispatch(message, id);
      } catch (error) {
        return failure(id, -32603, error instanceof Error ? error.message : "internal error");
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
