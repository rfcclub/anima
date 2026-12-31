/**
 * Evidence, outbox and the review/revise cycle for castle works (anima #135, WL-4).
 *
 * `collectEvidence` is what the work handler calls when a session says it is done: it finds the pull request
 * on GitHub, checks it belongs to this work, records its head and queues the review. `tick` executes the
 * outbox and watches open pull requests. Every outward operation is keyed by work, pull request and head, and
 * the same key goes to Mesh as the idempotency key, so a crash or a lost response at any point leaves one
 * review job per head and one revise job per head.
 */

import { existsSync } from "node:fs";
import { HIGH_PINNED_REVISE_PRIORITY, HIGH_PRIORITY, PINNED_REVISE_PRIORITY, hasHighPriority } from "./priority";
import { baseForRepo } from "./config";
import { DEFAULT_REREVIEW_FIRST_DEADLINE_MS, DEFAULT_REREVIEW_SECOND_DEADLINE_MS, buildExhaustedNotice, buildOfferNotice, isNotifiablePullRequest, notifyStandingReviewers, pickResendReviewer, rereviewMessageId, rereviewNoticeKey, type RereviewNotify } from "./rereview";
import { anyCurrentChangeRequest, authorActorFor, fallbackHeadNotVisible, fallbackPushedHead, isActorMismatchBlock, isFallbackHeadBlock, isPullRequestNotFound, checksGreen, decideAcceptance, readReviews, staleChangeRequests, standingChangeRequestLogins, verifyPullRequest, type WorkGitHub } from "./evidence";
import { chooseReviewers, type ReviewerAssignment, type ReviewerChoice } from "./review-assignees";
import { MeshJobsOfflineError, type MeshJobDetails } from "../mesh-jobs/client";
import type { Evidence } from "./consumer";
import type { PullRequestInfo, ReviewInfo, ReviewReading } from "./evidence";
import type { IssueClaimPort } from "./issue-claims";
import { checkRecoveryCheckpoint } from "./recover";
import { DEFAULT_REVISE_STALL_MS, LEGACY_ALLOWANCE_BLOCK_REASON, LIMIT_BLOCK_REASON, NO_PROGRESS_BLOCK_REASON, REVISION_UNRUNNABLE_BLOCK_REASON, REVISE_STALLED_REASON, latestReviseProgressMs, type OutboxEntry, type SessionRecord, type StopRecord, type WorkRecord, type WorkStore } from "./store";
import type { TreeRead } from "./stops";
import { acquireWorkLock } from "./supervisor";
import { raiseBlockedWorks } from "./block-raise";
import { observeBlockerDecisions, type BlockerDecisionDeps } from "./blocker-decision";

/** Above start-work jobs (-10): a pull request that is waiting for its author is finished before new work starts. */
/**
 * Pinned revise job rows created by the updated producer sit strictly above HIGH_PRIORITY (100), so a large backlog of
 * high-priority start-work issues does not delay an author's open pull request revision on Mesh. Rows created earlier
 * (priority 0, or 100 for a high-priority pull request) keep their priority and are not raised (see PINNED_REVISE_PRIORITY).
 */
export const REVISE_PRIORITY = PINNED_REVISE_PRIORITY;

export interface MeshEnqueuer {
  enqueue(input: Record<string, unknown>): Promise<{ id: string }>;
  confirm(jobId: string): Promise<void>;
  /** Required only for an explicit operator retry; read with the original enqueuer's Mesh identity. */
  getJob?(jobId: string): Promise<MeshJobDetails>;
  /** Pin one capability for the read and enqueue, even if the live presence rejoins. */
  retrySession?(): {
    /** The identity bound to that same capability. Missing identity makes retry validation fail closed. */
    enqueuer?: string;
    getJob(jobId: string): Promise<MeshJobDetails>;
    enqueue(input: Record<string, unknown>): Promise<{ id: string }>;
  };
}

type PinnedMesh = NonNullable<ReturnType<NonNullable<MeshEnqueuer["retrySession"]>>>;
interface RearmBinding {
  version: 1;
  producer: string;
  priorJobIds: string[];
  meshKey: string;
  generation: number;
}

export interface ReconcilerConfig {
  /** The base branch expected when the repository has no entry in `repoBases`. */
  base: string;
  /** Per-repository base branches (anima #372); a repository without an entry uses `base`. */
  repoBases?: Record<string, string>;
  /** Mesh IDs of the author; excluded from review jobs and the only ones eligible for revise jobs. */
  authorMeshIds: string[];
  /**
   * The mesh ID of each author agent. With several authors a revise job is eligible only for the author the work is
   * pinned to. Absent: every `authorMeshIds` entry is eligible, as with a single author.
   */
  authorMeshIdByAgent?: Record<string, string>;
  /**
   * The GitHub actor of each author agent (`authorActorsByAgent`): the login its pull requests and reviews carry. A
   * work is verified, and its author's own reviews are told apart from reviewers', against the actor of the author it is
   * pinned to. A pinned author missing from the map fails closed.
   */
  authorActorByAgent: Record<string, string>;
  reviewers: Array<{ agent: string; meshId: string; login: string; pool?: boolean }>;
  /**
   * How many open pull requests one pool reviewer may hold at a time (rfcclub/anima#823); absent means no cap.
   * Counted from the work store and the review job rows, never from an extra GitHub call.
   */
  reviewerLoadCap?: number;
  /** How many pool reviewers may work one pull request head (rfcclub/anima#823); absent means no cap. */
  reviewersPerPullRequestCap?: number;
  /** The mesh ID told once when a review job stayed unclaimed past both deadlines; unset means log it instead. */
  ownerMeshId?: string;
  /** How long a lane review job may sit unclaimed before one other reviewer is offered it. */
  rereviewFirstDeadlineMs?: number;
  /** How long the offer may sit unclaimed before the owner is told once. */
  rereviewSecondDeadlineMs?: number;
  /** Outside reviewers whose standing change request starts a revise; never counted as approvals. */
  externalReviewers?: string[];
  /**
   * How long a reviewer may stay silent about the current head after a contact about that head was confirmed
   * delivered before its standing change request stops blocking the merge (rfcclub/anima#731). Default two hours. A
   * change request from a login outside `reviewers` is never ignored, and one with no confirmed contact is never
   * waived.
   */
  staleChangeRequestMs?: number;
  /** How long a revising work may go without job progress before it is parked as stalled (default 2 hours). */
  reviseStallMs?: number;
  retryBackoffMs: number;
}

export interface ReconcilerDeps {
  store: WorkStore;
  github: WorkGitHub;
  mesh: MeshEnqueuer;
  /** How a re-review notice leaves the host (rfcclub/anima#730); absent means no notices are sent. */
  notify?: RereviewNotify;
  budgetNotice?: { target: string; notify: RereviewNotify };
  config: ReconcilerConfig;
  /** Read-only git on a work tree, for the checkpoint check before a blocked work is re-armed. Absent fails closed. */
  read?: TreeRead;
  /**
   * True when the work-order lane is active: its resolve-review orders answer change requests, so this loop sends no
   * revise round of its own. A pull request has one writer (rfcclub/anima#983).
   */
  orderLaneRevises?: boolean;
  /** True when a work order holds this pull request (open or claimed): this loop sends it no revise round (rfcclub/anima#983). */
  orderHoldsPr?: (repo: string, prNumber: number) => boolean;
  /**
   * True when the review-order lane is active (`work.reviewOrderMode === "active"`): review orders assign reviewers
   * to open pull requests, so the legacy review-slot backfill for a dead claim is disabled.
   */
  reviewOrderLane?: boolean;
  now?: () => number;
  /** Opt-in blocker decisions (rfcclub/anima#828). Absent or `mode: "off"` does nothing; `observe` records proposals and runs none. */
  blockerDecision?: Omit<BlockerDecisionDeps, "store">;
  /** Mesh IDs the system records as busy right now (active claims, open sessions). Never self-reported; absent means nobody is busy. */
  busyReviewers?: () => Iterable<string> | Promise<Iterable<string>>;
  /** Source of the random pick among free reviewers; a fixed one makes the assignment reproducible. */
  random?: () => number;
  log?: (level: "info" | "error", message: string, fields?: Record<string, unknown>) => void;
  /** How the bounded re-read of a fallback push waits between reads; tests replace it so they need no real waiting. */
  sleep?: (ms: number) => Promise<void>;
  /** Overrides the fallback head-read bound; tests use a short one so a hung read ends quickly. */
  headDeadlineMs?: number;
  /**
   * Overrides the bound on the repository readability check that confirms a 404 for a pull request number
   * (rfcclub/anima#1261); tests use a short one so a hung check ends quickly.
   */
  repositoryCheckTimeoutMs?: number;
  /**
   * Send one message to an agent over the mesh (issue 731). Used once per reviewer and head to ask a silent reviewer
   * to look again, and once more to tell the owner a request is being treated as unanswered. Absent: nothing can be
   * delivered, so no change request is ever waived and the standing one keeps blocking (fail closed).
   */
  contact?: (input: { meshId: string; content: string; messageId: string }) => Promise<void>;
  /**
   * The mesh ID that receives the owner's notices (issue 731): the work loop's own inbox, which the operator reads.
   * Absent: no owner notice can be delivered, so no change request is ever waived. A function is read at each notice,
   * so an inbox that was not registered yet when the runtime was built is used once it is (rfcclub/anima#734 review).
   */
  ownerMeshId?: string | (() => string | null | undefined);
  /** Manages `claimed:<agent>` labels on approved issues (rfcclub/anima#833); absent skips claim label removal. */
  issueClaims?: IssueClaimPort;
}

const DAY_MS = 24 * 3_600_000;
/** Two hours, the default the spec confirms for issue 731. */
const DEFAULT_STALE_CHANGE_REQUEST_MS = 7_200_000;

/**
 * A fallback push names the commit it pushed, but GitHub lists it as the pull request head - or lists the pull request
 * it opened - a moment later. Evidence for such a push re-reads GitHub this many times, this far apart, and never past
 * one overall deadline that also covers a slow read: bounded at about 8s (rfcclub/anima#726).
 */
const FALLBACK_HEAD_REREADS = 4;
const FALLBACK_HEAD_REREAD_MS = 2_000;
const FALLBACK_HEAD_DEADLINE_MS = 8_000;

/**
 * How long the repository readability check that confirms a 404 may take (rfcclub/anima#1261). The check runs on the
 * tick's hot path, so a port that hangs must not hold the tick: past this bound the check is abandoned and counts as a
 * failed check, which keeps the retry behaviour instead of stalling every work of the repository.
 *
 * No gdp-wired law: gdp-wired is declared in package.json but not installed in this tree and cannot be fetched here,
 * and no law or seal-gate setup exists to extend, so a law cannot be proven for this bound. The rule is a read bound
 * with no stored state (a check past the bound is a failed check, never an answer) and is covered by the hung-port
 * example tests in __tests__/work/missing-pull-request.test.ts.
 */
const REPOSITORY_CHECK_TIMEOUT_MS = 10_000;

export class Reconciler {
  private readonly now: () => number;
  /** Head key → earliest time a merge may be attempted again after a failure. */
  private readonly mergeRetry = new Map<string, number>();
  /** Repository → the readability check made for it during the current tick (rfcclub/anima#1261). */
  private readonly repositoryChecks = new Map<string, Promise<boolean>>();

