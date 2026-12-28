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
import { LeaseLostError, MeshJobsTimeoutError, type MeshClaim, type MeshJob } from "../mesh-jobs/client";
import type { GitHubReader, IssueState, JobsPort, WorkJobHandler, WorkOutcome, ConsumerLog } from "../mesh-jobs/consumer";
import { ASSIGNED_LABEL, claimLabelFor, findClaimedLabels, hasForeignClaimLabel, issueDigest12, parseWorkRef } from "./approval";
import { APPROVAL_LABEL, intentRevision, workApproved } from "../mesh-jobs/intent-quorum";
import { loadWorkConfig, profileFor, profileNameFromLabels, resolveAuthorAdapter, type WorkCaps, type WorkConfig } from "./config";
import { DEFAULT_PROVIDED_CAPS, isProvidedStopCause, laneMismatch, type LaneKind, type ProvidedCaps, type ProvidedStopCause } from "./lane";
import { NO_VERIFIED_PR_PREFIX, PUBLISH_FALLBACK_NO_PR_PREFIX } from "./evidence";
import type { IssueClaimPort } from "./issue-claims";
import { LIMIT_BLOCK_REASON, REVISE_STALLED_REASON, type SessionRecord, type StopRecord, type WorkRecord, type WorkStore } from "./store";
import { HANDOFF_MAX_CHARS } from "./work-order";
import type { HostCheckpointCommit } from "./publish-checkpoint";
import { cleanExceptExcluded, LIMIT_CHECKPOINT, LIMIT_CHECKPOINT_COMMITTING, LIMIT_CHECKPOINT_PENDING, LIMIT_CHECKPOINT_REFUSED, type StopInput } from "./stops";
import type { SessionTelemetryInput } from "./telemetry";
import { acquireWorkLock, assertCurrentGeneration, StaleGenerationError } from "./supervisor";

/** A heartbeat request got no answer within its timeout. */
class HeartbeatUnanswered extends Error {
  constructor() { super("heartbeat unanswered"); }
}

export type StopCause = "done" | "max_reached" | "interrupted" | "quota" | "provider_error" | "model_unavailable" | "deadline" | "workspace_timeout" | "blocked" | "unverified" | "question" | "worker_error" | "tool_fault";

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
  /**
   * Present when the session stopped as `tool_fault` (rfcclub/anima#883): a provider/tool fault was classified, not a
   * blocked task. `fallback` means a session on the configured fallback provider is still owed before any block;
   * `none` means the fallback was already tried (or none is configured), so blocking is the next step.
   */
  toolFault?: { nextProvider: "fallback" | "none" };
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
  /** How often the agent should checkpoint; advisory, never above the maximum silent time, which is what the host enforces. */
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
  /**
   * GitHub logins of the intent's independent reviewers (rfcclub/anima#780). A start is admitted only when the issue
   * carries approval evidence for the title and body read at claim time, so an edit between enqueue and claim cannot
   * spend a session on a revision nobody approved. Absent: only the workflow's or the owner's own label grant counts.
   */
  intentReviewers?: string[];
  /** The label the workflow applies and withdraws; defaults to `APPROVAL_LABEL`. */
  approvalLabel?: string;
  /**
   * Whether the claim-time approval gate is skipped because an assignee-mode dispatcher enqueued this job. In assignee
   * mode the owner's own assignment is the instruction, so the dispatcher applies no review gate there (see
   * `dispatchApprovedIssues`); the claim must agree, or every assignee-mode start is blocked as "approval changed".
   * Defaults to false: a label-mode start must still carry approval evidence for the revision read at claim time.
   */
  skipApprovalGate?: boolean;
  heartbeatMs: number;
  /**
   * How long one heartbeat request may stay unanswered before the lease is treated as lost (fail closed). Defaults
   * to one heartbeat interval, at least 10s. Without it a request the gateway never answers would hold the
   * handler (it waits for the pending request before every decision) and stop later heartbeats.
   */
  heartbeatTimeoutMs?: number;
  /** Verifies, from GitHub, the pull request this work produced. The only way a work reaches review. */
  collectEvidence: (workId: string, options: { revise: boolean; guard?: () => void | Promise<void>; expectHead?: string }) => Promise<Evidence>;
  /** Read-only lookup; an unavailable lookup cannot establish that no PR exists. */
  findPublishedPr?: (repo: string, branch: string) => Promise<boolean>;
  /** Recheck the standing review before a revision spends a work session. */
  validateRevision?: (work: WorkRecord) => Promise<{ ok: true } | { ok: false; reason: string }>;
  /**
   * What the agent can show a person deciding its budget request (rfcclub/anima#776): the trusted handoff note of its
   * last session, or the commit and pull request head that session stopped on. Absent: the work's own recorded head.
   */
  budgetEvidence?: (work: WorkRecord) => { done: string | null; left: string | null; head: string | null };
  /**
   * The HEAD of the work's tree as the session is about to start (rfcclub/anima#776 review): the baseline an automatic
   * budget grant is proven against. Read-only. Absent: no baseline is recorded, and the automatic rule treats a later
   * claim as unproven rather than inferring progress from a head that may predate the grant.
   */
  readStartHead?: (work: WorkRecord) => string | null;
  config?: WorkConfig;
  /** Agents that may carry works besides `config.author`; each work is pinned to the one that first claims it. */
  authors?: string[];
  /** Per-author adapter overrides for extra authors (rfcclub/anima#...). */
  extraAuthors?: import("../mesh-jobs/config").WorkExtraAuthor[];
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
    /**
     * The commit the host pushed (rfcclub/anima#726): evidence is collected against it, so a pull request head GitHub
     * has not updated yet is not mistaken for a push that did not happen.
     */
    pushedSha?: string;
  }>;
  /** Writes the session's stop record (rfcclub/anima#238 AC-8). Absent keeps the old behavior. */
  recordStop?: (input: StopInput) => unknown;
  /**
   * Writes the session's telemetry record (rfcclub/anima#715). Called once per ended session; it must never throw
   * and never change the outcome, so a failure only shows up in the log.
   */
  recordSessionTelemetry?: (input: SessionTelemetryInput) => unknown;
  /**
   * Commits what a start-work left uncommitted when it stops at a work limit, on the work's own branch
   * (rfcclub/anima#682). It never pushes and never opens a pull request. Absent keeps the old behavior.
   */
  checkpointCommit?: HostCheckpointCommit;
  /**
   * Finishes or refuses an adoption whose record the host could not write (rfcclub/anima#682): `adopted` when the work
   * branch already holds the checkpoint commit, `refused` otherwise. Absent leaves the pending record to startup
   * reconciliation. The work is blocked with the refusal reason either way.
   */
  reconcileCheckpoint?: (workId: string) => "adopted" | "refused";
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
  /** Manages `claimed:<agent>` labels on approved issues (rfcclub/anima#833); absent skips claim label writes. */
  issueClaims?: IssueClaimPort;
  now?: () => number;
  log?: ConsumerLog;
}

/** What `runRound` hands back to `runOne` so the round can be counted after its publication outcome is known (#712). */
interface RoundState {
  /** The session this round reserved, set once it exists. */
  sessionId?: string;
  /** The generation that session fenced: only the writer that still owns it counts the round. */
  generation?: number;
  /** Set when the lease is lost (or may be), so a writer that no longer holds the work never counts it. */
  leaseLost: boolean;
}

const failed: WorkOutcome = { kind: "report", report: { outcome: "failed" } };

/** GitHub's own answer for an issue number that does not exist. Anything vaguer (a 404 for a missing permission, a missing binary, DNS) may pass and is not proof. */
const ISSUE_GONE = /could not resolve to an issue or pull request with the number/i;
/** GitHub's own answer for a pull request number that does not exist; anything vaguer may be an outage in disguise. */
const PR_GONE = /could not resolve to a pull ?request with the number/i;
/**
 * Positive-match list of texts that indicate a transport-level failure. Only these are retried as transient remote
 * reads; an unrecognised error is a verdict on the work, not an outage (rfcclub/anima#426). A permanent condition
 * that happens to match one of these strings would be released up to `MAX_TRANSIENT_RELEASES` times and then blocked.
 */
