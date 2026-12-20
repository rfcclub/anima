/**
 * The working lane (rfcclub/anima#420, work-adapter-trial): one sequential loop where a worker registers,
 * the lane pulls the worker's next job, and the worker leaves when it has none. It is an asynchronous loop
 * in the service process, like the scheduled dream job, and needs no worker thread: nothing here blocks,
 * and the loop is one at a time.
 *
 * A job that throws does not end the lane: the failure is recorded and the lane pulls the worker's next job.
 * A lane that dies is restarted from outside (the orchestrator); this module only runs and reports.
 *
 * The lane is also where a work session gets the author's view for the programming activity rather than the
 * agent's everyday view. The view itself is built from the substrate layer by the worker that runs the job, and
 * is read-only task context: nothing in it can change tools, rules or approvals. A view that cannot be loaded
 * stops the session with a named reason; an author without a substrate map simply has no view.
 *
 * Every production session runs through the lane: the executor registers its worker with one job (the session)
 * and the lane's loop pulls, runs and reports it, so the lane's sequencing is the one the runtime uses.
 */

import type { SubstrateAdapter } from "../substrate/substrate-adapter";
import type { DefaultSubstrateViewLayer } from "../substrate/default-view-layer";
import type { ResolvedCartridgeRetrieval, SubstrateView } from "../substrate/substrate-view";

/** The activity a work session runs as. Every other activity (the agent's everyday one) keeps its own view. */
export const WORK_LANE_ACTIVITY = "programming";

/** The named reason a session stops with when its substrate view could not be loaded. */
export const SUBSTRATE_VIEW_UNAVAILABLE = "substrate-view-unavailable";

