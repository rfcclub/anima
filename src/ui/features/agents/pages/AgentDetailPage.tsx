import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useAgentStatus } from "../hooks/useAgents";
import type {
  AgentConfigValidationError,
  AgentDetail,
  DiffLine,
  TimelineResponse,
} from "../lib/types";

export type AgentDetailTab = "overview" | "config" | "timeline";

export interface AgentDetailPageProps {
  agentId?: string;
  initialAgent?: AgentDetail;
  initialTimeline?: TimelineResponse;
  initialTab?: AgentDetailTab;
  initialDraftYaml?: string;
  initialValidationErrors?: AgentConfigValidationError[];
  initialDiff?: DiffLine[];
}

function formatSpend(spendUsd: number, dailyBudgetUsd: number | null): string {
  const spent = `$${spendUsd.toFixed(4)}`;
  return dailyBudgetUsd === null ? `${spent} / no cap` : `${spent} / $${dailyBudgetUsd.toFixed(2)}`;
}

function formatTimestamp(ts: number | null): string {
  if (ts === null) return "Never";
  return new Date(ts).toISOString();
}

export function AgentDetailPage(props: AgentDetailPageProps = {}) {
  const params = useParams<{ id: string }>();
  const resolvedId = props.agentId ?? params.id;
  const useLive = props.initialAgent === undefined;
  const hook = useAgentStatus(resolvedId, { skipInitialFetch: !useLive });

  const agent = props.initialAgent ?? hook.agent;
  const timeline = props.initialTimeline ?? hook.timeline;
  const loading = useLive && hook.loading;
  const error = useLive ? hook.error : null;

  const [tab, setTab] = useState<AgentDetailTab>(props.initialTab ?? "overview");
  const [draftYaml, setDraftYaml] = useState<string>(props.initialDraftYaml ?? props.initialAgent?.configYaml ?? "");
  const [validationErrors, setValidationErrors] = useState<AgentConfigValidationError[]>(props.initialValidationErrors ?? []);
  const [diffLines, setDiffLines] = useState<DiffLine[] | null>(props.initialDiff ?? null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (useLive && hook.agent && draftYaml === "") {
      setDraftYaml(hook.agent.configYaml);
    }
  }, [useLive, hook.agent, draftYaml]);

  const handleToggleStop = async () => {
    if (!agent || !useLive) return;
    setBusy(true);
    setActionMessage(null);
    try {
      if (agent.stopped) {
        await hook.resume();
        setActionMessage("Agent resumed.");
      } else {
        await hook.stop();
        setActionMessage("Agent stopped.");
      }
    } catch (err) {
      setActionMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePreview = async () => {
    setBusy(true);
    setActionMessage(null);
    try {
      const res = await hook.previewConfig(draftYaml);
      if (!res.valid) {
        setValidationErrors(res.errors ?? [{ field: "config", message: "Invalid configuration" }]);
        setDiffLines(null);
      } else {
        setValidationErrors([]);
        setDiffLines(res.diff ?? []);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async () => {
    setBusy(true);
    setActionMessage(null);
    try {
      const res = await hook.saveConfig(draftYaml);
      if (!res.valid) {
        setValidationErrors(res.errors ?? [{ field: "config", message: "Invalid configuration" }]);
        setDiffLines(null);
      } else {
        setValidationErrors([]);
        setDiffLines(res.diff ?? []);
        setActionMessage("Config saved.");
      }
    } finally {
      setBusy(false);
    }
  };

  if (error) {
    return <div className="min-h-screen bg-castle-bg p-6 text-red-400" data-testid="agent-error">{error}</div>;
  }
  if (loading || !agent) {
    return <div className="min-h-screen bg-castle-bg p-6 text-castle-cream">Loading agent…</div>;
  }

  const modeMapEntries = Object.entries(agent.modeMap);

  return (
    <div className="min-h-screen bg-castle-bg p-6 text-castle-cream" data-testid="agent-detail-page">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link to="/agents" className="text-sm text-castle-cream hover:text-white">◂ Agents</Link>
          <h1 className="mt-2 text-2xl font-bold tracking-wide">{agent.label}</h1>
          <p className="text-sm opacity-80">{agent.provider}/{agent.model || "default"} · {agent.stopped ? "Stopped" : "Active"}</p>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleToggleStop()}
          data-testid="agent-stop-resume"
          className="rounded border border-castle-cream px-4 py-1.5 text-sm font-medium hover:bg-white/10 disabled:opacity-50"
        >
          {agent.stopped ? "Resume agent" : "Stop agent"}
        </button>
      </div>

      {actionMessage && <p className="mt-3 text-sm text-amber-300" data-testid="agent-action-message">{actionMessage}</p>}

      <nav className="mt-6 flex gap-2 border-b border-castle-cream/40 pb-2" aria-label="Agent tabs">
        {(["overview", "config", "timeline"] as const).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTab(t)}
            data-testid={`tab-${t}`}
            className={`rounded px-3 py-1 text-sm capitalize ${tab === t ? "bg-castle-cream text-castle-bg font-semibold" : "hover:bg-white/10"}`}
          >
            {t}
          </button>
        ))}
      </nav>

      {tab === "overview" && (
        <section className="mt-6 space-y-4" data-testid="agent-overview-tab">
          <div className="grid gap-4 md:grid-cols-2">
            <div className="rounded border border-castle-cream/50 p-4">
              <h2 className="text-sm font-semibold uppercase tracking-wider opacity-75">Runtime</h2>
              <dl className="mt-2 space-y-1 text-sm">
                <div><dt className="inline opacity-75">Mode: </dt><dd className="inline">{agent.mode}</dd></div>
                <div><dt className="inline opacity-75">Status: </dt><dd className="inline">{agent.stopped ? "Stopped" : "Active"}</dd></div>
                <div>
                  <dt className="inline opacity-75">Presence: </dt>
                  <dd className="inline">
                    {agent.presence
                      ? `${agent.presence.placeId}${agent.presence.activity ? ` (${agent.presence.activity})` : ""}`
                      : "Unknown"}
                  </dd>
                </div>
                <div><dt className="inline opacity-75">Last tick: </dt><dd className="inline">{formatTimestamp(agent.lastTickAt)}</dd></div>
              </dl>
            </div>

            <div className="rounded border border-castle-cream/50 p-4">
              <h2 className="text-sm font-semibold uppercase tracking-wider opacity-75">Spend &amp; Budget</h2>
              <p className="mt-2 text-lg font-medium" data-testid="agent-spend">
                {formatSpend(agent.spendTodayUsd, agent.dailyBudgetUsd)}
              </p>
              <p className="mt-1 text-xs opacity-75">Budget timezone: {agent.budgetTimeZone}</p>
            </div>
          </div>

          <div className="rounded border border-castle-cream/50 p-4">
            <h2 className="text-sm font-semibold uppercase tracking-wider opacity-75">Models per task mode</h2>
            {modeMapEntries.length === 0 ? (
              <p className="mt-2 text-sm opacity-75">Default model: {agent.provider}/{agent.model || "default"}</p>
            ) : (
              <ul className="mt-2 space-y-1 text-sm" data-testid="agent-mode-map">
                {modeMapEntries.map(([taskMode, models]) => (
                  <li key={taskMode}>
                    <span className="font-medium">{taskMode}:</span> {models.join(", ")}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      )}

      {tab === "config" && (
        <section className="mt-6 space-y-4" data-testid="agent-config-tab">
          <div>
            <label htmlFor="agent-config-yaml" className="block text-sm font-medium">
              config.yaml
            </label>
            <textarea
              id="agent-config-yaml"
              value={draftYaml}
              onChange={(e) => {
                setDraftYaml(e.target.value);
                setDiffLines(null);
              }}
              rows={16}
              className="mt-2 w-full rounded border border-castle-cream/50 bg-black/40 p-3 font-mono text-xs text-castle-cream"
            />
          </div>

          <div className="flex gap-3">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handlePreview()}
              data-testid="config-preview-btn"
              className="rounded border border-castle-cream px-3 py-1.5 text-sm hover:bg-white/10 disabled:opacity-50"
            >
              Validate &amp; Preview Diff
            </button>
            <button
              type="button"
              disabled={busy || validationErrors.length > 0 || diffLines === null}
              onClick={() => void handleSave()}
              data-testid="config-save-btn"
              className="rounded bg-castle-cream px-3 py-1.5 text-sm font-semibold text-castle-bg disabled:opacity-40"
            >
              Save Config
            </button>
          </div>

          {validationErrors.length > 0 && (
            <div className="rounded border border-red-400 bg-red-950/40 p-3 text-sm text-red-200" data-testid="config-errors">
              <h3 className="font-semibold">Validation errors</h3>
              <ul className="mt-1 list-disc pl-5">
                {validationErrors.map((err, idx) => (
                  <li key={`${err.field}-${idx}`}>
                    <span className="font-mono font-semibold">{err.field}</span>: {err.message}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {diffLines !== null && (
            <div className="rounded border border-castle-cream/50 bg-black/30 p-3" data-testid="config-diff">
              <h3 className="text-sm font-semibold">Diff preview</h3>
              <pre className="mt-2 overflow-x-auto font-mono text-xs">
                {diffLines.map((line, idx) => {
                  const prefix = line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " ";
                  const cls = line.kind === "add" ? "text-green-300" : line.kind === "remove" ? "text-red-300" : "opacity-75";
                  return (
                    <div key={idx} className={cls}>
                      {prefix} {line.text}
                    </div>
                  );
                })}
              </pre>
            </div>
          )}
        </section>
      )}

      {tab === "timeline" && (
        <section className="mt-6 space-y-4" data-testid="agent-timeline-tab">
          {!timeline || timeline.entries.length === 0 ? (
            <p className="text-sm opacity-75">No timeline observations recorded yet.</p>
          ) : (
            <>
              <ul className="space-y-2" data-testid="timeline-entries">
                {timeline.entries.map((entry) => (
                  <li key={entry.tickId} className="rounded border border-castle-cream/40 p-3 text-sm">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="font-semibold">{entry.decisionType}</span>
                      <span className="text-xs opacity-75">{formatTimestamp(entry.ts)}</span>
                    </div>
                    <div className="mt-1 text-xs opacity-80">
                      urgency {entry.urgencyScore}/{entry.threshold} · inbox {entry.inboxCount}
                      {entry.knocked ? ` · knocked (${entry.knockIntent ?? "visit"})` : ""}
                    </div>
                    {entry.observation && <p className="mt-1 text-sm">{entry.observation}</p>}
                  </li>
                ))}
              </ul>

              <div className="flex items-center gap-3 text-sm" data-testid="timeline-pagination">
                <button
                  type="button"
                  disabled={timeline.page <= 1}
                  onClick={() => hook.setPage(Math.max(1, timeline.page - 1))}
                  className="rounded border border-castle-cream/60 px-2.5 py-1 disabled:opacity-40"
                >
                  Previous
                </button>
                <span>
                  Page {timeline.page} of {Math.max(1, timeline.totalPages)} ({timeline.total} entries)
                </span>
                <button
                  type="button"
                  disabled={timeline.page >= timeline.totalPages}
                  onClick={() => hook.setPage(timeline.page + 1)}
                  className="rounded border border-castle-cream/60 px-2.5 py-1 disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            </>
          )}
        </section>
      )}
    </div>
  );
}