const TRANSIENT_ERROR_PATTERNS = [
  // A failed connection to any host: gh words this with the API base it was pointed at, so a GHES host must match too.
  /error connecting to \S/i,
  /getaddrinfo/i,
  /ENOTFOUND/i,
  /EAI_AGAIN/i,
  /ECONNREFUSED/i,
  /ECONNRESET/i,
  /ETIMEDOUT/i,
  /ENETUNREACH/i,
  /socket hang up/i,
  // A deadline kill, worded either by the gh runner (`gh pr view timed out after 60000ms`) or by a transport.
  /timed out(?: after \d+\s*ms)?/i,
  // A gh killed by SIGTERM: 143 is the death a deadline produces, worded as an exit when the text is all we have.
  /exited 143\b/i,
  // A GitHub 5xx, as gh prints it (`gh: Server Error (HTTP 502)`).
  /HTTP 50\d/i,
  /gh: Server Error/i,
  // GitHub's rate limit answer, which is a 403 but an outage in practice: the same call succeeds after the window.
  /API rate limit exceeded/i,
  /secondary rate limit/i,
];
function isTransientRemoteError(text: string): boolean {
  return TRANSIENT_ERROR_PATTERNS.some((re) => re.test(text));
}
/**
 * Consecutive releases for one work after a temporary remote failure (about two hours at the default backoff) before the
 * claim is reported failed. A transient outage and a permanent misconfiguration (a mistyped API base URL, a service that
 * never listens) look the same at the transport layer, so only the count separates them: after the bound the work is
 * blocked with the cause instead of being released forever (rfcclub/anima#426 review).
 */
const MAX_TRANSIENT_RELEASES = 240;
const TRANSIENT_RELEASE_EVENT = "remote-lookup-retry";
const TRANSIENT_RELEASE_RECOVERED_EVENT = "remote-lookup-recovered";
/**
 * How many times the evidence check is re-read in place after a finished session before the round gives up. The session
 * already ran and was charged, so a failed read must never release the claim: the next claim would start a new agent
 * turn over work that is already published (rfcclub/anima#426 review). Re-reading the evidence is the whole retry.
 */
const MAX_EVIDENCE_ATTEMPTS = 3;
const EVIDENCE_RETRY_BACKOFF_MS = 250;

/**
 * Whether a trusted stop left work that the host checkpoint should commit (rfcclub/anima#682): a dirty tree holding
 * at least one change that is not generated or ignored. A tree whose status holds nothing else has nothing to
 * checkpoint and keeps the existing continuation path.
 */
function dirtyBeyondGenerated(stop: StopRecord | null): boolean {
  if (!stop?.trusted) return false;
  return !cleanExceptExcluded(stop.status);
}

/**
 * The block a revise writes when it stopped `done` over a dirty tree whose edits never reached the pull request
 * (rfcclub/anima#841). Unlike a missing evidence check this is honest about what happened: the session made edits and
 * left them uncommitted, so the tree — not the pull request — is what an operator has to look at.
 */
/** A worker's report that its own push was refused (the sandbox gives it no write access to the remote). */
export const OWN_PUSH_REFUSED = /unpacker error|unable to create temporary object directory|remote unpack failed/i;

const DIRTY_DONE_BLOCK_REASON = "dirty tree at done: the revise session left uncommitted edits and published no new head";

/** The checkpoint sha this session already recorded, when the host wrote the event itself inside the adoption. */
function checkpointedBy(store: WorkStore, workId: string, sessionId: string): string | undefined {
  const detail = store.listEvents(workId).filter((event) => event.kind === LIMIT_CHECKPOINT).at(-1)?.detail as
    { sha?: unknown; sessionId?: unknown } | null;
  return detail?.sessionId === sessionId && typeof detail.sha === "string" ? detail.sha : undefined;
}

/** Whether this session's `limit-checkpoint` event is already durable. */
function hasCheckpoint(store: WorkStore, workId: string, sessionId: string): boolean {
  return store.listEvents(workId).some((event) => event.kind === LIMIT_CHECKPOINT &&
    (event.detail as { sessionId?: unknown } | null)?.sessionId === sessionId);
}

/**
 * What the agent actually spent on the work, for an operator-facing string (rfcclub/anima#776). A work carries no
 * per-work allowance any more, so the spent signal is its sessions and their execution time; both are named, because
 * "a limit was reached" without them tells an operator nothing.
 */
function spentLimit(store: WorkStore, workId: string): string {
  const latest = store.getWork(workId);
  const sessions = latest?.sessionsUsed ?? 0;
  const seconds = Math.round((latest?.execMsUsed ?? 0) / 1000);
  return `agent budget spent after ${sessions} session${sessions === 1 ? "" : "s"} and ${seconds} s`;
}

/**
 * The block reason for a lane checkpoint that could not be continued. The reason is worded as `LIMIT_BLOCK_REASON`
 * expects, so the dispatcher and the reconciler keep re-arming the work once a trusted stop and the recovery tree
 * checks allow it, and it names what was spent so the operator sees why the work stopped.
 */
function limitReason(store: WorkStore, workId: string): string {
  return `${spentLimit(store, workId)}; limit checkpoint needs reconciliation`;
}

/** A caught error's text, for a block reason or a log line. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * What the issue says about the revision work would start on (rfcclub/anima#780).
 *
 * The label names no text, so it is not evidence by itself: the work reference carries the body digest (checked by
 * `observeApproval`), and this reads the title too, which the digest does not cover. `approved` means this exact
 * title and body carries approval evidence; `not-approved` means it does not, and the work must not start;
 * `unavailable` means the lookup itself failed, which is not a verdict on the approval.
 */
