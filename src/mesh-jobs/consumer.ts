import { withDiffOnlyNote } from "../tools/review-head";
import { redactSecrets } from "../work/publish-secrets";
import { intentRevision, type IntentTarget } from "../tools/review-budget";
import { LeaseLostError, MeshJobsTimeoutError, type MeshClaim, type MeshJob, type MeshJobReport } from "./client";
import { buildIntentReviewMessage, buildReviewMessage, splitRequestBody, SPLIT_REQUEST_MARKER } from "./review-message";
import { reviewerDecision } from "./intent-quorum";
import { parseReviewText, reviewConclusion, type ReviewEvent } from "./review-text";
import type { ReviewLoadGuard } from "./review-limits";
import { githubActionsFor } from "../tools/github-actions";

/** The `/jobs` calls one worker makes; `MeshJobsClient` implements it. */
export interface JobsPort {
  pending(): Promise<number>;
  claim(): Promise<MeshClaim | null>;
  getJob(jobId: string): Promise<MeshJob>;
  heartbeat(claimId: string): Promise<MeshClaim>;
  report(claimId: string, report: MeshJobReport): Promise<MeshClaim>;
  /** Hands an unfinished start-work/revise claim back (anima#135). Optional: review-only ports need none. */
  release?(claimId: string): Promise<MeshClaim>;
}

/** What a work handler decided about a claimed start-work or revise job. */
export type WorkOutcome =
  | { kind: "report"; report: MeshJobReport; retryClaim?: boolean }
  /** Hand the claim back for a later attempt; `reason` says why, and is attached to the confirmed release. */
  | { kind: "release"; reason?: string }
  | { kind: "lease-lost" };

/** Runs claimed start-work and revise jobs (anima#135). Review jobs never reach it. */
export interface WorkJobHandler {
  run(input: { worker: string; claim: MeshClaim; job: MeshJob; jobs: JobsPort }): Promise<WorkOutcome>;
  /**
   * Returns true when this worker should defer a claimed job (e.g. a new-issue start-work while the worker
   * already has a revising/running PR) and look for a runnable pinned job behind it before releasing (anima#716).
   */
  shouldDefer?(worker: string, job: MeshJob): boolean;
}

/** `authorType` is GitHub's `user.type`: "Bot" for a GitHub App, "User" for a person. */
export interface PullRequestReview { commitId: string; body: string; submittedAt: string; url: string; authorType: string }

export interface IssueComment { id: number; body: string; author: string; updatedAt: string; url: string }
export interface IssueState { title: string; body: string; labels: string[]; authorLogin: string; comments: IssueComment[] }

/** Read-only GitHub access. GitHub is the evidence; the agent's own reply never is. */
export interface GitHubReader {
  pullRequest(repo: string, n: number): Promise<{
    headSha: string; state: "open" | "closed"; merged: boolean; title: string; body: string; author: string; baseRef?: string;
  }>;
  diff(repo: string, n: number): Promise<string>;
  /** The issue's text; `labels` (when the adapter reports them) names a work's provider profile at creation. */
  issue(repo: string, n: number): Promise<{ title: string; body: string; labels?: string[] }>;
  reviews(repo: string, n: number): Promise<PullRequestReview[]>;
  /** Issue snapshot with comments; required for review-intent jobs. */
  issueState?(repo: string, n: number): Promise<IssueState>;
  /**
   * A repository's visibility, for deciding whether a proposal verdict may reach the colony bank (#664).
   * Optional, and a failure is `unknown`: the colony is never told about a verdict whose audience the
   * host could not establish.
   */
  repositoryVisibility?(repo: string): Promise<"public" | "private" | "internal" | "unknown">;
}

/** Runs one agent turn. It must stop when `signal` aborts. */
export type TurnRunner = (input: {
  agent: string; message: string; signal: AbortSignal; provider?: string; model?: string; profile?: "review"; repo?: string;
  /** Set for an intent-review turn: the issue under review, so the turn's process can enforce one verdict (#300). */
  intent?: IntentTarget;
  /** Set for a review turn: a read-only checkout of the repository at the job head the turn may read (#725). */
  reviewTree?: string;
  /** True when the review has no checkout and sees only the diff (#1336). */
  diffOnly?: boolean;
  /** Set for a review turn: the pull request reviewed, so its review POST is bound to the right PR (#725). */
  pr?: number;
  /** Set for a review turn: the full commit the claim is for, so the turn's review POST is bound to it (#725). */
  headSha?: string;
}) => Promise<{ finalText?: string } | void>;

/** The verdict a review text carries; the three GitHub review events (#725). */
export type { ReviewEvent } from "./review-text";
export { parseReviewText } from "./review-text";

/**
 * Why a review job failed (#725). One of these is written to the consumer log for every failed review, so an
 * operator can tell a reviewer that wrote nothing from a review that was written but never posted.
 */
export type ReviewFailureReason =
  | "no-review-written"
  | "review-not-posted"
  | "tool-error"
  | "turn-timeout"
  | "stale-head"
  | "lease-lost";

export type ConsumerLog = (level: "info" | "error", message: string, fields?: Record<string, unknown>) => void;

export interface MeshJobConsumerOptions {
  /** Called once a pull request review is on GitHub. */
  markReviewed?: (input: { repo: string; pr: number; agent: string }) => Promise<void>;
  workers: Array<{ agent: string; jobs: JobsPort; provider?: string; model?: string }>;
  github: GitHubReader;
  runTurn: TurnRunner;
  heartbeatMs: number;
  turnTimeoutMs: number;
  /** Handles start-work and revise jobs. Without it such a claim is handed straight back. */
  work?: WorkJobHandler;
  /**
   * Independent reviewers allowed to run review-intent jobs, with the GitHub login each one posts as. Absent means
   * the consumer cannot handle review-intent jobs and reports them failed.
   */
  intentReviewers?: Array<{ agent: string; login: string }>;
  /** The issue label the Orca workflow applies on approval; must match the pipeline's `issueLabel`. */
  approvalLabel?: string;
  /**
   * Posts a review through the claiming agent's own GitHub App, exactly as its review tool would (#725). Only text
   * the agent wrote in this turn is ever passed here, unchanged.
   */
  postReview?(input: { agent: string; repo: string; pr: number; headSha: string; event: ReviewEvent; body: string }): Promise<void>;
  /**
   * Prepares a read-only checkout of `repo` at `headSha` for one review turn (#725). Null means the turn gets no
   * tree and must review from the diff alone. The checkout is disposed by the consumer when the turn ends.
   */
  prepareReviewTree?(input: {
    agent?: string;
    repo: string;
    headSha: string;
    baseRef?: string;
    signal?: AbortSignal;
    onError?: (message: string) => void;
  }): Promise<ReviewTreeHandle | null>;
  /**
   * Caps review load (rfcclub/anima#823): a pool reviewer at its open-review cap, or a pull request that already
   * carries its cap of pool reviewers, has the claim handed back and retried instead of running the review. The
   * check and the reservation share one store transaction, so a refused claim records nothing. Absent keeps the old
   * behavior exactly.
   */
  reviewLoad?: ReviewLoadGuard;
  /**
   * Computes an optional untrusted code-map impact summary for a checked-out review tree (#278).
   * Failure-soft: returning null or throwing omits impact from the prompt without failing the review.
   */
  reviewImpact?(input: { repo: string; pr: number; headSha: string; baseRef?: string; tree: string; signal?: AbortSignal }): Promise<string | null>;
  /**
   * Retains a completed review's verdict to Hindsight (#664). Optional: absent means nothing leaves the process.
   * It is failure-soft — a throw is logged without the review text and never changes the review's outcome — and it
   * is called only when the review actually landed on GitHub.
   */
  retainReviewVerdict?(input: {
    agent: string; repo: string; number: number;
    /** `pr` for a change review, `issue` for a proposal (intent) review. */
    on: "pr" | "issue";
    /** What the review decided on: only a proposal review can be a colony conclusion. */
    kind: "proposal" | "change";
    /** The repository's visibility; `unknown` is not public and never reaches the colony. */
    visibility: "public" | "private" | "internal" | "unknown";
    verdict: string; conclusion: string;
  }): Promise<void>;
  /** How long a worker leaves the queue alone after handing a claim back, so a released job is not re-claimed in a loop. Default 30 s. */
  releaseBackoffMs?: number;
  now?: () => number;
  log?: ConsumerLog;
}

