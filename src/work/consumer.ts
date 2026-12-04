/**
 * The work handler inside the job consumer (anima #135, WL-2, WL-3, WL-9).
 *
 * A claimed start-work or revise job is tied to its work through the job's work reference, runs one bounded
 * session under the exclusive workspace lock, and ends in exactly one of: handed back for the same author to
 * continue (a clean stop at a cap, a deadline, an interruption), reported failed with the work blocked (a spent
 * cap, no write boundary, an unavailable pinned model, a changed approval, a session that could not be proven
 * stopped), reported done with verified pull-request evidence, or left alone because the lease was lost.
 * Nothing the model says moves the work to review: that needs evidence the host collected.
 */

import { mkdirSync } from "node:fs";
import { LeaseLostError, type MeshClaim, type MeshJob } from "../mesh-jobs/client";
import type { GitHubReader, JobsPort, WorkJobHandler, WorkOutcome, ConsumerLog } from "../mesh-jobs/consumer";
import { issueDigest12, parseWorkRef } from "./approval";
import { DEFAULT_PROVIDED_CAPS, isProvidedStopCause, laneMismatch, type LaneKind, type ProvidedCaps, type ProvidedStopCause } from "./lane";
import { loadWorkConfig, type WorkConfig } from "./config";
import { NO_VERIFIED_PR_PREFIX, PUBLISH_FALLBACK_NO_PR_PREFIX } from "./evidence";
import type { SessionRecord, WorkRecord, WorkStore } from "./store";
import { HANDOFF_MAX_CHARS } from "./work-order";
import type { StopInput } from "./stops";
import { acquireWorkLock, assertCurrentGeneration, StaleGenerationError } from "./supervisor";

/** A heartbeat request got no answer within its timeout. */
class HeartbeatUnanswered extends Error {
  constructor() { super("heartbeat unanswered"); }
}

export type StopCause = "done" | "max_reached" | "interrupted" | "quota" | "provider_error" | "model_unavailable" | "deadline" | "workspace_timeout" | "blocked" | "unverified" | "question" | "worker_error";

export interface SessionResult {
  stopCause: StopCause;
  interruptionSource?: "abort" | "sigint";
  iterations: number;
  execMs: number;
  /** Whether every process of the session was proven stopped (see `stopAndProve`). */
  cessation: "proven" | "unproven";
  /** The check that failed when cessation is unproven; recorded in the stop record. */
  cessationCheck?: string;
  /** The worker's bounded, untrusted description of why it cannot proceed. */
  blockedReason?: string;
}

export interface SessionExecutor {
  /** The adapter that builds the sessions (`loop` for adapter #0); recorded with each session. */
  readonly adapterKind?: string;
  /**
   * Extra time after the deadline before the session is hard-stopped. Only an executor that stops its own work at the
   * deadline and then spends this time on the handoff task may declare it; it reports such an end as `deadline`.
   */
  readonly handoffGraceMs?: number;
  /** Whether the write boundary holds on this host. Checked before every session. */
  ready(): { ok: true } | { ok: false; reason: string } | Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Runs one session to a stop. Must stop and prove cessation when `signal` aborts. */
  runSession(input: {
    work: WorkRecord;
    session: SessionRecord;
    maxIterations: number;
    deadlineMs: number;
    signal: AbortSignal;
    claim: { id: string; jobId: string };
    /** `start-work` for the first pass, `revise` after a review asked for changes. */
    kind: "start-work" | "revise";
  }): Promise<SessionResult>;
}

export type Evidence = { ok: true; url: string } | { ok: false; reason: string };

/** The narrow capability a provided agent gets instead of a GitHub credential (anima #741). */
export interface ProvidedCapability {
  /** The broker socket the agent talks to; only the allow-listed operations are accepted there. */
  socketPath: string;
  /** The session's capability token; compared in constant time by the broker. */
  token: string;
  close(): Promise<void>;
}

/** What a provided session did, as its driver reports it. */
export interface ProvidedSessionEnd {
  /** `silent` is the host's verdict after the maximum silent time; the agent said nothing. */
  cause: ProvidedStopCause | "silent";
  /** The agent's handoff note at the stop; a checkpoint already records its own note. */
  finalNote?: string;
  /** Checkpoints the agent recorded through the callback. */
  checkpoints?: number;
}

/** The host's answer to a checkpoint: the head it verified on the work branch, or why it would not take one. */
export type ProvidedCheckpointResult = { ok: true; head: string } | { ok: false; reason: string };

export interface ProvidedSessionInput {
  work: WorkRecord;
  session: SessionRecord;
  claim: { id: string; jobId: string };
  /** Aborted when the lease is lost or the maximum silent time is reached. */
  signal: AbortSignal;
  /**
   * Checkpoints the session with a handoff note (done, next step, blockers, commands run). The agent names no head: the
   * host commits and pushes the work branch and acknowledges only the commit it verified there, under this session's
   * generation. A refusal leaves the previous accepted checkpoint in place.
   */
  checkpoint: (note: string) => Promise<ProvidedCheckpointResult>;
  /** How often the agent should checkpoint. */
  checkpointEveryMs: number;
  /** Host-issued capability: the only publishing route the agent has. */
  capability: ProvidedCapability;
  /** The last checkpoint of an earlier provided session, when the work continues from one. */
  resume?: { head: string; note: string };
}

/**
 * Runs the host's side of a provided session (anima #741). The external agent does the work with its own tokens;
 * the host records its checkpoints, keeps the lease and decides what its end means. Nothing here runs a model.
 */
