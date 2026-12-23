// ---------------------------------------------------------------------------
// HttpMemoryAdapter — agent-memory-contract adapter for external memory
// ---------------------------------------------------------------------------
// Implements AgentMemoryStore by wrapping the HttpMemoryService.
// This allows memory service's memory to be accessed through the standard ANIMA
// memory interface used by all colony agents.
// ---------------------------------------------------------------------------

import { memoryBackends } from "../config/memory-backends";
import type { AgentMemoryEntry, AgentMemoryStore, MemoryScope, RecallOptions } from "./contract";
import { HttpMemoryService } from "../services/http-memory";

/**
 * HttpMemoryAdapter — AgentMemoryStore adapter for the external memory HTTP service.
 *
 * Wraps HttpMemoryService to provide the standard memory contract for agents using the HTTP service.
 * All operations (remember, recall, bootstrap) are delegated to the external
 * external memory engine via HTTP. Falls back gracefully when the service is unreachable.
 */
export class HttpMemoryAdapter implements AgentMemoryStore {
  private readonly service: HttpMemoryService;

  private readonly agentName: string;

  constructor(service?: HttpMemoryService, agentName = memoryBackends.http.agentId) {
    this.service = service ?? new HttpMemoryService();
    this.agentName = agentName;
  }

  async remember(entry: Omit<AgentMemoryEntry, "id" | "createdAt">): Promise<AgentMemoryEntry> {
    const result = await this.service.store({
      content: entry.content,
      agent: entry.source,
      timestamp: new Date().toISOString(),
      tags: entry.tags,
    });

    return {
      id: result.id,
      content: entry.content,
      scope: entry.scope,
      tags: entry.tags,
      confidence: entry.confidence,
      source: entry.source,
      createdAt: new Date().toISOString(),
    };
  }

  async recall(query: string, options?: RecallOptions): Promise<AgentMemoryEntry[]> {
    const result = await this.service.recall({
      query,
      topK: options?.topK ?? 10,
    });

    return result.results.map((r) => ({
      id: r.id,
      content: r.content,
      scope: "observation" as MemoryScope,
      tags: [],
      confidence: r.relevance,
      source: r.agent,
      createdAt: r.timestamp,
    }));
  }

  async forget(id: string): Promise<void> {
    // external memory engine manages its own lifecycle — delegate deletion
    await this.service.delete(id);
  }

  async bootstrap(options?: { currentPrompt?: string; maxEntries?: number }): Promise<AgentMemoryEntry[]> {
    const result = await this.service.bootstrap({
      agent: this.agentName,
    });

    if (result.status === "bootstrapped" || result.status === "stub_ok") {
      return [
        {
          id: result.status,
          content: `Bootstrap completed for agent ${result.agent} with status ${result.status}`,
          scope: "observation" as MemoryScope,
          tags: ["bootstrap", `agent-${result.agent}`],
          confidence: 0.9,
          source: memoryBackends.http.source,
          createdAt: new Date().toISOString(),
        },
      ];
    }

    return [];
  }
}

/**
 * Create an HttpMemoryAdapter with default service.
 */
export function createHttpMemoryAdapter(): HttpMemoryAdapter {
  return new HttpMemoryAdapter();
}
