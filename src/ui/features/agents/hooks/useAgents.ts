import { useCallback, useEffect, useState } from "react";
import type {
  AgentDetail,
  AgentOverview,
  ConfigSaveResponse,
  TimelineResponse,
} from "../lib/types";

export interface UseAgentsResult {
  agents: AgentOverview[];
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
}

/** Fetches the /api/agents list for the /agents overview page. */
export function useAgents(skipInitialFetch = false): UseAgentsResult {
  const [agents, setAgents] = useState<AgentOverview[]>([]);
  const [loading, setLoading] = useState(!skipInitialFetch);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/agents");
      if (!res.ok) throw new Error(`/api/agents answered ${res.status}`);
      const data = (await res.json()) as { agents: AgentOverview[] };
      setAgents(data.agents ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!skipInitialFetch) void reload();
  }, [skipInitialFetch, reload]);

  return { agents, loading, error, reload };
}

export interface UseAgentStatusResult {
  agent: AgentDetail | null;
  timeline: TimelineResponse | null;
  page: number;
  loading: boolean;
  error: string | null;
  setPage: (page: number) => void;
  stop: () => Promise<void>;
  resume: () => Promise<void>;
  previewConfig: (rawYaml: string) => Promise<ConfigSaveResponse>;
  saveConfig: (rawYaml: string) => Promise<ConfigSaveResponse>;
  reload: () => Promise<void>;
}

/** Manages status, stop/resume, config preview/save, and paginated timeline for one agent. */
export function useAgentStatus(
  id: string | undefined,
  options?: { limit?: number; skipInitialFetch?: boolean },
): UseAgentStatusResult {
  const limit = options?.limit ?? 20;
  const skipInitialFetch = options?.skipInitialFetch ?? false;

  const [agent, setAgent] = useState<AgentDetail | null>(null);
  const [timeline, setTimeline] = useState<TimelineResponse | null>(null);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(!skipInitialFetch && Boolean(id));
  const [error, setError] = useState<string | null>(null);

  const loadAgent = useCallback(async () => {
    if (!id) return;
    const res = await fetch(`/api/agents/${encodeURIComponent(id)}`);
    if (!res.ok) throw new Error(`/api/agents/${id} answered ${res.status}`);
    const data = (await res.json()) as { agent: AgentDetail };
    setAgent(data.agent);
  }, [id]);

  const loadTimeline = useCallback(async (targetPage: number) => {
    if (!id) return;
    const res = await fetch(`/api/agents/${encodeURIComponent(id)}/timeline?page=${targetPage}&limit=${limit}`);
    if (!res.ok) throw new Error(`/api/agents/${id}/timeline answered ${res.status}`);
    const data = (await res.json()) as TimelineResponse;
    setTimeline(data);
  }, [id, limit]);

  const reload = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError(null);
    try {
      await Promise.all([loadAgent(), loadTimeline(page)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [id, loadAgent, loadTimeline, page]);

  useEffect(() => {
    if (!skipInitialFetch && id) void reload();
  }, [skipInitialFetch, id, reload]);

  const stop = useCallback(async () => {
    if (!id) return;
    const res = await fetch(`/api/agents/${encodeURIComponent(id)}/stop`, { method: "POST" });
    if (!res.ok) throw new Error(`stop failed (${res.status})`);
    await loadAgent();
  }, [id, loadAgent]);

  const resume = useCallback(async () => {
    if (!id) return;
    const res = await fetch(`/api/agents/${encodeURIComponent(id)}/resume`, { method: "POST" });
    if (!res.ok) throw new Error(`resume failed (${res.status})`);
    await loadAgent();
  }, [id, loadAgent]);

  const previewConfig = useCallback(async (rawYaml: string): Promise<ConfigSaveResponse> => {
    if (!id) return { valid: false, errors: [{ field: "id", message: "Missing agent id" }] };
    const res = await fetch(`/api/agents/${encodeURIComponent(id)}/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rawYaml, preview: true }),
    });
    return (await res.json()) as ConfigSaveResponse;
  }, [id]);

  const saveConfig = useCallback(async (rawYaml: string): Promise<ConfigSaveResponse> => {
    if (!id) return { valid: false, errors: [{ field: "id", message: "Missing agent id" }] };
    const res = await fetch(`/api/agents/${encodeURIComponent(id)}/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rawYaml, preview: false }),
    });
    const body = (await res.json()) as ConfigSaveResponse;
    if (res.ok && body.valid && body.saved) {
      await loadAgent();
    }
    return body;
  }, [id, loadAgent]);

  return {
    agent,
    timeline,
    page,
    loading,
    error,
    setPage,
    stop,
    resume,
    previewConfig,
    saveConfig,
    reload,
  };
}