  constructor(private readonly deps: ReconcilerDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * Verified pull request evidence for a session that claims to be done; records it and queues the review.
   *
   * `expectHead` is the commit a publish fallback pushed, taken from the fallback's own result. GitHub updates a pull
   * request head, and lists a newly opened pull request, shortly after a push, not in the same instant: while the read
   * does not show that commit the pull request is read again a bounded few times, so a push that did land is not
   * mistaken for one that did not. Only that commit, or the head already recorded, counts as this push's evidence.
   */
  async collectEvidence(
    workId: string,
    options: { revise?: boolean; guard?: () => void | Promise<void>; expectHead?: string } = {},
  ): Promise<Evidence> {
    const { store, github, config } = this.deps;
    const work = store.getWork(workId);
    if (!work) return { ok: false, reason: "unknown work" };
    const expectHead = options.expectHead?.toLowerCase();
    const deadline = this.now() + (this.deps.headDeadlineMs ?? FALLBACK_HEAD_DEADLINE_MS);
    /** The last head any read returned, and whether a read failed: both only ever shape a block reason. */
    let lastHead: string | null = null;
    let readFailed = false;
    const read = async (): Promise<PullRequestInfo | null> => {
      try {
        // Every read of a fallback push is bounded by the deadline itself, not just the waits between reads: a read
        // still pending when the bound is spent is abandoned and can never become this push's evidence.
        const lookup = async (): Promise<PullRequestInfo | null> => {
          const found = await github.findPullRequest(work.repo, work.branch);
          // The last head is kept even when the read came back too late, so a block can still name what GitHub said.
          if (found) lastHead = found.headSha;
          if (expectHead && this.now() > deadline) throw new Error("GitHub read exceeded the fallback deadline");
          return found;
        };
        const found = expectHead ? await this.boundedRead(lookup(), deadline) : await lookup();
        readFailed = false;
        return found;
      } catch (error) {
        // Without a fallback push a failed read is still an error, as before; with one it says nothing about the
        // push: it is retried inside the bound, never taken as success.
        if (!expectHead) throw error;
        readFailed = true;
        return null;
      }
    };
    let pr = await read();
    // A writer whose lease or generation went while GitHub answered must not record the PR or queue a review.
    await options.guard?.();
    for (let reread = 0; expectHead && reread < FALLBACK_HEAD_REREADS && pr?.headSha?.toLowerCase() !== expectHead; reread++) {
      // The deadline bounds the whole check, not just the waits: a read that took long enough to pass it ends here.
      if (this.now() >= deadline) break;
      await this.sleep(FALLBACK_HEAD_REREAD_MS);
      // The lease may have gone while waiting: a writer that lost it neither reads on as its own nor writes.
      await options.guard?.();
      if (this.now() >= deadline) break;
      pr = await read();
      await options.guard?.();
    }
    // A fallback push that has not shown up yet still names the commit it pushed, so the block can be recognised and
    // recovered later; the work's normal "no pull request" reason stays for a session that made no fallback push.
    if (!pr && expectHead) return { ok: false, reason: fallbackHeadNotVisible(expectHead, lastHead ?? (readFailed ? "a failed lookup" : "no pull request yet")) };
    if (!pr) return { ok: false, reason: `no pull request from branch ${work.branch}` };
    const authorActor = this.authorActorFor(work);
    if (!authorActor) return { ok: false, reason: `the work's author ${work.author} has no GitHub actor` };
    const verdict = verifyPullRequest(work, pr, { base: baseForRepo(config.repoBases, config.base, work.repo), authorActor });
    if (!verdict.ok) return { ok: false, reason: verdict.reason };
    // The pushed commit never showed up as the head, or the head moved to a commit this push did not make: either way
    // this push is not verified, and the reason names both commits so the reconciler can look again later.
    if (expectHead && pr.headSha.toLowerCase() !== expectHead) return { ok: false, reason: fallbackHeadNotVisible(expectHead, pr.headSha) };
    // Decided by the kind of session that ran, not by the work's state: closing the session has already moved
    // the state on from `revising` by the time the evidence is collected.
    if (options.revise && work.prHead && pr.headSha.toLowerCase() === work.prHead.toLowerCase()) {
      return { ok: false, reason: "no new commit since the review that asked for changes" };
    }
    // A push that moved the head leaves any operation still pending for the head it replaced with nothing to do: the
    // new head is what gets reviewed, and a revise queued for the old one would be refused for the wrong head anyway.
    const moved = work.prHead !== null && work.prHead.toLowerCase() !== pr.headSha.toLowerCase();
    store.recordPullRequest(workId, { number: pr.number, head: pr.headSha, url: pr.url });
    if (moved) {
      const retired = store.supersedeOlderHeads(workId, { number: pr.number, head: pr.headSha });
      if (retired.length > 0) {
        store.appendEvent(workId, "head-jobs-retired", { number: pr.number, head: pr.headSha, keys: retired });
      }
    }
    this.queueReview(work, pr.number, pr.headSha);
    // A revision session's push is a head change too: the reviewers who asked on the earlier head are told here,
    // because the reconciler may never observe this head as a change (rfcclub/anima#730). A draft, closed or merged
    // pull request is never notified, even though `verifyPullRequest` accepts a merged one for settling.
    if (isNotifiablePullRequest(pr)) await this.notifyHeadChange(work, pr);
    return { ok: true, url: pr.url };
  }

  /** Watches open pull requests and runs the outbox. Safe to run again at any time. */
  async tick(): Promise<void> {
    // One repository readability check per repository per tick (rfcclub/anima#1261): a tick's answer is shared by
    // every work that needs it, and the next tick asks again.
    this.repositoryChecks.clear();
    for (const work of this.deps.store.listWorks()) {
      if (work.state === "blocked" && isActorMismatchBlock(work.blockedReason)) {
        // An actor-mismatch block is lifted only by re-verifying the pull request against the pinned author's own
        // actor; the observation path below would hold the block, so this one wins when it applies.
        try {
          await this.recheckActorMismatch(work);
        } catch (error) {
          this.log("error", "work actor re-check failed", { workId: work.workId, error: errorText(error) });
        }
      } else if (work.state === "blocked" && isFallbackHeadBlock(work.blockedReason)) {
        // A fallback-head block must recheck the pushed commit before generic blocked-work observation.
        try {
          await this.recheckFallbackHead(work);
        } catch (error) {
          this.log("error", "work fallback head re-check failed", { workId: work.workId, error: errorText(error) });
        }
      } else if ((work.state === "in-review" || work.state === "revising" || work.state === "blocked") &&
          work.prNumber !== null && !this.deps.store.missingPullRequestRecorded(work.workId, work.prNumber)) {
        // A number already recorded as not a pull request is a final answer: reading it again can only 404 again
        // (rfcclub/anima#1261). Recording the pull request again re-opens the work for observation.
        try {
          await this.observe(work);
          await this.backfillReview(this.deps.store.getWork(work.workId) ?? work);
        } catch (error) {
          this.log("error", "work observation failed", { workId: work.workId, error: errorText(error) });
        }
      } else if (work.state === "checkpointed" && work.prNumber !== null && work.prHead !== null) {
        try {
          await this.reconcileCheckpointedRevision(work);
        } catch (error) {
          this.log("error", "checkpointed work observation failed", { workId: work.workId, error: errorText(error) });
        }
      } else if (work.state === "running" && work.prNumber !== null && work.prHead !== null) {
        try {
          await this.parkAbandonedRunningRevision(work);
        } catch (error) {
          this.log("error", "abandoned revision check failed", { workId: work.workId, error: errorText(error) });
        }
      }
    }
    await this.runOutbox();
    await this.raiseBlocks();
    await this.escalateUnclaimedReviews();
    // The automatic rule, then a notice for whatever needs a person, in the same pass: a request that shows progress
    // is granted here and its works are runnable on the next dispatch without an operator command (rfcclub/anima#776).
    this.evaluateBudgetRequests();
    await this.notifyBudgetRequests();
  }

  /**
   * The production lane's evaluation of filed budget requests (rfcclub/anima#776): every pending request the rule has
   * not looked at is decided exactly once. The provenance is already on the request — the agent's evidence with the
   * head it stopped on, which is what progress is read from — and a grant extends the agent's ledger, so the works
   * that were refused only for its budget reserve a session on the next claim with no further command.
   */
  private evaluateBudgetRequests(): void {
    const { store } = this.deps;
    for (const request of store.pendingBudgetRequests()) {
      try {
        const decided = store.autoDecideBudgetRequest(request.requestId);
        this.log("info", "budget request decided", { requestId: request.requestId, agent: request.agent,
          status: decided.status, needsPerson: decided.needsPerson });
      } catch (error) {
        // A request that cannot be decided is left pending and listed; the works keep waiting, never blocked.
        this.log("error", "budget request evaluation failed; left pending", { requestId: request.requestId, error: errorText(error) });
      }
    }
  }

  /**
   * Tells the owner once about each budget request the automatic rule declined (rfcclub/anima#776). The works keep
   * waiting in their non-terminal state whatever happens here: a failed send leaves the request unnotified, so the
   * next tick tries again with the same message ID, and an owner nobody can reach never blocks the work.
   */
  private async notifyBudgetRequests(): Promise<void> {
    const { store, budgetNotice } = this.deps;
    const notify = budgetNotice?.notify ?? this.deps.notify;
    const owner = this.deps.ownerMeshId;
    const ownerMeshId = budgetNotice?.target ?? (typeof owner === "function" ? owner() : owner);
    if (!notify || !ownerMeshId) return;
    for (const request of store.budgetRequestsNeedingPerson()) {
      try {
        await notify({
          target: ownerMeshId,
          text: [
            `${request.agent} asked for ${Math.round(request.requestedMs / 60_000)} more minutes of budget on`,
            `${request.workId}: done ${request.evidence.done ?? "unstated"}; left ${request.evidence.left ?? "unstated"};`,
            `head ${request.evidence.head ?? "unstated"};`,
            // An estimate is context for the decision, never the amount asked for and never a limit (#776).
            `estimate ${request.evidence.estimateMs ? `${Math.round(request.evidence.estimateMs / 60_000)} minutes` : "unstated"}.`,
            `The works of ${request.agent} keep waiting until a person decides.`,
            ...(budgetNotice ? [`Send a new Mesh message to the work-loop inbox: /work-budget grant ${request.requestId} or /work-budget refuse ${request.requestId}.`] : []),
          ].join(" "),
          messageId: `budget-request:${request.requestId}`,
        });
        store.markBudgetRequestNotified(request.requestId);
      } catch (error) {
        this.log("error", "budget request notice failed; will retry", { requestId: request.requestId, error: errorText(error) });
      }
    }
  }

  /**
   * Every block raises once (rfcclub/anima#801): the owner is told, with the reason class and one proposed unblock
   * action. The notice is recorded, so the same reason on the same head is never raised again.
   */
  private async raiseBlocks(): Promise<void> {
    try {
      await raiseBlockedWorks({
        store: this.deps.store,
        ownerMeshId: this.deps.ownerMeshId,
        ...(this.deps.contact ? { contact: this.deps.contact } : {}),
        now: () => this.now(),
        retryBackoffMs: this.deps.config.retryBackoffMs,
        log: (level, message, fields) => this.log(level, message, fields),
      });
    } catch (error) {
      this.log("error", "block raise failed", { error: errorText(error) });
    }
    if (!this.deps.blockerDecision) return;
    try {
      await observeBlockerDecisions({
        ...this.deps.blockerDecision, store: this.deps.store, now: () => this.now(),
        log: (level, message, fields) => this.log(level, message, fields),
      });
    } catch (error) {
      this.log("error", "blocker decision failed", { error: errorText(error) });
    }
  }

  /**
   * Reads a recorded pull request number. A number GitHub answers 404 for is a final answer only when the repository
   * itself is still readable: the same 404 comes from a token that lost access to the repository, which must keep the
   * retry behaviour (rfcclub/anima#1261). Returns null when the number is recorded as not a pull request, so the
   * caller stops without asking again.
   */
  private async readPullRequest(workId: string, repo: string, number: number): Promise<PullRequestInfo | null> {
    const { store, github } = this.deps;
    if (store.missingPullRequestRecorded(workId, number)) return null;
    try {
      return await github.pullRequest(repo, number);
    } catch (error) {
      if (!isPullRequestNotFound(error) || !(await this.pullRequestGone(repo))) throw error;
      if (store.recordMissingPullRequest(workId, number)) {
        this.log("info", "recorded pull request as missing; no longer observed", { workId, number });
      }
      return null;
    }
  }

  /**
   * Whether a pull request number GitHub answered 404 for really does not exist: the repository itself must still be
   * readable, since the same 404 comes from a token that lost access to it (rfcclub/anima#1261). Fails closed: a port
   * that cannot make the check, or a repository that is not readable either, answers false so the caller keeps its
   * retry behaviour, and a check that fails throws so the caller retries instead of reading it as an answer.
   *
   * The check sits on the tick's hot path, so it is bounded and made once per repository per tick: a port that hangs
   * cannot stall the tick for every work of that repository, and a repository with many 404 numbers asks GitHub once
   * instead of once per work.
   */
  private async pullRequestGone(repo: string): Promise<boolean> {
    const { github } = this.deps;
    if (!github.repositoryReadable) return false;
    let check = this.repositoryChecks.get(repo);
    if (!check) {
      const timeoutMs = this.deps.repositoryCheckTimeoutMs ?? REPOSITORY_CHECK_TIMEOUT_MS;
      check = this.bounded(github.repositoryReadable(repo), timeoutMs, `repository readability check exceeded ${timeoutMs}ms`);
      // A check nobody awaits must not surface as an unhandled rejection: every caller of this tick awaits the same
      // promise, and the ones that never reach it get their answer from the next tick's own check.
      check.catch(() => {});
      this.repositoryChecks.set(repo, check);
    }
    return await check;
  }

  private async observe(work: WorkRecord): Promise<void> {
    const { store, github } = this.deps;
    const eventSeq = store.latestEventSequence(work.workId);
    const pr = await this.readPullRequest(work.workId, work.repo, work.prNumber!);
    if (!pr) return;
    if (pr.merged || pr.state !== "open") {
      await this.settle(work, pr, eventSeq);
      return;
    }
    // A moved head answers a no-progress or lane-limit block (rfcclub/anima#712): recording it resets the stalled
    // count and gives the head its own review. Other blocks, such as approval changes, retain their own path below.
    if (work.prHead && pr.headSha.toLowerCase() !== work.prHead.toLowerCase() && this.mayLift(work)) {
      const recorded = store.recordObservedHead({
        expected: work, eventSeq, pr: { number: pr.number, head: pr.headSha, url: pr.url },
        review: reviewOperation(work, pr.number, pr.headSha),
      });
      if (!recorded) return;
    }
    // The notice path and the review/merge path below both need this observation's review list, so it is read once
    // and shared. A failed read is not kept: the other path gets its own attempt instead of inheriting the error.
    let reviewRead: Promise<ReviewInfo[]> | null = null;
    const loadReviews = (): Promise<ReviewInfo[]> => {
      if (!reviewRead) {
        reviewRead = github.reviews(work.repo, work.prNumber!).catch((error) => {
          reviewRead = null;
          throw error;
        });
      }
      return reviewRead;
    };
    // Every open, unmerged, non-draft observation tells the reviewers who stand on an earlier head; the notice key
    // includes the head, so this is idempotent and a send that failed is retried on the next tick (rfcclub/anima#730).
    if (isNotifiablePullRequest(pr)) await this.notifyHeadChange(work, pr, loadReviews);
    if (work.prHead && pr.headSha.toLowerCase() !== work.prHead.toLowerCase()) return;
    if (work.state === "blocked") {
      if (work.blockedReason === REVISE_STALLED_REASON) await this.recordLateStalledReport(work);
      await this.rearmBlocked(work, pr);
      return;
    }
    // A work stays in `revising` while its author has not answered a live change request. An unanswered one that
    // stopped blocking (issue 731) still lets the merge gate below run on the head nobody touched.
    if (work.state !== "in-review" && work.state !== "revising") return;
    const authorActor = this.requireAuthorActor(work);
    const reviews = await loadReviews();
    const { reading, allStanding } = this.readHead(reviews, pr.headSha, authorActor);
    const before = this.waivable(work.workId, pr.headSha, allStanding);
    // A standing request from a configured reviewer is put to that reviewer directly, once per head, through the
    // durable outbox. Only a confirmed delivery starts the clock, so this is an ask, not yet evidence of a notice.
    // A request this pass already treats as unanswered was asked once: asking again on every tick is pure churn.
    const alreadyIgnored = new Set(before.ignored.map((review) => review.authorLogin.toLowerCase()));
    this.askReviewers(work, pr, allStanding.filter((review) => !alreadyIgnored.has(review.authorLogin.toLowerCase())));
    // The owner is told once per reviewer and head that the request is being treated as unanswered; the waiver waits
    // for that notice to be confirmed delivered, so a pull request never merges on a notice nobody received.
    if (before.due.length > 0) this.noticeOwner(work, pr, before.due);
    // Dispatch the notices now, before deciding: a send that returns is a confirmed delivery the waiver may use in
    // this same pass, while a failed one is left to retry and never counts (fail closed).
    await this.deliverNotices();
    const { ignored, live, due } = this.waivable(work.workId, pr.headSha, allStanding);
    if (live.length > 0) {
      // The request still blocks the merge; the order lane answers it. Nothing here may block the work over a round
      // this loop sent earlier.
      if (this.deps.orderLaneRevises || this.deps.orderHoldsPr?.(work.repo, pr.number)) return;
      const key = `revise:${work.workId}@${pr.headSha}`;
      const inserted = store.enqueueOutbox({
        key, workId: work.workId, purpose: "revise",
        payload: { repo: work.repo, number: pr.number, head: pr.headSha, reviews: live.map((r) => r.id) },
      });
      if (inserted) {
        store.setState(work.workId, "revising");
        store.appendEvent(work.workId, "changes-requested", { head: pr.headSha, reviews: live.map((r) => r.id) });
      } else if (work.state === "in-review") {
        // The revise row for this head already exists (an earlier round left it dispatched, or a lifted allowance
        // block came back watched). A revision is due, so the work must be reservable again: `in-review` alone is not
        // a state a session may be reserved in, and a job already queued for this head would wait for ever
        // (rfcclub/anima#776 review).
        store.setState(work.workId, "revising");
        store.appendEvent(work.workId, "changes-requested", {
          head: pr.headSha, reviews: live.map((r) => r.id), outboxKey: key,
        });
      } else if (work.state === "revising") {
        await this.settleUnrunnableRevision(work, pr, "blocked");
        const afterSettle = store.getWork(work.workId);
        if (afterSettle?.state === "revising") this.parkIfStalled(afterSettle, pr);
      }
      return;
    }
    if (ignored.length < due.length) {
      // A contact or owner notice for this head is still pending or failed: the request keeps blocking this tick, and
      // the outbox at the end of it is what lets a later tick decide. An absent sender never waives anything.
      this.log("info", "work merge waits for the unanswered change request to be noticed", {
        workId: work.workId, number: pr.number, head: pr.headSha,
      });
      return;
    }
    const ignoredLogins = ignored.map((review) => review.authorLogin);
    const externalChange = anyCurrentChangeRequest(reviews, { head: pr.headSha, authorActor, ignored: ignoredLogins });
    if (externalChange) {
      this.log("info", "work merge blocked by a standing change request", {
        workId: work.workId, number: pr.number, reviewer: externalChange.authorLogin,
      });
      return;
    }
    if (work.state === "revising" && allStanding.length === 0) {
      if (this.deps.orderLaneRevises) store.setState(work.workId, "in-review");
      else {
        await this.settleUnrunnableRevision(work, pr, "in-review");
        const afterSettle = store.getWork(work.workId);
        if (afterSettle?.state === "revising") this.parkIfStalled(afterSettle, pr);
      }
    }
    // Never merge while a revise job for this work is still waiting to be enqueued: the author may be about to work.
    // Only a revise for this very head counts: one left pending for an older head is history, and the change request
    // it answered may well have stopped blocking this head (issue 731).
    if (this.pendingRevise(work.workId, pr.headSha)) return;
    // A revise outbox row is completed as soon as its job is enqueued, not when the author is done. The job itself is
    // read: while it is still queued (unclaimed, or claimed and running), merging would race the author on the branch.
    // An unreadable job fails closed (rfcclub/anima#734 review).
    if (await this.liveRevise(work.workId, pr.headSha)) {
      this.log("info", "work merge waits for the outstanding revise job", { workId: work.workId, number: pr.number, head: pr.headSha });
      return;
    }
    await this.maybeMerge(work, pr, reading.approvals);
  }

  /**
   * A failed sole-author claim cannot be offered again by Mesh. Keep uncertain evidence waiting, but do not let
   * a proven dead revision hold every later issue for its author forever.
   */
  private async settleUnrunnableRevision(work: WorkRecord, pr: PullRequestInfo, next: "blocked" | "in-review"): Promise<void> {
    const { store, mesh, github } = this.deps;
    const author = this.pinnedAuthorMeshId(work);
    if (!author || !mesh.getJob) return;
    const outbox = store.listOutbox(work.workId);
    const rows = outbox.filter((entry) => entry.purpose === "revise");
    const events = store.listEvents(work.workId);
    const dispatched = events.filter((event) => event.kind === "revise-dispatched");
    // A retired operation is one the loop closed without sending, because the head it named moved on
    // (rfcclub/anima#646). It has no Mesh job to prove, and requiring one would keep the author's priority held for
    // ever; anything else that is not `done` may still be in flight, so its evidence is ambiguous and settles nothing.
    const retired = rows.filter((row) => row.status === "superseded");
    const sent = rows.filter((row) => row.status === "done");
    if (rows.length !== sent.length + retired.length) return;

    // Every durable send needs one recorded job for the same PR and head; ambiguous history is not a proof. Only sent
    // rows are matched, so a job whose row was retired after the enqueue crossed the boundary is still caught here: its
    // dispatched event would have no sent row of that head left to claim it.
    const counts = new Map<string, number>();
    for (const row of rows) {
      const payload = row.payload as { repo?: unknown; number?: unknown; head?: unknown } | null;
      if (typeof payload?.repo !== "string" || payload.repo.toLowerCase() !== work.repo.toLowerCase() ||
          payload.number !== pr.number || typeof payload.head !== "string" || !payload.head) return;
      if (row.status !== "done") continue;
      const head = payload.head.toLowerCase();
      counts.set(head, (counts.get(head) ?? 0) + 1);
    }
    const jobs: Array<{ id: string; head: string }> = [];
    for (const event of dispatched) {
      const detail = event.detail as { jobId?: unknown; number?: unknown; head?: unknown } | null;
      if (typeof detail?.jobId !== "string" || !detail.jobId || detail.number !== pr.number ||
          typeof detail.head !== "string" || !detail.head || jobs.some((job) => job.id === detail.jobId)) return;
      const head = detail.head.toLowerCase();
      const remaining = counts.get(head) ?? 0;
      if (remaining < 1) return;
      counts.set(head, remaining - 1);
      jobs.push({ id: detail.jobId, head });
    }
    if ([...counts.values()].some((remaining) => remaining !== 0)) return;

    for (const binding of jobs) {
      let job: MeshJobDetails;
      try {
        job = await mesh.getJob(binding.id);
      } catch (error) {
        this.log("error", "revision job unreadable; author priority retained", { workId: work.workId, jobId: binding.id, error: errorText(error) });
        return;
      }
      if (job.id !== binding.id || job.type !== "revise" || job.slots !== 1 ||
          job.target?.repo?.toLowerCase() !== work.repo.toLowerCase() || job.target.kind !== "pr" ||
          job.target.number !== pr.number || job.target.headSha?.toLowerCase() !== binding.head ||
          job.workRef !== `${work.workId}.${work.approvedDigest.slice(0, 12)}` ||
          !this.eligibleIncludesPinnedAuthor(job.eligible, author) ||
          !Array.isArray(job.claims)) return;
      const authorLower = author.toLowerCase();
      if (job.claims.some((claim) =>
        claim.jobId !== binding.id || typeof claim.worker !== "string" || !claim.worker ||
        !["failed", "reported", "lost", "released"].includes(claim.state) ||
        (claim.state === "reported" && claim.worker.toLowerCase() !== authorLower))) return;
      if (job.state === "queued" && (
        !job.claims.some((claim) => claim.worker.toLowerCase() === authorLower && claim.state === "failed") ||
        job.claims.some((claim) => claim.state === "reported"))) return;
      if (job.state === "expired" && job.claims.some((claim) => claim.state === "reported")) return;
      if ((job.state === "reported" || job.state === "completed") &&
          !job.claims.some((claim) => claim.worker.toLowerCase() === authorLower && claim.state === "reported")) return;
      if (!["queued", "expired", "reported", "completed"].includes(job.state)) return;
    }

    // Re-read remote evidence after Mesh; the local transaction below fences state changes during both reads.
    const latest = await github.pullRequest(work.repo, pr.number);
    if (latest.state !== "open" || latest.merged || latest.number !== pr.number ||
        latest.headSha.toLowerCase() !== pr.headSha.toLowerCase()) return;
    const reviews = await github.reviews(work.repo, pr.number);
    const actor = this.requireAuthorActor(work);
    const standing = this.readHead(reviews, pr.headSha, actor).allStanding;
    const currentChange = anyCurrentChangeRequest(reviews, { head: pr.headSha, authorActor: actor, ignored: [] });
    if (next === "in-review" ? Boolean(currentChange) : this.waivable(work.workId, pr.headSha, standing).live.length === 0) return;
    const changed = store.settleUnrunnableRevision({
      workId: work.workId, author: work.author, generation: work.generation, number: pr.number, head: pr.headSha,
      eventSeq: events.at(-1)?.seq ?? 0, outboxSnapshot: JSON.stringify(outbox), jobIds: jobs.map((job) => job.id), next,
    });
    if (changed) this.log("info", "unrunnable revision priority released", { workId: work.workId, number: pr.number, next });
  }

  /** Parks a revising work that has had no job progress event for at least reviseStallMs (rfcclub/anima#781). */
  private parkIfStalled(work: WorkRecord, pr: PullRequestInfo): void {
    const { store, config } = this.deps;
    const limitMs = config.reviseStallMs ?? DEFAULT_REVISE_STALL_MS;
    const events = store.listEvents(work.workId);
    const progress = latestReviseProgressMs(events, pr.headSha);
    const lastAt = progress ? progress.lastProgressAt : (Date.parse(work.updatedAt) || 0);
    const elapsedMs = this.now() - lastAt;
    if (!Number.isFinite(elapsedMs) || elapsedMs < limitMs) return;
    const parked = store.parkStalledRevision({
      workId: work.workId, author: work.author, generation: work.generation, head: pr.headSha,
      jobId: progress?.jobId ?? null, elapsedMs, eventSeq: events.at(-1)?.seq ?? 0,
    });
    if (parked) {
      this.log("info", "revise job stalled; work parked", {
        workId: work.workId, number: pr.number, head: pr.headSha, jobId: progress?.jobId ?? null, elapsedMs,
      });
    }
  }

  /**
   * Parks a running revision only after proving cessation (local work lock free) and Mesh lease loss past reviseStallMs.
   * Live or uncertain executions remain protected in running state (rfcclub/anima#781).
   */
  private async parkAbandonedRunningRevision(work: WorkRecord): Promise<void> {
    const { store, mesh, config } = this.deps;
    if (!mesh.getJob || !work.prHead) return;
    const open = store.listSessions(work.workId).filter((session) => session.endedAt === null);
    if (open.length !== 1) return;
    const session = open[0]!;
    const limitMs = config.reviseStallMs ?? DEFAULT_REVISE_STALL_MS;
    const events = store.listEvents(work.workId);
    const progress = latestReviseProgressMs(events, work.prHead);
    const lastAt = Math.max(Date.parse(session.startedAt) || 0, progress?.lastProgressAt ?? 0);
    const elapsedMs = this.now() - lastAt;
    if (!Number.isFinite(elapsedMs) || elapsedMs < limitMs) return;
    if (!existsSync(work.root)) return;
    const lock = acquireWorkLock(work.root);
    if (!lock) return;
    try {
      const eventSeq = events.at(-1)?.seq ?? 0;
      let job: MeshJobDetails;
      try {
        job = await mesh.getJob(session.jobId);
      } catch {
        return;
      }
      if (job.id !== session.jobId || job.type !== "revise" || !Array.isArray(job.claims) ||
          job.target?.kind !== "pr" || job.target.repo?.toLowerCase() !== work.repo.toLowerCase() ||
          job.target.number !== work.prNumber || job.target.headSha?.toLowerCase() !== work.prHead.toLowerCase()) return;
      if (job.claims.some((claim) => claim.state === "active")) return;
      const claimEnded = job.state === "expired" || job.state === "completed" || job.state === "reported" ||
        job.claims.some((claim) => claim.id === session.claimId && ["lost", "failed", "released", "reported"].includes(claim.state));
      if (!claimEnded) return;
      const parked = store.parkAbandonedRunningRevision({
        workId: work.workId, author: work.author, generation: work.generation, head: work.prHead,
        sessionId: session.sessionId, jobId: session.jobId, elapsedMs, eventSeq,
      });
      if (parked) {
        this.log("info", "abandoned running revision parked", {
          workId: work.workId, number: work.prNumber, head: work.prHead,
          sessionId: session.sessionId, jobId: session.jobId, elapsedMs,
        });
      }
    } finally {
      lock.release();
    }
  }

  /** Records a late Mesh report for a stalled-parked revise job without reviving the work (rfcclub/anima#781). */
  private async recordLateStalledReport(work: WorkRecord): Promise<void> {
    const { store, mesh } = this.deps;
    if (!mesh.getJob) return;
    const events = store.listEvents(work.workId);
    const stalled = events.filter((event) => event.kind === "revise-stalled").at(-1);
    const detail = stalled?.detail as { jobId?: unknown; head?: unknown } | undefined;
    const jobId = typeof detail?.jobId === "string" && detail.jobId ? detail.jobId : null;
    if (!stalled || !jobId) return;
    if (events.some((event) => {
      if (event.kind !== "revise-late-report" || event.seq <= stalled.seq) return false;
      const late = event.detail as { jobId?: unknown; jobState?: unknown } | null;
      return late?.jobId === jobId && late?.jobState !== "late-claim";
    })) return;
    let job: MeshJobDetails;
    try {
      job = await mesh.getJob(jobId);
    } catch {
      return;
    }
    if (job.id !== jobId || job.type !== "revise") return;
    const reported = job.state === "reported" || job.state === "completed" ||
      (Array.isArray(job.claims) && job.claims.some((claim) => claim.state === "reported"));
    if (!reported) return;
    const parkedHead = typeof detail?.head === "string" ? detail.head : "";
    if (!parkedHead) return;
    if (typeof job.target?.headSha === "string" && job.target.headSha.toLowerCase() !== parkedHead.toLowerCase()) return;
    store.recordLateReviseReport({ workId: work.workId, generation: work.generation, jobId, head: parkedHead, jobState: job.state });
  }

  /** Whether the revise job dispatched for this work and head is still live (queued, claimed or running). */
  private async liveRevise(workId: string, head: string): Promise<boolean> {
    const dispatched = this.deps.store.listEvents(workId)
      .filter((event) => event.kind === "revise-dispatched")
      .map((event) => event.detail as { jobId?: unknown; head?: unknown })
      .filter((detail) => typeof detail.jobId === "string" && typeof detail.head === "string" &&
        detail.head.toLowerCase() === head.toLowerCase())
      .at(-1);
    if (!dispatched) return false;
    if (!this.deps.mesh.getJob) return true;
    try {
      const job = await this.deps.mesh.getJob(dispatched.jobId as string);
      return job.state === "queued";
    } catch (error) {
      this.log("error", "revise job unreadable; the merge waits", { workId, jobId: dispatched.jobId, error: errorText(error) });
      return true;
    }
  }

  /** Whether a revise job for this work and head, other than `exceptKey`, is still waiting to be enqueued. */
  private pendingReviseExcept(workId: string, head: string, exceptKey: string): boolean {
    return this.deps.store.listOutbox(workId).some((entry) => {
      if (entry.key === exceptKey) return false;
      if (entry.purpose !== "revise" || entry.status !== "pending") return false;
      const payload = entry.payload as { head?: unknown };
      return typeof payload.head === "string" && payload.head.toLowerCase() === head.toLowerCase();
    });
  }

  /** Whether a revise job for this work and head is still waiting to be enqueued. */
  private pendingRevise(workId: string, head: string): boolean {
    return this.deps.store.listOutbox(workId).some((entry) => {
      if (entry.purpose !== "revise" || entry.status !== "pending") return false;
      const payload = entry.payload as { head?: unknown };
      return typeof payload.head === "string" && payload.head.toLowerCase() === head.toLowerCase();
    });
  }

  /**
   * The reviews of one head, read the way the merge gate reads them: the independent reading that decides approvals,
   * and the standing change requests including listed outside reviewers (which start a revise but never approve).
   */
  private readHead(reviews: ReviewInfo[], head: string, authorActor: string): { reading: ReviewReading; allStanding: ReviewInfo[] } {
    const { config } = this.deps;
    const reviewerLogins = config.reviewers.map((r) => r.login);
    const reading = readReviews(reviews, { head, authorActor, reviewerLogins });
    const allStanding = (config.externalReviewers?.length ?? 0) > 0
      ? readReviews(reviews, { head, authorActor, reviewerLogins: [...reviewerLogins, ...config.externalReviewers!] }).standingChanges
      : reading.standingChanges;
    return { reading, allStanding };
  }

  /**
   * The time a contact about this head was confirmed delivered to each reviewer (issue 731), lower-cased login to ms,
   * from the durable `contact-delivered` receipt. Written only after the mesh send returned, so an enqueued job, an
   * attempted send or a dedupe reservation never starts the clock. A reviewer with no receipt keeps its request live.
   */
  private contactedAt(workId: string, head: string): Map<string, number> {
    return this.receipts(workId, "contact-delivered", head);
  }

  /** Lower-cased logins the owner was told about this head, from a confirmed `owner-notified` receipt (issue 731). */
  private ownerNotified(workId: string, head: string): Set<string> {
    return new Set(this.receipts(workId, "owner-notified", head).keys());
  }

  private receipts(workId: string, kind: "contact-delivered" | "owner-notified", head: string): Map<string, number> {
    const out = new Map<string, number>();
    for (const event of this.deps.store.listEvents(workId)) {
      if (event.kind !== kind) continue;
      const detail = event.detail as { head?: unknown; login?: unknown; at?: unknown };
      if (typeof detail.head !== "string" || detail.head.toLowerCase() !== head.toLowerCase()) continue;
      if (typeof detail.login !== "string" || typeof detail.at !== "number" || !Number.isInteger(detail.at)) continue;
      out.set(detail.login.toLowerCase(), detail.at);
    }
    return out;
  }

  /** The configured reviewer behind a review, or undefined for a login outside the pool (never contacted or ignored). */
  private reviewerFor(review: ReviewInfo): { agent: string; meshId: string; login: string } | undefined {
    const login = review.authorLogin.toLowerCase();
    return this.deps.config.reviewers.find((reviewer) => reviewer.login.toLowerCase() === login);
  }

  /**
   * The standing change requests of this head that stopped blocking (issue 731), and the ones that still do. A request
   * is waived only when the reviewer is in the configured pool, a contact about the head was confirmed delivered, the
   * deadline since that delivery passed with no newer review by the reviewer, and the owner was actually told. Only
   * `live` starts a revise; `due` are past the deadline but still missing a confirmed notice.
   */
  private waivable(workId: string, head: string, standing: ReviewInfo[]): { ignored: ReviewInfo[]; live: ReviewInfo[]; due: ReviewInfo[] } {
    const { ignored: due, live } = staleChangeRequests({
      standingChanges: standing,
      contactedAt: this.contactedAt(workId, head),
      now: this.now(),
      deadlineMs: this.deps.config.staleChangeRequestMs ?? DEFAULT_STALE_CHANGE_REQUEST_MS,
    });
    const notified = this.ownerNotified(workId, head);
    const ignored = due.filter((review) => this.reviewerFor(review) !== undefined && notified.has(review.authorLogin.toLowerCase()));
    return { ignored, live, due };
  }

  /**
   * Put each standing change request to its reviewer directly, once per reviewer and head, through the durable outbox
   * (issue 731). The ask is queued whatever the deadline is: the clock starts when a send is confirmed delivered, so
   * until then nothing is waived. Nothing on GitHub is edited or dismissed.
   */
  private askReviewers(work: WorkRecord, pr: PullRequestInfo, standing: ReviewInfo[]): void {
    const { store } = this.deps;
    for (const review of standing) {
      const reviewer = this.reviewerFor(review);
      if (!reviewer) continue; // never contact a login outside the configured pool
      store.enqueueOutbox({
        key: `contact:${work.workId}:${pr.number}@${pr.headSha}:${reviewer.meshId}`,
        workId: work.workId, purpose: "contact",
        payload: { repo: work.repo, number: pr.number, head: pr.headSha, meshId: reviewer.meshId, login: review.authorLogin },
      });
    }
  }

  /** Tell the owner once per reviewer and head that a request is being treated as unanswered (issue 731). */
  private noticeOwner(work: WorkRecord, pr: PullRequestInfo, due: ReviewInfo[]): void {
    const { store, config } = this.deps;
    const deadlineMs = config.staleChangeRequestMs ?? DEFAULT_STALE_CHANGE_REQUEST_MS;
    for (const review of due) {
      const reviewer = this.reviewerFor(review);
      if (!reviewer) continue; // a login outside the configured pool is never ignored, so it is never reported either
      store.enqueueOutbox({
        key: `owner-notice:${work.workId}:${pr.number}@${pr.headSha}:${reviewer.login.toLowerCase()}`,
        workId: work.workId, purpose: "owner-notice",
        payload: {
          repo: work.repo, number: pr.number, head: pr.headSha, login: review.authorLogin,
          reviewId: review.id, deadlineMs,
        },
      });
    }
  }

  /**
   * One mesh message asking a silent reviewer to look again on a head; no secrets and no deployment details. A missing
   * sender is a refusal, not a silent success: nothing is ever recorded as delivered without a send that returned.
   */
  private async executeContact(entry: OutboxEntry): Promise<void> {
    const payload = entry.payload as { repo: string; number: number; head: string; meshId: string; login: string };
    const contact = this.deps.contact;
    // The receipt is written right after the send returns; a crash before the entry is completed leaves it pending with
    // the receipt in place. Executing it again must finish it, not send a second message and write a second receipt.
    if (this.contactedAt(entry.workId, payload.head).has(payload.login.toLowerCase())) return;
    if (!contact) throw new Error("no mesh contact sender is configured: the reviewer cannot be asked again");
    await contact({
      meshId: payload.meshId,
      content: [
        `Your change request on ${payload.repo} pull request #${payload.number} is still open on head ${payload.head}.`,
        `Please review that head again: reply with a review if you still ask for changes, or approve it.`,
        `Without a newer review within the deadline, the standing change request is treated as unanswered and no longer blocks the merge.`,
      ].join(" "),
      messageId: entry.key,
    });
    this.deps.store.appendEvent(entry.workId, "contact-delivered", {
      repo: payload.repo, number: payload.number, head: payload.head, login: payload.login, at: this.now(),
    });
  }

  /** Tell the owner over the mesh that a change request is being treated as unanswered, once per reviewer and head. */
  private async executeOwnerNotice(entry: OutboxEntry): Promise<void> {
    const payload = entry.payload as {
      repo: string; number: number; head: string; login: string; reviewId: number; deadlineMs: number;
    };
    const contact = this.deps.contact;
    const owner = this.deps.ownerMeshId;
    const ownerMeshId = typeof owner === "function" ? owner() : owner;
    // Same as the reviewer contact: a receipt left behind by a crash before completion finishes the entry instead of
    // telling the owner a second time.
    if (this.ownerNotified(entry.workId, payload.head).has(payload.login.toLowerCase())) return;
    if (!contact || !ownerMeshId) throw new Error("no owner inbox is configured: the owner cannot be told");
    await contact({
      meshId: ownerMeshId,
      content: [
        `The change request by ${payload.login} on ${payload.repo} pull request #${payload.number} head ${payload.head}`,
        `has had no newer review ${Math.round(payload.deadlineMs / 60_000)} minutes after the reviewer was asked to look again,`,
        `so it no longer blocks the merge. The merge still needs an independent approval, green checks, no open thread`,
        `and a mergeable, non-draft pull request; nothing on GitHub was edited or dismissed.`,
      ].join(" "),
      messageId: entry.key,
    });
    this.deps.store.appendEvent(entry.workId, "owner-notified", {
      repo: payload.repo, number: payload.number, head: payload.head, login: payload.login, at: this.now(),
    });
  }

  /**
   * Merges a work pull request once an independent approval is on the current head, every check is green, there
   * are no unresolved review threads and the pull request is not a draft. The merge itself is the gate: it is
   * attempted once per head per backoff window and always pinned with `--match-head-commit`. A merged pull
   * request is accepted by `settle` on the next tick.
   */
  private async maybeMerge(work: WorkRecord, pr: PullRequestInfo, approvals: ReviewInfo[]): Promise<void> {
    const { store, github } = this.deps;
    if (approvals.length === 0) return;
    if (pr.draft === true) return;
    if (pr.mergeable !== true) return; // false blocks; null/undefined means GitHub has not computed it yet
    if (!github.checks || !github.unresolvedThreads || !github.merge) return;
    const key = `${work.workId}@${pr.headSha}`;
    const retryAt = this.mergeRetry.get(key) ?? 0;
    if (this.now() < retryAt) return;
    const checks = await github.checks(work.repo, pr.number);
    if (!checksGreen(checks)) return;
    const threads = await github.unresolvedThreads(work.repo, pr.number);
    if (threads > 0) return;
    // GitHub answered asynchronously: a reviewer may have posted a review on this same head meanwhile, which the head
    // pin cannot detect. Re-read every decision here, and let the server-side ruleset own anything that happens after
    // this read. The waiver is recomputed from the durable receipts and the fresh standing requests, so a reviewer who
    // replaced the change request with a newer review decides by that review.
    const authorActor = this.requireAuthorActor(work);
    const current = await github.reviews(work.repo, pr.number);
    const { reading, allStanding } = this.readHead(current, pr.headSha, authorActor);
    const { ignored: waivedNow, live } = this.waivable(work.workId, pr.headSha, allStanding);
    // Any live change request, any withdrawn approval, or any other independent change request stops the merge here.
    if (live.length > 0 || reading.approvals.length === 0) return;
    if (anyCurrentChangeRequest(current, {
      head: pr.headSha, authorActor, ignored: waivedNow.map((review) => review.authorLogin),
    })) return;
    this.mergeRetry.set(key, this.now() + 5 * 60_000);
    try {
      await github.merge(work.repo, pr.number, pr.headSha);
      store.appendEvent(work.workId, "merge-requested", {
        number: pr.number, head: pr.headSha, approvals: reading.approvals.map((r) => r.id),
        ...(waivedNow.length > 0 ? { ignoredChangeRequests: waivedNow.map((review) => review.authorLogin) } : {}),
      });
      this.log("info", "work pull request merge requested", { workId: work.workId, number: pr.number, head: pr.headSha });
    } catch (error) {
      this.log("error", "work pull request merge failed", { workId: work.workId, number: pr.number, error: errorText(error) });
    }
  }

  /**
   * A merged or closed pull request: accept, flag for reconciliation, or block. Only GitHub's state counts.
   *
   * A work that was blocked for a session or time limit is accepted as soon as its pull request is merged
   * (rfcclub/anima#712): the owner merged it, so the limit that ended the lane is no longer what decides it. A work
   * whose block *is* an acceptance finding (`… needs reconciliation`) keeps it: that finding is what the reconciler
   * wrote itself, so reading it back as owner intent would accept a merge nobody approved on the next poll. A closed
   * pull request leaves the work blocked; the same block is written once, not on every tick.
   */
  private async settle(work: WorkRecord, pr: PullRequestInfo, eventSeq: number): Promise<void> {
    const { store, github, config, issueClaims } = this.deps;
    // A closed or merged pull request frees every review slot its reviewers held (rfcclub/anima#823): the load
    // counted by the claim path drops at once, so a reviewer at the cap is eligible again on the next poll.
    store.finishReviewClaims({ repo: work.repo, number: pr.number });
    const reviews = pr.merged ? await github.reviews(work.repo, work.prNumber!) : [];
    const authorActor = this.requireAuthorActor(work);
    const reviewerLogins = config.reviewers.map((r) => r.login);
    // Only a reviewer that was contacted about this head, with that contact confirmed delivered, and stayed silent
    // past the deadline is ignored; one that renewed its change request still stands (issue 731).
    const standing = pr.merged ? readReviews(reviews, { head: pr.headSha, authorActor, reviewerLogins }).standingChanges : [];
    const { ignored } = this.waivable(work.workId, pr.headSha, standing);
    const decided = decideAcceptance(pr, reviews, {
      head: pr.headSha, authorActor, reviewerLogins,
      // A merge that relied on an unanswered change request is accepted, not flagged for reconciliation (#731).
      ignored: ignored.map((review) => review.authorLogin),
    });
    // Only the session or time limit this issue is about is replaced by the owner's merge. Any other block — an
    // approval change, a reconciliation finding (settle writes those itself) — keeps the acceptance rules: merge
    // stays with the owner and the approval, and a merge without approval is flagged, never accepted.
    const laneBlocked = work.state === "blocked" && LIMIT_BLOCK_REASON.test(work.blockedReason ?? "");
    const decision = pr.merged && laneBlocked && decided.kind === "blocked"
      ? { kind: "accepted" as const, approvals: [] }
      : decided;
    const alreadySameBlock = decision.kind === "blocked" && work.state === "blocked" && work.blockedReason === decision.reason;
    let settled = false;
    const observed = { number: pr.number, head: pr.headSha, state: pr.state, merged: pr.merged };
    if (decision.kind === "blocked") {
      settled = store.settleObservedWork({ expected: work, eventSeq, pr: observed, decision });
    } else if (decision.kind === "accepted") {
      settled = store.settleObservedWork({ expected: work, eventSeq, pr: observed,
        decision: { kind: "accepted", approvals: decision.approvals.map((r) => r.id) } });
    }
    if (settled && !alreadySameBlock && issueClaims) {
      try {
        await issueClaims.releaseIssueClaim({ repo: work.repo, issue: work.issue, author: work.author });
      } catch (error) {
        this.log("error", "could not release issue claim after settling pull request", {
          workId: work.workId, repo: work.repo, issue: work.issue, author: work.author, error: errorText(error),
        });
      }
    }
  }

  /**
   * Whether a moved pull request head may lift this work's block. A no-progress block is exactly what the new head
   * answers, a lane limit (sessions or time) ended a round whose work is now on GitHub, and a revision the reconciler
   * could not run named a head nobody has any more, so all three defer to the new head (rfcclub/anima#646). Any other
   * block — an approval change, a finding a commit cannot answer — keeps it.
   */
  private mayLift(work: WorkRecord): boolean {
    if (work.state !== "blocked") return true;
    const reason = work.blockedReason ?? "";
    return NO_PROGRESS_BLOCK_REASON.test(reason) || LIMIT_BLOCK_REASON.test(reason) ||
      reason === REVISION_UNRUNNABLE_BLOCK_REASON;
  }

  /**
   * A work blocked for a session or time limit whose pull request is still open, with a change request standing on
   * its current head, is eligible again (rfcclub/anima#712): it gets the same one revise round per head an in-review
   * work gets, so the review is answered instead of new work starting.
   *
   * The gates an operator recovery passes hold here unchanged: only a proven, trusted, uninterrupted stop with a
   * clean tree record re-arms, and the tree must still equal that checkpoint under the work lock. A stop nobody
   * proved, or a tree that moved since, leaves the work blocked for a person to look at. A block only an older
   * deployment's per-work allowance wrote accepts a normal `done` stop too: that allowance was charged when a session
   * was *reserved*, so the session it ended had already pushed its pull request.
   */
  private async rearmBlocked(work: WorkRecord, pr: PullRequestInfo): Promise<void> {
    const { store, github, config, read } = this.deps;
    if (!LIMIT_BLOCK_REASON.test(work.blockedReason ?? "")) return;
    if (!work.prHead || work.prHead.toLowerCase() !== pr.headSha.toLowerCase()) return;
    const authorActor = this.authorActorFor(work);
    if (!authorActor) return;
    const reviews = await github.reviews(work.repo, pr.number);
    const reviewerLogins = [...config.reviewers.map((r) => r.login), ...(config.externalReviewers ?? [])];
    const standing = readReviews(reviews, { head: pr.headSha, authorActor, reviewerLogins }).standingChanges;
    if (!read || !this.recoverableCheckpoint(work)) return;
    // An allowance block on a work whose pull request is still open is not final, with or without a change request
    // (rfcclub/anima#776): once its tree passes the recovery checks it is watched again, so the merge or a later
    // review can finish it. Nothing is dispatched here, and a tree that fails the checks stays blocked and listed.
    if (standing.length === 0) {
      await this.liftLimitBlock(work, pr);
      return;
    }
    if (this.deps.orderLaneRevises || (work.prNumber != null && this.deps.orderHoldsPr?.(work.repo, work.prNumber))) return;
    // The tree check reads Git; the lock keeps a supervisor from starting on the same work meanwhile. Absent lock or
    // read: nothing is proven, so nothing is re-armed.
    let lock: ReturnType<typeof acquireWorkLock>;
    try {
      lock = acquireWorkLock(work.root);
    } catch (error) {
      this.log("error", "blocked work re-arm could not take the work lock", { workId: work.workId, error: errorText(error) });
      return;
    }
    if (!lock) return;
    try {
      // The remote calls above may have taken a while: decide on the work as it is now.
      const current = store.getWork(work.workId);
      if (!current || current.state !== "blocked" || current.generation !== work.generation ||
          current.prHead?.toLowerCase() !== pr.headSha.toLowerCase()) return;
      const checkpoint = checkRecoveryCheckpoint({ store, read }, current, null);
      if (!checkpoint.ok) {
        this.recordRearmRefusal(work.workId, pr.headSha, checkpoint.reason,
          "blocked work not re-armed: its tree fails the recovery checks");
        return;
      }
      const eventSeq = store.listEvents(work.workId).at(-1)?.seq ?? 0;
      const outboxSnapshot = JSON.stringify(store.listOutbox(work.workId));
      const session = this.pinnedRearmSession();
      const previous = this.priorRearmJobs(current, pr.headSha);
      const states = await Promise.all(previous.map((jobId) => this.rearmJobState(session, current, pr.headSha, jobId)));
      const runnable = states.filter((state) => state === "runnable").length;
      if (runnable > 1) throw new Error("multiple prior revisions remain runnable");

      // Remote checks can take time: re-read GitHub and the local checkpoint before recording any operation.
      const latestPr = await github.pullRequest(current.repo, pr.number);
      const verified = verifyPullRequest(current, latestPr, { base: baseForRepo(config.repoBases, config.base, current.repo), authorActor });
      if (!verified.ok || latestPr.state !== "open" || latestPr.merged || latestPr.headSha.toLowerCase() !== pr.headSha.toLowerCase()) {
        throw new Error("pull request or head changed during re-arm");
      }
      const latestReviews = await github.reviews(current.repo, pr.number);
      const latestStanding = readReviews(latestReviews, { head: pr.headSha, authorActor, reviewerLogins }).standingChanges;
      if (latestStanding.length === 0 || !this.recoverableCheckpoint(current) || !checkRecoveryCheckpoint({ store, read }, current, null).ok) {
        throw new Error("review or checkpoint changed during re-arm");
      }
      const reviewsNow = latestStanding.map((review) => review.id);
      let operation: { key: string; payload: unknown } | undefined;
      if (runnable === 0) {
        const oldJobId = previous.at(-1);
        const key = oldJobId ? `revise-rearm:${current.workId}@${pr.headSha}:${oldJobId}` : `revise:${current.workId}@${pr.headSha}`;
        const meshKey = oldJobId ? key : `revise:work:${current.workId}@${pr.headSha}`;
        if (meshKey.length > 200) throw new Error("retry key exceeds the Mesh limit");
        const rearm: RearmBinding = { version: 1, producer: session.enqueuer!, priorJobIds: previous, meshKey, generation: current.generation };
        operation = { key, payload: { repo: current.repo, number: pr.number, head: pr.headSha, reviews: reviewsNow, rearm } };
      }
      store.rearmRevision({ workId: current.workId, generation: current.generation, number: pr.number, head: pr.headSha,
        blockedReason: current.blockedReason, eventSeq, outboxSnapshot, reviews: reviewsNow, operation });
    } catch (error) {
      this.log("error", "blocked work re-arm deferred", { workId: work.workId, error: errorText(error) });
    } finally {
      lock.release();
    }
  }

  /**
   * Lifts a block that only a spent per-work allowance wrote (rfcclub/anima#776), for a work whose pull request is
   * still open and that no standing change request asks anything of. The same tree check an operator recovery and a
   * re-arm use must pass; a tree that moved since the checkpoint leaves the work blocked with the reason recorded.
   */
  private async liftLimitBlock(work: WorkRecord, pr: PullRequestInfo): Promise<void> {
    const { store, read } = this.deps;
    if (!read) return;
    let lock: ReturnType<typeof acquireWorkLock>;
    try {
      lock = acquireWorkLock(work.root);
    } catch (error) {
      this.log("error", "limit block lift could not take the work lock", { workId: work.workId, error: errorText(error) });
      return;
    }
    if (!lock) return;
    try {
      const current = store.getWork(work.workId);
      if (!current || current.state !== "blocked" || current.generation !== work.generation ||
          current.blockedReason !== work.blockedReason || current.prHead?.toLowerCase() !== pr.headSha.toLowerCase()) return;
      const checkpoint = checkRecoveryCheckpoint({ store, read }, current, null);
      if (!checkpoint.ok) {
        this.recordRearmRefusal(work.workId, pr.headSha, checkpoint.reason,
          "limit block not lifted: its tree fails the recovery checks");
        return;
      }
      const eventSeq = store.listEvents(work.workId).at(-1)?.seq ?? 0;
      store.rearmOpenPullRequest({ workId: current.workId, generation: current.generation,
        blockedReason: current.blockedReason, eventSeq });
    } catch (error) {
      this.log("error", "limit block lift deferred", { workId: work.workId, error: errorText(error) });
    } finally {
      lock.release();
    }
  }

  /**
   * Records that a re-arm or a limit-block lift was refused by the recovery checks, once per head and reason
   * (rfcclub/anima#800). A refusal is final until someone cleans the tree or the pull request head moves, so the
   * same triple carries no new information: appending it every poll grows the database without bound and hides real
   * events in `work_events`. A new head or a new reason is new information and is recorded, with its log line.
   */
  private recordRearmRefusal(workId: string, head: string, reason: string, message: string): void {
    const { store } = this.deps;
    const lastRefusal = store.latestEventOfKind(workId, "re-arm-refused")?.detail as
      { head?: unknown, reason?: unknown } | undefined;
    if (lastRefusal?.head === head && lastRefusal?.reason === reason) return;
    this.log("info", message, { workId, reason });
    store.appendEvent(workId, "re-arm-refused", { head, reason });
  }

  private pinnedRearmSession(): PinnedMesh {
    const session = this.deps.mesh.retrySession?.();
    if (!session || typeof session.enqueuer !== "string" || !session.enqueuer || session.enqueuer.trim() !== session.enqueuer) {
      throw new Error("re-arm producer cannot be pinned");
    }
    return session;
  }

  /** Legacy sends without a durable job ID cannot be guessed across producer identities. */
  private priorRearmJobs(work: WorkRecord, head: string): string[] {
    const events = this.deps.store.listEvents(work.workId).filter((event) => event.kind === "revise-dispatched");
    const ids: string[] = [];
    const knownJobs = new Set<string>();
    for (const event of events) {
      const detail = event.detail as { head?: unknown; jobId?: unknown };
      if (typeof detail.head !== "string") throw new Error("prior revision has no head binding");
      if (typeof detail.jobId === "string" && detail.jobId) knownJobs.add(detail.jobId);
      if (detail.head.toLowerCase() !== head.toLowerCase()) continue;
      if (typeof detail.jobId !== "string" || !detail.jobId) throw new Error("prior revision has no job ID");
      if (!ids.includes(detail.jobId)) ids.push(detail.jobId);
    }
    for (const session of this.deps.store.listSessions(work.workId)) {
      if (!session.jobId || (session.jobId !== work.startJobId && !knownJobs.has(session.jobId))) {
        throw new Error(`session ${session.sessionId} has no job type and head binding`);
      }
    }
    const normalKey = `revise:${work.workId}@${head}`;
    const revisions = this.deps.store.listOutbox(work.workId).filter((entry) => entry.purpose === "revise");
    for (const entry of revisions) {
      const payload = entry.payload as { head?: unknown } | null;
      if (typeof payload?.head !== "string" || !payload.head) throw new Error("a previous revision has no outbox head binding");
    }
    // A retired row is an operation the loop closed without sending because the head it named moved on
    // (rfcclub/anima#646): it has no Mesh job to bind, so it neither proves nor blocks this re-arm. Anything else that
    // is not `done` may have been sent, so its binding is ambiguous and the re-arm is refused.
    const rows = revisions.filter((entry) => {
      const payload = entry.payload as { head: string };
      if (entry.status === "superseded") return false;
      return entry.key === normalKey || payload.head.toLowerCase() === head.toLowerCase();
    });
    if (rows.some((entry) => entry.status !== "done") || rows.length > ids.length ||
        (ids.length > 0 && !rows.some((entry) => entry.key === normalKey && entry.status === "done"))) {
      throw new Error("a previous revision send has no complete job binding");
    }
    return ids;
  }

  private async rearmJobState(session: PinnedMesh, work: WorkRecord, head: string, jobId: string): Promise<"runnable" | "terminal"> {
    const job = await session.getJob(jobId);
    const author = this.pinnedAuthorMeshId(work);
    if (!author ||
        job.id !== jobId || job.enqueuer !== session.enqueuer || job.type !== "revise" || job.slots !== 1 ||
        job.target?.repo?.toLowerCase() !== work.repo.toLowerCase() || job.target.kind !== "pr" ||
        job.target.number !== work.prNumber || job.target.headSha?.toLowerCase() !== head.toLowerCase() ||
        job.workRef !== `${work.workId}.${work.approvedDigest.slice(0, 12)}` ||
        !this.eligibleIncludesPinnedAuthor(job.eligible, author) ||
        !Array.isArray(job.excluded) || job.excluded.some((id) => id.toLowerCase() === author.toLowerCase()) ||
        !Array.isArray(job.claims)) throw new Error(`prior job ${jobId} does not match this revision`);
    for (const claim of job.claims) {
      if (claim.state === "active" || claim.state === "reported") {
        throw new Error(`prior job ${jobId} has ${claim.state} claim from ${claim.worker}`);
      }
      if (!["failed", "lost", "released"].includes(claim.state) || typeof claim.worker !== "string" ||
          !claim.worker || claim.jobId !== jobId) {
        throw new Error(`prior job ${jobId} has an unknown claim`);
      }
    }
    if (job.state === "expired" || job.state === "completed") return "terminal";
    if (job.state !== "queued" || !Number.isFinite(job.expiresAt)) throw new Error(`prior job ${jobId} has an uncertain state`);
    if (job.claims.some((claim) => claim.state === "failed" && claim.worker.toLowerCase() === author.toLowerCase())) return "terminal";
    if (job.expiresAt <= this.now()) throw new Error(`prior job ${jobId} may have expired; wait for Mesh state`);
    return "runnable";
  }

  /** Whether the work's latest session ended in a stop that proves where its tree stands (AC-8, AC-10). */
  private limitCheckpoint(work: WorkRecord): boolean {
    const { store } = this.deps;
    const session = store.latestEndedSession(work.workId);
    const stop = session && store.getStop(session.sessionId);
    return Boolean(session && stop && this.provenStop(session, stop) &&
      (session.stopCause === "deadline" || session.stopCause === "max_reached"));
  }

  /**
   * The same proof without the limit-stop part. A work blocked by the per-work allowance an older deployment carried
   * reached that block when a session was *reserved*, so its last session may have ended normally (`done`) with its
   * pull request already pushed (rfcclub/anima#776). Only a trusted, proven, uninterrupted stop with an empty status
   * still qualifies: an unproven or untrusted session stop never re-arms a work.
   */
  private provenCheckpoint(work: WorkRecord): boolean {
    const { store } = this.deps;
    const session = store.latestEndedSession(work.workId);
    const stop = session && store.getStop(session.sessionId);
    return Boolean(session && stop && this.provenStop(session, stop));
  }

  /** What both checkpoint proofs share: a stop that is trusted, proven, uninterrupted and says the tree is clean. */
  private provenStop(session: SessionRecord, stop: StopRecord): boolean {
    return stop.trusted && stop.cessation === "proven" && !stop.interrupted &&
      stop.status.trim() === "" && stop.stopCause === session.stopCause;
  }

  /**
   * Whether this work's block may be recovered behind the tree checks at all. A lane limit needs the limit stop it
   * was written for; a block only an older per-work allowance wrote accepts any proven stop, because it ended a work
   * whose last session had already finished what it was doing. Every other block is not recoverable here.
   */
  private recoverableCheckpoint(work: WorkRecord): boolean {
    if (this.limitCheckpoint(work)) return true;
    return LEGACY_ALLOWANCE_BLOCK_REASON.test(work.blockedReason ?? "") && this.provenCheckpoint(work);
  }

  private queueReview(work: WorkRecord, number: number, head: string): void {
    this.deps.store.enqueueOutbox({ ...reviewOperation(work, number, head), workId: work.workId, purpose: "review" });
  }

  /**
   * Deliver the pending reviewer contacts and owner notices for this pass, so a receipt lands before the merge gate
   * reads it. A failed send is retried like any other outbox operation and never writes a receipt.
   */
  private async deliverNotices(): Promise<void> {
    const { store } = this.deps;
    for (const entry of store.dueOutbox(this.now())) {
      if (entry.purpose !== "contact" && entry.purpose !== "owner-notice") continue;
      try {
        await this.execute(entry);
        store.completeOutbox(entry.key);
      } catch (error) {
        store.retryOutbox(entry.key, this.now() + this.deps.config.retryBackoffMs, errorText(error));
        this.log("error", "notice delivery failed; will retry", { key: entry.key, error: errorText(error) });
      }
    }
  }

  private async runOutbox(): Promise<void> {
    const { store } = this.deps;
    for (const entry of store.dueOutbox(this.now())) {
      if (entry.purpose === "review" || entry.purpose === "revise") {
        const state = this.terminalWorkState(entry.workId);
        if (state) {
          // The work has ended: retire whatever review or revise operation is still pending instead of retrying it.
          const retired = store.supersedeTerminalOutbox(entry.workId);
          if (retired.length > 0) store.appendEvent(entry.workId, "terminal-jobs-retired", { state, keys: retired });
          continue;
        }
      }
      try {
        await this.execute(entry);
        store.completeOutbox(entry.key);
      } catch (error) {
        store.retryOutbox(entry.key, this.now() + this.deps.config.retryBackoffMs, errorText(error));
        this.log("error", "outbox operation failed; will retry", { key: entry.key, error: errorText(error) });
      }
    }
  }

  /**
   * How a work has ended, or null while it still has a pull request to watch: `accepted`, or `closed` for a pull
   * request closed without merge. Only a terminal work's pending review and revise rows are retired by the outbox.
   */
  private terminalWorkState(workId: string): "accepted" | "closed" | null {
    const { store } = this.deps;
    const work = store.getWork(workId);
    if (!work) return null;
    if (work.state === "accepted") return "accepted";
    if (store.getOutcomeTelemetry(workId)?.state === "closed") return "closed";
    return null;
  }

  private async execute(entry: OutboxEntry): Promise<void> {
    const { mesh, config, store } = this.deps;
    const work = store.getWork(entry.workId);
    if (!work) return;
    if (entry.purpose === "confirm") {
      const leftToEnqueuer: string[] = [];
      for (const jobId of (entry.payload as { jobIds: string[] }).jobIds) {
        try {
          await mesh.confirm(jobId);
        } catch (error) {
          const text = errorText(error);
          // already confirmed (or never reported): nothing left to do for this job
          if (/is not reported/.test(text)) continue;
          // only the enqueuer confirms a job: one enqueued by someone else (the `mesh work` caller) is theirs to confirm
          if (/authorization failed/.test(text)) { leftToEnqueuer.push(jobId); continue; }
          throw error;
        }
      }
      if (leftToEnqueuer.length > 0) store.appendEvent(work.workId, "confirm-left-to-enqueuer", { jobIds: leftToEnqueuer });
      return;
    }
    if (entry.purpose === "contact") {
      await this.executeContact(entry);
      return;
    }
    if (entry.purpose === "owner-notice") {
      await this.executeOwnerNotice(entry);
      return;
    }
    const payload = entry.payload as {
      repo: string; number: number; head: string; failedJobId?: string; recoverySeq?: number; reviewers?: string[]; rearm?: RearmBinding;
      assignment?: ReviewerAssignment[]; skipped?: ReviewerAssignment[];
      /** A replacement job (an earlier eligible reviewer's claim died): who to leave out, and why. */
      exclude?: string[]; excludeReasons?: Record<string, string>;
      /** Bound when the operation was queued; absent means the plain review key derived from work, number and head. */
      idempotencyKey?: string;
      /** How many reviewers this operation needs; absent means the two of a first review job. */
      slots?: number;
    };
    const target = { repo: payload.repo, kind: "pr", number: payload.number, headSha: payload.head };
    const expiresAt = this.now() + DAY_MS;
    if (entry.purpose === "review") {
      // The reviewers to ask are chosen by readiness, not left to a claim race over every configured reviewer
      // (rfcclub/anima#736). Nobody free means no job: the pending entry is retried on the next slide.
      const slots = payload.slots ?? Math.min(2, config.reviewers.length);
      // The choice is bound to this operation before Mesh is asked: the idempotency key is the same on every
      // attempt, so a retry must send the list the first attempt may already have delivered, never a fresh one.
      const persisted = payload.assignment ?? [];
      const choice: ReviewerChoice = persisted.length > 0
        ? { chosen: persisted, skipped: payload.skipped ?? [] }
        : await this.chooseReviewers(work, payload, payload.exclude ?? [], payload.excludeReasons ?? {});
      // One line per reviewer a load cap refused, naming the limit that applied (#823): the job stays pending and
      // is retried on the next slide, so a refusal is never silent and never drops the review.
      for (const refused of choice.skipped.filter((entry) => entry.reason.startsWith("limit:"))) {
        this.log("info", "review claim refused by a load limit", {
          workId: work.workId, number: payload.number, head: payload.head, reviewer: refused.meshId, limit: refused.reason,
        });
      }
      const chosen = choice.chosen.map((assignment) => assignment.meshId);
      if (chosen.length === 0) throw new Error("no reviewer is free to review this head yet");
      if (persisted.length === 0) {
        store.setOutboxPayload(entry.key, { ...payload, assignment: choice.chosen, skipped: choice.skipped });
      }
      const high = await this.highPriority(payload.repo, payload.number);
      const receipt = await mesh.enqueue({
        // A slot nobody eligible can fill would keep the job open forever (rfcclub/anima#737 review): fewer free
        // reviewers than slots means a smaller job, and a later slide's backfill adds the rest when someone frees up.
        type: "review", target, slots: Math.min(slots, chosen.length), eligible: chosen,
        excluded: config.authorMeshIds, ...(high ? { priority: HIGH_PRIORITY } : {}),
        expiresAt,
        idempotencyKey: payload.idempotencyKey ?? `review:work:${work.workId}:${payload.number}@${payload.head}`,
      });
      // The audit records what was actually handed to Mesh, so it is written only once the receipt is in — and only
      // once per operation, since a retry after a lost response re-enqueues under the same key. The job ID and the
      // key go into the record so a later slide can tell whether that job's claims are still alive.
      const recorded = store.listEvents(work.workId)
        .some((event) => event.kind === "review-assignment" && (event.detail as { key?: string } | null)?.key === entry.key);
      // The entry is done once the job is handed over; the job itself is watched until a reviewer claims it
      // (rfcclub/anima#730).
      store.recordRereviewJob({
        jobId: receipt.id, repo: payload.repo, number: payload.number, head: payload.head,
        authorMeshId: config.authorMeshIdByAgent?.[work.author] ?? config.authorMeshIds[0] ?? null,
        authorLogin: this.authorActorFor(work),
      });
      if (!recorded) {
        store.appendEvent(work.workId, "review-assignment", {
          head: payload.head, number: payload.number, chosen: choice.chosen, skipped: choice.skipped,
          key: entry.key, jobId: receipt.id,
        });
      }
    } else if (entry.purpose === "revise") {
      // A replacement revision of a checkpointed work (rfcclub/anima#762) has its own dispatch: it is queued by the
      // reconciler for a failed job, not by an operator retry or a re-arm, and it is read again in full before Mesh.
      if (entry.key.startsWith("revise-replace:")) {
        await this.dispatchReplacementRevise(entry);
        return;
      }
      const pinned = this.pinnedAuthorMeshId(work);
      if (!pinned) throw new Error("revise refused: the work's author has no mesh ID");
      const reviseEligible = [pinned];
      const retry = entry.key.startsWith("revise-retry:");
      const isRearm = Object.hasOwn(payload, "rearm");
      if (!retry && !isRearm && (work.state === "blocked" || work.state === "accepted")) return;
      // A round queued before the order lane took over is not sent. An operator's own retry still is.
      if ((this.deps.orderLaneRevises || this.deps.orderHoldsPr?.(work.repo, payload.number)) && !retry) {
        if (work.state === "revising") store.setState(work.workId, "in-review");
        return;
      }
      const isStalledRetry = retry && entry.key.includes(":stalled:");
      const session = retry || isRearm ? mesh.retrySession?.() : undefined;
      if (retry && config.authorMeshIdByAgent && !session) {
        throw new Error("retry refused: the producer identity cannot be pinned");
      }
      if (session && (typeof session.enqueuer !== "string" || !session.enqueuer || session.enqueuer.trim() !== session.enqueuer)) {
        throw new Error("retry refused: the producer identity is missing");
      }
      const port = session ?? mesh;
      // Read before the validation below: its final state check must stay the last remote read before the enqueue.
      const high = await this.highPriority(payload.repo, payload.number);
      if (isRearm) {
        const binding = payload.rearm;
        if (!binding || binding.version !== 1 || typeof binding.producer !== "string" || !binding.producer ||
            !Array.isArray(binding.priorJobIds) || binding.priorJobIds.some((id) => typeof id !== "string" || !id) ||
            new Set(binding.priorJobIds).size !== binding.priorJobIds.length || !Number.isSafeInteger(binding.generation) ||
            typeof binding.meshKey !== "string" || binding.meshKey.length > 200 || !session ||
            session.enqueuer !== binding.producer) throw new Error("re-arm refused: producer or durable binding changed");
        const lastJob = binding.priorJobIds.at(-1);
        const expectedEntry = lastJob ? `revise-rearm:${work.workId}@${payload.head}:${lastJob}` : `revise:${work.workId}@${payload.head}`;
        const expectedMesh = lastJob ? expectedEntry : `revise:work:${work.workId}@${payload.head}`;
        if (entry.key !== expectedEntry || binding.meshKey !== expectedMesh || work.repo !== payload.repo ||
            work.prNumber !== payload.number || work.prHead?.toLowerCase() !== payload.head.toLowerCase()) {
          throw new Error("re-arm refused: recorded work or retry key changed");
        }
        const pr = await this.deps.github.pullRequest(work.repo, payload.number);
        const authorActor = this.requireAuthorActor(work, "re-arm refused");
        const verdict = verifyPullRequest(work, pr, { base: baseForRepo(config.repoBases, config.base, work.repo), authorActor });
        if (!verdict.ok || pr.state !== "open" || pr.merged || pr.headSha.toLowerCase() !== payload.head.toLowerCase()) {
          throw new Error("re-arm refused: the verified pull request or its head changed");
        }
        const reviews = await this.deps.github.reviews(work.repo, payload.number);
        const reviewerLogins = [...config.reviewers.map((reviewer) => reviewer.login), ...(config.externalReviewers ?? [])];
        if (readReviews(reviews, { head: payload.head, authorActor, reviewerLogins }).standingChanges.length === 0) {
          throw new Error("re-arm refused: no review still stands on this head");
        }
        const states = await Promise.all(binding.priorJobIds.map((id) => this.rearmJobState(session, work, payload.head, id)));
        if (states.some((state) => state !== "terminal")) throw new Error("re-arm refused: a prior revision is runnable");
        const current = store.getWork(work.workId);
        if (!current || current.state !== "revising" || current.generation !== binding.generation ||
            current.repo !== payload.repo || current.prNumber !== payload.number ||
            current.prHead?.toLowerCase() !== payload.head.toLowerCase() || !this.limitCheckpoint(current) ||
            !this.deps.read || !checkRecoveryCheckpoint({ store, read: this.deps.read }, current, null).ok) {
          throw new Error("re-arm refused: work or checkpoint changed during validation");
        }
        for (const event of store.listEvents(work.workId)) {
          if (event.kind !== "revise-dispatched") continue;
          const detail = event.detail as { head?: unknown; jobId?: unknown; outboxKey?: unknown; producer?: unknown };
          if (typeof detail.head !== "string") throw new Error("re-arm refused: revision has no head binding");
          if (detail.head.toLowerCase() !== payload.head.toLowerCase()) continue;
          if (typeof detail.jobId !== "string" || !detail.jobId ||
              (!binding.priorJobIds.includes(detail.jobId) &&
               (detail.outboxKey !== entry.key || detail.producer !== binding.producer))) {
            throw new Error("re-arm refused: another revision appeared during validation");
          }
        }
      }
      let stalledSeq: number | undefined;
      if (retry) {
        const retryStateOk = isStalledRetry
          ? (work.state === "blocked" && work.blockedReason === REVISE_STALLED_REASON)
          : work.state === "checkpointed";
        if (!retryStateOk || work.repo !== payload.repo || work.prNumber !== payload.number ||
            !work.prHead || work.prHead.toLowerCase() !== payload.head.toLowerCase()) {
          throw new Error("retry refused: work state or recorded PR head changed");
        }
        if (isStalledRetry) {
          const stalled = store.listEvents(work.workId).filter((event) => event.kind === "revise-stalled").at(-1);
          const detail = stalled?.detail as { head?: unknown; jobId?: unknown } | null | undefined;
          if (!stalled || stalled.seq !== payload.recoverySeq ||
              typeof detail?.head !== "string" || detail.head.toLowerCase() !== payload.head.toLowerCase() ||
              typeof detail?.jobId !== "string" || !payload.failedJobId ||
              detail.jobId.toLowerCase() !== payload.failedJobId.toLowerCase()) {
            throw new Error("retry refused: stalled revision anchor or job changed");
          }
          stalledSeq = stalled.seq;
        }
        const pr = await this.deps.github.pullRequest(work.repo, payload.number);
        const authorActor = this.requireAuthorActor(work, "retry refused");
        const verdict = verifyPullRequest(work, pr, { base: baseForRepo(config.repoBases, config.base, work.repo), authorActor });
        if (!verdict.ok || pr.state !== "open" || pr.merged || pr.headSha.toLowerCase() !== payload.head.toLowerCase()) {
          throw new Error("retry refused: the verified pull request or its head changed");
        }
        const extra = payload.reviewers ?? [];
        const reading = readReviews(await this.deps.github.reviews(work.repo, payload.number), {
          head: payload.head, authorActor,
          reviewerLogins: [...config.reviewers.map((reviewer) => reviewer.login), ...extra],
        });
        const standing = new Set(reading.standingChanges.map((review) => review.authorLogin.toLowerCase()));
        if (standing.size === 0 || extra.some((reviewer) => !standing.has(reviewer.toLowerCase()))) {
          throw new Error("retry refused: requested review no longer stands on this head");
        }
        if (!payload.failedJobId || !port.getJob) throw new Error("retry refused: prior Mesh job cannot be read");
        const old = await port.getJob(payload.failedJobId);
        const author = reviseEligible[0];
        const matchesAuthor = (value: string) => value.toLowerCase() === author?.toLowerCase();
        const enqueuer = session?.enqueuer ?? author;
        const claimsValid = Array.isArray(old.claims) && old.claims.every((claim) =>
          matchesAuthor(claim.worker) && ["failed", "lost", "released"].includes(claim.state));
        const priorTerminal =
          (old.state === "queued" && old.claims.some((claim) => matchesAuthor(claim.worker) && claim.state === "failed")) ||
          old.state === "expired";
        if (reviseEligible.length !== 1 || !author || old.id !== payload.failedJobId || old.type !== "revise" ||
            !enqueuer || old.enqueuer.toLowerCase() !== enqueuer.toLowerCase() ||
            !["queued", "expired"].includes(old.state) || old.slots !== 1 ||
            old.target.repo.toLowerCase() !== work.repo.toLowerCase() || old.target.kind !== "pr" ||
            old.target.number !== payload.number || old.target.headSha?.toLowerCase() !== payload.head.toLowerCase() ||
            old.workRef !== `${work.workId}.${work.approvedDigest.slice(0, 12)}` ||
            !Array.isArray(old.eligible) || old.eligible.length !== 1 || !matchesAuthor(old.eligible[0]!) ||
            !claimsValid || !priorTerminal) {
          throw new Error("retry refused: prior job is not the failed, single-author revision");
        }
        // An operator or another supervisor can change the work while the remote checks are in flight.
        const current = store.getWork(work.workId);
        const currentAllowed = current && (isStalledRetry
          ? (current.state === "blocked" && current.blockedReason === REVISE_STALLED_REASON &&
              store.listEvents(work.workId).filter((event) => event.kind === "revise-stalled").at(-1)?.seq === stalledSeq)
          : current.state === "checkpointed");
        if (!currentAllowed || current.generation !== work.generation ||
            current.prHead?.toLowerCase() !== payload.head.toLowerCase() || current.prNumber !== payload.number) {
          throw new Error("retry refused: work changed during validation");
        }
      }
      const job = await port.enqueue({
        type: "revise", target, slots: 1, eligible: reviseEligible, priority: high ? HIGH_PINNED_REVISE_PRIORITY : REVISE_PRIORITY, expiresAt,
        workRef: `${work.workId}.${work.approvedDigest.slice(0, 12)}`,
        idempotencyKey: isRearm ? payload.rearm!.meshKey : retry ? entry.key : `revise:work:${work.workId}@${payload.head}`,
      });
      if (isStalledRetry) {
        const admitted = store.admitStalledRevisionRetry({
          workId: work.workId, generation: work.generation, number: payload.number, head: payload.head,
          stalledSeq: stalledSeq!, jobId: job.id, outboxKey: entry.key,
        });
        if (!admitted) {
          this.log("info", "stalled revision retry not admitted; work changed during enqueue", {
            workId: work.workId, jobId: job.id, outboxKey: entry.key,
          });
        }
      } else {
        // The job's own lifecycle, not the outbox row, says whether the author is still working on this head.
        store.appendEvent(work.workId, "revise-dispatched", { jobId: job.id, head: payload.head, number: payload.number,
          ...(isRearm ? { outboxKey: entry.key, producer: payload.rearm!.producer } : {}) });
      }
    }
  }

  /**
   * Whether a prior revise job's eligible list contains the pinned author.
   * Accepts both pinned single-author jobs and legacy wide-eligibility jobs (even if a historical co-author was
   * later removed from config) so terminal legacy rows can settle or be replaced by a pinned re-arm (rfcclub/anima#716).
   */
  private eligibleIncludesPinnedAuthor(eligible: unknown, author: string): boolean {
    if (!Array.isArray(eligible) || eligible.length === 0) return false;
    const authorLower = author.toLowerCase();
    return eligible.every((id) => typeof id === "string" && id.trim().length > 0) &&
      eligible.some((id) => (id as string).toLowerCase() === authorLower);
  }

  /**
   * The mesh ID of the agent this work is pinned to, or null when it cannot be resolved unambiguously.
   * Never falls back to multiple authors (rfcclub/anima#716).
   */
  private pinnedAuthorMeshId(work: WorkRecord): string | null {
    const { authorMeshIdByAgent, authorMeshIds } = this.deps.config;
    if (authorMeshIdByAgent) {
      const mapped = authorMeshIdByAgent[work.author]?.trim();
      return mapped ? mapped : null;
    }
    if (authorMeshIds.length === 1) {
      const only = authorMeshIds[0]?.trim();
      return only ? only : null;
    }
    return null;
  }

  /** Whether the pull request carries orca:high-priority. A label that cannot be read never holds a job back. */
  private async highPriority(repo: string, number: number): Promise<boolean> {
    try {
      return hasHighPriority((await this.deps.github.pullRequest(repo, number)).labels);
    } catch (error) {
      this.log("error", "high-priority label unreadable; default priority used", { repo, number, error: errorText(error) });
      return false;
    }
  }

  /**
   * Tells the reviewers who hold a standing review on an earlier head that this head needs one (rfcclub/anima#730).
   * One notice per reviewer per head, recorded in the store before it is sent. A failure here never blocks the work.
   * `loadReviews` hands over the observation's review list when the caller already reads it, so a tick never fetches
   * the same reviews twice (rfcclub/anima#730).
   */
  private async notifyHeadChange(work: WorkRecord, pr: PullRequestInfo, loadReviews?: () => Promise<ReviewInfo[]>): Promise<void> {
    const authorActor = this.authorActorFor(work);
    if (!authorActor) return;
    try {
      await notifyStandingReviewers({
        store: this.deps.store,
        github: this.deps.github,
        reviewers: this.deps.config.reviewers,
        ...(this.deps.notify ? { notify: this.deps.notify } : {}),
        ...(loadReviews ? { loadReviews } : {}),
        log: (level, message, fields) => this.log(level, message, fields),
        pr: {
          repo: work.repo, number: pr.number, url: pr.url, head: pr.headSha, authorActor,
          state: pr.state, merged: pr.merged, draft: pr.draft,
        },
      });
    } catch (error) {
      this.log("error", "re-review check failed", { workId: work.workId, number: pr.number, head: pr.headSha, error: errorText(error) });
    }
  }

  /**
   * Closes gap 1 of rfcclub/anima#730: a review job handed to the mesh is watched until a reviewer claims it. Past
   * the first deadline one other eligible reviewer is offered it; past the second the owner is told once.
   */
  private async escalateUnclaimedReviews(): Promise<void> {
    const { store, mesh, github, config } = this.deps;
    const firstDeadline = config.rereviewFirstDeadlineMs ?? DEFAULT_REREVIEW_FIRST_DEADLINE_MS;
    const secondDeadline = config.rereviewSecondDeadlineMs ?? DEFAULT_REREVIEW_SECOND_DEADLINE_MS;
    if (!mesh.getJob) return;
    for (const job of store.dueRereviewJobs()) {
      try {
        const details = await mesh.getJob(job.jobId);
        // A live claim ends the escalation. A `reported` claim is not trusted on its own: its report may still fail
        // or expire and the claim become `failed`/`lost`, so the escalation keeps watching and resumes then
        // (rfcclub/anima#730).
        if (details.claims.some((claim) => claim.state === "active")) {
          store.finishRereviewJob(job.jobId);
          continue;
        }
        // A pull request that closed, merged or became a draft no longer needs a review; nothing is sent. This is
        // checked before the reported-claim wait: a reported claim on a closed pull request would otherwise keep the
        // job due and polled on every tick (rfcclub/anima#730). A number GitHub answers 404 for, with the repository
        // itself still readable, is not a pull request at all: the job ends instead of failing on every tick
        // (rfcclub/anima#1261).
        let pr: PullRequestInfo;
        try {
          pr = await github.pullRequest(job.repo, job.number);
        } catch (error) {
          if (!isPullRequestNotFound(error) || !(await this.pullRequestGone(job.repo))) throw error;
          store.finishRereviewJob(job.jobId);
          continue;
        }
        if (pr.merged || pr.state !== "open" || pr.draft === true) {
          store.finishRereviewJob(job.jobId);
          continue;
        }
        // The head moved on: this job reviews a head nobody will merge, so offering or escalating it would ask for
        // the wrong review. The new head has its own job (rfcclub/anima#730).
        if (pr.headSha.toLowerCase() !== job.head.toLowerCase()) {
          store.finishRereviewJob(job.jobId);
          continue;
        }
        // A reported claim on the current head that later fails or expires resumes the escalation then.
        if (details.claims.some((claim) => claim.state === "reported")) continue;
        if (job.offeredAt === null) {
          // The owner escalation runs from the enqueue, not from the offer: an offer that can never be delivered
          // (unreachable alternate) must not suppress it. Past the second deadline the offer is skipped and the
          // owner path below runs (rfcclub/anima#730).
          if (this.now() - job.enqueuedAt < secondDeadline) {
            if (this.now() - job.enqueuedAt < firstDeadline) continue;
            const asked = store.rereviewNoticeLogins({ ...job, kinds: ["review", "offer"] });
            const authorMeshIds = job.authorMeshId ? [...config.authorMeshIds, job.authorMeshId] : config.authorMeshIds;
            // An offer that was recorded but never delivered is retried to the same reviewer, not handed to another.
            const pendingOffer = store.rereviewPendingOffer(job);
            const reviewer = (pendingOffer &&
              config.reviewers.find((entry) => entry.login.toLowerCase() === pendingOffer.toLowerCase()))
              ?? pickResendReviewer(config.reviewers, { asked, authorMeshIds, authorActor: job.authorLogin });
            if (!reviewer) {
              // Every eligible reviewer was already asked: the owner deadline still runs from now.
              store.markRereviewJobNoAlternate(job.jobId);
              continue;
            }
            const notice = { ...job, kind: "offer" as const, login: reviewer.login };
            // An offer the mesh already took is never sent a second time, even if this job row lost its offer mark:
            // the sent flag is the authority (rfcclub/anima#730).
            if (store.rereviewNoticeSent(notice)) {
              store.markRereviewJobOffered(job.jobId);
              continue;
            }
            if (!this.deps.notify) {
              store.markRereviewJobNoAlternate(job.jobId);
              continue;
            }
            // Recorded before it is sent and marked delivered after the mesh took it, so a failed send is retried.
            if (!store.rereviewNoticePending(notice) && !store.recordRereviewNotice(notice)) {
              store.markRereviewJobNoAlternate(job.jobId);
              continue;
            }
            await this.deps.notify({
              target: reviewer.meshId,
              text: buildOfferNotice({
                repo: job.repo, number: job.number, url: `https://github.com/${job.repo}/pull/${job.number}`, head: job.head,
              }),
              messageId: rereviewMessageId(rereviewNoticeKey(notice)),
            });
            store.markRereviewNoticeSent(notice);
            store.markRereviewJobOffered(job.jobId);
            continue;
          }
        } else if (this.now() - job.offeredAt < secondDeadline) continue;
        const asked = store.rereviewNoticeLogins({ ...job, kinds: ["review", "offer"] });
        if (!config.ownerMeshId) {
          store.finishRereviewJob(job.jobId);
          this.log("error", "a review job stayed unclaimed and there is no owner to tell", { repo: job.repo, number: job.number, head: job.head });
          continue;
        }
        const notice = { ...job, kind: "owner" as const, login: config.ownerMeshId };
        // The owner was already told once for this head: a later tick must not tell them again (rfcclub/anima#730).
        if (store.rereviewNoticeSent(notice)) {
          store.finishRereviewJob(job.jobId);
          continue;
        }
        if (!this.deps.notify) {
          store.finishRereviewJob(job.jobId);
          continue;
        }
        // Pending until the mesh took it: a send that failed is retried with the same message ID, and a delivered
        // notice ends the escalation (rfcclub/anima#730).
        if (!store.rereviewNoticePending(notice) && !store.recordRereviewNotice(notice)) {
          store.finishRereviewJob(job.jobId);
          continue;
        }
        await this.deps.notify({
          target: config.ownerMeshId,
          text: buildExhaustedNotice({ repo: job.repo, number: job.number, head: job.head, asked }),
          messageId: rereviewMessageId(rereviewNoticeKey(notice)),
        });
        store.markRereviewNoticeSent(notice);
        store.finishRereviewJob(job.jobId);
      } catch (error) {
        this.log(error instanceof MeshJobsOfflineError ? "info" : "error", "unclaimed review check failed; will retry", { jobId: job.jobId, error: errorText(error) });
      }
    }
  }

  /**
   * The reviewers to offer this head's review job (rfcclub/anima#736). Only the chosen ones are eligible, and the
   * choice explains every other configured reviewer: a holder of a standing change request first (keeping a
   * reserved slot while they are busy), then a random free reviewer, while busy reviewers wait for a later slide.
   */
  private async chooseReviewers(
    work: WorkRecord,
    payload: { number: number; head: string; slots?: number },
    exclude: Iterable<string> = [],
    excludeReasons: Record<string, string> = {},
  ): Promise<ReviewerChoice> {
    const { github, config } = this.deps;
    const authorActor = this.requireAuthorActor(work);
    const reviews = await github.reviews(work.repo, payload.number);
    const pool = config.reviewers.filter((reviewer) => reviewer.pool !== false);
    // The pull request being chosen for is not part of anyone's load: a reviewer already on it is not taking a
    // third pull request by rereviewing this one's new head (rfcclub/anima#823 review).
    const load = this.reviewerLoad(`${work.repo.toLowerCase()}#${payload.number}`);
    // The pool reviewers already on this head: a review on it, or a live review job for it (#823). Reviews of an
    // earlier head do not count, and neither does a reviewer outside the pool.
    const onHead = new Set<string>();
    for (const review of reviews) {
      // Keyed by Mesh ID, the one space the live assignments below use, so one reviewer is never counted twice.
      const login = review.authorLogin.toLowerCase();
      const reviewer = review.commitId.toLowerCase() === payload.head.toLowerCase()
        ? pool.find((entry) => entry.login.toLowerCase() === login)
        : undefined;
      if (reviewer) onHead.add(reviewer.meshId.toLowerCase());
    }
    for (const job of this.deps.store.dueRereviewJobs()) {
      if (job.repo.toLowerCase() !== work.repo.toLowerCase() || job.number !== payload.number
        || job.head.toLowerCase() !== payload.head.toLowerCase()) continue;
      for (const meshId of this.assignedReviewers(job.jobId)) {
        if (pool.some((reviewer) => reviewer.meshId.toLowerCase() === meshId)) onHead.add(meshId);
      }
    }
    return chooseReviewers({
      reviewers: config.reviewers,
      slots: Math.min(payload.slots ?? 2, config.reviewers.length),
      authorMeshIds: config.authorMeshIds,
      authorActor,
      standingChangeLogins: standingChangeRequestLogins(reviews, {
        authorActor, reviewerLogins: config.reviewers.map((reviewer) => reviewer.login),
      }),
      busy: (await this.deps.busyReviewers?.()) ?? [],
      exclude,
      excludeReasons,
      ...(config.reviewerLoadCap !== undefined ? { loadCap: config.reviewerLoadCap } : {}),
      reviewerLoad: load,
      ...(config.reviewersPerPullRequestCap !== undefined ? { perPullRequestCap: config.reviewersPerPullRequestCap } : {}),
      poolReviewersOnHead: onHead.size,
      ...(this.deps.random ? { random: this.deps.random } : {}),
    });
  }

  /** The reviewers an open review job was handed to, from its recorded assignment; none when it was not recorded. */
  private assignedReviewers(jobId: string): string[] {
    const out: string[] = [];
    for (const work of this.deps.store.listWorks()) {
      for (const event of this.deps.store.listEvents(work.workId)) {
        if (event.kind !== "review-assignment") continue;
        const detail = event.detail as { jobId?: string; chosen?: ReviewerAssignment[] } | null;
        if (detail?.jobId !== jobId) continue;
        for (const assignment of detail.chosen ?? []) out.push(assignment.meshId.toLowerCase());
      }
    }
    return out;
  }

  /**
   * The open reviews each pool reviewer holds right now (#823): one count per distinct pull request that is still
   * open in the store (its work not accepted). A finished review still counts while its pull request stays open,
   * which is the owner's rule ("takes no new one until those are closed"); the count drops when the work is accepted
   * after the pull request closes or merges. No GitHub call is made. A review posted outside the service is not seen.
   */
  private reviewerLoad(currentPr: string): Map<string, number> {
    const prs = new Map<string, Set<string>>();
    for (const work of this.deps.store.listWorks()) {
      if (work.state === "accepted" || work.prNumber === null) continue;
      const pr = `${work.repo.toLowerCase()}#${work.prNumber}`;
      if (pr === currentPr) continue;
      for (const event of this.deps.store.listEvents(work.workId)) {
        if (event.kind !== "review-assignment") continue;
        const detail = event.detail as { chosen?: ReviewerAssignment[] } | null;
        for (const assignment of detail?.chosen ?? []) {
          const id = assignment.meshId.toLowerCase();
          const held = prs.get(id) ?? new Set<string>();
          held.add(pr);
          prs.set(id, held);
        }
      }
    }
    return new Map([...prs].map(([id, held]) => [id, held.size]));
  }

  /**
   * A reviewer that was chosen for the live job on this head but whose claim died (Mesh records it failed, lost or
   * released) is replaced on a later slide: one job for the gap asks another free reviewer, under an operation of its
   * own so the queued job's list is untouched. A reserved change-request slot is never reassigned this way — their
   * slot waits on the queued job, and only an unreserved, dead claim is replaced. The replacement's key names the
   * dead reviewer, so a repeated slide is a no-op and a second death is still replaced.
   */
  private async backfillReview(work: WorkRecord): Promise<void> {
    const { store, mesh } = this.deps;
    // The review-order lane assigns reviewers to open pull requests itself; the legacy review-slot backfill is off.
    if (this.deps.reviewOrderLane) return;
    // Read after observe: a pull request that this same slide merged or closed is no longer under review, so a dead
    // claim on its job needs no replacement (rfcclub/anima#737 review).
    if (work.state !== "in-review" && work.state !== "revising") return;
    if (work.prHead === null || work.prNumber === null || !mesh.getJob) return;
    // Every job asked for this head is watched, not only the latest one: claims die at different times, so a slot that
    // died late on an earlier job has no later job of its own to be noticed by (rfcclub/anima#737 review).
    const assignments = store.listEvents(work.workId)
      .filter((event) => event.kind === "review-assignment")
      .filter((event) => {
        const detail = event.detail as { head?: string; jobId?: string } | null;
        return detail?.head?.toLowerCase() === work.prHead!.toLowerCase() && typeof detail.jobId === "string";
      });
    if (assignments.length === 0) return;
    // Everyone already asked on any job for this head, so a replacement never asks a reviewer twice for one head.
    const alreadyAsked = new Map<string, ReviewerAssignment>();
    for (const event of assignments) {
      for (const assignment of (event.detail as { chosen?: ReviewerAssignment[] }).chosen ?? []) {
        alreadyAsked.set(assignment.meshId.toLowerCase(), assignment);
      }
    }
    const first = assignments[0]!.detail as { head: string; number: number };
    // A reviewer already replaced for this head in an earlier backfill is not replaced again: a later job covers them.
    const alreadyReplaced = new Set(
      store.listEvents(work.workId)
        .filter((event) => event.kind === "review-backfill")
        .filter((event) => {
          const detail = event.detail as { head?: string } | null;
          return detail?.head?.toLowerCase() === work.prHead!.toLowerCase();
        })
        .flatMap((event) => (event.detail as { replaced?: string[] }).replaced ?? [])
        .map((meshId) => meshId.toLowerCase()),
    );
    const replaceable: ReviewerAssignment[] = [];
    const deadJobIds: string[] = [];
    for (const event of assignments) {
      const detail = event.detail as { jobId: string; chosen?: ReviewerAssignment[] };
      let job: Awaited<ReturnType<NonNullable<typeof mesh.getJob>>>;
      try {
        job = await mesh.getJob(detail.jobId);
      } catch (error) {
        // Unreadable: this slide cannot tell what is dead, so it replaces nothing rather than guessing.
        this.log("error", "a review job could not be read; no backfill this slide", { workId: work.workId, jobId: detail.jobId, error: errorText(error) });
        return;
      }
      // A queued job and a reported one (a claim is held) are both live: either can hold a dead claim whose slot has
      // to be replaced. Only a completed or expired job is final, so there is nothing left to replace there.
      if (job.state !== "queued" && job.state !== "reported") continue;
      const dead = new Set(job.claims
        .filter((claim) => ["failed", "lost", "released"].includes(claim.state))
        .map((claim) => claim.worker.toLowerCase()));
      // Only a reviewer whose slot was not reserved can be replaced: a change-request holder keeps theirs.
      for (const assignment of detail.chosen ?? []) {
        if (assignment.reserved === true) continue;
        if (!dead.has(assignment.meshId.toLowerCase())) continue;
        if (alreadyReplaced.has(assignment.meshId.toLowerCase())) continue;
        if (replaceable.some((candidate) => candidate.meshId.toLowerCase() === assignment.meshId.toLowerCase())) continue;
        replaceable.push(assignment);
        deadJobIds.push(detail.jobId);
      }
    }
    if (replaceable.length === 0) return;
    const replacementKey = `review-backfill:${work.workId}:${first.number}@${first.head}:${replaceable.map((a) => a.meshId).join(",")}`;
    if (store.listOutbox(work.workId).some((entry) => entry.key === replacementKey)) return;
    // Everyone already offered any job for this head is left out of the replacement, so no reviewer is asked twice
    // for one head and a reserved holder stays reserved on the job that already holds their slot.
    const excludeReasons: Record<string, string> = {};
    for (const [meshId, assignment] of alreadyAsked) {
      excludeReasons[meshId] = assignment.reserved === true
        ? "their change-request slot is already held on a job for this head"
        : replaceable.some((candidate) => candidate.meshId.toLowerCase() === meshId)
          ? "their claim on an earlier job for this head failed"
          : "already asked on a job for this head";
    }
    const exclude = [...alreadyAsked.values()].map((assignment) => assignment.meshId);
    store.enqueueOutbox({
      key: replacementKey,
      workId: work.workId,
      purpose: "review",
      payload: {
        repo: work.repo, number: first.number, head: first.head, slots: replaceable.length,
        exclude, excludeReasons, idempotencyKey: replacementKey,
      },
    });
    store.appendEvent(work.workId, "review-backfill", {
      head: first.head, number: first.number, jobId: deadJobIds[0], key: replacementKey,
      replaced: replaceable.map((assignment) => assignment.meshId),
      reasons: replaceable.map((assignment) => excludeReasons[assignment.meshId.toLowerCase()]),
    });
    this.log("info", "a chosen reviewer's claim died; another is being asked for the same head", {
      workId: work.workId, number: first.number, reviewers: replaceable.map((assignment) => assignment.meshId),
    });
  }

  /** The GitHub actor of the agent the work is pinned to, or null when there is no mapping for it. */
  private authorActorFor(work: WorkRecord): string | null {
    return authorActorFor(this.deps.config.authorActorByAgent, work.author);
  }

  private requireAuthorActor(work: WorkRecord, refusal = "the work's author has no GitHub actor"): string {
    const actor = this.authorActorFor(work);
    if (!actor) throw new Error(`${refusal}: ${work.author} has no GitHub actor`);
    return actor;
  }

  /**
   * A work blocked only because its pull request carried a different actor than expected: re-read the pull request
   * and verify it against the pinned author's own actor. Only an open, unmerged one that verifies moves the work back
   * to review, with its review queued in the outbox in the same transaction; and only if the work did not change while
   * GitHub answered. Anything else leaves the work blocked, with no repeated churn.
   */
  private async recheckActorMismatch(work: WorkRecord): Promise<void> {
    const { store, github, config } = this.deps;
    const authorActor = this.authorActorFor(work);
    if (!authorActor) return;
    const pr = await github.findPullRequest(work.repo, work.branch);
    // The state, the merge flag and the head come from this one GitHub read, taken before the transaction below; GitHub
    // cannot be read inside it. A pull request closed or merged after this read is handled by the normal in-review
    // reconciliation (`observe` settles it).
    if (!pr || pr.state !== "open" || pr.merged) return;
    const verdict = verifyPullRequest(work, pr, { base: baseForRepo(config.repoBases, config.base, work.repo), authorActor });
    if (!verdict.ok) return;
    const recovered = store.recoverActorMismatch({
      expected: work,
      pr: { number: pr.number, head: pr.headSha, url: pr.url },
      review: reviewOperation(work, pr.number, pr.headSha),
    });
    if (!recovered) this.log("info", "work changed during the actor re-check; left as it is", { workId: work.workId });
  }

  /**
   * A work blocked only because the commit its fallback pushed was not yet the pull request head: re-read the pull
   * request and, if it now carries exactly that commit, verify it and move the work back to review with its review
   * queued in the same transaction. The pushed commit is the one the block reason names, never guessed; anything else
   * leaves the work blocked.
   */
  private async recheckFallbackHead(work: WorkRecord): Promise<void> {
    const { store, github, config } = this.deps;
    const pushed = fallbackPushedHead(work.blockedReason);
    if (!pushed) return;
    const authorActor = this.authorActorFor(work);
    if (!authorActor) return;
    const pr = await github.findPullRequest(work.repo, work.branch);
    // The state, the merge flag and the head come from this one GitHub read, before the transaction; a pull request
    // closed or merged after it is settled by the normal in-review reconciliation.
    if (!pr || pr.state !== "open" || pr.merged || pr.headSha.toLowerCase() !== pushed) return;
    const verdict = verifyPullRequest(work, pr, { base: baseForRepo(config.repoBases, config.base, work.repo), authorActor });
    if (!verdict.ok) return;
    const recovered = store.recoverFallbackHead({
      expected: work,
      pushed,
      pr: { number: pr.number, head: pr.headSha, url: pr.url },
      review: reviewOperation(work, pr.number, pr.headSha),
    });
    if (!recovered) this.log("info", "work changed during the fallback head re-check; left as it is", { workId: work.workId });
  }

  /**
   * A checkpointed work with an open pull request, an unchanged head and a standing change request whose revise job
   * ended without a session had no path forward before rfcclub/anima#762: the issue dispatcher treats the work as
   * active, `work recover` takes only blocked works, and nothing queued another revision. One replacement revise job is
   * queued per head, through the outbox and under a key bound to the failed job. When that replacement ends without a
   * session too, or the work's caps leave no session, the work is blocked so operator recovery applies. A moved head,
   * a merged or closed pull request and a moved head go through the same fenced settle and head-record paths the
   * observation of an in-review work uses; the review and merge paths stay with that observation once the head is
   * recorded and the work is back in review.
   */
  private async reconcileCheckpointedRevision(work: WorkRecord): Promise<void> {
    const { store, github, mesh, config, read } = this.deps;
    if (work.prHead === null) return;
    // A session of this work owns the tree: nothing is queued or settled behind it.
    if (store.listSessions(work.workId).some((session) => session.endedAt === null)) return;
    const eventSeq = store.latestEventSequence(work.workId);
    const pr = await this.readPullRequest(work.workId, work.repo, work.prNumber!);
    if (!pr) return;
    if (pr.merged || pr.state !== "open") {
      await this.settle(work, pr, eventSeq);
      return;
    }
    if (pr.headSha.toLowerCase() !== work.prHead.toLowerCase()) {
      // The review key names the head, so a repeated tick cannot queue a second review for it; the fence drops the
      // record when the work changed since the read.
      store.recordObservedHead({
        expected: work, eventSeq, pr: { number: pr.number, head: pr.headSha, url: pr.url },
        review: reviewOperation(work, pr.number, pr.headSha),
      });
      return;
    }
    if (!mesh.getJob || !read) return;
    const authorActor = this.authorActorFor(work);
    if (!authorActor) return;
    const reviews = await github.reviews(work.repo, work.prNumber!);
    const reviewerLogins = [...config.reviewers.map((reviewer) => reviewer.login), ...(config.externalReviewers ?? [])];
    if (readReviews(reviews, { head: work.prHead, authorActor, reviewerLogins }).standingChanges.length === 0) return;
    // A person recovered this work by hand after its last revision: the head waits for `work retry-revise`, which is
    // the only path that may dispatch another job then, so no replacement is queued and no second block written.
    if (this.awaitingOperatorRetry(work)) return;
    const terminal = await this.terminalRevise(work, mesh);
    if (!terminal) return;
    // The replacement itself ended without a session: there is no third job for this head, a person decides.
    if (terminal.replacement) {
      this.blockCheckpointedRevision(work, terminal.jobId);
      return;
    }
    const key = replacementReviseKey(work.workId, work.prHead, terminal.jobId);
    const queued = store.listOutbox(work.workId).find((entry) => entry.key === key);
    if (queued) {
      // One replacement per head. A row still pending is that replacement, and so is a done one Mesh was actually
      // handed. A done row with no dispatch behind it (an earlier silent early return, or a crash between the enqueue
      // and its event) is not a job anyone waits for: it is re-queued once, and blocked if it fails again.
      if (queued.status === "pending" || this.replacementDispatched(work.workId, key)) return;
      if (!store.reopenOutbox(key)) this.blockCheckpointedRevision(work, terminal.jobId);
      return;
    }
    if (this.stalledRoundsSpent(work)) {
      this.blockCheckpointedRevision(work, terminal.jobId);
      return;
    }
    // The checks of an operator retry apply before anything is queued: another supervisor's lock, a session started
    // meanwhile, and a tree that still equals a trusted, proven, clean checkpoint.
    let lock: ReturnType<typeof acquireWorkLock>;
    try {
      lock = acquireWorkLock(work.root);
    } catch (error) {
      this.log("error", "checkpointed revise replacement could not take the work lock", { workId: work.workId, error: errorText(error) });
      return;
    }
    if (!lock) return;
    try {
      const current = store.getWork(work.workId);
      if (!current || current.state !== "checkpointed" || current.generation !== work.generation ||
          current.prHead?.toLowerCase() !== work.prHead.toLowerCase() || current.prNumber !== work.prNumber) return;
      if (store.listSessions(current.workId).some((session) => session.endedAt === null)) return;
      if (!this.replacementCheckpointHolds(current)) {
        this.recordRearmRefusal(current.workId, work.prHead, "recovery refused: work tree, Git index, or checkpoint contents cannot be verified",
          "checkpointed revise replacement not queued: its tree fails the recovery checks");
        return;
      }
      const inserted = store.enqueueOutbox({
        key, workId: current.workId, purpose: "revise",
        payload: { repo: current.repo, number: current.prNumber, head: current.prHead,
          failedJobId: terminal.jobId, replacement: true },
      });
      if (inserted) {
        this.log("info", "checkpointed revise job ended without a session; one replacement queued", {
          workId: current.workId, number: current.prNumber, head: current.prHead, jobId: terminal.jobId,
        });
      }
    } finally {
      lock.release();
    }
  }

  /**
   * Whether an operator recovery for this work is still waiting for its `work retry-revise`: the last recovery is newer
   * than the last revision dispatched for the recorded head, so nobody has been asked to run yet and re-blocking the
   * work would take away the retry the recovery was made for (rfcclub/anima#762).
   */
  private awaitingOperatorRetry(work: WorkRecord): boolean {
    const { store } = this.deps;
    const events = store.listEvents(work.workId);
    const recovery = events.filter((event) => event.kind === "operator-recovery").at(-1);
    if (!recovery) return false;
    if (events.some((event) => event.kind === "session-reserved" && event.seq > recovery.seq)) return false;
    const head = work.prHead?.toLowerCase();
    const dispatched = events.filter((event) => {
      if (event.kind !== "revise-dispatched") return false;
      const detail = event.detail as { head?: unknown } | null;
      return typeof detail?.head === "string" && detail.head.toLowerCase() === head;
    }).at(-1);
    return !dispatched || dispatched.seq < recovery.seq;
  }

  /** Whether Mesh was handed the replacement job of this outbox key, which is what makes its row done. */
  private replacementDispatched(workId: string, key: string): boolean {
    return this.deps.store.listEvents(workId).some((event) => event.kind === "revise-dispatched" &&
      (event.detail as { outboxKey?: unknown } | null)?.outboxKey === key);
  }

  /** The trusted-stop and clean-tree checks of `work retry-revise`, against the recorded head. */
  private replacementCheckpointHolds(work: WorkRecord): boolean {
    const { store, read } = this.deps;
    if (!read || !this.provenCheckpoint(work)) return false;
    const session = store.latestEndedSession(work.workId);
    const stop = session && store.getStop(session.sessionId);
    if (!session || !stop || stop.head.toLowerCase() !== work.prHead?.toLowerCase()) return false;
    return checkRecoveryCheckpoint({ store, read }, work, null).ok;
  }

  /** Whether the retained caps leave no session for one more revise round (`reserveSession` would refuse it). */
  private stalledRoundsSpent(work: WorkRecord): boolean {
    return this.deps.store.countEventsSince(work.workId, "revise-round-stalled", "pull-request") >= work.caps.maxStalledRounds;
  }

  /**
   * Blocks a checkpointed work whose revision head no longer has a job that could run, naming the head and the job so
   * the block says what a person has to look at. The state is read again first: a work that moved meanwhile keeps its
   * own decision.
   */
  private blockCheckpointedRevision(work: WorkRecord, jobId: string): void {
    const { store } = this.deps;
    const current = store.getWork(work.workId);
    if (!current || current.state !== "checkpointed" || current.generation !== work.generation ||
        current.prHead?.toLowerCase() !== work.prHead?.toLowerCase()) return;
    const reason = `revision job ${jobId} on head ${current.prHead} ended without a session; recovery required`;
    store.setState(current.workId, "blocked", reason);
    this.log("info", "checkpointed work blocked: its revision head has no runnable job", {
      workId: current.workId, head: current.prHead, jobId,
    });
  }

  /**
   * The newest revise job dispatched for the work's recorded head, when it can no longer run, or null while one can
   * (queued, claimed or running) or when its state cannot be read. A job state that cannot be read changes nothing —
   * unless `strict` is set, where the caller must not end its operation on an unreadable job and the error is rethrown
   * so the outbox retries it (rfcclub/anima#762 review).
   */
  private async terminalRevise(
    work: WorkRecord, mesh: MeshEnqueuer, executingKey?: string, strict = false,
  ): Promise<{ jobId: string; replacement: boolean } | null> {
    const { store } = this.deps;
    if (!work.prHead) return null;
    const head = work.prHead.toLowerCase();
    // A dispatch is still in flight; the row being executed now is not, so it is left out of that check.
    if (executingKey === undefined ? this.pendingRevise(work.workId, head) : this.pendingReviseExcept(work.workId, head, executingKey)) {
      return null;
    }
    const last = store.listEvents(work.workId)
      .filter((event) => {
        if (event.kind !== "revise-dispatched") return false;
        const detail = event.detail as { head?: unknown } | null;
        return typeof detail?.head === "string" && detail.head.toLowerCase() === head;
      })
      .at(-1);
    if (!last) return null;
    const detail = last.detail as { jobId?: unknown; outboxKey?: unknown } | null;
    const jobId = typeof detail?.jobId === "string" && detail.jobId ? detail.jobId : null;
    if (!jobId) return null;
    const replacement = typeof detail?.outboxKey === "string" && detail.outboxKey.startsWith("revise-replace:");
    let job: MeshJobDetails;
    try {
      job = await mesh.getJob!(jobId);
    } catch (error) {
      if (strict) throw new Error(`the failed revision job cannot be read (${errorText(error)})`);
      return null;
    }
    if (!this.reviseJobEnded(job, jobId, work, head)) return null;
    return { jobId, replacement };
  }

  /**
   * Whether a revise job of this work and head can no longer run: it is no longer queued for its author, no claim of it
   * is live, and no session of it ran. Anything uncertain counts as still runnable, so nothing is replaced on a guess.
   */
  private reviseJobEnded(job: MeshJobDetails, jobId: string, work: WorkRecord, head: string): boolean {
    const { store } = this.deps;
    if (job.id !== jobId || job.type !== "revise" || job.target?.headSha?.toLowerCase() !== head ||
        job.target?.repo?.toLowerCase() !== work.repo.toLowerCase() || job.target.kind !== "pr" ||
        job.target.number !== work.prNumber) return false;
    const claims = Array.isArray(job.claims) ? job.claims : [];
    // An active claim is the job being worked right now, and a reported one is a session of it whose report stands:
    // either way the job is not dead, and its own lifecycle decides what happens to this head.
    if (claims.some((claim) => claim.state === "active" || claim.state === "reported")) return false;
    if (job.state === "queued") {
      // A queued job is normally still the job that will run: Mesh re-offers it after a release or a lost lease, and
      // an unclaimed one waits for its author. Only a claim the consumer reported failed ends it, which is the
      // refusal this replacement answers (rfcclub/anima#762).
      if (!claims.some((claim) => claim.state === "failed")) return false;
    } else if (!["expired", "reported", "completed"].includes(job.state)) {
      return false;
    }
    // An open session of this job is already running it.
    if (store.listSessions(work.workId).some((session) => session.jobId === jobId && session.endedAt === null)) return false;
    return true;
  }

  /**
   * Hands the replacement revision of a checkpointed work to Mesh (rfcclub/anima#762). The work, the pull request head,
   * the standing change request and the failed prior job are all read again: a work that moved meanwhile keeps its own
   * decision and the operation simply ends.
   */
  private async dispatchReplacementRevise(entry: OutboxEntry): Promise<void> {
    const { store, github, mesh, config, read } = this.deps;
    const payload = entry.payload as { repo: string; number: number; head: string; failedJobId: string };
    const work = store.getWork(entry.workId);
    if (!work) return;
    // The operation ends only when the work really moved on or when nothing could ever dispatch it again; every read
    // it cannot trust throws, so `runOutbox` retries the row instead of completing it (rfcclub/anima#762 review): a
    // completed row would be the one replacement this head gets, and the work would wait for a job nobody queued.
    if (work.state !== "checkpointed" || work.repo !== payload.repo || work.prNumber !== payload.number ||
        work.prHead?.toLowerCase() !== payload.head.toLowerCase()) return;
    if (!mesh.getJob || !read) {
      // The Mesh read and the tree read this lane always has are gone: no replacement can be dispatched from here.
      this.blockCheckpointedRevision(work, payload.failedJobId);
      return;
    }
    const authorActor = this.authorActorFor(work);
    const pinned = this.pinnedAuthorMeshId(work);
    if (!authorActor || !pinned) {
      // The author's actor or its pinned Mesh identity cannot be resolved, so no job could be handed over either.
      this.blockCheckpointedRevision(work, payload.failedJobId);
      return;
    }
    const pr = await github.pullRequest(work.repo, payload.number);
    if (pr.merged || pr.state !== "open" || pr.headSha.toLowerCase() !== payload.head.toLowerCase()) return;
    const reviewerLogins = [...config.reviewers.map((reviewer) => reviewer.login), ...(config.externalReviewers ?? [])];
    const standing = readReviews(await github.reviews(work.repo, payload.number), {
      head: payload.head, authorActor, reviewerLogins,
    }).standingChanges;
    if (standing.length === 0) return;
    // `strict`: a job state that cannot be read is retried, never read as "this replacement is not needed".
    const terminal = await this.terminalRevise(work, mesh, entry.key, true);
    if (!terminal || terminal.jobId !== payload.failedJobId) return;
    // A session of this work owns the tree: the operation is retried once it ends, never queued behind it.
    if (store.listSessions(work.workId).some((session) => session.endedAt === null)) {
      throw new Error("replacement deferred: a session of this work is running");
    }
    let lock: ReturnType<typeof acquireWorkLock>;
    try {
      lock = acquireWorkLock(work.root);
    } catch (error) {
      throw new Error(`replacement refused: the work lock cannot be read (${errorText(error)})`);
    }
    if (!lock) throw new Error("replacement refused: another supervisor holds the work lock");
    try {
      const current = store.getWork(work.workId);
      if (!current || current.state !== "checkpointed" || current.generation !== work.generation ||
          current.prHead?.toLowerCase() !== payload.head.toLowerCase() || current.prNumber !== payload.number) return;
      if (store.listSessions(current.workId).some((session) => session.endedAt === null)) {
        throw new Error("replacement deferred: a session of this work is running");
      }
      if (!this.replacementCheckpointHolds(current)) {
        // No job may run from a tree that no longer equals the checkpoint: the work is blocked with a reason a person
        // can act on instead of an outbox entry retried for ever against a tree only they can repair.
        this.blockCheckpointedRevision(current, payload.failedJobId);
        return;
      }
      if (this.stalledRoundsSpent(current)) {
        this.blockCheckpointedRevision(current, payload.failedJobId);
        return;
      }
      const high = await this.highPriority(payload.repo, payload.number);
      const job = await mesh.enqueue({
        type: "revise", target: { repo: payload.repo, kind: "pr", number: payload.number, headSha: payload.head },
        slots: 1, eligible: [pinned], priority: high ? HIGH_PINNED_REVISE_PRIORITY : REVISE_PRIORITY,
        expiresAt: this.now() + DAY_MS,
        workRef: `${current.workId}.${current.approvedDigest.slice(0, 12)}`,
        idempotencyKey: entry.key,
      });
      store.appendEvent(current.workId, "revise-dispatched", {
        jobId: job.id, head: payload.head, number: payload.number, outboxKey: entry.key, failedJobId: payload.failedJobId,
      });
      this.log("info", "replacement revise job dispatched for a checkpointed work", {
        workId: current.workId, number: payload.number, head: payload.head, jobId: job.id, failedJobId: payload.failedJobId,
      });
    } finally {
      lock.release();
    }
  }

  /**
   * One GitHub read of a fallback push, bounded by the part of the fallback deadline it has left (rfcclub/anima#726).
   * A read still pending at the deadline is abandoned: it can neither extend the bound nor become the push's evidence,
   * so the whole check stays inside it however slow - or hung - GitHub is.
   */
  private boundedRead<T>(read: Promise<T>, deadline: number): Promise<T> {
    return this.bounded(read, deadline - this.now(), "GitHub read exceeded the fallback deadline");
  }

  /**
   * Bounds one GitHub read by `timeoutMs`. A read still pending at the bound is abandoned: it can neither extend the
   * bound nor become an answer, so the caller stays inside it however slow - or hung - GitHub is.
   */
  private bounded<T>(read: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    // A read the bound cannot cover is never started; the caller decides without it.
    if (timeoutMs <= 0) {
      read.catch(() => {});
      return Promise.reject(new Error(message));
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      // A deadline that only guards a read must never hold the process open.
      (timer as { unref?: () => void }).unref?.();
    });
    // The losing arm is dropped: a read that resolves after the bound is not evidence, and its rejection is not this
    // check's error. Attaching the handler here keeps a late rejection from surfacing as unhandled.
    read.catch(() => {});
    return Promise.race([read, bound]).finally(() => clearTimeout(timer));
  }

  private sleep(ms: number): Promise<void> {
    return this.deps.sleep ? this.deps.sleep(ms) : new Promise((resolve) => setTimeout(resolve, ms));
  }

  private log(level: "info" | "error", message: string, fields?: Record<string, unknown>): void {
    this.deps.log?.(level, message, fields);
  }
}

/** The outbox key and payload of the review operation for one head of a work's pull request. */
function reviewOperation(work: WorkRecord, number: number, head: string): { key: string; payload: { repo: string; number: number; head: string } } {
  return { key: `review:${work.workId}:${number}@${head}`, payload: { repo: work.repo, number, head } };
}

/**
 * The outbox key of the one replacement revision a checkpointed work gets per head (rfcclub/anima#762). Bound to the
 * prior job, so a second failure of the same job cannot queue a second replacement, and a later head gets its own.
 */
function replacementReviseKey(workId: string, head: string, failedJobId: string): string {
  return `revise-replace:${workId}@${head}:${failedJobId}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