type Worker = MeshJobConsumerOptions["workers"][number];

/** What one turn under the lease left behind; every field feeds the failure reason of a review (#725). */
interface TurnOutcome {
  leaseLost: boolean;
  timedOut: boolean;
  error?: unknown;
  finalText: string;
}

/** A read-only checkout of the reviewed head that one review turn owns and must dispose (#725). */
export interface ReviewTreeHandle {
  dir: string;
  dispose(): void;
}

/** One claim's live lease (#725): the aborted-when-lost signal, the turn under it, and a liveness re-check. */
interface LeaseWatch {
  signal: AbortSignal;
  lost: boolean;
  timedOut: boolean;
  run(fn: (signal: AbortSignal) => Promise<{ finalText?: string } | void>): Promise<TurnOutcome>;
  alive(): Promise<boolean>;
  stop(): void;
}

/**
 * How many times a job whose read keeps timing out is handed back before its claim is failed.
 * This is an in-memory per-job retry count, cleared on a good read. It adds no queue, lease or
 * state transition: the release it triggers is the existing claim path, so there is no gdp law.
 */
const MAX_FETCH_TIMEOUT_RELEASES = 5;

/**
 * Pull-based job consumer for ANIMA agents (rfcclub/anima#76, slice 3).
 * Each tick, an idle worker checks its pending count and claims at most one
 * job. Only review jobs on the PR's current head are run. A claim is reported
 * `done` only with a matching review on GitHub as evidence.
 */
export class MeshJobConsumer {
  private readonly busy = new Set<string>();
  private readonly cooldownUntil = new Map<string, number>();
  /** Timeout releases per `agent:jobId`; a successful job read clears the count. */
  private readonly fetchTimeoutReleases = new Map<string, number>();
  private readonly now: () => number;
  private readonly log: ConsumerLog;