export class SubstrateViewUnavailable extends Error {
  readonly reason = SUBSTRATE_VIEW_UNAVAILABLE;
  constructor(cause: unknown) {
    super(`${SUBSTRATE_VIEW_UNAVAILABLE}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "SubstrateViewUnavailable";
  }
}

/** What the lane hands the prompt: the retrieved blocks and the scopes they cover. */
export interface LaneView {
  activity: string;
  /** The scopes the view covers, in the order the layer reported them. */
  scopes: string[];
  /** The retrieved content, as markdown sections; empty when the view has no blocks. */
  text: string;
  /** The layer's estimate of the view's tokens. */
  estimatedTokens: number;
}

/** The retrieval policies of the programming activity's cartridges, resolved against what the substrate has. */
export function programmingPolicies(
  adapter: SubstrateAdapter,
  scopes: string[] = ["project", "episode"],
): ResolvedCartridgeRetrieval[] {
  const available = new Set(adapter.listScopes().map((scope) => scope.name));
  const included = scopes.filter((scope) => available.has(scope));
  const missing = scopes.filter((scope) => !available.has(scope));
  return [{
    cartridgeId: WORK_LANE_ACTIVITY,
    scopesIncluded: included,
    scopesMissing: missing,
    scopesDegraded: [],
    fallbackActions: Object.fromEntries(missing.map((scope) => [scope, "continue_with_warning" as const])),
    blocked: false,
  }];
}

/**
 * Build the author's view for one activity. A layer or adapter failure is not swallowed: it becomes a
 * `SubstrateViewUnavailable`, which the session turns into a named stop.
 */
export async function buildLaneView(input: {
  layer: Pick<DefaultSubstrateViewLayer, "buildView">;
  adapter: SubstrateAdapter;
  agentId: string;
  activity?: string;
  policies?: ResolvedCartridgeRetrieval[];
  defaultScopes?: string[];
  maxTokens?: number;
}): Promise<LaneView> {
  const activity = input.activity ?? WORK_LANE_ACTIVITY;
  try {
    const view: SubstrateView = await input.layer.buildView({
      adapter: input.adapter,
      agentDefaults: { agentId: input.agentId, ...(input.defaultScopes ? { defaultScopes: input.defaultScopes } : {}) },
      cartridgePolicies: input.policies ?? programmingPolicies(input.adapter),
      ...(input.maxTokens ? { maxTokens: input.maxTokens } : {}),
    });
    const text = view.results
      .filter((result) => result.status === "ok" && result.content.length > 0)
      .map((result) => `### ${result.scopesMatched[0] ?? "context"}\n\n${result.content}`)
      .join("\n\n");
    return { activity, scopes: view.scopesCovered, text, estimatedTokens: view.estimatedTokens };
  } catch (error) {
    throw new SubstrateViewUnavailable(error);
  }
}

/** A job a worker hands to the lane; running it is the worker's session. */
export interface LaneJob<T> {
  run(signal: AbortSignal): Promise<T>;
}

/** A registered worker: the lane pulls its next job until it has none, and then the worker leaves the lane. */
export interface LaneWorker<T> {
  readonly name: string;
  next(): Promise<LaneJob<T> | null>;
}

export interface LaneFailure {
  worker: string;
  reason: string;
}

export interface LaneResult<T> {
  completed: T[];
  failures: LaneFailure[];
}

/**
 * Run the lane: one sequential loop over the registered workers. Each worker is asked for its next job until it
 * returns null (it leaves the lane); a job that throws is recorded and the lane continues with the next one.
 * A signal stops the lane between jobs.
 */
export async function runLane<T>(
  workers: LaneWorker<T>[],
  signal?: AbortSignal,
  onProgress?: (event: { type: "job-completed" | "job-failed" | "worker-left"; worker: string; reason?: string }) => void,
): Promise<LaneResult<T>> {
  const completed: T[] = [];
  const failures: LaneFailure[] = [];
  for (const worker of workers) {
    while (!signal?.aborted) {
      const job = await worker.next();
      if (job === null) {
        onProgress?.({ type: "worker-left", worker: worker.name });
        break;
      }
      try {
        completed.push(await job.run(signal ?? new AbortController().signal));
        onProgress?.({ type: "job-completed", worker: worker.name });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        failures.push({ worker: worker.name, reason });
        onProgress?.({ type: "job-failed", worker: worker.name, reason });
      }
    }
  }
  return { completed, failures };
}

/** The lane entry point the executor calls; injectable so a test can prove the production path uses it. */
export type LaneRunner = <T>(
  workers: LaneWorker<T>[],
  signal?: AbortSignal,
  onProgress?: (event: { type: "job-completed" | "job-failed" | "worker-left"; worker: string; reason?: string }) => void,
) => Promise<LaneResult<T>>;

/**
 * Run one job through the lane, as production does: the worker registers with exactly this job and leaves the lane
 * when it has none. The lane records a failing job and continues; with one worker and one job there is nothing to
 * continue with, so the failure is rethrown to the caller that reported it before.
 *
 * The job receives the caller's signal unchanged, so a session aborted before it starts is run and stopped by the
 * worker (which reports the stop) rather than skipped silently by the lane.
 */
export async function runJobInLane<T>(
  name: string,
  job: LaneJob<T>,
  signal?: AbortSignal,
  lane: LaneRunner = runLane,
  onFailed?: (worker: string, reason: string) => void,
): Promise<T> {
  let failure: unknown;
  let pulled = false;
  const worker: LaneWorker<T> = {
    name,
    async next() {
      if (pulled) return null;
      pulled = true;
      return {
        async run(laneSignal) {
          // The caller's signal is handed to the job unchanged (an adapter may compare it by identity); the lane's
          // own signal is used only when the caller has none.
          const jobSignal = signal ?? laneSignal;
          try {
            return await job.run(jobSignal);
          } catch (error) {
            failure = error;
            throw error;
          }
        },
      };
    },
  };
  // The lane's own signal stays clear: an already-aborted session must still run and report its stop.
  const result = await lane([worker], undefined, (event) => {
    if (event.type === "job-failed" && event.reason !== undefined) onFailed?.(event.worker, event.reason);
  });
  if (failure !== undefined) throw failure;
  // A lane may swallow a job's exception after recording it (the sequential loop does): the recorded reason is
  // rethrown here so a failed session never reaches the consumer as a success.
  const recorded = result.failures.find((entry) => entry.worker === name);
  if (recorded) throw new Error(recorded.reason);
  if (result.completed.length === 0) throw new Error(`the lane did not run the session job for ${name}`);
  return result.completed[0]!;
}

/**
 * Work lane kinds (anima #741, work-provided-lane).
 *
 * A work belongs to one lane kind. An `anima` work is carried by an in-process session on a provider profile,
 * exactly as before this intent. A `provided` work is carried by an external agent that joined as a job claimer
 * with its own tokens: it holds only the broker capability for the allow-listed publishing operations, it must
 * checkpoint (push the work branch with a handoff note) at a configured cadence, and it ends a work by handing it
 * back with a stop cause. A work without a lane value is an `anima` work, so existing records keep their meaning.
 */

export type LaneKind = "anima" | "provided";

/** Legacy records have no lane value: they are in-process works. */
export function laneOf(value: unknown): LaneKind {
  return value === "provided" ? "provided" : "anima";
}

/** How a provided session says why it stopped. `done` is the normal end of the work. */
export type ProvidedStopCause = "out_of_budget" | "blocked" | "done";

export function isProvidedStopCause(value: unknown): value is ProvidedStopCause {
  return value === "out_of_budget" || value === "blocked" || value === "done";
}

/** Why a claimer was refused the work, or `null` when the lane kinds agree. */
export function laneMismatch(workLane: unknown, claimerLane: unknown): string | null {
  const work = laneOf(workLane);
  const claimer = laneOf(claimerLane);
  return work === claimer ? null : `claimer lane ${claimer} cannot claim a ${work} work`;
}

/**
 * Caps for a provided session (anima #741). They are separate from the in-process caps: a provided session
 * never spends the work's wall time or session allowance, and the work's `maxSessions` does not bound it.
 */
export interface ProvidedCaps {
  /** How often the session is asked to push a checkpoint (advisory, capped at maxSilentMs). The host enforces only maxSilentMs, which bounds the loss from a sudden stop. */
  checkpointEveryMs: number;
  /** How long the host waits for any sign of the session before treating it as silent and ending it. */
  maxSilentMs: number;
  /** How many provided sessions one work may have. */
  maxSessionsPerWork: number;
}

export const DEFAULT_PROVIDED_CAPS: Readonly<ProvidedCaps> = Object.freeze({
  checkpointEveryMs: 10 * 60_000,
  maxSilentMs: 30 * 60_000,
  maxSessionsPerWork: 6,
});

const PROVIDED_CAP_KEYS = Object.keys(DEFAULT_PROVIDED_CAPS) as Array<keyof ProvidedCaps>;

/** Validates provided caps; a missing, non-finite or non-positive limit is rejected, never defaulted. */
export function parseProvidedCaps(input: Partial<ProvidedCaps> = {}): ProvidedCaps {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new RangeError("provided caps must be an object");
  }
  for (const key of Object.keys(input)) {
    if (!(PROVIDED_CAP_KEYS as string[]).includes(key)) throw new RangeError(`unknown provided cap ${key}`);
  }
  const out = {} as ProvidedCaps;
  for (const key of PROVIDED_CAP_KEYS) {
    const value = input[key] === undefined ? DEFAULT_PROVIDED_CAPS[key] : input[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`provided cap ${key} must be a finite positive integer, got ${String(value)}`);
    }
    out[key] = value;
  }
  return out;
}