async function revisionApproval(
  deps: Pick<WorkHandlerDeps, "github" | "intentReviewers" | "approvalLabel">,
  work: WorkRecord,
  issue: { title: string; body: string },
): Promise<"approved" | "not-approved" | "unavailable"> {
  const state = deps.github.issueState;
  // A reader without the issue snapshot cannot establish the revision, and the label names no text: retiring the claim
  // is the only fail-closed answer. "approved" here would start work on an edit nobody re-approved.
  if (!state) return "unavailable";
  let snapshot: IssueState;
  try {
    snapshot = await state.call(deps.github, work.repo, work.issue);
  } catch {
    return "unavailable";
  }
  if (snapshot.title !== issue.title || snapshot.body !== issue.body) return "not-approved";
  return workApproved({
    comments: snapshot.comments,
    revision: intentRevision(snapshot.title, snapshot.body),
    authorLogin: snapshot.authorLogin,
    reviewers: deps.intentReviewers ?? [],
    labelled: snapshot.labels.includes(deps.approvalLabel ?? APPROVAL_LABEL),
  }) ? "approved" : "not-approved";
}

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

  const makeRunBlock = (pendingReleases: Promise<void>[]) => {
    const scheduleClaimRelease = (workId: string): void => {
      if (!deps.issueClaims) return;
      const record = store.getWork(workId);
      if (!record) return;
      pendingReleases.push(
        deps.issueClaims.releaseIssueClaim({ repo: record.repo, issue: record.issue, author: record.author })
          .catch((error) => {
            log("error", "could not release issue claim after permanent block", { workId, error: errorText(error) });
          }),
      );
    };
    const block = (workId: string, reason: string): WorkOutcome => {
      store.setState(workId, "blocked", reason);
      log("info", "work blocked", { workId, reason });
      const permanentBlock = !LIMIT_BLOCK_REASON.test(reason) && reason !== REVISE_STALLED_REASON;
      if (permanentBlock) scheduleClaimRelease(workId);
      return failed;
    };
    return { block, scheduleClaimRelease };
  };
  /**
   * Consecutive failures of one remote read of a work, kept in the work's own events so the count survives a restart of
   * the service. The event kind carries the operation: a lookup that answers must not reset the count of a different
   * read that keeps failing, or a permanent misconfiguration would be released forever (rfcclub/anima#426 review).
   */
  const transientRetries = (workId: string, what: string): number =>
    store.countEventsSince(workId, `${TRANSIENT_RELEASE_EVENT}:${what}`, `${TRANSIENT_RELEASE_RECOVERED_EVENT}:${what}`);

  const hasRevisingPr = (worker: string): boolean => store.listWorks().some((record) =>
    record.prNumber !== null && record.author === worker && (record.state === "revising" || record.state === "running"));
  const handler: WorkJobHandler = {
    shouldDefer(worker, job) {
      if (job.type !== "start-work" || !authors.has(worker)) return false;
      const ref = parseWorkRef(job.workRef);
      if (!ref || store.getWork(ref.workId)) return false;
      return hasRevisingPr(worker);
    },
    async run({ worker, claim, job, jobs }): Promise<WorkOutcome> {
      const pendingReleases: Promise<void>[] = [];
      const { block, scheduleClaimRelease } = makeRunBlock(pendingReleases);
      /**
       * A read of GitHub that failed before any session was reserved is an outage, not a verdict on the work: release
       * the claim so the same job runs after the backoff. Only such pre-session reads may be retried this way; the same
       * error after a session is reserved must not release anything, because the next claim would repeat work the agent
       * already did (rfcclub/anima#426 review).
       */
      const releaseAfterFailure = (workId: string, what: string, detail: string): WorkOutcome => {
        const tries = transientRetries(workId, what) + 1;
        if (tries > MAX_TRANSIENT_RELEASES) {
          // A transient outage heals; a permanent misconfiguration (a mistyped API base URL, a service that never
          // listens, a reader the service does not have) does not. The two are indistinguishable at the point of
          // failure, so the count separates them: the work is blocked with the cause instead of being released and
          // reclaimed forever, every backoff interval.
          log("error", `${what} kept failing; blocking the work`, { workId, tries, error: detail.slice(0, 200) });
          return block(workId, `${what} kept failing`);
        }
        store.appendEvent(workId, `${TRANSIENT_RELEASE_EVENT}:${what}`, { jobId: job.id, tries, what });
        log("info", `${what} failed; releasing the claim`, { workId, tries, error: detail.slice(0, 200) });
        return { kind: "release", reason: `${what} failed` };
      };
      /** A remote read that threw: only a transport-level failure is an outage, so the count is the same either way. */
      const releaseAfterRemoteFailure = (workId: string, what: string, error: unknown): WorkOutcome =>
        releaseAfterFailure(workId, what, errorText(error));
      /** This remote read answered: its consecutive-failure count starts over. */
      const remoteReadSucceeded = (workId: string, what: string): void => {
        if (transientRetries(workId, what) > 0) {
          store.appendEvent(workId, `${TRANSIENT_RELEASE_RECOVERED_EVENT}:${what}`, { jobId: job.id, what });
        }
      };
      try {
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
      // A host with no provided transport creates no provided work: it could never run it and would claim it forever.
      if (claimerLane === "provided" && (!deps.providedSession || !deps.providedCapability)) {
        log("info", "provided work left for a host that runs provided sessions", { agent: worker, claimId: claim.id });
        return { kind: "release" };
      }

      const existing = store.getWork(ref.workId);
      // A work belongs to one lane kind: a claimer of the other kind leaves the job for a claimer of the work's kind.
      if (existing && laneMismatch(existing.lane, claimerLane)) {
        log("info", "work job is for another lane kind", { agent: worker, workId: existing.workId, lane: existing.lane, claimer: claimerLane, claimId: claim.id });
        return { kind: "release" };
      }
      // A provided work never takes a revise job. Checked after the lane check, so a provided claimer offered an anima
      // work's revise job leaves it for an anima claimer instead of failing it.
      if (claimerLane === "provided" && job.type === "revise" && existing?.lane === "provided") {
        log("info", "revision refused: a provided work does not take a revise job", { agent: worker, claimId: claim.id });
        return failed;
      }
      // Another listed author owns this anima work: leave the job for it, reporting this worker's claim failed so Mesh
      // never offers this job to this worker again while the job stays queued for its pinned author (rfcclub/anima#716).
      // A provided work is not pinned to one claimer: any agent on the provided allow-list may continue it.
      if (existing && existing.lane === "anima" && existing.author !== worker && authors.has(existing.author)) {
        log("info", "work job is pinned to another author", { agent: worker, workId: existing.workId, claimId: claim.id });
        return { kind: "report", report: { outcome: "failed" }, retryClaim: true };
      }
      let work: WorkRecord;
      let preloadedIssue: Awaited<ReturnType<typeof deps.github.issue>> | null = null;
      if (existing) {
        work = existing;
      } else {
        if (job.type === "revise") {
          log("info", "revision refused: work does not exist", { workId: ref.workId });
          return failed;
        }
        // An author with an open PR waiting for or running a revision leaves newly approved work for idle authors,
        // without failing the job so this author can still claim it once its own revision finishes (#712, #716).
        if (hasRevisingPr(worker)) {
          log("info", "new work deferred: author has a pull request waiting for changes", { agent: worker, claimId: claim.id });
          return { kind: "release" };
        }
        // The profile a work is pinned to comes from the approved issue's label (issue #740). The issue is read
        // before the row exists, so the pair is pinned at creation and an unknown label blocks instead of falling
        // back to the default. A lookup that fails here is not a verdict on the label: the claim goes back and the
        // read is retried, exactly like the approval lookup below, so a temporary GitHub failure can never pin the
        // default profile where the issue names another.
        // A provided work runs no host model, so a profile label names nothing it could use: its pair is never pinned.
        let requested: string | null = null;
        if (config.profiles && claimerLane === "anima") try {
          preloadedIssue = await deps.github.issue(job.target.repo, job.target.number);
          if (preloadedIssue.labels?.includes(ASSIGNED_LABEL)) {
            log("info", "work not started: the issue was assigned directly", { workId: ref.workId });
            return { kind: "release" };
          }
          requested = profileNameFromLabels(preloadedIssue.labels);
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          // The label decides the pinned pair, so an unreadable label is never guessed: the work row is not created
          // yet, and the claim goes back so the same job is retried until the read succeeds, exactly like the
          // approval lookup below. A deletion is still final.
          if (ISSUE_GONE.test(text)) {
            // The row is inserted already blocked: a deletion is final, and a window where it reads as queued
            // would let a projection or a concurrent claim act on an issue that does not exist.
            const record = store.getWork(ref.workId) ?? store.createWork({
              repo: job.target.repo, issue: job.target.number, approvedDigest: ref.digest, config: { ...config, author: worker }, workId: ref.workId,
              blockedReason: "issue no longer exists", lane: claimerLane,
            }).work;
            return block(record.workId, "issue no longer exists");
          }
          log("info", "profile label lookup failed; releasing the claim", { workId: ref.workId, error: text.slice(0, 200) });
          return { kind: "release" };
        }
        let created: ReturnType<WorkStore["createWork"]>;
        try {
          created = store.createWork({
            repo: job.target.repo, issue: job.target.number, approvedDigest: ref.digest, config: { ...config, author: worker }, workId: ref.workId,
            profile: requested, lane: claimerLane,
          });
        } catch (error) {
          if (!(error instanceof RangeError) || !/^unknown work profile /.test(error.message)) throw error;
          // The label names no configured profile: the work is created anyway, then blocked with a named reason,
          // so an operator sees the mistake instead of a silent default. The row is inserted blocked for the same
          // reason the deleted-issue path is: an interrupt between creation and the block would otherwise leave a
          // queued work that the next claim happily runs on the default provider.
          created = store.createWork({
            repo: job.target.repo, issue: job.target.number, approvedDigest: ref.digest, config: { ...config, author: worker }, workId: ref.workId,
            profile: requested, lane: claimerLane,
            blockedReason: `unknown profile label: profile:${requested}`,
          });
          log("info", "work blocked: unknown profile label", { workId: ref.workId, profile: requested });
          return block(created.work.workId, `unknown profile label: profile:${requested}`);
        }
        if (created.refused) {
          log("info", "work refused", { reason: created.refused, workId: created.work.workId });
          return failed;
        }
        work = created.work;
      }
      // An `anima` work is pinned to the author that first claimed it; any allowed `provided` claimer may continue
      // a provided work, since its lane rule is the claim list, not one agent.
      if (work.lane === "anima" && work.author !== worker) return failed;
      const checkRevisionMatch = (current: WorkRecord): "match" | "pending" | "mismatch" => {
        if (job.target.kind !== "pr" || job.target.repo.toLowerCase() !== current.repo.toLowerCase() ||
            job.target.number !== current.prNumber || typeof job.target.headSha !== "string" ||
            !current.prHead || job.target.headSha.toLowerCase() !== current.prHead.toLowerCase() ||
            ref.digest !== current.approvedDigest.slice(0, 12)) return "mismatch";
        const head = current.prHead.toLowerCase();
        const dispatched = store.listEvents(current.workId)
          .filter((event) => event.kind === "revise-dispatched")
          .map((event) => event.detail as { jobId?: unknown; head?: unknown } | null)
          .filter((detail): detail is { jobId: string; head: string } =>
            typeof detail?.jobId === "string" && typeof detail?.head === "string" &&
            detail.head.toLowerCase() === head);
        const latestDispatched = dispatched.at(-1);
        if (latestDispatched?.jobId === job.id) return "match";
        if (dispatched.some((detail) => detail.jobId === job.id)) return "mismatch";
        if (current.state === "accepted" || (current.state === "blocked" && current.blockedReason !== REVISE_STALLED_REASON)) {
          return "mismatch";
        }
        // A revise outbox entry for this head is still in flight (port.enqueue returned, dispatch/admission not yet recorded):
        // release the claim so Mesh re-offers it after the reconciler finishes recording revise-dispatched.
        const pendingDispatch = store.listOutbox(current.workId).some((entry) => {
          if (entry.purpose !== "revise" || entry.status !== "pending") return false;
          const payload = entry.payload as { repo?: unknown; number?: unknown; head?: unknown } | null;
          if (typeof payload?.head !== "string" || payload.head.toLowerCase() !== head) return false;
          if (payload.repo !== undefined && (typeof payload.repo !== "string" || payload.repo.toLowerCase() !== current.repo.toLowerCase())) return false;
          if (payload.number !== undefined && payload.number !== current.prNumber) return false;
          return true;
        });
        return pendingDispatch ? "pending" : "mismatch";
      };
      if (job.type === "revise") {
        const revMatch = checkRevisionMatch(work);
        if (revMatch === "pending") {
          log("info", "revision deferred: dispatch or admission still in flight; releasing claim", { workId: work.workId, jobId: job.id });
          return { kind: "release" };
        }
        if (revMatch === "mismatch") {
          log("info", "revision refused: job does not match the recorded work and PR head", { workId: work.workId });
          return failed;
        }
      }
      if (work.state === "blocked" || work.state === "accepted") {
        if (job.type === "revise" && work.state === "blocked" && work.blockedReason === REVISE_STALLED_REASON) {
          store.recordLateReviseReport({
            workId: work.workId, generation: work.generation, jobId: job.id,
            head: job.target.headSha ?? work.prHead ?? "", jobState: "late-claim", outcome: "refused-parked",
          });
        }
        log("info", "work refused", { workId: work.workId, state: work.state, reason: work.blockedReason });
        return failed;
      }

      // The approval check is against the approved ISSUE, not the job target: a revise job targets the PR number.
      // A new work already read the issue to resolve its profile label; it is not read twice.
      let issue: Awaited<ReturnType<typeof deps.github.issue>> | null = preloadedIssue;
      if (issue) {
        // already read
      } else try {
        issue = await deps.github.issue(work.repo, work.issue);
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        if (ISSUE_GONE.test(text)) {
          // The approved issue was deleted or moved: no later claim can succeed, so the work ends with the cause.
          return block(work.workId, "issue no longer exists");
        }
        // A temporary failure (network, rate limit, GitHub outage) is not a verdict on the work: hand the claim back
        // so the same job can be claimed again after the backoff. The count is kept in the work's own events, so it
        // survives a restart of the service, and after the bound the work blocks with the cause rather than retrying.
        // A blocked work with this reason is not queued with no way to run: an edit of the issue starts a new one.
        return releaseAfterRemoteFailure(work.workId, "issue lookup", error);
      }
      remoteReadSucceeded(work.workId, "issue lookup");
      // The approval is bound to the revision that was approved, not to the body digest alone (rfcclub/anima#780):
      // the work reference names the reviewed title+body, and the issue must still carry approval evidence for
      // exactly that revision. An edit between enqueue and claim therefore starts nothing. An assignee-mode start is
      // exempt, because the dispatcher applies no review gate there either: the owner's assignment of the lane
      // account is the instruction, and there is no approval label to read (#780 review).
      if (!deps.skipApprovalGate) {
        const approval = await revisionApproval(deps, work, issue);
        if (approval === "unavailable") {
          // A failed read of the evidence is not a verdict on the approval: hand the claim back, as for any other
          // transient failure, and let the bound turn a reader that never answers into a block with the cause.
          return releaseAfterFailure(work.workId, "approval evidence read", "the issue snapshot could not be read");
        }
        remoteReadSucceeded(work.workId, "approval evidence read");
        if (approval === "not-approved") return block(work.workId, "approval changed");
      }
      if (store.observeApproval(work.workId, issueDigest12(issue.body)) === "blocked") {
        const blocked = store.getWork(work.workId);
        scheduleClaimRelease(work.workId);
        log("info", "work refused", { workId: work.workId, state: "blocked", reason: blocked?.blockedReason ?? null });
        return failed;
      }

      if (work.lane === "provided") return runProvided(work, claim, job, jobs, block);
      // An issue the owner gave directly to an agent is not started by the lane. This only guards the first session:
      // a work that already ran keeps running, and removing the label lets the next claim start it.
      if (work.sessionsUsed === 0 && issue.labels?.includes(ASSIGNED_LABEL)) {
        log("info", "work not started: the issue was assigned directly", { workId: work.workId });
        return { kind: "release" };
      }
      if (work.sessionsUsed === 0 && hasForeignClaimLabel(issue.labels, work.author)) {
        log("info", "work not started: the issue is claimed by another agent", {
          workId: work.workId, author: work.author, labels: findClaimedLabels(issue.labels),
        });
        return { kind: "release" };
      }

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
          let pr: Awaited<ReturnType<typeof deps.github.pullRequest>>;
          try {
            pr = await deps.github.pullRequest(work.repo, job.target.number);
          } catch (error) {
            const text = errorText(error);
            // A number GitHub says does not exist is a verdict on the job, not an outage.
            if (PR_GONE.test(text)) {
              log("info", "revision refused: the pull request no longer exists", { workId: work.workId });
              return failed;
            }
            // Only a transport-level failure is an outage; any other error is a verdict on the job (a rejected
            // request, a bug in the reader) and is reported failed, as before (rfcclub/anima#426 review).
            if (!isTransientRemoteError(text)) {
              log("error", "pull request lookup failed; reporting the claim failed", { workId: work.workId, error: text.slice(0, 200) });
              return failed;
            }
            return releaseAfterRemoteFailure(work.workId, "pull request lookup", error);
          }
          remoteReadSucceeded(work.workId, "pull request lookup");
          const current = store.getWork(work.workId);
          if (!current || current.state === "blocked" || current.state === "accepted" ||
              checkRevisionMatch(current) !== "match" || pr.state !== "open" || pr.merged !== false ||
              pr.headSha.toLowerCase() !== job.target.headSha!.toLowerCase()) {
            log("info", "revision refused: work or live PR state or head changed", { workId: work.workId });
            return failed;
          }
          let feedback: Awaited<ReturnType<NonNullable<typeof deps.validateRevision>>> | undefined;
          try {
            feedback = await deps.validateRevision?.(current);
          } catch (error) {
            const text = errorText(error);
            if (!isTransientRemoteError(text)) {
              log("error", "revision feedback check failed; reporting the claim failed", { workId: work.workId, error: text.slice(0, 200) });
              return failed;
            }
            return releaseAfterRemoteFailure(work.workId, "revision feedback check", error);
          }
          remoteReadSucceeded(work.workId, "revision feedback check");
          if (feedback && !feedback.ok) {
            log("info", "revision refused: review feedback changed", { workId: work.workId, reason: feedback.reason });
            return failed;
          }
          // The review check itself is remote: work may have changed while it was in flight.
          const checked = store.getWork(work.workId);
          if (!checked || checked.generation !== current.generation || checked.state !== current.state ||
              checkRevisionMatch(checked) !== "match") {
            log("info", "revision refused: work changed during feedback validation", { workId: work.workId });
            return failed;
          }
          work = checked;
        }
        const ownClaimLabel = claimLabelFor(work.author);
        const hasOwnClaim = (issue.labels ?? []).some((label) => label.toLowerCase() === ownClaimLabel.toLowerCase());
        if (job.type === "start-work" && !hasOwnClaim && deps.issueClaims) {
          try {
            const claimed = await deps.issueClaims.claimIssue({
              repo: work.repo, issue: work.issue, author: work.author, branch: work.branch, now: deps.now?.(),
            });
            if (!claimed.claimed) {
              log("info", "work not started: issue claim ownership not confirmed", {
                workId: work.workId, author: work.author, foreignClaim: claimed.foreignClaim ?? null,
              });
              return { kind: "release" };
            }
            if (claimed.commentError) {
              log("error", "claim label confirmed; claim comment failed", {
                workId: work.workId, author: work.author, error: claimed.commentError,
              });
            }
          } catch (error) {
            log("error", "work not started: could not confirm issue claim label", {
              workId: work.workId, author: work.author, error: errorText(error),
            });
            return { kind: "release" };
          }
        }
        return await runOne(work, claim, job, jobs, block);
      } finally {
        lock.release();
      }
      } finally {
        if (pendingReleases.length > 0) await Promise.allSettled(pendingReleases);
      }
    },
  };

  return {
    shouldDefer: handler.shouldDefer,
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
    let checkpointChain: Promise<unknown> = Promise.resolve();
    const checkpoint = (rawNote: string): Promise<ProvidedCheckpointResult> => {
      // One checkpoint at a time: the fence check, the push and the record of one never interleave with another's.
      const run = checkpointChain.then(() => checkpointOnce(rawNote));
      checkpointChain = run.catch(() => {});
      return run;
    };
    const checkpointOnce = async (rawNote: string): Promise<ProvidedCheckpointResult> => {
      if (ended || controller.signal.aborted) return { ok: false, reason: "session is over" };
      // Validate the untrusted note before the publisher moves the branch: the store would refuse it only afterwards.
      const note = typeof rawNote === "string" ? rawNote.trim() : "";
      if (note.length === 0) return { ok: false, reason: "a checkpoint needs a note" };
      if (note.length > HANDOFF_MAX_CHARS) return { ok: false, reason: `a checkpoint note is at most ${HANDOFF_MAX_CHARS} characters` };
      const publisher = deps.providedCheckpoint;
      if (!publisher) return { ok: false, reason: "this host cannot publish a checkpoint" };
      // Fence before the push, not only before the record: a superseded session must not write the work branch.
      if (store.getWork(work.workId)?.generation !== generation) return { ok: false, reason: "the fence refused this checkpoint" };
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
      // acknowledged, and the earlier checkpoint stands. An abort alone (lease, silence) does not drop a head the push
      // already moved on the remote: the generation fence below decides ownership, and only a closed session is refused.
      if (ended) return { ok: false, reason: "session is over" };
      if (store.getWork(work.workId)?.generation !== generation) return { ok: false, reason: "the fence refused this checkpoint" };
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
    let end: ProvidedSessionEnd;
    let hostStopped = false;
    let finalPublished = true;
    try {
      // A synchronous throw is a failed session like a rejection: it ends below, with the cleanup in `finally`.
      let driver: ReturnType<typeof runner>;
      try {
        driver = runner({
          work, session, claim: { id: claim.id, jobId: job.id }, signal: controller.signal,
          checkpoint, checkpointEveryMs: Math.min(providedCaps.checkpointEveryMs, providedCaps.maxSilentMs), capability,
          ...(previous ? { resume: { head: previous.head, note: previous.note } } : {}),
        });
      } catch (error) {
        driver = Promise.reject(error);
      }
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
        end = settled.result ?? { cause: "blocked", finalNote: "provided session ended without a result" };
        // A done stop needs a final checkpoint of its own: the host publishes what the session left since its last
        // one, so the head moved to review is the head the session finished on.
        if (isProvidedStopCause(end.cause) && end.cause === "done") {
          const note = typeof end.finalNote === "string" && end.finalNote.trim() !== "" ? end.finalNote.trim().slice(0, HANDOFF_MAX_CHARS) : "final checkpoint";
          finalPublished = (await checkpoint(note)).ok;
        }
      }
    } catch (error) {
      // A failure of the host's own end-of-session work (e.g. the final checkpoint record) ends the session as blocked;
      // the lease and the session are still closed below, and the heartbeat is cleared by the second phase's finally.
      end = { cause: "blocked", finalNote: `provided session failed: ${error instanceof Error ? error.message : String(error)}` };
    } finally {
      // Fenced off before anything is decided: a straggler that wakes up later cannot push or record another checkpoint.
      ended = true;
      if (silence) clearTimeout(silence);
      await capability.close().catch(() => {});
      await settle();
    }
    // The heartbeat keeps the lease until the work is reported, so evidence collection cannot outlive it unseen.
    try {
    if (hostStopped) {
      log("info", "provided session did not settle after the host stopped it", {
        workId: work.workId, sessionId: session.sessionId, stopGraceMs,
      });
    }

      const cause: ProvidedStopCause | "silent" = silent ? "silent" : isProvidedStopCause(end.cause) ? end.cause : "blocked";
      const checkpointed = store.lastCheckpoint(work.workId);
      const finalNote = typeof end.finalNote === "string" && end.finalNote.trim() !== "" ? end.finalNote.trim().slice(0, HANDOFF_MAX_CHARS) : undefined;
      store.closeSession(session.sessionId, { iterations: 0, execMs: 0, stopCause: cause === "silent" || leaseLost ? "interrupted" : cause });

      const sameGeneration = store.getWork(work.workId)?.generation === generation;
      // Only record the handoff while this run's generation still owns the work; otherwise it already moved on.
      // A session that ended before its first checkpoint leaves the work "running"; return it to the queue state.
      const requeueIfRunning = (): void => {
        if (store.getWork(work.workId)?.state === "running") store.setState(work.workId, "checkpointed");
      };
      const recordLeaseLostHandoff = (): WorkOutcome => {
        if (store.getWork(work.workId)?.generation === generation) {
          requeueIfRunning();
          store.appendEvent(work.workId, "provided-handoff", {
            sessionId: session.sessionId, cause, leaseLost: true,
            ...(checkpointed ? { head: checkpointed.head, note: checkpointed.note, seq: checkpointed.seq } : {}),
          });
        }
        return { kind: "lease-lost" };
      };
      if (leaseLost) return recordLeaseLostHandoff();
      if (!sameGeneration) return failed;

      if (cause === "done" && !finalPublished) {
        // Keep the driver's end state: the next claimer would otherwise resume from an older checkpoint with no record of it.
        if (finalNote) store.appendEvent(work.workId, "provided-handoff", { sessionId: session.sessionId, cause, finalNote, ...(checkpointed ? { head: checkpointed.head, note: checkpointed.note, seq: checkpointed.seq } : {}) });
        return blockWork(work.workId, `provided agent reported done but its final checkpoint could not be published${finalNote ? `: ${finalNote}` : ""}`);
      }
      if (cause === "done") {
        try {
          const evidence = await deps.collectEvidence(work.workId, { revise });
        // The lease may have lapsed during collection: recheck the fence before touching the work.
        await settle();
        if (leaseLost) return recordLeaseLostHandoff();
        if (store.getWork(work.workId)?.generation !== generation) return failed;
          if (!evidence.ok) return blockWork(work.workId, `${NO_VERIFIED_PR_PREFIX}${evidence.reason}`);
          store.setState(work.workId, "in-review");
          store.appendEvent(work.workId, "job-reported", { jobId: job.id, type: job.type, lane: "provided" });
          if (!revise) store.setStartJob(work.workId, job.id);
          return { kind: "report", report: { outcome: "done", evidenceRef: evidence.url } };
        } catch (error) {
          if (error instanceof LeaseLostError) return recordLeaseLostHandoff();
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
      requeueIfRunning();
      log("info", "provided work handed back at its last checkpoint", {
        workId: work.workId, cause, ...(checkpointed ? { head: checkpointed.head } : {}),
      });
      return { kind: "release" };
    } finally {
      clearInterval(heartbeat);
    }
  }

  /** Runs one session and, once its publication outcome is known, counts the round it made for a revise (#712). */
  async function runOne(
    work: WorkRecord, claim: MeshClaim, job: MeshJob, jobs: JobsPort,
    blockWork: (workId: string, reason: string) => WorkOutcome,
  ): Promise<WorkOutcome> {
    // Filled in by runRound once a session is reserved, and settled to the generation that session fenced.
    const round: RoundState = { leaseLost: false };
    try {
      return await runRound(work, claim, job, jobs, blockWork, round);
    } finally {
      // Never before the host publish and the evidence collection: the last allowed round can still publish a new
      // head, and only the verified head tells whether the round moved the pull request. A writer whose generation
      // went is not the one to count the round either.
      if (job.type === "revise" && round.sessionId && round.generation !== undefined && !round.leaseLost &&
          store.getWork(work.workId)?.generation === round.generation) {
        try {
          store.recordRoundProgress(round.sessionId);
        } catch (error) {
          log("error", "could not record the revise round progress", {
            workId: work.workId, error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  async function runRound(
    work: WorkRecord, claim: MeshClaim, job: MeshJob, jobs: JobsPort,
    blockWork: (workId: string, reason: string) => WorkOutcome,
    round: RoundState,
  ): Promise<WorkOutcome> {
    const effectiveAdapter = resolveAuthorAdapter(config, work.author, deps.extraAuthors);
    const adapter = executor.adapterKind ?? "loop";
    // An author set to "low" must never run in-process: the executor is host-wide, so a loop executor cannot honour it.
    if (adapter === "loop" && effectiveAdapter === "low") return blockWork(work.workId, "author requires the external adapter but the host runs the in-process loop");
    if (adapter !== "loop") {
      if (effectiveAdapter !== "low") return blockWork(work.workId, "external adapter is disabled");
      const continuation = deps.continuation?.(work) ?? { ok: false as const, reason: "continuation check unavailable" };
      if (!continuation.ok) return blockWork(work.workId, continuation.reason);
    }
    // The profile the work is pinned to (issue #740) decides the pair and the per-profile cap. A profile removed
    // from the configuration leaves the work unable to run: it is blocked with a named reason, never guessed.
    let pinned: ReturnType<typeof profileFor>;
    try {
      pinned = work.profile === null ? profileFor(config) : profileFor(config, work.profile);
      // A legacy work (no profile) was never pinned to the default profile, so the default's alternate must not move it.
      if (work.profile === null) { const { alternate: _drop, ...rest } = pinned; pinned = { ...rest, alternateAfter: 0 }; }
    } catch (error) {
      return blockWork(work.workId, `pinned profile is not configured: ${error instanceof Error ? error.message : String(error)}`);
    }
    // A declared alternate replaces the pinned pair after N consecutive `provider_error` sessions. Only that cause
    // switches, only once per work, and the switch is an event (recorded with the reservation below).
    let switchTo: { profile: string; provider: string; model: string; reason: string; caps: WorkCaps; maxConcurrentSessions?: number } | undefined;
    let target = pinned;
    if (config.profiles && pinned.alternate !== undefined && pinned.alternateAfter > 0 &&
        store.trailingStopCause(work.workId, "provider_error") >= pinned.alternateAfter &&
        !store.listEvents(work.workId).some((event) => event.kind === "profile-switch")) {
      try {
        target = profileFor(config, pinned.alternate);
      } catch {
        target = pinned; // a configured alternate is validated at load; a broken one never moves the work
      }
      if (target.name !== pinned.name) {
        // The session that starts on the alternate runs, and keeps, the alternate's caps (issue #740): the work
        // record carries them from the same transaction, so nothing later reads the old profile's limits.
        switchTo = { profile: target.name, provider: target.provider, model: target.model, caps: target.caps,
          ...(target.maxConcurrentSessions !== undefined ? { maxConcurrentSessions: target.maxConcurrentSessions } : {}),
          reason: `${pinned.alternateAfter} consecutive provider_error sessions` };
      }
    }
    // What this session is for, kept for the telemetry record (rfcclub/anima#715).
    const kind = job.type === "revise" ? "revise" : "start-work";
    // A refused reservation files the budget request with the evidence the agent collected, so the person (or the
    // automatic rule) decides on what was actually done, never on an estimate (#776).
    const evidence = deps.budgetEvidence?.(work);
    const startHead = deps.readStartHead?.(work) ?? null;
    const controller = new AbortController();
    const reserved = store.reserveSession(work.workId, { jobId: job.id, claimId: claim.id, domainSignal: controller.signal, head: startHead, ...(evidence ? { evidence } : {}) },
      adapter, executor.handoffGraceMs ?? 0, kind,
      { switchTo, profiles: config.profiles, providerCaps: config.providerCaps,
        ...(work.profile !== null ? { repin: { provider: pinned.provider, model: pinned.model, caps: pinned.caps } } : {}) });
    if (!reserved.ok) {
      log("info", "no session reserved", { workId: work.workId, reason: reserved.reason });
      // A spent agent budget leaves the work in its non-terminal state and files a request; the job is released so a
      // later claim runs it once the budget is granted (rfcclub/anima#776). Every other refusal is final for this job.
      return (reserved.reason === "budget" || reserved.reason === "profile" || reserved.reason === "provider") ? { kind: "release" } : failed;
    }

    // A recorded switch moved the work to its alternate in the same transaction: the session runs on the pair
    // pinned on the work record now, never on the stale copy read before the reservation.
    work = store.getWork(work.workId) ?? work;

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

    // Telemetry never blocks the session: the recorder logs and swallows its own failures.
    const writeTelemetry = (): void => {
      if (!deps.recordSessionTelemetry) return;
      const closed = store.getSession(reserved.session.sessionId) ?? reserved.session;
      try {
        deps.recordSessionTelemetry({
          work, session: closed, adapter, kind, model: work.model,
        });
      } catch (error) {
        log("error", "work session telemetry failed", { workId: work.workId, error: error instanceof Error ? error.message : String(error) });
      }
    };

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
        if (error instanceof LeaseLostError || error instanceof HeartbeatUnanswered || error instanceof MeshJobsTimeoutError) {
          // An unanswered heartbeat also means the lease is uncertain: stop writing.
          leaseLost = true;
          round.leaseLost = true;
          try {
            store.revokeDomainLease(reserved.session.sessionId, claim.id, reserved.session.generation);
          } catch (revokeError) {
            log("error", "domain progress lease revocation could not be persisted", {
              workId: work.workId, error: revokeError instanceof Error ? revokeError.message : String(revokeError),
            });
          }
          controller.abort();
          if (error instanceof HeartbeatUnanswered || error instanceof MeshJobsTimeoutError) {
            log("error", "work heartbeat unanswered; treating the lease as lost", { claimId: claim.id, timeoutMs: heartbeatTimeoutMs });
          }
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
      // The hard stop is the one the store admitted: a short balance shrinks the grace, and running past the stored
      // bound would spend budget nobody held (#776 review).
    }, reserved.deadlineMs + reserved.session.graceMs);

    // The round is counted only after its publication outcome is known (runOne), and only by the writer that owns it.
    round.sessionId = reserved.session.sessionId;
    round.generation = reserved.session.generation;

    // Held as a boolean: the `if (job.type === "revise")` branches below return, which would otherwise narrow
    // `job.type` and make the later revise tests compare non-overlapping types.
    const isRevise = job.type === "revise";
    let result: SessionResult;
    try {
      result = await executor.runSession({
        work, session: reserved.session, maxIterations: reserved.maxIterations, deadlineMs: reserved.deadlineMs,
        signal: controller.signal, claim: { id: claim.id, jobId: job.id }, kind: isRevise ? "revise" : "start-work",
      });
    } catch (error) {
      // The session ended in a way nobody can describe: charge it in full, keep the work, and stay blocked.
      clearInterval(heartbeat);
      clearTimeout(deadline);
      await settle();
      store.closeSession(reserved.session.sessionId, { iterations: work.caps.maxIterationsPerSession, execMs: reserved.deadlineMs, stopCause: "executor-error" });
      writeTelemetry();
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
    writeTelemetry();
    const closedWork = store.getWork(work.workId);
    // A revise on an open pull request has no limit that ends the work (#712): sessionWallMs bounds one session and
    // consecutive rounds without a new head bound the work. Its session end is still terminal for the host publish,
    // which commits the remaining changes onto the pull request branch, though.
    const reviseLimit = job.type === "revise" && closedWork?.prNumber != null;
    // Spending the grant is what makes a stop terminal for a start-work; a zero balance that only an open session of
    // another work holds is contention, not exhaustion (rfcclub/anima#776 review).
    const budgetSpent = Boolean(closedWork) && store.agentBudget(closedWork!.author).exhausted;
    const limitTerminal = (result.stopCause === "deadline" || result.stopCause === "max_reached") && Boolean(closedWork) &&
      (reviseLimit || (job.type === "start-work" && budgetSpent));
    // The host fallback publishes under the same lease as the session did, so the heartbeat runs until it is done.
    // A decline is remembered per work for a start-work's one terminal attempt; every revise round tries again (#712).
    const priorLimitDecline = job.type === "start-work" && store.listEvents(work.workId).some((event, index, events) =>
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
    /**
     * The evidence check, re-read in place when it throws. A thrown check is a remote failure, not a verdict on the work
     * (which is an `{ ok: false }` answer), and the session that produced it has already run: retrying the read is the
     * only correct reaction, never a new session (rfcclub/anima#426 review). A guard failure aborts immediately.
     */
    const collectEvidenceRetrying = async (options: { revise: boolean; expectHead?: string }): Promise<Evidence> => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await deps.collectEvidence(work.workId, { ...options, guard: settledGuard });
        } catch (error) {
          if (fenced(error)) throw error;
          if (attempt >= MAX_EVIDENCE_ATTEMPTS) throw error;
          log("info", "evidence check failed; reading it again in place", {
            workId: work.workId, attempt, error: errorText(error).slice(0, 200),
          });
          await Bun.sleep(EVIDENCE_RETRY_BACKOFF_MS * attempt);
        }
      }
    };
    // When a session ends with the agent's budget spent and no pull request, the work is unfinished: its request is
    // filed now and it waits in its non-terminal state instead of being blocked (rfcclub/anima#776).
    const waitForBudgetWithoutPr = async (): Promise<WorkOutcome | null> => {
      const current = store.getWork(work.workId);
      if (!checkExhaustion || !deps.findPublishedPr || !current || current.state !== "checkpointed" ||
          !store.agentBudget(current.author).exhausted) return null;
      try {
        await settledGuard();
        const hasPr = await deps.findPublishedPr(current.repo, current.branch);
        await settledGuard();
        if (hasPr) return null;
        const latest = store.getWork(work.workId);
        if (!latest || latest.state !== "checkpointed" || !store.agentBudget(latest.author).exhausted) return null;
        if (!store.requestSpentBudgetIfExhausted(work.workId, deps.budgetEvidence?.(latest))) return null;
        store.appendEvent(work.workId, "budget-waiting", { agent: latest.author });
        return { kind: "release" };
      } catch (error) {
        const outcome = fenced(error);
        if (outcome) return outcome;
        log("error", "could not check pull request before waiting for budget", {
          workId: work.workId, error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    };

    // #682: a start-work that reaches a work limit keeps whatever it left uncommitted. The host commits the tree on
    // the work's own branch (it never pushes and opens no pull request) and the work is continued once per trusted
    // limit stop (rfcclub/anima#776 no longer counts continuations per work); only when the store refuses does the
    // old block path below own the work.
    const dirtyLimitStop = job.type === "start-work" && result.cessation === "proven" &&
      (result.stopCause === "deadline" || result.stopCause === "max_reached") &&
      dirtyBeyondGenerated(store.getStop(reserved.session.sessionId));
    // A revise that stopped `done` over a dirty tree (rfcclub/anima#841): the edits are uncommitted, so the round did
    // not finish. The host publish is offered them above; when it did not publish, the `done` branch blocks honestly.
    const dirtyDoneStop = result.cessation === "proven" && result.stopCause === "done" &&
      dirtyBeyondGenerated(store.getStop(reserved.session.sessionId));
    const continueInput = {
      workId: work.workId, root: work.root, generation: reserved.session.generation,
      sessionId: reserved.session.sessionId, jobType: job.type === "revise" ? "revise" as const : "start-work" as const,
      state: "checkpointed" as const,
    };
    // The granting write is asked first, before anything moves: a stop that would not be continued must not have its
    // branch committed, because a moved tree with no continuation is a tree nothing later recognises.
    if (deps.checkpointCommit && dirtyLimitStop && !store.canContinueAfterLimit(continueInput)) {
      // Nothing may move the branch for a continuation the store would refuse: a moved tree with no continuation is a
      // tree nothing later recognises. The work blocks with the limit reason, which the dispatcher may still continue.
      log("info", "limit checkpoint preflight refused", { workId: work.workId });
      clearInterval(heartbeat);
      return blockWork(work.workId, limitReason(store, work.workId));
    } else if (deps.checkpointCommit && dirtyLimitStop && (result.stopCause === "deadline" || result.stopCause === "max_reached")) {
      const stop = store.getStop(reserved.session.sessionId);
      if (!stop?.trusted || !/^[0-9a-f]{40}$/.test(stop.head)) {
        clearInterval(heartbeat);
        return blockWork(work.workId, "limit checkpoint refused: trusted stop head unavailable");
      }
      try {
        await settledGuard();
        // Durable intent before the branch moves: a host that dies inside the adoption leaves a record that
        // `reconcileLimitCheckpoints` can finish or refuse at the next startup.
        store.appendEvent(work.workId, LIMIT_CHECKPOINT_PENDING, {
          sessionId: reserved.session.sessionId, expectedOldHead: stop.head, stopCause: result.stopCause,
        });
        // The host records completion only after moving the work branch and successfully resetting the index (#682).
        let recordedSha: string | undefined;
        const checkpoint = await deps.checkpointCommit({ work, stopCause: result.stopCause, expectedHead: stop.head, guard: settledGuard,
          // Durable proof that the commit exists, before the branch moves: a crash inside the adoption is then
          // reconcilable only when the checked-out work branch still names that exact checkpoint commit.
          onCommitted: (sha) => store.appendEvent(work.workId, LIMIT_CHECKPOINT_COMMITTING, {
            sha, sessionId: reserved.session.sessionId, stopCause: result.stopCause,
          }),
          onAdopted: (sha) => {
            store.appendEvent(work.workId, LIMIT_CHECKPOINT, {
              sha, sessionId: reserved.session.sessionId, stopCause: result.stopCause,
            });
            recordedSha = sha;
          } });
        await settle();
        if (leaseLost) {
          clearInterval(heartbeat);
          return { kind: "lease-lost" };
        }
        // A host that does not report the adoption itself still gets its commit recorded, but a refusal that moved
        // nothing is recorded as one: a reconciliation must not read the untouched branch as a lost adoption.
        recordedSha ??= checkpointedBy(store, work.workId, reserved.session.sessionId);
        if (!checkpoint.checked) {
          if (checkpoint.adoptionUncertain) throw new Error("checkpoint adoption uncertain");
          if (recordedSha === undefined) {
            store.appendEvent(work.workId, LIMIT_CHECKPOINT_REFUSED, {
              sessionId: reserved.session.sessionId, reason: checkpoint.reason, stopCause: result.stopCause,
            });
          }
          return blockWork(work.workId, `limit checkpoint refused: ${checkpoint.reason}`);
        }
        const checkpointSha = recordedSha ?? checkpoint.sha;
        if (!hasCheckpoint(store, work.workId, reserved.session.sessionId)) {
          store.appendEvent(work.workId, LIMIT_CHECKPOINT, {
            sha: checkpointSha, sessionId: reserved.session.sessionId, stopCause: result.stopCause,
          });
        }
        await settledGuard();
        if (store.continueAfterLimit(continueInput)) {
          clearInterval(heartbeat);
          return { kind: "release" };
        }
        // The checkpoint is on the branch and recorded; the limit reason keeps the work continuable by the dispatcher.
        return blockWork(work.workId, limitReason(store, work.workId));
      } catch (error) {
        const outcome = fenced(error);
        if (outcome) {
          clearInterval(heartbeat);
          return outcome;
        }
        log("error", "limit checkpoint commit failed", { workId: work.workId, error: error instanceof Error ? error.message : String(error) });
        if (checkpointedBy(store, work.workId, reserved.session.sessionId) !== undefined) {
          clearInterval(heartbeat);
          return blockWork(work.workId, "limit checkpoint adoption unrecorded: completion recorded; continuation requires reconciliation");
        }
        // The tree may already hold the checkpoint commit: the ordinary publish fallback must not run on a partial
        // adoption. Reconcile it now when the host can read the tree, else leave the promise for the next startup.
        clearInterval(heartbeat);
        let reconciled = false;
        try {
          reconciled = deps.reconcileCheckpoint?.(work.workId) === "adopted";
        } catch (reconcileError) {
          log("error", "limit checkpoint reconciliation failed", { workId: work.workId, error: errorText(reconcileError) });
        }
        if (reconciled) return { kind: "release" };
        return blockWork(work.workId, `limit checkpoint adoption unrecorded: ${errorText(error)}`);
      }
    }

    if (fallbackRuns && deps.publishFallback) {
      try {
        const fallback = await deps.publishFallback({
          work,
          kind: isRevise ? "revise" : "start-work",
          stopCause: result.stopCause,
          limitTerminal,
          guard,
          settledGuard,
        });
        await settle();
        if (leaseLost) return { kind: "lease-lost" };
        if (fallback.published) {
          const evidence = await collectEvidenceRetrying({
            revise: isRevise, ...(fallback.pushedSha ? { expectHead: fallback.pushedSha } : {}),
          });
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
          if (job.type === "revise") {
            // A revise is never blocked for a session or time limit (#712): the job is released so the same author can
            // run another round from the recorded head, and consecutive rounds without a new head bound the work
            // (WorkStore.recordRoundProgress) instead of the session count.
            await settledGuard();
            store.appendEvent(work.workId, "limit-terminal-declined", { limit: "revise session limit reached", reason });
            return { kind: "release" };
          }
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
            const evidence = await deps.collectEvidence(work.workId, { revise: isRevise, guard: settledGuard });
            await settledGuard();
            if (!evidence.ok) return blockWork(work.workId, `${NO_VERIFIED_PR_PREFIX}${evidence.reason}`);
            store.setState(work.workId, "in-review");
            store.appendEvent(work.workId, "job-reported", { jobId: job.id, type: job.type });
            if (job.type === "start-work") store.setStartJob(work.workId, job.id);
            return { kind: "report", report: { outcome: "done", evidenceRef: evidence.url } };
          }
          if (hasPublishedPr === false) {
            // A grant can arrive during the publish/PR checks. Release for an ordinary new session in that case.
            if (!store.agentBudget(work.author).exhausted) return { kind: "release" };
            const limit = spentLimit(store, work.workId);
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
              jobType: isRevise ? "revise" : "start-work", state: "checkpointed" });
            if (continued) return { kind: "release" };
            // No continuation: the work is unfinished and its agent's budget is what is missing, so it waits. The
            // request carries the evidence the agent collected, and spending budget never blocks the work (#776).
            await settledGuard();
            if (store.requestSpentBudgetIfExhausted(work.workId, deps.budgetEvidence?.(work))) {
              store.appendEvent(work.workId, "budget-waiting", { agent: work.author, reason });
            }
            return { kind: "release" };
          }
        }
        const exhausted = await waitForBudgetWithoutPr();
        if (exhausted) return exhausted;
      } catch (error) {
        log("error", "work publish fallback failed", { workId: work.workId, error: error instanceof Error ? error.message : String(error) });
        // A writer that no longer holds the work must not carry on to report or block it.
        const outcome = fenced(error);
        if (outcome) return outcome;
        const exhausted = await waitForBudgetWithoutPr();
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
        const exhausted = await waitForBudgetWithoutPr();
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
        // A done session that left uncommitted work is not a finished round (rfcclub/anima#841): the publish
        // fallback above has already had its chance (and the host publish is only for limit-terminal sessions),
        // so the truth is recorded and the work blocks instead of counting a round that pushed nothing.
        if (isRevise && dirtyDoneStop) {
          try {
            await settledGuard();
            store.setState(work.workId, "checkpointed");
            store.appendEvent(work.workId, "dirty-tree-at-done", {
              sessionId: reserved.session.sessionId, number: work.prNumber, head: work.prHead,
            });
            // The evidence cause is kept after the dirty-tree reason: the operator must not lose why nothing verified.
            const evidence = await collectEvidenceRetrying({ revise: true }).catch((error) => {
              if (fenced(error)) throw error;
              return { ok: false as const, reason: errorText(error) };
            });
            await settledGuard();
            // With a verified head the "no new head" wording would be wrong, so that case names only the leftover edits.
            return blockWork(work.workId, evidence.ok
              ? "dirty tree at done: uncommitted edits remain beside the verified head"
              : `${DIRTY_DONE_BLOCK_REASON}: ${evidence.reason}`);
          } catch (error) {
            return fenced(error) ?? failed;
          }
        }
        try {
          await settledGuard();
          const evidence = await collectEvidenceRetrying({ revise: isRevise });
          await settledGuard(); // the answer may have come after the lease or generation went
          if (!evidence.ok) {
            return blockWork(work.workId, `${NO_VERIFIED_PR_PREFIX}${evidence.reason}`);
          }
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
      case "tool_fault": {
        // The model's tools returned nothing for several calls in a row, or the worker said they do: that is a
        // provider/tool fault, not a blocked task (rfcclub/anima#883). The tree is kept (the work stays checkpointed)
        // and the next session runs on the configured fallback provider; only after that one fails too is it blocked.
        if (result.toolFault?.nextProvider === "fallback") {
          try {
            await settledGuard();
            store.appendEvent(work.workId, "tool-fault-retry", { sessionId: reserved.session.sessionId, next: "fallback" });
            log("info", "work tool fault: the next session runs on the fallback provider", { workId: work.workId });
            return { kind: "release" };
          } catch (error) {
            return fenced(error) ?? failed;
          }
        }
        return blockWork(work.workId, "worker tools returned empty results and no other model answered");
      }
      case "blocked":
        try {
          await settledGuard();
          // The worker's own push is refused by the sandbox by design; the host publishes. A revise round that
          // only reports that refusal is not blocked: the work is released for another round (rfcclub/anima#983).
          if (isRevise && OWN_PUSH_REFUSED.test(result.blockedReason ?? "")) {
            store.appendEvent(work.workId, "own-push-refused", { sessionId: reserved.session.sessionId, number: work.prNumber });
            return { kind: "release" };
          }
          return blockWork(work.workId, `worker reported blocked: ${result.blockedReason || "unspecified blocker"}`);
        } catch (error) {
          return fenced(error) ?? failed;
        }
      default:
        return { kind: "release" };
    }
  }
}