  constructor(private readonly options: MeshJobConsumerOptions) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
  }

  /**
   * The agents this process records as working right now: a worker is in here from the moment its tick starts until
   * the claimed job finishes (rfcclub/anima#736). Never self-reported, so the reconciler can tell a busy reviewer
   * from a free one.
   */
  busyAgents(): string[] {
    return [...this.busy];
  }

  /** Resolves when every job started by this tick has finished. */
  async tick(): Promise<void> {
    await Promise.all(this.options.workers.map((worker) => this.tickWorker(worker)));
  }

  private async tickWorker(worker: Worker): Promise<void> {
    if (this.busy.has(worker.agent)) return;
    if (this.now() < (this.cooldownUntil.get(worker.agent) ?? 0)) return;
    this.busy.add(worker.agent);
    const seenJobIds = new Set<string>();
    const deferred: MeshClaim[] = [];
    // Track any newly acquired claim until ownership passes to `deferred` or `runLoadedClaim`,
    // so an unexpected throw (e.g. SQLite error inside `shouldDefer`) never leaks an active claim.
    let inFlightClaim: MeshClaim | null = null;
    // Use a monotonic clock in production (and the injected clock in tests) for bounded lookahead.
    const monoNow = this.options.now ? this.now : () => performance.now();
    const scanStart = monoNow();
    // Bounded lookahead (<= one heartbeat, max 5 s): skips higher-priority new-issue start-work jobs up to
    // the wall-clock deadline so held deferred claims stay well under lease expiry. This does NOT eliminate
    // starvation if the priority prefix exceeds the budget: exhausting the budget releases the prefix and
    // backs off, so a later tick can revisit the same prefix until drained or filtered gateway-side.
    const scanBudgetMs = Math.max(1, Math.min(this.options.heartbeatMs, 5_000));
    const scanDeadline = scanStart + scanBudgetMs;
    const handbackMs = Math.max(50, Math.min(scanBudgetMs, 2_000));
    const withDeadline = async <T>(fn: () => Promise<T>, ms: number): Promise<{ ok: true; value: T } | { ok: false }> => {
      if (ms <= 0) return { ok: false };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          fn().then((value) => ({ ok: true as const, value })),
          new Promise<{ ok: false }>((resolve) => {
            timer = setTimeout(() => resolve({ ok: false }), ms);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    const releaseOne = async (c: MeshClaim): Promise<void> => {
      try {
        if (worker.jobs.release) await worker.jobs.release(c.id);
        else await worker.jobs.report(c.id, { outcome: "failed" });
        this.log("info", worker.jobs.release ? "mesh job claim handed back" : "mesh job claim reported failed (port has no release)", { agent: worker.agent, claimId: c.id });
      } catch (error) {
        if (error instanceof LeaseLostError) return;
        this.log("error", "mesh job release failed", { agent: worker.agent, claimId: c.id, error: errorText(error) });
      }
    };
    const releaseDeferred = async (applyCooldown: boolean): Promise<number> => {
      if (deferred.length === 0) return 0;
      const claims = deferred.splice(0);
      if (applyCooldown) {
        this.cooldownUntil.set(worker.agent, this.now() + (this.options.releaseBackoffMs ?? 30_000));
      }
      // Release in parallel with a bounded deadline so a stalled handback cannot delay a selected revise
      // past the lookahead budget; any unfinished release falls back to gateway lease expiry.
      await withDeadline(() => Promise.allSettled(claims.map((c) => releaseOne(c))), handbackMs);
      return claims.length;
    };
    try {
      for (;;) {
        const remaining = scanDeadline - monoNow();
        if (deferred.length > 0 && remaining <= 0) {
          this.log("info", "mesh job defer scan cap reached", { agent: worker.agent, deferred: deferred.length, elapsedMs: monoNow() - scanStart });
          await releaseDeferred(true);
          return;
        }
        const pendingRes = deferred.length > 0
          ? await withDeadline(() => worker.jobs.pending(), remaining)
          : { ok: true as const, value: await worker.jobs.pending() };
        if (!pendingRes.ok || pendingRes.value <= 0) {
          if (!pendingRes.ok) this.log("info", "mesh job defer scan timed out on pending", { agent: worker.agent, deferred: deferred.length });
          await releaseDeferred(true);
          return;
        }
        let claimPromise: Promise<MeshClaim | null> | null = null;
        const claimRes = deferred.length > 0
          ? await withDeadline(() => { claimPromise = worker.jobs.claim(); return claimPromise; }, scanDeadline - monoNow())
          : { ok: true as const, value: await worker.jobs.claim() };
        if (!claimRes.ok) {
          // If the claim succeeded server-side after client timeout, release it best-effort when it arrives;
          // otherwise its slot expires at the gateway lease deadline.
          if (claimPromise) void (claimPromise as Promise<MeshClaim | null>).then((late) => { if (late) void releaseOne(late); }, () => {});
          this.log("info", "mesh job defer scan timed out on claim", { agent: worker.agent, deferred: deferred.length });
          await releaseDeferred(true);
          return;
        }
        const claim = claimRes.value;
        if (!claim) {
          await releaseDeferred(true);
          return;
        }
        inFlightClaim = claim;
        const claimedAt = this.now();
        this.log("info", "mesh job claimed", { agent: worker.agent, jobId: claim.jobId, claimId: claim.id });
        let job: MeshJob;
        try {
          const jobRes = deferred.length > 0
            ? await withDeadline(() => worker.jobs.getJob(claim.jobId), scanDeadline - monoNow())
            : { ok: true as const, value: await worker.jobs.getJob(claim.jobId) };
          if (!jobRes.ok) {
            // Same bounded handback as a client-side read timeout (handled in the catch below).
            throw new MeshJobsTimeoutError(Math.max(0, scanDeadline - scanStart));
          }
          job = jobRes.value;
          // A worker holds one claim at a time, so a good read ends every earlier count for this agent.
          for (const key of this.fetchTimeoutReleases.keys()) {
            if (key.startsWith(`${worker.agent}:`)) this.fetchTimeoutReleases.delete(key);
          }
        } catch (error) {
          inFlightClaim = null;
          await releaseDeferred(false);
          if (error instanceof LeaseLostError) {
            this.log("info", "mesh job lease lost", { agent: worker.agent, claimId: claim.id });
            return;
          }
          if (error instanceof MeshJobsTimeoutError) {
            // A timed-out read says nothing about the job, so hand the claim back instead of failing it for good,
            // but only a bounded number of times per job: a permanently stalled gateway ends as a clear failure.
            const key = `${worker.agent}:${claim.jobId}`;
            const tries = (this.fetchTimeoutReleases.get(key) ?? 0) + 1;
            if (tries > MAX_FETCH_TIMEOUT_RELEASES) {
              this.fetchTimeoutReleases.delete(key);
              this.log("error", "mesh job fetch kept timing out; failing the claim", { agent: worker.agent, claimId: claim.id, tries, error: errorText(error) });
              try {
                await worker.jobs.report(claim.id, { outcome: "failed" });
                this.log("info", "mesh job reported", { agent: worker.agent, claimId: claim.id, outcome: "failed" });
              } catch (reportError) {
                this.log("error", "mesh job report failed", { agent: worker.agent, claimId: claim.id, error: errorText(reportError) });
              }
              return;
            }
            this.fetchTimeoutReleases.set(key, tries);
            this.log("error", "mesh job fetch timed out; handing claim back", { agent: worker.agent, claimId: claim.id, tries, error: errorText(error) });
            deferred.push(claim);
            await releaseDeferred(true);
            return;
          }
          this.log("error", "mesh job failed", { agent: worker.agent, claimId: claim.id, error: errorText(error) });
          try {
            await worker.jobs.report(claim.id, { outcome: "failed" });
            this.log("info", "mesh job reported", { agent: worker.agent, claimId: claim.id, outcome: "failed" });
          } catch (reportError) {
            this.log("error", "mesh job report failed", { agent: worker.agent, claimId: claim.id, error: errorText(reportError) });
          }
          return;
        }
        if (job.type === "start-work" || job.type === "revise") {
          let defer = false;
          try {
            defer = this.options.work?.shouldDefer?.(worker.agent, job) === true;
          } catch (error) {
            inFlightClaim = null;
            deferred.push(claim);
            this.log("error", "mesh job defer check failed", { agent: worker.agent, claimId: claim.id, error: errorText(error) });
            await releaseDeferred(true);
            return;
          }
          if (defer) {
            inFlightClaim = null;
            deferred.push(claim);
            if (seenJobIds.has(claim.jobId)) {
              await releaseDeferred(true);
              return;
            }
            seenJobIds.add(claim.jobId);
            continue;
          }
        }
        inFlightClaim = null;
        const releasedCount = await releaseDeferred(false);
        if (releasedCount > 0) {
          // Revalidate the selected claim's lease after deferred handback before executing.
          try {
            const hbRes = await withDeadline(() => worker.jobs.heartbeat(claim.id), handbackMs);
            if (!hbRes.ok) {
              this.log("error", "mesh job lease revalidation timed out", { agent: worker.agent, claimId: claim.id });
              await withDeadline(() => releaseOne(claim), handbackMs);
              return;
            }
          } catch (error) {
            if (error instanceof LeaseLostError) {
              this.log("info", "mesh job lease lost during revalidation", { agent: worker.agent, claimId: claim.id });
              return;
            }
            this.log("error", "mesh job lease revalidation failed", { agent: worker.agent, claimId: claim.id, error: errorText(error) });
            await withDeadline(() => releaseOne(claim), handbackMs);
            return;
          }
        }
        const retryNext = await this.runLoadedClaim(worker, claim, job, claimedAt);
        if (!retryNext || seenJobIds.has(claim.jobId)) return;
        seenJobIds.add(claim.jobId);
      }
    } catch (error) {
      if (inFlightClaim) {
        deferred.push(inFlightClaim);
        inFlightClaim = null;
      }
      await releaseDeferred(false);
      this.log("error", "mesh job tick failed", { agent: worker.agent, error: errorText(error) });
    } finally {
      this.busy.delete(worker.agent);
    }
  }

  private async runLoadedClaim(worker: Worker, claim: MeshClaim, job: MeshJob, claimedAt: number): Promise<boolean> {
    let report: MeshJobReport;
    try {
      if (job.type === "start-work" || job.type === "revise") {
        return await this.runWorkClaim(worker, claim, job);
      }
      if (job.type === "review" && this.options.reviewLoad) {
        // The check and the reservation are one store transaction (rfcclub/anima#823 review): two claims landing
        // together cannot both pass a cap neither of them alone would fail, and a refusal writes nothing to undo.
        const refusal = this.options.reviewLoad.reserve({
          agent: worker.agent, claimId: claim.id, job,
          // The queue's own lease expiry is the evidence the unposted row lives on: it keeps counting while the
          // worker heartbeats and is expired only once the lease really stopped being renewed (rfcclub/anima#823).
          ...(typeof claim.leaseExpiresAt === "number" ? { leaseExpiresAt: claim.leaseExpiresAt } : {}),
        });
        if (refusal) {
          // Fail closed: the claim is handed back, so the job stays on the queue and is offered again on the next poll.
          this.log("info", "review claim refused: review load limit", {
            agent: worker.agent, claimId: claim.id, repo: job.target.repo, pr: job.target.number,
            head: job.target.headSha, limit: refusal.limit, reason: refusal.reason,
          });
          await this.handBack(worker, claim);
          return false;
        }
      }
      if (job.type === "review-intent" || job.type === "review") {
        // The session profile and the GitHub actions it grants are part of the job's own record (#280): a reviewer
        // that was refused an action can be told apart from one that never asked.
        const profile = job.type === "review-intent" ? "intent-review" : "review";
        this.log("info", "mesh job profile", {
          agent: worker.agent, claimId: claim.id, jobId: claim.jobId, profile, githubActions: githubActionsFor(profile),
        });
      }
      const outcome = job.type === "review-intent"
        ? await this.runIntentReview(worker, claim, job, claimedAt)
        : await this.runReview(worker, claim, job, claimedAt);
      if (outcome === "lease-lost") {
        // The claim is gone from under us, and the review may already be on GitHub (the turn can lose the lease after
        // posting it). Dropping the row here would free the reviewer's slot without any evidence the pull request
        // closed, so the row is left for the lease/liveness prune, which only clears an *unposted* claim
        // (rfcclub/anima#823 review).
        return false;
      }
      report = outcome;
      if (job.type === "review") {
        if (report.outcome === "done") {
          this.bookkeeping(worker.agent, claim.id, "complete", () => this.options.reviewLoad?.complete({ claimId: claim.id }));
        } else {
          this.bookkeeping(worker.agent, claim.id, "drop", () => this.options.reviewLoad?.drop({ claimId: claim.id }));
        }
      }
    } catch (error) {
      if (error instanceof LeaseLostError) {
        this.log("info", "mesh job lease lost", { agent: worker.agent, claimId: claim.id });
        return false;
      }
      this.log("error", "mesh job failed", { agent: worker.agent, claimId: claim.id, error: errorText(error) });
      report = { outcome: "failed" };
      // A review that threw posted nothing: its slot is free at once rather than waiting for the pull request to close.
      if (job.type === "review") {
        this.bookkeeping(worker.agent, claim.id, "drop", () => this.options.reviewLoad?.drop({ claimId: claim.id }));
      }
    }
    try {
      await worker.jobs.report(claim.id, report);
      this.log("info", "mesh job reported", { agent: worker.agent, claimId: claim.id, outcome: report.outcome });
    } catch (error) {
      this.log("error", "mesh job report failed", { agent: worker.agent, claimId: claim.id, error: errorText(error) });
    }
    return false;
  }

  private async runWorkClaim(worker: Worker, claim: MeshClaim, job: MeshJob): Promise<boolean> {
    if (!this.options.work) {
      this.log("info", "mesh work job handed back: work jobs are not enabled here", { agent: worker.agent, claimId: claim.id });
      await this.handBack(worker, claim);
      return false;
    }
    let outcome: WorkOutcome;
    try {
      outcome = await this.options.work.run({ worker: worker.agent, claim, job, jobs: worker.jobs });
    } catch (error) {
      if (error instanceof LeaseLostError) {
        this.log("info", "mesh work lease lost", { agent: worker.agent, claimId: claim.id });
        return false;
      }
      this.log("error", "mesh work job failed", { agent: worker.agent, claimId: claim.id, error: errorText(error) });
      outcome = { kind: "report", report: { outcome: "failed" } };
    }
    if (outcome.kind === "lease-lost") return false;
    if (outcome.kind === "release") {
      await this.handBack(worker, claim, outcome.reason ? { reason: outcome.reason } : undefined);
      return false;
    }
    try {
      await worker.jobs.report(claim.id, outcome.report);
      this.log("info", "mesh job reported", { agent: worker.agent, claimId: claim.id, outcome: outcome.report.outcome });
      return outcome.retryClaim === true;
    } catch (error) {
      this.log("error", "mesh job report failed", { agent: worker.agent, claimId: claim.id, error: errorText(error) });
      return false;
    }
  }

  /**
   * Records the review claim's bookkeeping without ever letting it suppress the report (rfcclub/anima#823 review).
   * The store is a second connection beside the work lane's, so a write here can hit `SQLITE_BUSY`: a busy store is
   * a reason to leave the row for the lease prune, never to fail a review that was already posted or to lose the
   * report the queue needs. The failure is logged and the caller goes on.
   */
  private bookkeeping(agent: string, claimId: string, what: "complete" | "drop", write: () => void): void {
    try {
      write();
    } catch (error) {
      this.log("error", "mesh job review claim bookkeeping failed", { agent, claimId, what, error: errorText(error) });
    }
  }

  /**
   * Release the claim and stay away from the queue for the backoff. A port without `release` reports failed, as before.
   * The completed release is logged only once the queue confirmed it, and only when a release is what actually happened:
   * a refused release or a release-less port must not read as a handback that will be retried (#426 review).
   */
  private async handBack(worker: Worker, claim: MeshClaim, detail?: Record<string, unknown>): Promise<void> {
    this.cooldownUntil.set(worker.agent, this.now() + (this.options.releaseBackoffMs ?? 30_000));
    try {
      if (worker.jobs.release) {
        await worker.jobs.release(claim.id);
        this.log("info", "mesh job claim handed back", { agent: worker.agent, claimId: claim.id, ...detail });
      } else {
        // No release on this port: the claim is reported failed, which the queue confirms but never retries. Say so
        // instead of claiming a handback that will not happen.
        await worker.jobs.report(claim.id, { outcome: "failed" });
        this.log("info", "mesh job claim reported failed: this port cannot release", {
          agent: worker.agent, claimId: claim.id, ...detail,
        });
      }
    } catch (error) {
      if (error instanceof LeaseLostError) return;
      this.log("error", "mesh job release failed", { agent: worker.agent, claimId: claim.id, error: errorText(error) });
    }
  }

  /** The round only narrows a review, so an unreadable history means a full one (round 1), never a failed job. */
  private async roundOf(lease: { signal: AbortSignal }, repo: string, number: number, headSha: string): Promise<number> {
    try {
      return reviewRoundNumber(await untilAborted(lease.signal, this.options.github.reviews(repo, number)), headSha);
    } catch (error) {
      if (lease.signal.aborted) throw error;
      this.log("info", "review history unreadable", { repo, pr: number, error: redactSecrets(errorText(error)) });
      return 1;
    }
  }

  private async runReview(worker: Worker, claim: MeshClaim, job: MeshJob, claimedAt: number): Promise<MeshJobReport | "lease-lost"> {
    const { repo, kind, number, headSha } = job.target;
    if (job.type !== "review" || kind !== "pr" || !headSha) {
      this.log("info", "mesh job not runnable here", { agent: worker.agent, claimId: claim.id, type: job.type });
      return { outcome: "failed" };
    }
    const failed = (reason: ReviewFailureReason, extra: Record<string, unknown> = {}): MeshJobReport => {
      this.log("error", "mesh job review failed", { agent: worker.agent, claimId: claim.id, repo, pr: number, reason, ...extra });
      return { outcome: "failed" };
    };
    // One bounded lifecycle covers the checkout, the diff read, the turn, the evidence lookup and the host-side
    // write, so the checkout is disposed on every exit and every failure is logged with its reason (#725).
    const lease = this.leaseWatch(worker, claim, this.reviewLeaseEvidence(worker, claim, job));
    let tree: ReviewTreeHandle | null = null;
    let hadTree = false;
    let turn: TurnOutcome = { leaseLost: false, timedOut: false, finalText: "" };
    try {
      try {
        const pr = await untilAborted(lease.signal, this.options.github.pullRequest(repo, number));
        if (!sameHead(pr.headSha, headSha)) {
          this.log("info", "mesh job head is stale", { agent: worker.agent, claimId: claim.id, jobHead: headSha, prHead: pr.headSha });
          return failed("stale-head", { jobHead: headSha, prHead: pr.headSha });
        }
        // The reviewer needs a readable copy of the code at exactly this head; without one it reviews the diff alone.
        try {
          let treeError: string | null = null;
          tree = (await this.options.prepareReviewTree?.({
            agent: worker.agent,
            repo,
            headSha,
            ...(pr.baseRef ? { baseRef: pr.baseRef } : {}),
            signal: lease.signal,
            onError: (message) => { treeError = message; },
          })) ?? null;
          if (this.options.prepareReviewTree && !tree) {
            this.log("error", "mesh job review tree unavailable", {
              agent: worker.agent, claimId: claim.id, repo,
              error: redactSecrets(treeError ?? "the checkout of the reviewed head could not be prepared"),
            });
          }
        } catch (error) {
          this.log("error", "mesh job review tree unavailable", { agent: worker.agent, claimId: claim.id, repo, error: redactSecrets(errorText(error)) });
        }
        // Every read in the lifecycle is bounded by the same deadline as the turn: a stalled GitHub call must not keep
        // the claim heartbeating past it (rfcclub/anima#729 review).
        const diff = await this.readDiffWithRetry(worker, claim, repo, number, lease);
        // The diff, the checkout and the prompt name one revision: if the pull request moved while the diff was
        // fetched, this job's head is stale and a review written now would describe code that is no longer there
        // (#725).
        const atDiff = await untilAborted(lease.signal, this.options.github.pullRequest(repo, number));
        if (!sameHead(atDiff.headSha, headSha)) {
          this.log("info", "mesh job head is stale", { agent: worker.agent, claimId: claim.id, jobHead: headSha, prHead: atDiff.headSha, after: "diff" });
          return failed("stale-head", { jobHead: headSha, prHead: atDiff.headSha, after: "diff" });
        }
        // A diff that does not fit the review is sent back to be split, with no model turn (rfcclub/anima#1420).
        const splitBody = this.options.postReview ? splitRequestBody(worker.agent, diff) : null;
        if (splitBody && this.options.postReview) {
          const reviewsNow = () => untilAborted(lease.signal, this.options.github.reviews(repo, number));
          const sentBefore = (await reviewsNow()).find((r) => r.body.includes(SPLIT_REQUEST_MARKER) && findReview([r], worker.agent, headSha, 0));
          if (sentBefore) return { outcome: "done", evidenceRef: sentBefore.url };
          if (!(await lease.alive())) return "lease-lost";
          await this.options.postReview({ agent: worker.agent, repo, pr: number, headSha, event: "REQUEST_CHANGES", body: splitBody });
          const landed = (await reviewsNow()).find((r) => r.body.includes(SPLIT_REQUEST_MARKER) && findReview([r], worker.agent, headSha, 0));
          if (!landed) return failed("review-not-posted", { posted: "the split request was accepted but no review is on the head" });
          await this.markLanded(worker, repo, number);
          return { outcome: "done", evidenceRef: landed.url };
        }
        let impact: string | null = null;
        if (tree && this.options.reviewImpact) {
          try {
            const baseRef = atDiff.baseRef ?? pr.baseRef;
            impact = await untilAborted(lease.signal, this.options.reviewImpact({
              repo,
              pr: number,
              headSha,
              ...(baseRef ? { baseRef } : {}),
              tree: tree.dir,
              signal: lease.signal,
            }));
          } catch {
            impact = null;
          }
        }
        const message = buildReviewMessage({
          agent: worker.agent, repo, pr: number, headSha, title: pr.title, author: pr.author,
          diff,
          intent: await untilAborted(lease.signal, this.linkedIntent(repo, pr.body)),
          description: pr.body,
          round: await this.roundOf(lease, repo, number, headSha),
          readable: Boolean(tree),
          ...(impact ? { impact } : {}),
        });
        // Ownership of the checkout passes to the helper, which removes it whichever way the turn ends; a tree left
        // unclaimed by an earlier return is removed by this block's own cleanup (#725).
        const checkout = tree;
        hadTree = Boolean(checkout);
        tree = null;
        turn = await this.runTurnUnderLease(
          worker, claim, message,
          { profile: "review", repo, pr: number, headSha, diffOnly: !hadTree, ...(checkout ? { reviewTree: checkout.dir } : {}) },
          { lease, tree: checkout },
        );
      } finally {
        try {
          tree?.dispose();
        } catch (error) {
          this.log("error", "mesh job review tree cleanup failed", { agent: worker.agent, claimId: claim.id, repo, error: errorText(error) });
        }
      }
      if (turn.leaseLost) {
        this.log("info", "mesh job lease lost", { agent: worker.agent, claimId: claim.id });
        return "lease-lost";
      }
      // While the lifecycle is live its deadline bounds these reads too. After a timeout the evidence check must still
      // run (the turn may have posted its review), so it then relies on the GitHub client's own per-call timeout.
      const live = <T>(read: Promise<T>) => (lease.signal.aborted ? read : untilAborted(lease.signal, read));
      const evidenceOf = () => live(this.options.github.reviews(repo, number))
        .then((reviews) => findReview(reviews, worker.agent, headSha, claimedAt));
      const evidence = await evidenceOf();
      if (lease.lost) {
        this.log("info", "mesh job lease lost", { agent: worker.agent, claimId: claim.id });
        return "lease-lost";
      }
      if (evidence) {
        await this.retainLandedReview(worker, repo, number, evidence.body);
        await this.markLanded(worker, repo, number);
        return { outcome: "done", evidenceRef: evidence.url };
      }

      // A timed-out turn always fails as a timeout: text it happened to write before the abort is not a review the
      // host may post (#725).
      if (turn.timedOut) return failed("turn-timeout");
      if (turn.error) return failed("tool-error", { tool: "anima talk", error: redactSecrets(errorText(turn.error)) });

      // The review exists only as the turn's final text and the agent never called the review tool. Post exactly
      // that text, unchanged, through the agent's own App — but only when it names the claiming agent and carries a
      // verdict. The host never writes or edits review content (#725).
      const written = parseReviewText(turn.finalText, worker.agent);
      if (!written || !this.options.postReview) {
        if (turn.finalText.trim() === "") return failed("no-review-written", { empty: true });
        return failed("review-not-posted");
      }
      // The claim must still be live before the host writes to GitHub: the turn may have outlived its lease.
      if (turn.leaseLost || !(await lease.alive())) {
        this.log("info", "mesh job lease lost", { agent: worker.agent, claimId: claim.id, before: "postReview" });
        return "lease-lost";
      }
      const current = await live(this.options.github.pullRequest(repo, number));
      if (lease.lost) {
        this.log("info", "mesh job lease lost", { agent: worker.agent, claimId: claim.id, before: "postReview" });
        return "lease-lost";
      }
      if (!sameHead(current.headSha, headSha)) {
        return failed("stale-head", { jobHead: headSha, prHead: current.headSha, before: "postReview" });
      }
      try {
        await this.options.postReview({
          agent: worker.agent, repo, pr: number, headSha, event: written.event, body: withDiffOnlyNote(written.body, !hadTree),
        });
      } catch (error) {
        // A write refused because the claim was taken over meanwhile is a lost lease, not a tool failure: the
        // review was never ours to post any more (#725).
        if (error instanceof LeaseLostError) {
          this.log("info", "mesh job lease lost", { agent: worker.agent, claimId: claim.id, before: "postReview" });
          return "lease-lost";
        }
        return failed("tool-error", { tool: "anima_github", error: redactSecrets(errorText(error)) });
      }
      const posted = await evidenceOf();
      if (lease.lost) {
        this.log("info", "mesh job lease lost", { agent: worker.agent, claimId: claim.id });
        return "lease-lost";
      }
      if (posted) {
        await this.retainLandedReview(worker, repo, number, posted.body);
        await this.markLanded(worker, repo, number);
        return { outcome: "done", evidenceRef: posted.url };
      }
      return failed("review-not-posted", { posted: "review tool accepted the text but no review is on the head" });
    } catch (error) {
      // A lost lease is never a review failure: the claim belongs to someone else, so nothing is reported and the
      // reason stays "lease-lost" rather than being re-reported as a tool error (#725).
      if (error instanceof LeaseLostError || lease.lost) {
        this.log("info", "mesh job lease lost", { agent: worker.agent, claimId: claim.id });
        return "lease-lost";
      }
      // A read the lifecycle deadline cut short is the timeout, not a failure of the tool that was being read.
      if (lease.timedOut) return failed("turn-timeout");
      // The lifecycle's own infrastructure failure (the PR read, the diff, the review list) is still a review job
      // failing, and it must carry a reason rather than the generic claim failure (#725).
      return failed("tool-error", { tool: "anima_github", error: redactSecrets(errorText(error)) });
    } finally {
      lease.stop();
    }
  }

  /** Retry bounded reads of the PR diff once for transient GitHub availability failures before the lifecycle gives up. */
  private async readDiffWithRetry(worker: Worker, claim: MeshClaim, repo: string, pr: number, lease: LeaseWatch): Promise<string> {
    const attempt = async (attempts: number): Promise<string> => {
      try {
        return await untilAborted(lease.signal, this.options.github.diff(repo, pr));
      } catch (error) {
        if (attempts <= 0 || lease.signal.aborted) throw error;
        const text = errorText(error);
        const transient = /HTTP 50\d|temporarily unavailable|heavy server load|Gateway Timeout/i.test(text);
        if (!transient) throw error;
        this.log("info", "mesh job diff retry", { agent: worker.agent, claimId: claim.id, repo, pr, attempts, error: redactSecrets(text) });
        // The backoff is under the same deadline as the read it follows: a lease lost or a deadline that passes
        // while we wait ends the retry instead of sleeping it out and starting one more diff read (#729 review).
        await untilAborted(lease.signal, Bun.sleep(DIFF_RETRY_BACKOFF_MS));
        if (lease.signal.aborted) throw error;
        return attempt(attempts - 1);
      }
    };
    return attempt(1);
  }

  /** The verdict parsed out of a landed change review's body, retained as a `change` review (#664). */
  /** Marks the pull request as reviewed by this agent; a failed mark never turns a landed review into a failed job. */
  private async markLanded(worker: Worker, repo: string, pr: number): Promise<void> {
    try {
      await this.options.markReviewed?.({ repo, pr, agent: worker.agent });
    } catch (error) {
      this.log("error", "could not mark the pull request as reviewed", { agent: worker.agent, repo, pr, error: redactSecrets(errorText(error)) });
    }
  }

  private async retainLandedReview(worker: Worker, repo: string, pr: number, body: string): Promise<void> {
    const parsed = parseReviewText(body, worker.agent);
    if (!parsed) return;
    await this.retainVerdict(worker, {
      repo, number: pr, on: "pr", kind: "change", verdict: parsed.event, conclusion: reviewConclusion(body, worker.agent),
    });
  }

  /**
   * Hand a landed review's verdict to the agent's learning (#664). Only the verdict and its short conclusion go:
   * the review body is parsed to a conclusion and never logged or retained whole. A failure here is the agent's
   * learning not landing, not a review failing, so it is logged and the review keeps its `done` outcome.
   *
   * The review's kind and the repository's visibility are decided here and handed over with the verdict: only a
   * proposal review of a public repository may reach the colony bank, and an unreadable visibility is `unknown`,
   * which is not public. An ordinary pull-request review is never a collective conclusion.
   */
  private async retainVerdict(
    worker: Worker,
    target: { repo: string; number: number; on: "pr" | "issue"; kind: "proposal" | "change"; verdict: string; conclusion: string },
  ): Promise<void> {
    const retain = this.options.retainReviewVerdict;
    if (!retain) return;
    let visibility: "public" | "private" | "internal" | "unknown" = "unknown";
    try {
      visibility = (await this.options.github.repositoryVisibility?.(target.repo)) ?? "unknown";
    } catch {
      visibility = "unknown"; // an unreadable visibility never grants colony sharing
    }
    try {
      await retain({
        agent: worker.agent, repo: target.repo, number: target.number, on: target.on, kind: target.kind,
        visibility, verdict: target.verdict, conclusion: target.conclusion,
      });
    } catch (error) {
      this.log("error", "hindsight retain of the review verdict failed", {
        agent: worker.agent, repo: target.repo, number: target.number, error: redactSecrets(errorText(error)),
      });
    }
  }

  /**
   * An intent-review job: one independent reviewer reads the issue and records its decision on the revision it read.
   * The evidence is that reviewer's own marker at or after the claim — an approval marker in its own posted
   * comment, or its own marked "not ready" comment. One "not ready" completes the job: reviewing a revision
   * stops there and no other reviewer is spent on it. The workflow applies `orca:approved` once a quorum of
   * independent reviewers approved the same revision, and the issue dispatcher then starts the work.
   */
  private async runIntentReview(worker: Worker, claim: MeshClaim, job: MeshJob, claimedAt: number): Promise<MeshJobReport | "lease-lost"> {
    const { repo, kind, number } = job.target;
    if (job.type !== "review-intent" || kind !== "issue") {
      this.log("info", "mesh job not runnable here", { agent: worker.agent, claimId: claim.id, type: job.type });
      return { outcome: "failed" };
    }
    const issueState = this.options.github.issueState;
    const reviewer = this.options.intentReviewers?.find((entry) => entry.agent === worker.agent);
    if (!issueState || !reviewer) {
      this.log("info", "intent review not available here", { agent: worker.agent, claimId: claim.id });
      return { outcome: "failed" };
    }

    const before = await issueState.call(this.options.github, repo, number);
    const issueUrl = `https://github.com/${repo}/issues/${number}`;
    const approvalLabel = this.options.approvalLabel ?? "orca:approved";
    if (before.labels.includes(approvalLabel)) return { outcome: "done", evidenceRef: issueUrl };
    const revision = intentRevision(before.title, before.body);
    // Fail closed: an issue with no author cannot prove four-eyes, and a reviewer may never approve its own intent.
    if (!before.authorLogin) {
      this.log("info", "intent review refused: the issue has no author login", {
        agent: worker.agent, claimId: claim.id, repo, issue: number,
      });
      return { outcome: "failed" };
    }
    if (before.authorLogin.toLowerCase() === reviewer.login.toLowerCase()) {
      this.log("info", "intent review refused: the reviewer authored the intent", {
        agent: worker.agent, claimId: claim.id, repo, issue: number,
      });
      return { outcome: "failed" };
    }

    const message = buildIntentReviewMessage({
      agent: worker.agent, repo, issue: number, title: before.title, body: before.body, labels: before.labels,
    });
    // One verdict per review turn (#300): the turn's process refuses a second comment or approval on this issue.
    const turn = await this.runTurnUnderLease(worker, claim, message, { intent: { repo, issue: number, revision } });
    if (turn.leaseLost) return "lease-lost";

    const after = await issueState.call(this.options.github, repo, number);
    const since = Math.floor(claimedAt / 1000) * 1000;
    // The evidence is this reviewer's own record of this revision: a comment GitHub attributes to this reviewer's
    // App carrying its approval or its "not ready" marker. A record for older text is not one, and neither is a
    // comment by anyone else (rfcclub/anima#780). The label is the workflow's to apply once a quorum approves, so
    // its absence here says nothing about this reviewer's decision.
    const comments = after.comments.map((comment) => ({
      id: comment.id, body: comment.body, author: comment.author, url: comment.url, updatedAt: comment.updatedAt,
    }));
    const decision = reviewerDecision(comments, revision, reviewer.login);
    // The record must be this reviewer's own comment about this revision, written at or after the claim.
    const record = decision?.url ? after.comments.find((comment) => comment.url === decision.url) : undefined;
    const recordedAt = record ? Date.parse(record.updatedAt) : NaN;
    if (!decision || !Number.isFinite(recordedAt) || recordedAt < since) {
      this.log("info", "intent review did not record a decision", {
        agent: worker.agent, claimId: claim.id, repo, issue: number, revision,
      });
      return { outcome: "failed" };
    }
    if (decision.verdict === "objection") {
      // The first "not ready" ends review of this revision: the job is complete, the reason is on the issue, and no
      // other reviewer is spent on it.
      this.log("info", "intent review recorded not ready", {
        agent: worker.agent, claimId: claim.id, repo, issue: number, revision, url: decision.url,
      });
    }
    if (decision.verdict === "approved") {
      // A proposal verdict is a collective conclusion when the repository is public (#664). Its conclusion is
      // the intent of record's title — GitHub data, never the reviewer's private reasoning.
      await this.retainVerdict(worker, {
        repo, number, on: "issue", kind: "proposal", verdict: "APPROVE", conclusion: `Intent approved: ${before.title}`,
      });
    }
    return { outcome: "done", evidenceRef: decision.url ?? issueUrl };
  }

  /**
   * Runs the turn with heartbeats and a timeout. The turn's own failure decides nothing (the evidence check on
   * GitHub does), but it is reported back so a failed review can record why (#725).
   */
  private async runTurnUnderLease(
    worker: Worker,
    claim: MeshClaim,
    message: string,
    extra?: Omit<Parameters<TurnRunner>[0], "agent" | "message" | "signal" | "provider" | "model">,
    lifecycle?: { lease: LeaseWatch; tree: ReviewTreeHandle | null },
  ): Promise<TurnOutcome> {
    // A caller that already holds a lease (a review's whole checkout-to-write lifecycle) hands it over: the lease
    // is then stopped once, by that caller, and only the checkout is cleaned up here (#725).
    const lease = lifecycle?.lease ?? this.leaseWatch(worker, claim);
    try {
      return await lease.run((signal) => this.options.runTurn({
        agent: worker.agent, message, signal,
        ...extra,
        ...(worker.provider && worker.model ? { provider: worker.provider, model: worker.model } : {}),
      }));
    } finally {
      // The checkout of the reviewed head is created for this turn and removed on every exit, thrown turns included
      // (#725).
      try {
        lifecycle?.tree?.dispose();
      } catch (error) {
        this.log("error", "mesh job review tree cleanup failed", {
          agent: worker.agent, claimId: claim.id, error: redactSecrets(errorText(error)),
        });
      }
      if (!lifecycle) lease.stop();
    }
  }

  /**
   * The lease evidence a review claim row lives on (rfcclub/anima#823 review): every *confirmed* queue heartbeat
   * renews the row's lease, so an unposted claim is expired only after its lease really stopped being renewed, never
   * by the wall clock. A store that cannot record the renewal is logged and skipped: it must never fail a review that
   * is already running.
   */
  private reviewLeaseEvidence(worker: Worker, claim: MeshClaim, job: MeshJob): ((leaseExpiresAt: number) => void) | undefined {
    const reviewLoad = this.options.reviewLoad;
    if (!reviewLoad || job.type !== "review") return undefined;
    return (leaseExpiresAt: number) => {
      if (typeof leaseExpiresAt !== "number") return;
      try {
        reviewLoad.renew({ claimId: claim.id, leaseExpiresAt });
      } catch (error) {
        this.log("error", "review claim lease renewal failed", {
          agent: worker.agent, claimId: claim.id, error: errorText(error),
        });
      }
    };
  }

  /**
   * Heartbeats and one timeout spanning a whole claim lifecycle: the checkout, the diff read, the turn, the
   * evidence lookup and the host-side write all happen under the same live lease (#725). `alive()` asks GitHub
   * once more before the host writes, so a review is never posted for a claim that was taken over meanwhile.
   */
  private leaseWatch(worker: Worker, claim: MeshClaim, onLive?: (leaseExpiresAt: number) => void): LeaseWatch {
    const controller = new AbortController();
    const log = this.log.bind(this);
    const watch: LeaseWatch = {
      signal: controller.signal,
      lost: false,
      timedOut: false,
      async run(fn) {
        const outcome: TurnOutcome = { leaseLost: false, timedOut: false, finalText: "" };
        try {
          const result = await fn(controller.signal);
          if (result && typeof result.finalText === "string") outcome.finalText = result.finalText;
        } catch (error) {
          // The turn's own failure decides nothing: the evidence check on GitHub does.
          outcome.error = error;
          log("error", "mesh job turn failed", { agent: worker.agent, claimId: claim.id, error: redactSecrets(errorText(error)) });
        }
        outcome.leaseLost = watch.lost;
        outcome.timedOut = watch.timedOut;
        return outcome;
      },
      async alive() {
        if (watch.lost) return false;
        try {
          const live = await worker.jobs.heartbeat(claim.id);
          onLive?.(live.leaseExpiresAt);
          return !watch.lost;
        } catch (error) {
          // Fail closed on any unconfirmed lease (409, timeout, 5xx, or transport failure) so postReview
          // never runs without a confirmed live lease (#793).
          watch.lost = true;
          controller.abort();
          if (!(error instanceof LeaseLostError)) {
            log("error", "mesh job heartbeat failed; treating lease as unconfirmed", { agent: worker.agent, claimId: claim.id, error: errorText(error) });
          }
          return false;
        }
      },
      stop() {
        clearInterval(heartbeat);
        clearTimeout(timeout);
      },
    };
    const heartbeat = setInterval(() => {
      worker.jobs.heartbeat(claim.id).then((live) => onLive?.(live.leaseExpiresAt)).catch((error) => {
        if (error instanceof LeaseLostError || error instanceof MeshJobsTimeoutError) {
          watch.lost = true;
          controller.abort();
          if (error instanceof MeshJobsTimeoutError) {
            this.log("error", "mesh job heartbeat timed out; treating lease as lost", { agent: worker.agent, claimId: claim.id });
          }
        } else {
          this.log("error", "mesh job heartbeat failed", { agent: worker.agent, claimId: claim.id, error: errorText(error) });
        }
      });
    }, this.options.heartbeatMs);
    const timeout = setTimeout(() => {
      watch.timedOut = true;
      this.log("info", "mesh job turn timed out", { agent: worker.agent, claimId: claim.id });
      controller.abort();
    }, this.options.turnTimeoutMs);
    return watch;
  }

  private async linkedIntent(repo: string, body: string): Promise<{ number: number; title: string; body: string } | null> {
    const match = /(?:closes|fixes|resolves)\s+#(\d+)/i.exec(body ?? "");
    if (!match) return null;
    const number = Number(match[1]);
    try {
      return { number, ...(await this.options.github.issue(repo, number)) };
    } catch {
      return null;
    }
  }
}

/** A head prefix shorter than 7 characters is too ambiguous to match anything. */
function sameHead(full: string, prefix: string): boolean {
  return prefix.length >= 7 && full.toLowerCase().startsWith(prefix.toLowerCase());
}

/**
 * A review on the job's head, signed by the agent, submitted at or after the
 * claim (GitHub has 1 s precision). Signed means a first line `Reviewer: <agent>`
 * (the request-review prompt) or a line of its own `Agent: <agent>` (the colony
 * trailer convention). Agents review through GitHub Apps, so a review submitted
 * by a person is never evidence, even with a signature line.
 */
/** The review round of this head: one more than the earlier heads an agent App wrote a review on. */
function reviewRoundNumber(reviews: PullRequestReview[], headSha: string): number {
  const earlier = reviews.filter((review) =>
    review.authorType === "Bot" && Boolean(review.body?.trim()) && !sameHead(review.commitId, headSha));
  return new Set(earlier.map((review) => review.commitId)).size + 1;
}

export function findReview(reviews: PullRequestReview[], agent: string, headSha: string, claimedAt: number): PullRequestReview | null {
  const since = Math.floor(claimedAt / 1000) * 1000;
  const name = agent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const reviewerLine = new RegExp(`^\\s*Reviewer:\\s*${name}\\b`, "i");
  const agentTrailer = new RegExp(`^Agent:\\s*${name}\\s*$`, "im");
  return reviews.find((review) =>
    review.authorType === "Bot"
    && review.body.trim().length > 0
    && sameHead(review.commitId, headSha)
    && (reviewerLine.test(review.body) || agentTrailer.test(review.body))
    && Date.parse(review.submittedAt) >= since,
  ) ?? null;
}

/** How long a transient diff read waits before its one retry; a one-shot retry needs no exponential schedule. */
const DIFF_RETRY_BACKOFF_MS = 500;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Resolve with `promise`, or reject as soon as `signal` aborts (rfcclub/anima#729 review): the lifecycle deadline bounds
 * reads that do not take a signal themselves. The abandoned promise's eventual result is ignored, so nothing it returns
 * can cause a late write.
 */
function untilAborted<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("review lifecycle ended before the read finished"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("review lifecycle ended before the read finished"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}
