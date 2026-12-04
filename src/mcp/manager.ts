import type { McpServerConfig } from "../config/types";
import type { ProviderTool } from "../providers/interface";
import { McpClient } from "./client";

export interface McpClientLike {
  start(): Promise<boolean>;
  listTools(): Promise<ProviderTool[]>;
  callTool(name: string, input: Record<string, unknown>): Promise<unknown>;
  stop(): Promise<void>;
  /** Whether the server process is alive; lets an aborted start stop a client whose start finished after the abort. */
  isRunning?(): boolean;
}

type ToolRoute = {
  client: McpClientLike;
  serverName: string;
};

export class McpManager {
  private readonly configs: McpServerConfig[];
  private readonly clientFactory: (config: McpServerConfig) => McpClientLike;
  private readonly clients: McpClientLike[] = [];
  private readonly tools: ProviderTool[] = [];
  private readonly routes = new Map<string, ToolRoute>();

  constructor(
    configs: McpServerConfig[] = [],
    options: { clientFactory?: (config: McpServerConfig) => McpClientLike } = {},
  ) {
    this.configs = configs;
    this.clientFactory = options.clientFactory ?? ((config) => new McpClient(config));
  }

  async start(signal?: AbortSignal): Promise<void> {
    await this.stop();

    let cleanup: Promise<void> | undefined;
    let cleanupError: unknown;
    let cleanupFailed = false;
    const stopOnAbort = () => {
      cleanup ??= this.stop().catch((error) => {
        cleanupFailed = true;
        cleanupError = error;
      });
    };
    signal?.addEventListener("abort", stopOnAbort, { once: true });
    try {
      for (const config of this.configs) {
        signal?.throwIfAborted();
        const client = this.clientFactory(config);
        signal?.throwIfAborted();
        this.clients.push(client);
        const started = await client.start();
        // An abort that raced this start already spliced the client list and stopped the client while its start was
        // pending, so the catch below no longer sees it. If the start nevertheless finished with the client running, it
        // would stay running untracked: stop it again here (review finding on #680). A client that cannot report its
        // state is trusted to have honoured the first stop, which keeps the SC-11 exactly-once stop intact.
        if (signal?.aborted && client.isRunning?.() === true) {
          try {
            await client.stop();
          } catch {
            // The abort path is already failing; a failing stop here must not replace that error.
          }
          signal.throwIfAborted();
        }
        if (!started) {
          const index = this.clients.indexOf(client);
          if (index >= 0) this.clients.splice(index, 1);
          signal?.throwIfAborted();
          continue;
        }

        signal?.throwIfAborted();
        const tools = await client.listTools();
        signal?.throwIfAborted();
        for (const tool of tools) {
          this.tools.push(tool);
          this.routes.set(tool.name, { client, serverName: config.name });
        }
      }
      signal?.throwIfAborted();
    } catch (error) {
      if (signal?.aborted) {
        await cleanup;
        await this.stop();
        if (cleanupFailed) throw cleanupError;
        signal.throwIfAborted();
      }
      throw error;
    } finally {
      signal?.removeEventListener("abort", stopOnAbort);
    }
  }

  getTools(): ProviderTool[] {
    return [...this.tools];
  }

  async callTool(name: string, input: Record<string, unknown>): Promise<unknown> {
    const route = this.routes.get(name);
    if (!route) {
      throw new Error(`MCP tool not found: ${name}`);
    }
    return route.client.callTool(name, input);
  }

  /** Set while a stop is running: an abort listener and the catch path both call stop, and both must observe one
   *  cleanup (rfcclub/anima#680 review) — the second caller awaits the first instead of stopping clients twice. */
  private stopping: Promise<void> | null = null;

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const clients = this.clients.splice(0);
    this.tools.splice(0);
    this.routes.clear();
    this.stopping = Promise.all(clients.map((client) => client.stop())).then(() => undefined, (error) => {
      this.stopping = null;
      throw error;
    });
    await this.stopping;
    this.stopping = null;
  }
}
