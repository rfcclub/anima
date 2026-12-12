/** Shared browser-safe types for /agents list and /agents/:id pages (#33). */

export interface AgentPresenceSummary {
  placeId: string;
  since: number;
  mood?: string;
  activity?: string;
}

export interface AgentOverview {
  id: string;
  name: string;
  label: string;
  provider: string;
  model: string;
  mode: string;
  modeMap: Record<string, string[]>;
  presence: AgentPresenceSummary | null;
  lastTickAt: number | null;
  reflectionState: string | null;
  stopped: boolean;
  spendTodayUsd: number;
  dailyBudgetUsd: number | null;
  budgetTimeZone: string;
}

export interface AgentDetail extends AgentOverview {
  configYaml: string;
  session: {
    defaultMode: string;
    autoModeOptIn: boolean;
    compactThreshold: number;
    maxTokens?: number;
  };
}

export interface AgentConfigValidationError {
  field: string;
  message: string;
}

export interface DiffLine {
  kind: "context" | "add" | "remove";
  lineNumberBefore: number | null;
  lineNumberAfter: number | null;
  text: string;
}

export interface ConfigSaveResponse {
  valid: boolean;
  saved?: boolean;
  diff?: DiffLine[];
  errors?: AgentConfigValidationError[];
}

export interface TimelineEntry {
  tickId: string;
  agentId: string;
  ts: number;
  inboxCount: number;
  knocked: boolean;
  knockIntent: string | null;
  urgencyScore: number;
  threshold: number;
  decisionType: string;
  decisionPayload: string | null;
  observation: string | null;
}

export interface TimelineResponse {
  entries: TimelineEntry[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}
