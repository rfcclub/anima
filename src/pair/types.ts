/**
 * Shared types and contracts for ANIMA Pair mode (rfcclub/anima#275).
 *
 * Pair mode is an additive coordination layer: Main plans and reviews,
 * while one persistent pluggable worker builds and returns reports through
 * a single inbox/latch verified independently by the host.
 */

export type PairReportState =
  | "done"
  | "not_verified"
  | "error"
  | "question"
  | "stopped_short";

export interface ProviderCandidate {
  backend: string;
  provider: string;
  model: string;
  effort?: string;
}

export interface HostVerificationCheck {
  name: string;
  command: string[];
  timeoutMs?: number;
  /** Parent environment keys explicitly allowed through `sanitizedEnv` for this check. */
  allowEnv?: string[];
  /** Explicit environment overrides injected into this check's isolated environment. */
  env?: Record<string, string>;
}

export interface HostCheckResult {
  name: string;
  command: string[];
  passed: boolean;
  exitCode: number;
  output: string;
}

export interface HostVerificationEvidence {
  baseBranch: string;
  headCommit: string | null;
  commits: string[];
  changedFiles: string[];
  protectedViolations: string[];
  checks: HostCheckResult[];
  verified: boolean;
  treeDigest: string;
  checkpointHash: string;
  reasons: string[];
}

export interface PairTaskRequest {
  taskId?: string;
  prompt: string;
  cwd: string;
  baseBranch?: string;
  protect?: string[];
  checks?: HostVerificationCheck[];
  sessionId?: string;
  allowEnv?: string[];
  env?: Record<string, string>;
}

export interface PairBackendRunOptions {
  taskId: string;
  prompt: string;
  cwd: string;
  candidate: ProviderCandidate;
  sessionId?: string;
  protect?: string[];
  allowEnv?: string[];
  env?: Record<string, string>;
  onActivity?: (timestamp: number, detail?: string) => void;
  onSession?: (sessionId: string) => void;
  signal?: AbortSignal;
}

export interface PairBackendResult {
  state: PairReportState;
  sessionId: string;
  summary: string;
  question?: string;
  exitCode?: number;
  error?: string;
  quotaOrRateLimited?: boolean;
  claimedVerified?: boolean;
  rawOutput?: string;
}

export interface PairReport {
  taskId: string;
  state: PairReportState;
  backend: string;
  candidate: ProviderCandidate;
  sessionId: string;
  summary: string;
  question?: string;
  exitCode?: number;
  error?: string;
  quotaOrRateLimited?: boolean;
  claimedVerified?: boolean;
  evidence: HostVerificationEvidence;
  fallbackAnnouncement?: string;
  freshSessionNotice?: string;
  completedAt: number;
}

export interface PairBackend {
  readonly kind: string;
  run(options: PairBackendRunOptions): Promise<PairBackendResult>;
  steer?(sessionId: string, message: string, cwd: string): Promise<void>;
  abort?(sessionId: string, cwd: string): Promise<void>;
  status?(sessionId: string, cwd: string): Promise<string>;
}

export interface WatchdogState {
  active: boolean;
  stalled: boolean;
  lastActivityAt: number | null;
  stalledAt: number | null;
  stallTimeoutMs: number;
  availableActions: Array<"steer" | "abort">;
}

export type PairDecision =
  | {
      action: "approve";
      checkpointHash: string;
      allowUnverified?: boolean;
      overrideReason?: string;
    }
  | { action: "revise"; feedback: string }
  | { action: "answer"; feedback: string };

export type PairControllerStatus = "idle" | "running" | "awaiting_review";

export type PairEvent =
  | { type: "dispatched"; taskId: string; candidate: ProviderCandidate; sessionId?: string }
  | { type: "activity"; taskId: string; timestamp: number; detail?: string }
  | { type: "watchdog_stalled"; taskId: string; watchdog: WatchdogState }
  | { type: "steered"; taskId: string; sessionId: string; message: string }
  | { type: "aborted"; taskId: string; sessionId?: string }
  | {
      type: "fallback_switched";
      taskId: string;
      from: ProviderCandidate;
      to: ProviderCandidate;
      announcement: string;
      freshSession: boolean;
      freshSessionNotice?: string;
    }
  | { type: "report_ready"; report: PairReport }
  | {
      type: "decided";
      taskId: string;
      action: PairDecision["action"];
      checkpointHash?: string;
      allowUnverified?: boolean;
      overrideReason?: string;
    };