export type ProvidedSessionRunner = (input: ProvidedSessionInput) => Promise<ProvidedSessionEnd>;

/**
 * The host side of one checkpoint (anima #741): commit and push the work branch, then prove the work branch on the
 * remote is at that commit. Only a `head` returned here is recorded, so a checkpoint a next claimer is told to resume
 * at is one the host can open. A failure returns no head and the earlier checkpoint stands.
 */
export type ProvidedCheckpointPublisher = (input: {
  work: WorkRecord;
  session: SessionRecord;
  claim: { id: string; jobId: string };
  generation: number;
  note: string;
  signal: AbortSignal;
}) => Promise<ProvidedCheckpointResult>;

/** Issues one session's capability: the broker socket and token, fenced to the claim. */
export type ProvidedCapabilityIssuer = (
  input: { work: WorkRecord; session: SessionRecord; claim: { id: string; jobId: string } },
) => Promise<ProvidedCapability>;

export interface WorkHandlerDeps {
  store: WorkStore;
  executor: SessionExecutor;
  github: GitHubReader;
  heartbeatMs: number;
  /**
   * How long one heartbeat request may stay unanswered before the lease is treated as lost (fail closed). Defaults
   * to one heartbeat interval, at least 10s. Without it a request the gateway never answers would hold the
   * handler (it waits for the pending request before every decision) and stop later heartbeats.
   */
  heartbeatTimeoutMs?: number;
  /** Verifies, from GitHub, the pull request this work produced. The only way a work reaches review. */
  collectEvidence: (workId: string, options: { revise: boolean; guard?: () => void | Promise<void> }) => Promise<Evidence>;
  /** Read-only lookup; an unavailable lookup cannot establish that no PR exists. */
  findPublishedPr?: (repo: string, branch: string) => Promise<boolean>;
  /** Recheck the standing review before a revision spends a work session. */
  validateRevision?: (work: WorkRecord) => Promise<{ ok: true } | { ok: false; reason: string }>;
  config?: WorkConfig;
  /** Agents that may carry works besides `config.author`; each work is pinned to the one that first claims it. */
  authors?: string[];
  maxConcurrentWorks?: number;
  /**
   * Host-side safety net for a session that committed but did not publish. It returns
   * published=true only after the host itself pushed the branch and, for a start-work, opened the PR; the normal
   * evidence check still decides. Absent keeps the old behavior.
   */
  publishFallback?: (input: {
    work: WorkRecord;
    kind: "start-work" | "revise";
    stopCause: StopCause;
    limitTerminal?: boolean;
    guard?: () => void;
    settledGuard?: () => Promise<void>;
  }) => Promise<{
    published: boolean;
    reason?: string;
    /** The host itself committed and published (publish-host.ts): recorded as a work event once the PR is verified. */
    host?: { sha: string; prOutput: string; checks: string[] };
    /** The host pushed the branch but a pull request may not exist (SC-027); confirmed here before anything is recorded. */
    hostPushed?: boolean;
    /** The host commit on the remote when `hostPushed` is true. */
    hostSha?: string;
  }>;
  /** Writes the session's stop record (rfcclub/anima#238 AC-8). Absent keeps the old behavior. */
  recordStop?: (input: StopInput) => unknown;
  /** External workers may continue only from a trusted checkpoint. */
  continuation?: (work: WorkRecord) => { ok: true } | { ok: false; reason: string };
  /**
   * Agents allowed to carry `provided` works (anima #741). They are not authors: they run their own session with
   * their own tokens and never count against the in-process caps.
   */
  providedClaimers?: string[];
  /** Caps of provided sessions; defaults to `DEFAULT_PROVIDED_CAPS`. */
  providedCaps?: ProvidedCaps;
  /** The host side of a provided session. Without it a provided work cannot run and is left for a host that has it. */
  providedSession?: ProvidedSessionRunner;
  /** Issues the narrow broker capability for one provided session. */
  providedCapability?: ProvidedCapabilityIssuer;
  /**
   * The host side of a checkpoint. Without it a provided session cannot checkpoint, so every checkpoint is refused
   * and the work can only be handed back at the checkpoint it already had.
   */
  providedCheckpoint?: ProvidedCheckpointPublisher;
  /**
   * How long the host waits for the provided driver to settle after it aborted the session (lease lost, the maximum
   * silent time, or the cap). The host then ends the session at its last accepted checkpoint whether or not the remote
   * side ever answers, so a disconnected driver cannot hold the work. Defaults to 10s.
   */
  providedStopGraceMs?: number;
  now?: () => number;
  log?: ConsumerLog;
}

const failed: WorkOutcome = { kind: "report", report: { outcome: "failed" } };

/** GitHub's own answer for an issue number that does not exist. Anything vaguer (a 404 for a missing permission, a missing binary, DNS) may pass and is not proof. */
const ISSUE_GONE = /could not resolve to an issue or pull request with the number/i;
/** Consecutive releases for one job after a temporary issue-lookup failure (about two hours at the default backoff) before the claim is reported failed. */
const MAX_TRANSIENT_RELEASES = 240;
const LOOKUP_RETRY_EVENT = "issue-lookup-retry";
const LOOKUP_RECOVERED_EVENT = "issue-lookup-recovered";

