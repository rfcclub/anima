import { Link } from "react-router-dom";
import { useAgents } from "../hooks/useAgents";
import type { AgentOverview } from "../lib/types";

function formatSpend(spendUsd: number, dailyBudgetUsd: number | null): string {
  const spent = `$${spendUsd.toFixed(4)}`;
  return dailyBudgetUsd === null ? `${spent} / no cap` : `${spent} / $${dailyBudgetUsd.toFixed(2)}`;
}

function formatLastTick(ts: number | null): string {
  if (ts === null) return "Never";
  return new Date(ts).toISOString();
}

export function AgentsListPage({ agents: initialAgents }: { agents?: AgentOverview[] } = {}) {
  const hook = useAgents(initialAgents !== undefined);
  const agents = initialAgents ?? hook.agents;
  const loading = initialAgents === undefined && hook.loading;
  const error = initialAgents === undefined ? hook.error : null;

  return (
    <div className="min-h-screen bg-castle-bg p-6 text-castle-cream" data-testid="agents-list-page">
      <div className="flex items-center justify-between">
        <div>
          <a href="/castle" className="text-sm text-castle-cream hover:text-white">◂ Castle</a>
          <h1 className="mt-2 text-2xl font-bold tracking-wide">Agents</h1>
        </div>
        {initialAgents === undefined && (
          <button
            type="button"
            onClick={() => void hook.reload()}
            className="rounded border border-castle-cream px-3 py-1 text-sm hover:bg-white/10"
          >
            Refresh
          </button>
        )}
      </div>

      {error && <p className="mt-4 text-sm text-red-400" data-testid="agents-error">{error}</p>}
      {loading && <p className="mt-4 text-sm opacity-75">Loading agents…</p>}
      {!loading && !error && agents.length === 0 && (
        <p className="mt-4 text-sm opacity-75">No agents configured.</p>
      )}

      <ul className="mt-6 space-y-3" data-testid="agents-list">
        {agents.map((agent) => (
          <li
            key={agent.id}
            className="rounded-md border border-castle-cream/60 p-4"
            data-testid={`agent-card-${agent.id}`}
          >
            <div className="flex flex-wrap items-baseline justify-between gap-3">
              <div className="flex items-baseline gap-3">
                <Link
                  to={`/agents/${agent.id}`}
                  className="text-lg font-semibold underline hover:text-white"
                >
                  {agent.label}
                </Link>
                <span className="rounded border border-castle-cream/40 px-2 py-0.5 text-xs">
                  {agent.stopped ? "Stopped" : "Active"}
                </span>
                <span className="text-sm opacity-80">mode: {agent.mode}</span>
              </div>
              <span className="text-sm opacity-80">
                {agent.provider}/{agent.model || "default"}
              </span>
            </div>

            <div className="mt-2 flex flex-wrap gap-x-6 gap-y-1 text-sm opacity-85">
              <span>
                Presence: {agent.presence ? `${agent.presence.placeId}${agent.presence.activity ? ` (${agent.presence.activity})` : ""}` : "Unknown"}
              </span>
              <span>Last tick: {formatLastTick(agent.lastTickAt)}</span>
              <span>Today&apos;s spend: {formatSpend(agent.spendTodayUsd, agent.dailyBudgetUsd)}</span>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
