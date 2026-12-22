import type { GuardConfig } from "../app/origin-guard";
import type { AgentLoader } from "../../agents/loader";
import type { SessionManager } from "../../session/manager";
import type { MeetingRoom } from "../../meeting/room";
import type { Provider } from "../../providers/interface";

export interface AgentStatus {
  name: string;
  label: string;
  status: "online" | "busy" | "offline";
  turnCount: number;
  model?: string;
  provider?: string;
}

export interface StatusResponse {
  agents: AgentStatus[];
  meetingTopics: string[];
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

export interface ModeResponse {
  mode: string;
}

export interface UIServerDeps {
  /** Override rooms directory (default: ANIMA_ROOMS_DIR or ~/.anima/rooms) */
  roomsDir?: string;
  /** Override state directory (default: ANIMA_UI_STATE_DIR or ~/.anima) */
  stateDir?: string;
  /** Map of agent name → Provider for testing / injection */
  providers?: Map<string, Provider>;
  /** Injected deps for testing */
  agentLoader?: AgentLoader;
  sessionManager?: SessionManager;
  meetingRoom?: MeetingRoom;
  /** Origin guard config (default: loopback origins of ANIMA_UI_PORT plus ANIMA_UI_ALLOWED_ORIGINS) */
  guard?: GuardConfig;
  /** True when the server requires ANIMA_API_TOKEN: `/api/health` reports it so the SPA prompts for login. */
  apiAuthRequired?: boolean;
}

export interface ModelOption {
  value: string;  // "providerId/modelId"
  label: string;  // "Provider — modelId"
  providerId: string;
  modelId: string;
}