export function createWorkHandler(deps: WorkHandlerDeps): WorkJobHandler {
  const { store, executor } = deps;
  const config = deps.config ?? loadWorkConfig({});
  const log: ConsumerLog = deps.log ?? (() => {});
  const authors = new Set([config.author, ...(deps.authors ?? [])]);
  // Provided claimers are an explicit list; they never count as authors and never spend the in-process caps.
  const providedClaimers = new Set(deps.providedClaimers ?? []);
  const providedCaps = deps.providedCaps ?? DEFAULT_PROVIDED_CAPS;
  const maxConcurrentWorks = deps.maxConcurrentWorks ?? authors.size;
  let activeWorks = 0;

  const block = (workId: string, reason: string): WorkOutcome => {
    store.setState(workId, "blocked", reason);
    log("info", "work blocked", { workId, reason });
    return failed;
  };

  /** Consecutive temporary lookup failures recorded for this work since the last successful lookup. */
  const lookupRetries = (workId: string): number => store.countEventsSince(workId, LOOKUP_RETRY_EVENT, LOOKUP_RECOVERED_EVENT);

  const handler: WorkJobHandler = {
    async run({ worker, claim, job, jobs }): Promise<WorkOutcome> {
      const ref = parseWorkRef(job.workRef);
      if (!ref) {
        log("error", "work job has no readable work reference", { claimId: claim.id });
        return failed;
      }
      const claimerLane: LaneKind | null = providedClaimers.has(worker) ? "provided" : authors.has(worker) ? "anima" : null;
      if (claimerLane === null) {
        log("info", "work job is not for this worker", { agent: worker, author: config.author, claimId: claim.id });
        return failed;
      }

      const existing = store.getWork(ref.workId);
      // A work belongs to one lane kind: a claimer of the other kind leaves the job for a claimer of the work's kind.
      if (existing && laneMismatch(existing.lane, claimerLane)) {
        log("info", "work job is for another lane kind", { agent: worker, workId: existing.workId, lane: existing.lane, claimer: claimerLane, claimId: claim.id });
        return { kind: "release" };
      }
      // Another listed author owns this anima work: leave the job for it. Failing it would end a live work. A
      // provided work is not pinned to one claimer: any agent on the provided allow-list may continue it.
      if (existing && existing.lane === "anima" && existing.author !== worker && authors.has(existing.author)) {
        log("info", "work job is pinned to another author", { agent: worker, workId: existing.workId, claimId: claim.id });
        return { kind: "release" };
      }
      let work: WorkRecord;
      if (existing) {
        work = existing;
      } else {
        if (job.type === "revise") {
          log("info", "revision refused: work does not exist", { workId: ref.workId });
          return failed;
        }
        const created = store.createWork({
          repo: job.target.repo, issue: job.target.number, approvedDigest: ref.digest, config: { ...config, author: worker },
          workId: ref.workId, lane: claimerLane,
        });
        if (created.refused) {
          log("info", "work refused", { reason: created.refused, workId: created.work.workId });
          return failed;
        }
        work = created.work;
      }
      // An `anima` work is pinned to the author that first claimed it; any allowed `provided` claimer may continue
      // a provided work, since its lane rule is the claim list, not one agent.
      if (work.lane === "anima" && work.author !== worker) return failed;
      const matchesRevision = (current: WorkRecord): boolean =>
        job.target.kind === "pr" && job.target.repo.toLowerCase() === current.repo.toLowerCase() &&
        job.target.number === current.prNumber && typeof job.target.headSha === "string" &&
        Boolean(current.prHead) && job.target.headSha.toLowerCase() === current.prHead!.toLowerCase() &&
        ref.digest === current.approvedDigest.slice(0, 12);
      if (job.type === "revise" && !matchesRevision(work)) {
        log("info", "revision refused: job does not match the recorded work and PR head", { workId: work.workId });
        return failed;
      }
      if (work.state === "blocked" || work.state === "accepted") {
        log("info", "work refused", { workId: work.workId, state: work.state, reason: work.blockedReason });
        return failed;
      }

      // The approval check is against the approved ISSUE, not the job target: a revise job targets the PR number.
      let issue: Awaited<ReturnType<typeof deps.github.issue>>;
      try {
        issue = await deps.github.issue(work.repo, work.issue);
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        if (ISSUE_GONE.test(text)) {
          // The approved issue was deleted or moved: no later claim can succeed, so the work ends with the cause.
          return block(work.workId, "issue no longer exists");
        }
        // A temporary failure (network, rate limit, GitHub outage) is not a verdict on the work: hand the claim back
        // so the same job can be claimed again after the backoff, for about two hours of outage; after that the work is blocked with the cause.
        // The count is kept in the work's own events so it survives a restart of the service.
        const tries = lookupRetries(work.workId) + 1;
        if (tries <= MAX_TRANSIENT_RELEASES) {
          store.appendEvent(work.workId, LOOKUP_RETRY_EVENT, { jobId: job.id, tries });
          log("info", "issue lookup failed; releasing the claim", { workId: work.workId, tries, error: text.slice(0, 200) });
          return { kind: "release" };
        }
        log("error", "issue lookup kept failing; blocking the work", { workId: work.workId, tries, error: text.slice(0, 200) });
        // The claim is reported failed and the queue will not offer the job to this worker again, so the work must
        // not stay queued with no way to run: it is blocked with the cause and an edit of the issue starts a new one.
        return block(work.workId, "issue lookup kept failing");
      }
      if (lookupRetries(work.workId) > 0) store.appendEvent(work.workId, LOOKUP_RECOVERED_EVENT, { jobId: job.id });
      if (store.observeApproval(work.workId, issueDigest12(issue.body)) === "blocked") {
        const blocked = store.getWork(work.workId);
        log("info", "work refused", { workId: work.workId, state: "blocked", reason: blocked?.blockedReason ?? null });
        return failed;
      }

      if (work.lane === "provided") return runProvided(work, claim, job, jobs, block);

      const ready = await executor.ready();
      if (!ready.ok) return block(work.workId, ready.reason);

      mkdirSync(work.root, { recursive: true, mode: 0o700 });
      const lock = acquireWorkLock(work.root);
      if (!lock) {
        log("info", "work is being run by another supervisor", { workId: work.workId });
        return { kind: "release" };
      }
      try {
        if (job.type === "revise") {
          const pr = await deps.github.pullRequest(work.repo, job.target.number);
          const current = store.getWork(work.workId);
          if (!current || current.state === "blocked" || current.state === "accepted" ||
              !matchesRevision(current) || pr.state !== "open" || pr.merged !== false ||
              pr.headSha.toLowerCase() !== job.target.headSha!.toLowerCase()) {
            log("info", "revision refused: work or live PR state or head changed", { workId: work.workId });
            return failed;
          }
          const feedback = await deps.validateRevision?.(current);
          if (feedback && !feedback.ok) {
            log("info", "revision refused: review feedback changed", { workId: work.workId, reason: feedback.reason });
            return failed;
          }
          // The review check itself is remote: work may have changed while it was in flight.
          const checked = store.getWork(work.workId);
          if (!checked || checked.generation !== current.generation || checked.state !== current.state ||
              !matchesRevision(checked)) {
            log("info", "revision refused: work changed during feedback validation", { workId: work.workId });
            return failed;
          }
          work = checked;
        }
        return await runOne(work, claim, job, jobs, block);
      } finally {
        lock.release();
      }
    },
  };

  return {
    async run(input) {
      if (!authors.has(input.worker)) return handler.run(input);
      if (activeWorks >= maxConcurrentWorks) return { kind: "release" };
      activeWorks += 1;
      try {
        return await handler.run(input);
      } finally {
        activeWorks -= 1;
      }
    },
  };

  /**
   * The host side of a provided work (anima #741). An external agent holds the claim and runs its own session with
   * its own tokens; the host records its checkpoints, keeps the lease this handler already tracks and decides what
   * a stop means. It never spends the work's session or wall allowance, and never runs a model here.
   *
   * A `done` stop still needs host-collected pull-request evidence. Every other stop hands the work back: the work
   * returns to the queue at the last recorded checkpoint (its head and note), and the loss between that checkpoint
   * and the stop is bounded by the configured cadence. A work done after the last checkpoint is lost by design.
   */
  async function runProvided(
    work: WorkRecord, claim: MeshClaim, job: MeshJob, jobs: JobsPort,
    blockWork: (workId: string, reason: string) => WorkOutcome,
  ): Promise<WorkOutcome> {
    const runner = deps.providedSession;
    const issueCapability = deps.providedCapability;
    if (!runner || !issueCapability) {
      // This host does not run provided sessions: leave the job for one that does, rather than fail a live work.
      log("info", "provided work left for a host that runs provided sessions", { workId: work.workId, claimId: claim.id });
      return { kind: "release" };
    }
    // Read before any return narrows `job.type`: a provided work never takes a revise job.
    const revise = job.type === "revise";
    if (revise) return blockWork(work.workId, "a provided work does not take a revise job");

    const reserved = store.reserveProvidedSession(work.workId, { jobId: job.id, claimId: claim.id }, providedCaps);
    if (!reserved.ok) {
      log("info", "no provided session reserved", { workId: work.workId, reason: reserved.reason });
      return failed;
    }
    const session = reserved.session;
    const generation = session.generation;

    // The heartbeat is the lease, exactly as for an in-process session: a lost or unanswered one aborts the session
    // so the agent stops writing before the host decides anything about the work.
    const controller = new AbortController();
    let leaseLost = false;
    let inflight: Promise<void> | null = null;
    const heartbeatTimeoutMs = deps.heartbeatTimeoutMs ?? Math.max(deps.heartbeatMs, 10_000);
    const heartbeat = setInterval(() => {
      if (inflight) return;
      const request = jobs.heartbeat(claim.id);
      request.catch(() => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      const unanswered = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new HeartbeatUnanswered()), heartbeatTimeoutMs);
      });
      inflight = Promise.race([request, unanswered]).then(() => { inflight = null; }, (error) => {
        inflight = null;
        if (error instanceof LeaseLostError || error instanceof HeartbeatUnanswered) {
          leaseLost = true;
          controller.abort();
          if (error instanceof HeartbeatUnanswered) {
            log("error", "provided heartbeat unanswered; treating the lease as lost", { claimId: claim.id, timeoutMs: heartbeatTimeoutMs });
          }
        } else {
          log("error", "provided heartbeat failed", { claimId: claim.id, error: error instanceof Error ? error.message : String(error) });
        }
      }).finally(() => clearTimeout(timer));
    }, deps.heartbeatMs);
    const settle = async () => { while (inflight) await inflight; };

    // The maximum silent time: every checkpoint is a sign of life and restarts the window. When it runs out the
    // session is over whether or not the agent is still there, and whatever it did since the last checkpoint is lost.
    let silent = false;
    let silence: ReturnType<typeof setTimeout> | undefined;
    const restartSilence = () => {
      if (silence) clearTimeout(silence);
      silence = setTimeout(() => {
        if (!controller.signal.aborted) {
          silent = true;
          controller.abort();
        }
      }, providedCaps.maxSilentMs);
    };

    let capability: ProvidedCapability;
    try {
      capability = await issueCapability({ work, session, claim: { id: claim.id, jobId: job.id } });
    } catch (error) {
      clearInterval(heartbeat);
      store.closeSession(session.sessionId, { iterations: 0, execMs: 0, stopCause: "capability-error" });
      return blockWork(work.workId, `provided capability could not be issued: ${error instanceof Error ? error.message : String(error)}`);
    }

    // A checkpoint names no head: the host commits and pushes the work branch and acknowledges the commit it verified
    // there, under this session's generation. Only an acknowledged head is recorded, so every head a next claimer is
    // told to resume at is one the host can open. When the acknowledgement fails the earlier checkpoint stands.
    let ended = false;
    const checkpoint = async (note: string): Promise<ProvidedCheckpointResult> => {
      if (ended || controller.signal.aborted) return { ok: false, reason: "session is over" };
      const publisher = deps.providedCheckpoint;
      if (!publisher) return { ok: false, reason: "this host cannot publish a checkpoint" };
      let published: ProvidedCheckpointResult;
      try {
        published = await publisher({ work, session, claim: { id: claim.id, jobId: job.id }, generation, note, signal: controller.signal });
      } catch (error) {
        published = { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
      if (!published.ok) {
        log("info", "provided checkpoint not published", { workId: work.workId, sessionId: session.sessionId, reason: published.reason });
        return published;
      }
      // The session may have been fenced off while the push was in flight: a head the host can no longer own is not
      // acknowledged, and the earlier checkpoint stands.
      if (ended || controller.signal.aborted) return { ok: false, reason: "session is over" };
      const recorded = store.recordCheckpoint({
        workId: work.workId, sessionId: session.sessionId, generation, head: published.head, note,
      });
      if (!recorded) {
        log("info", "provided checkpoint refused by the fence", { workId: work.workId, sessionId: session.sessionId });
        return { ok: false, reason: "the fence refused this checkpoint" };
      }
      restartSilence();
      return { ok: true, head: recorded.head };
    };

    // A provided session continues from the last recorded checkpoint of an earlier one, if there is one. A provided
    // session never spends the work's session counters, so the checkpoint, not `sessionsUsed`, says what to resume at.
    const previous = store.lastCheckpoint(work.workId);

    // The host stops waiting on its own clock. A driver that never settles after the abort (a disconnected transport,
    // a harness that lost the session) must not hold the work: the lease, the capability and the newest checkpoint are
    // all the host needs to end the session and hand it back.
    const stopGraceMs = Math.max(0, deps.providedStopGraceMs ?? 10_000);
    restartSilence();
    const driver = runner({
      work, session, claim: { id: claim.id, jobId: job.id }, signal: controller.signal,
      checkpoint, checkpointEveryMs: providedCaps.checkpointEveryMs, capability,
      ...(previous ? { resume: { head: previous.head, note: previous.note } } : {}),
    });
    // A late failure is not this handler's: it is reported by the race below or dropped after the host stopped waiting.
    driver.catch(() => {});
    const endedByHost = new Promise<"stopped">((resolve) => {
      const stop = () => {
        // Let the process exit while the host waits: the wait is bounded by the timer either way.
        const timer = setTimeout(() => resolve("stopped"), stopGraceMs) as unknown as { unref?: () => void };
        timer.unref?.();
      };
      if (controller.signal.aborted) stop();
      else controller.signal.addEventListener("abort", stop, { once: true });
    });
    let end: ProvidedSessionEnd;
    let hostStopped = false;
    try {
      const settled = await Promise.race([
        driver.then((result) => ({ result }), (error) => ({
          result: { cause: "blocked", finalNote: `provided session failed: ${error instanceof Error ? error.message : String(error)}` } as ProvidedSessionEnd,
        })),
        endedByHost.then(() => ({ stopped: true as const })),
      ]);
      if ("stopped" in settled) {
        // The host gave up waiting: the last accepted checkpoint is the session's end state, as a silent stop is.
        hostStopped = true;
        end = { cause: "silent" };
        if (!silent) silent = true;
      } else {
        end = settled.result;
      }
    } finally {
      // Fenced off before anything is decided: a straggler that wakes up later cannot push or record another checkpoint.
      ended = true;
      if (silence) clearTimeout(silence);
      clearInterval(heartbeat);
      await capability.close().catch(() => {});
      await settle();
    }
    if (hostStopped) {
      log("info", "provided session did not settle after the host stopped it", {
        workId: work.workId, sessionId: session.sessionId, stopGraceMs,
      });
    }

    const cause: ProvidedStopCause | "silent" = silent ? "silent" : isProvidedStopCause(end.cause) ? end.cause : "blocked";
    const checkpointed = store.lastCheckpoint(work.workId);
    const finalNote = typeof end.finalNote === "string" && end.finalNote.trim() !== "" ? end.finalNote.trim().slice(0, HANDOFF_MAX_CHARS) : undefined;
    store.closeSession(session.sessionId, { iterations: 0, execMs: 0, stopCause: cause === "silent" ? "interrupted" : cause });

    if (leaseLost) return { kind: "lease-lost" };
    if (store.getWork(work.workId)?.generation !== generation) return failed;

    if (cause === "done") {
      try {
        const evidence = await deps.collectEvidence(work.workId, { revise });
        if (!evidence.ok) return blockWork(work.workId, `${NO_VERIFIED_PR_PREFIX}${evidence.reason}`);
        store.setState(work.workId, "in-review");
        store.appendEvent(work.workId, "job-reported", { jobId: job.id, type: job.type, lane: "provided" });
        if (!revise) store.setStartJob(work.workId, job.id);
        return { kind: "report", report: { outcome: "done", evidenceRef: evidence.url } };
      } catch (error) {
        if (error instanceof LeaseLostError) return { kind: "lease-lost" };
        throw error;
      }
    }

    if (cause === "blocked") {
      return blockWork(work.workId, `provided agent reported blocked: ${finalNote ?? "unspecified blocker"}`);
    }

    // out_of_budget or silent: the work returns to the queue at the last checkpoint, with its note for the next
    // claimer. The provided session cap is what eventually stops a work whose sessions never checkpoint.
    store.appendEvent(work.workId, "provided-handoff", {
      sessionId: session.sessionId,
      cause,
      ...(checkpointed ? { head: checkpointed.head, note: checkpointed.note, seq: checkpointed.seq } : {}),
      ...(finalNote ? { finalNote } : {}),
    });
    log("info", "provided work handed back at its last checkpoint", {
      workId: work.workId, cause, ...(checkpointed ? { head: checkpointed.head } : {}),
    });
    return { kind: "release" };
  }

  async function runOne(
    work: WorkRecord, claim: MeshClaim, job: MeshJob, jobs: JobsPort,
    blockWork: (workId: string, reason: string) => WorkOutcome,
  ): Promise<WorkOutcome> {
    const adapter = executor.adapterKind ?? "loop";
    if (adapter !== "loop") {
      if (config.externalAdapter !== "low") return blockWork(work.workId, "external adapter is disabled");
      const continuation = deps.continuation?.(work) ?? { ok: false as const, reason: "continuation check unavailable" };
      if (!continuation.ok) return blockWork(work.workId, continuation.reason);
    }
    const reserved = store.reserveSession(work.workId, { jobId: job.id, claimId: claim.id }, adapter, executor.handoffGraceMs ?? 0);
    if (!reserved.ok) {
      log("info", "no session reserved", { workId: work.workId, reason: reserved.reason });
      return failed;
    }

    // The stop record (AC-8) for every session end. A record that cannot be written blocks the work; the caller
    // must then stop (false), so nothing later moves the work on.
    const writeStop = (stop: { stopCause: string; cessation: "proven" | "unproven"; cessationCheck?: string }): boolean => {
      if (!deps.recordStop) return true;
      try {
        deps.recordStop({
          work, session: store.getSession(reserved.session.sessionId) ?? reserved.session, adapter, ...stop,
          leaseHeld: !leaseLost, generationCurrent: store.getWork(work.workId)?.generation === reserved.session.generation,
        });
        return true;
      } catch (error) {
        log("error", "work stop record failed", { workId: work.workId, error: error instanceof Error ? error.message : String(error) });
        blockWork(work.workId, "stop record could not be written");
        return false;
      }
    };

    const controller = new AbortController();
    let leaseLost = false;
    // One heartbeat request at a time, so answers cannot arrive out of order, and the pending one is awaited
    // (`settle`) before any decision that depends on `leaseLost`: a lost lease can arrive after the session ends.
    let inflight: Promise<void> | null = null;
    const heartbeatTimeoutMs = deps.heartbeatTimeoutMs ?? Math.max(deps.heartbeatMs, 10_000);
    const heartbeat = setInterval(() => {
      if (inflight) return;
      const request = jobs.heartbeat(claim.id);
      request.catch(() => {}); // an abandoned request that fails later is not an unhandled rejection
      let timer: ReturnType<typeof setTimeout> | undefined;
      const unanswered = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new HeartbeatUnanswered()), heartbeatTimeoutMs);
      });
      inflight = Promise.race([request, unanswered]).then(() => { inflight = null; }, (error) => {
        inflight = null;
        if (error instanceof LeaseLostError) {
          leaseLost = true;
          controller.abort();
        } else if (error instanceof HeartbeatUnanswered) {
          // Whether the lease still holds is unknown: stop writing, as for a lost lease.
          leaseLost = true;
          controller.abort();
          log("error", "work heartbeat unanswered; treating the lease as lost", { claimId: claim.id, timeoutMs: heartbeatTimeoutMs });
        } else {
          log("error", "work heartbeat failed", { claimId: claim.id, error: error instanceof Error ? error.message : String(error) });
        }
      }).finally(() => clearTimeout(timer));
    }, deps.heartbeatMs);
    const settle = async () => { while (inflight) await inflight; };
    let deadlineAborted = false;
    const deadline = setTimeout(() => {
      if (!controller.signal.aborted) {
        deadlineAborted = true;
        controller.abort();
      }
    }, reserved.deadlineMs + Math.max(0, executor.handoffGraceMs ?? 0));

    let result: SessionResult;
    try {
      result = await executor.runSession({
        work, session: reserved.session, maxIterations: reserved.maxIterations, deadlineMs: reserved.deadlineMs,
        signal: controller.signal, claim: { id: claim.id, jobId: job.id }, kind: job.type === "revise" ? "revise" : "start-work",
      });
    } catch (error) {
      // The session ended in a way nobody can describe: charge it in full, keep the work, and stay blocked.
      clearInterval(heartbeat);
      clearTimeout(deadline);
      await settle();
      store.closeSession(reserved.session.sessionId, { iterations: work.caps.maxIterationsPerSession, execMs: reserved.deadlineMs, stopCause: "executor-error" });
      const recorded = writeStop({ stopCause: "executor-error", cessation: "unproven", cessationCheck: "executor-error" });
      // Cessation is unknown, so the work stays blocked here whatever else happened; but when the lease is gone
      // (the abort may be why the executor failed) the claim is no longer ours to report on.
      const outcome = blockWork(
        work.workId,
        `session executor failed: ${error instanceof Error ? error.message : String(error)}${recorded ? "" : "; stop record could not be written"}`,
      );
      return leaseLost ? { kind: "lease-lost" } : outcome;
    }
    clearTimeout(deadline);
    await settle();
    // A timer firing alone does not prove it caused an earlier SIGINT or unknown interruption.
    // Late lease loss, stale generation and unproven cessation remain fail-closed.
    if (deadlineAborted && result.stopCause === "interrupted" && result.interruptionSource === "abort" && result.cessation === "proven" &&
        !leaseLost && store.getWork(work.workId)?.generation === reserved.session.generation) {
      result = { ...result, stopCause: "deadline" };
    }
    store.closeSession(reserved.session.sessionId, { iterations: result.iterations, execMs: result.execMs, stopCause: result.stopCause });
    const closedWork = store.getWork(work.workId);
    const limitTerminal = job.type === "start-work" &&
      (result.stopCause === "deadline" || result.stopCause === "max_reached") && Boolean(closedWork) &&
      (closedWork!.execMsUsed >= closedWork!.caps.workWallMs || closedWork!.sessionsUsed >= closedWork!.caps.maxSessions);
    // The host fallback publishes under the same lease as the session did, so the heartbeat runs until it is done.
    const priorLimitDecline = store.listEvents(work.workId).some((event, index, events) =>
      event.kind === "limit-terminal-declined" &&
      !events.slice(index + 1).some((later) => later.kind === "operator-recovery" || later.kind === "limit-continuation"));
    const fallbackRuns = (result.stopCause === "done" || result.stopCause === "max_reached" ||
      (result.stopCause === "deadline" && limitTerminal))
      && (!limitTerminal || !priorLimitDecline)
      && Boolean(deps.publishFallback) && !leaseLost && result.cessation !== "unproven";
    const checkExhaustion = result.stopCause === "max_reached" && Boolean(deps.findPublishedPr);
    if (!fallbackRuns && !checkExhaustion) clearInterval(heartbeat);

    const recorded = writeStop({
      stopCause: result.stopCause, cessation: result.cessation,
      ...(result.cessation === "unproven" ? { cessationCheck: result.cessationCheck ?? "cessation-unproven" } : {}),
    });
    if (!recorded) {
      clearInterval(heartbeat);
      return leaseLost ? { kind: "lease-lost" } : failed;
    }

    if (result.cessation === "unproven") {
      clearInterval(heartbeat);
      const reason = result.stopCause === "workspace_timeout"
        ? "cessation-unproven: workspace preparation timed out and its processes could not be shown to have stopped"
        : "cessation-unproven: the session's processes could not be shown to have stopped";
      blockWork(work.workId, reason);
      return leaseLost ? { kind: "lease-lost" } : failed;
    }
    if (leaseLost) {
      clearInterval(heartbeat);
      return { kind: "lease-lost" };
    }

    // Throws unless this session still holds the lease and the work's current generation.
    const guard = () => {
      if (leaseLost) throw new LeaseLostError(409, `lease lost for claim ${claim.id}`);
      assertCurrentGeneration(store, work.workId, reserved.session.generation);
    };
    // The guard for decisions made after an await: the heartbeat answer still on its way is read first.
    const settledGuard = async () => { await settle(); guard(); };
    // What a writer that no longer holds the work does with a failed guard: nothing more.
    const fenced = (error: unknown): WorkOutcome | null => {
      if (leaseLost || error instanceof LeaseLostError) return { kind: "lease-lost" };
      if (error instanceof StaleGenerationError) return failed;
      return null;
    };
    const blockIfExhaustedWithoutPr = async (): Promise<WorkOutcome | null> => {
      const current = store.getWork(work.workId);
      if (!checkExhaustion || !deps.findPublishedPr || !current || current.state !== "checkpointed" ||
          current.sessionsUsed < current.caps.maxSessions) return null;
      try {
        await settledGuard();
        const hasPr = await deps.findPublishedPr(current.repo, current.branch);
        await settledGuard();
        if (hasPr) return null;
        const latest = store.getWork(work.workId);
        if (!latest || latest.state !== "checkpointed" || latest.sessionsUsed < latest.caps.maxSessions) return null;
        return blockWork(work.workId, `sessions exhausted (${latest.sessionsUsed} of ${latest.caps.maxSessions} used)`);
      } catch (error) {
        const outcome = fenced(error);
        if (outcome) return outcome;
        log("error", "could not check pull request before blocking exhausted work", {
          workId: work.workId, error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    };

    if (fallbackRuns && deps.publishFallback) {
      try {
        const fallback = await deps.publishFallback({
          work,
          kind: job.type === "revise" ? "revise" : "start-work",
          stopCause: result.stopCause,
          limitTerminal,
          guard,
          settledGuard,
        });
        await settle();
        if (leaseLost) return { kind: "lease-lost" };
        if (fallback.published) {
          const evidence = await deps.collectEvidence(work.workId, { revise: job.type === "revise", guard: settledGuard });
          // The answer may have come after the lease or generation went: neither a block nor a report is ours then.
          await settledGuard();
          if (!evidence.ok) {
            return blockWork(work.workId, `${PUBLISH_FALLBACK_NO_PR_PREFIX}${evidence.reason}`);
          }
          if (fallback.host) {
            // SC-028: the pull request exists; failing to note who published it must not undo that.
            try {
              store.appendEvent(work.workId, "published-by-host", { url: evidence.url, stopCause: result.stopCause, checks: fallback.host.checks });
            } catch (error) {
              log("error", "could not record the host publish event", { workId: work.workId, error: error instanceof Error ? error.message : String(error) });
            }
          }
          store.setState(work.workId, "in-review");
          store.appendEvent(work.workId, "job-reported", { jobId: job.id, type: job.type });
          if (job.type === "start-work") store.setStartJob(work.workId, job.id);
          log("info", "work published by host fallback", { workId: work.workId, url: evidence.url });
          return { kind: "report", report: { outcome: "done", evidenceRef: evidence.url } };
        }
        if (fallback.reason) log("info", "work publish fallback skipped", { workId: work.workId, reason: fallback.reason });
        if (limitTerminal) {
          const reason = fallback.reason || "no reason given";
          let hasPublishedPr = reason === "pull request already exists" ? true : null;
          if (hasPublishedPr === null && deps.findPublishedPr) {
            try {
              const current = store.getWork(work.workId);
              await settledGuard();
              hasPublishedPr = await deps.findPublishedPr(current!.repo, current!.branch);
              await settledGuard();
            } catch (error) {
              const outcome = fenced(error);
              if (outcome) return outcome;
              log("error", "could not check pull request after publish fallback decline", {
                workId: work.workId, error: error instanceof Error ? error.message : String(error),
              });
            }
          }
          if (hasPublishedPr === true) {
            const evidence = await deps.collectEvidence(work.workId, { revise: job.type === "revise", guard: settledGuard });
            await settledGuard();
            if (!evidence.ok) return blockWork(work.workId, `${NO_VERIFIED_PR_PREFIX}${evidence.reason}`);
            store.setState(work.workId, "in-review");
            store.appendEvent(work.workId, "job-reported", { jobId: job.id, type: job.type });
            if (job.type === "start-work") store.setStartJob(work.workId, job.id);
            return { kind: "report", report: { outcome: "done", evidenceRef: evidence.url } };
          }
          if (hasPublishedPr === false) {
            const latest = store.getWork(work.workId);
            const limit = latest && latest.execMsUsed >= latest.caps.workWallMs
              ? "execution time limit reached"
              : `sessions exhausted (${latest?.sessionsUsed ?? 0} of ${latest?.caps.maxSessions ?? 0} used)`;
            store.appendEvent(work.workId, "limit-terminal-declined", { limit, reason });
            if (fallback.hostPushed) {
              // SC-027: only now is the absence of a pull request confirmed (an unknown lookup or an existing PR never
              // reaches this branch) and the guards have just been re-checked, so the event is true and ours to write.
              try {
                store.appendEvent(work.workId, "host-push-without-pr", {
                  branch: work.branch, ...(fallback.hostSha ? { commit: fallback.hostSha } : {}), reason,
                });
              } catch (error) {
                log("error", "could not record the host push event", { workId: work.workId, error: error instanceof Error ? error.message : String(error) });
              }
            }
            // The remote PR check has settled; the same lease and generation must still own this decision.
            await settledGuard();
            const continued = store.continueAfterLimit({ workId: work.workId, root: work.root,
              generation: reserved.session.generation, sessionId: reserved.session.sessionId,
              jobType: job.type === "revise" ? "revise" : "start-work", state: "checkpointed" });
            if (continued) return { kind: "release" };
            return blockWork(work.workId, `${limit}; publish fallback declined: ${reason}`);
          }
        }
        const exhausted = await blockIfExhaustedWithoutPr();
        if (exhausted) return exhausted;
      } catch (error) {
        log("error", "work publish fallback failed", { workId: work.workId, error: error instanceof Error ? error.message : String(error) });
        // A writer that no longer holds the work must not carry on to report or block it.
        const outcome = fenced(error);
        if (outcome) return outcome;
        const exhausted = await blockIfExhaustedWithoutPr();
        if (exhausted) return exhausted;
      } finally {
        clearInterval(heartbeat);
        await settle();
      }
      // Whatever the fallback did (or failed to do), the old path below must still own the work.
      try {
        await settledGuard();
      } catch (error) {
        return fenced(error) ?? failed;
      }
    } else if (checkExhaustion) {
      try {
        const exhausted = await blockIfExhaustedWithoutPr();
        if (exhausted) return exhausted;
      } finally {
        clearInterval(heartbeat);
        await settle();
      }
      try {
        await settledGuard();
      } catch (error) {
        return fenced(error) ?? failed;
      }
    }

    switch (result.stopCause) {
      case "done": {
        try {
          await settledGuard();
          const evidence = await deps.collectEvidence(work.workId, { revise: job.type === "revise", guard: settledGuard });
          await settledGuard(); // the answer may have come after the lease or generation went
          if (!evidence.ok) return blockWork(work.workId, `${NO_VERIFIED_PR_PREFIX}${evidence.reason}`);
          store.setState(work.workId, "in-review");
          store.appendEvent(work.workId, "job-reported", { jobId: job.id, type: job.type });
          if (job.type === "start-work") store.setStartJob(work.workId, job.id);
          return { kind: "report", report: { outcome: "done", evidenceRef: evidence.url } };
        } catch (error) {
          const outcome = fenced(error);
          if (outcome) return outcome;
          throw error;
        }
      }
      case "model_unavailable":
        return blockWork(work.workId, "pinned model unavailable: no other model is tried");
      case "blocked":
        try {
          await settledGuard();
          return blockWork(work.workId, `worker reported blocked: ${result.blockedReason || "unspecified blocker"}`);
        } catch (error) {
          return fenced(error) ?? failed;
        }
      default:
        return { kind: "release" };
    }
  }
}
