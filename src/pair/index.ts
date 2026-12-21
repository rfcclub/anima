/**
 * Public exports for ANIMA Pair mode (rfcclub/anima#275).
 */

export {
  DEFAULT_HOST_CHECK_TIMEOUT_MS,
  PairController,
  PairInboxLatch,
  captureProtectedBaseline,
  safeReadRegularFile,
  verifyHostEvidence,
  type PairControllerConfig,
  type ProtectedBaselineSnapshot,
  type ProtectedFileSnapshotEntry,
  type SafeReadResult,
  type VerifyHostEvidenceOptions,
} from "./controller";

export {
  POST_KILL_STREAM_GRACE_MS,
  USE_PROCESS_GROUP,
  awaitBoundedProcess,
  drainStreamWithAbort,
  killWithEscalation,
  type AwaitBoundedProcessOptions,
  type BoundedProcessChild,
  type BoundedProcessResult,
  type KillWithEscalationOptions,
  type KillableChild,
} from "./process";

export {
  buildLowEnv,
  createLowBackend,
  mapLowExitCode,
  type LowBackendConfig,
} from "./low-backend";

export {
  WorkerSlotPool,
  hasReadyMarker,
  proveCessation,
  provisionSessionHome,
  type CessationProof,
  type Lease,
  type PoolSnapshot,
  type SessionHome,
} from "./worker-pool";

export type {
  HostCheckResult,
  HostVerificationCheck,
  HostVerificationEvidence,
  PairBackend,
  PairBackendResult,
  PairBackendRunOptions,
  PairControllerStatus,
  PairDecision,
  PairEvent,
  PairReport,
  PairReportState,
  PairTaskRequest,
  ProviderCandidate,
  WatchdogState,
} from "./types";
