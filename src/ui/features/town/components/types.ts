import { ROSTER_AGENTS, agentPaletteColor } from '../../castle/lib/chambers';

export interface ModelOption {
  value: string;      // "providerId/modelId"
  label: string;      // "Provider — modelId"
  providerId: string;
  modelId: string;
}

export interface AgentStatus {
  name: string;
  label: string;
  status: 'online' | 'busy' | 'offline';
  turnCount: number;
  model?: string;
  provider?: string;
}

export interface SessionContext {
  /** Estimated sections of the latest assembled prompt; null when none was ever recorded. */
  sections: Array<{ name: string; tokens: number }> | null;
  /** Sum of the estimated sections. */
  sectionTotalEstimated: number | null;
  recordedAt: string | null;
  /** Tokens the provider reported receiving in the latest call (measured); null when unavailable. */
  receivedTokens: number | null;
  receivedAt: string | null;
  model: string | null;
  /** Model maximum context; null when the model has no entry in the limit table. */
  maxTokens: number | null;
  percent: number | null;
}

export interface SessionResponse {
  sessionId: string;
  turnCount: number;
  context: SessionContext;
}

/** Roster-derived agent identity colours. */
export const AGENT_COLORS: Record<string, string> = Object.fromEntries(
  ROSTER_AGENTS.map((a) => [a.name.toLowerCase(), agentPaletteColor(a.name) ?? '#8b949e']),
);

export function agentColor(name: string): string {
  return agentPaletteColor(name) ?? '#8b949e';
}
