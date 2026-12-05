/**
 * Evidence, outbox and the review/revise cycle for castle works (anima #135, WL-4).
 *
 * `collectEvidence` is what the work handler calls when a session says it is done: it finds the pull request
 * on GitHub, checks it belongs to this work, records its head and queues the review. `tick` executes the
 * outbox and watches open pull requests. Every outward operation is keyed by work, pull request and head, and
 * stable keys go to Mesh as idempotency keys, so retries do not duplicate a review or revision. A returned
 * head may need a new review key when its earlier Mesh job can no longer run.
 */

import { createHash } from "node:crypto";
import { HIGH_PRIORITY, hasHighPriority } from "./priority";
import { baseForRepo } from "./config";
import { DEFAULT_REREVIEW_FIRST_DEADLINE_MS, DEFAULT_REREVIEW_SECOND_DEADLINE_MS, buildExhaustedNotice, buildOfferNotice, isNotifiablePullRequest, notifyStandingReviewers, pickResendReviewer, rereviewMessageId, rereviewNoticeKey, type RereviewNotify } from "./rereview";
import { anyCurrentChangeRequest, authorActorFor, fallbackHeadNotVisible, fallbackPushedHead, isActorMismatchBlock, isFallbackHeadBlock, checksGreen, decideAcceptance, readReviews, staleChangeRequests, standingChangeRequestLogins, verifyPullRequest, type WorkGitHub } from "./evidence";
import { chooseReviewers, type ReviewerAssignment, type ReviewerChoice } from "./review-assignees";
import type { MeshJobDetails } from "../mesh-jobs/client";
import type { Evidence } from "./consumer";
import type { PullRequestInfo, ReviewInfo, ReviewReading } from "./evidence";
import type { DispatchBinding, OutboxEntry, WorkRecord, WorkStore } from "./store";

/** Above start-work jobs (-10): a pull request that is waiting for its author is finished before new work starts. */
export const REVISE_PRIORITY = 0;

export interface MeshEnqueuer {
  enqueue(input: Record<string, unknown>): Promise<{ id: string }>;
  confirm(jobId: string): Promise<void>;
  /** Required by the legacy explicit operator retry when no pinned session is available. */
  getJob?(jobId: string): Promise<MeshJobDetails>;
  /**
   * Pin one producer and capability even if live presence rejoins. Normal review and revise dispatch require this
   * session; when it is absent or has no identity, the outbox entry stays pending. It remains optional for the legacy
   * explicit operator-retry fallback, which has separate validation.
   */
  retrySession?(): {
    /** The identity bound to that same capability. Missing identity makes retry validation fail closed. */
    enqueuer?: string;
    getJob(jobId: string): Promise<MeshJobDetails>;
    enqueue(input: Record<string, unknown>): Promise<{ id: string }>;
  };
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
  reviewers: Array<{ agent: string; meshId: string; login: string }>;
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
  retryBackoffMs: number;
}

export interface ReconcilerDeps {
  store: WorkStore;
  github: WorkGitHub;
  mesh: MeshEnqueuer;
  /** How a re-review notice leaves the host (rfcclub/anima#730); absent means no notices are sent. */
  notify?: RereviewNotify;
  config: ReconcilerConfig;
  now?: () => number;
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
}

const DAY_MS = 24 * 3_600_000;
const validHead = (head: unknown): head is string => typeof head === "string" && /^[a-f0-9]{40}$/i.test(head);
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

export class Reconciler {
  private readonly now: () => number;
  /** Head key → earliest time a merge may be attempted again after a failure. */
  private readonly mergeRetry = new Map<string, number>();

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
    if (!validHead(pr.headSha)) return { ok: false, reason: "pull request head unavailable" };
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
    const verified = { number: pr.number, head: pr.headSha, url: pr.url };
    if (!store.recordReviewHead(work, verified, false)) {
      // A concurrent observer may already have recorded this exact verified head and reopened review.
      const current = store.getWork(workId);
      const observedSameHead = work.state === "checkpointed" && work.prNumber === pr.number && work.prHead !== null &&
        work.prHead.toLowerCase() !== pr.headSha.toLowerCase() && current?.generation === work.generation &&
        current.state === "in-review" && current.prNumber === pr.number &&
        current.prHead?.toLowerCase() === pr.headSha.toLowerCase();
      if (!observedSameHead || !store.recordReviewHead(current, verified, false)) {
        return { ok: false, reason: "work changed while reading the pull request" };
      }
    }
    // A revision session's push is a head change too: the reviewers who asked on the earlier head are told here,
    // because the reconciler may never observe this head as a change (rfcclub/anima#730). A draft, closed or merged
    // pull request is never notified, even though `verifyPullRequest` accepts a merged one for settling.
    if (isNotifiablePullRequest(pr)) await this.notifyHeadChange(work, pr);
    return { ok: true, url: pr.url };
  }

  /** Watches open pull requests and runs the outbox. Safe to run again at any time. */
  async tick(): Promise<void> {
    for (const work of this.deps.store.listWorks()) {
      if (work.prNumber !== null && (work.state === "in-review" || work.state === "revising" || work.state === "checkpointed")) {
        try {
          await this.observe(work);
          await this.backfillReview(this.deps.store.getWork(work.workId) ?? work);
        } catch (error) {
          this.log("error", "work observation failed", { workId: work.workId, error: errorText(error) });
        }
      } else if (work.state === "blocked" && isActorMismatchBlock(work.blockedReason)) {
        try {
          await this.recheckActorMismatch(work);
        } catch (error) {
          this.log("error", "work actor re-check failed", { workId: work.workId, error: errorText(error) });
        }
      } else if (work.state === "blocked" && isFallbackHeadBlock(work.blockedReason)) {
        try {
          await this.recheckFallbackHead(work);
        } catch (error) {
          this.log("error", "work fallback head re-check failed", { workId: work.workId, error: errorText(error) });
        }
      }
    }
    await this.runOutbox();
    await this.escalateUnclaimedReviews();
  }

  private async observe(work: WorkRecord): Promise<void> {
    const { store, github } = this.deps;
    const pr = await github.pullRequest(work.repo, work.prNumber!);
    const current = store.getWork(work.workId);
    if (!current || current.generation !== work.generation || current.state !== work.state ||
        current.prNumber !== work.prNumber || current.prHead !== work.prHead) return;
    requirePullRequestState(pr);
    if (pr.number !== work.prNumber || !validHead(pr.headSha)) throw new Error("pull request head unavailable");
    if (pr.merged || pr.state !== "open") {
      await this.settle(work, pr);
      return;
    }
    const head = pr.headSha.toLowerCase();
    const moved = head !== work.prHead?.toLowerCase();
    if (work.state === "checkpointed" && !moved) return;
    if (moved) {
      // A different read can lag a recently verified fallback push. Do not replace the recorded head on one
      // conflicting observation; wait until the branch lookup corroborates the same open pull request and head.
      const branchPr = await github.findPullRequest(work.repo, work.branch);
      if (!branchPr || branchPr.number !== pr.number || branchPr.state !== "open" || branchPr.merged ||
          !validHead(branchPr.headSha) || branchPr.headSha.toLowerCase() !== head) {
        throw new Error("pull request head observations disagree; deferring reconciliation");
      }
    }
    if (!store.recordReviewHead(work, { number: pr.number, head, url: pr.url }, moved)) return;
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
    if (moved) return;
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
      const key = `revise:${work.workId}@${head}`;
      const inserted = store.enqueueOutbox({
        key, workId: work.workId, purpose: "revise",
        payload: { repo: work.repo, number: pr.number, head, reviews: live.map((r) => r.id), bindingVersion: 1 },
      });
      if (inserted) {
        store.setState(work.workId, "revising");
        store.appendEvent(work.workId, "changes-requested", { head: pr.headSha, reviews: live.map((r) => r.id) });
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

  /** A merged or closed pull request: accept, flag for reconciliation, or block. Only GitHub's state counts. */
  private async settle(work: WorkRecord, pr: PullRequestInfo): Promise<void> {
    const { store, github, config } = this.deps;
    const reviews = pr.merged ? await github.reviews(work.repo, work.prNumber!) : [];
    const authorActor = this.requireAuthorActor(work);
    const reviewerLogins = config.reviewers.map((r) => r.login);
    // Only a reviewer that was contacted about this head, with that contact confirmed delivered, and stayed silent
    // past the deadline is ignored; one that renewed its change request still stands (issue 731).
    const standing = pr.merged ? readReviews(reviews, { head: pr.headSha, authorActor, reviewerLogins }).standingChanges : [];
    const { ignored } = this.waivable(work.workId, pr.headSha, standing);
    const decision = decideAcceptance(pr, reviews, {
      head: pr.headSha, authorActor, reviewerLogins,
      // A merge that relied on an unanswered change request is accepted, not flagged for reconciliation (#731).
      ignored: ignored.map((review) => review.authorLogin),
    });
    if (decision.kind === "blocked") {
      store.settleObservedWork(work, { number: pr.number, head: pr.headSha }, decision);
    } else if (decision.kind === "accepted") {
      // The transport jobs are confirmed only now, and a failed confirmation is retried without re-running anything.
      store.settleObservedWork(work, { number: pr.number, head: pr.headSha }, { kind: "accepted", approvals: decision.approvals.map((r) => r.id) });
    }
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
      try {
        const status = await this.execute(entry);
        if (status === "deferred" || status === "handled") continue;
        store.completeOutbox(entry.key, status ?? "done");
      } catch (error) {
        store.retryOutbox(entry.key, this.now() + this.deps.config.retryBackoffMs, errorText(error));
        this.log("error", "outbox operation failed; will retry", { key: entry.key, error: errorText(error) });
      }
    }
  }

  private async execute(entry: OutboxEntry): Promise<"superseded" | "deferred" | "handled" | undefined> {
    const { mesh, config, store } = this.deps;
    const work = store.getWork(entry.workId);
    if (!work) return;
    const eventSeq = store.listEvents(work.workId).at(-1)?.seq ?? 0;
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
    // A paused work may be resumed by an operator; keep its outbox item without dispatching it.
    if (work.state === "blocked") return "deferred";
    // An accepted work no longer needs any outstanding review or revision requests.
    if (work.state === "accepted") return "superseded";
    const payload = entry.payload as {
      repo: string; number: number; head: string; failedJobId?: string; reviewers?: string[];
      bindingVersion?: number; dispatchBinding?: DispatchBinding | null; previousBinding?: DispatchBinding;
      previousDispatchKey?: string; previousUnknown?: boolean; previousUnsent?: boolean;
      assignment?: ReviewerAssignment[]; skipped?: ReviewerAssignment[];
      exclude?: string[]; excludeReasons?: Record<string, string>;
      idempotencyKey?: string; slots?: number;
    };
    const retry = entry.purpose === "revise" && entry.key.startsWith("revise-retry:");
    if (!retry) {
      const pr = await this.deps.github.pullRequest(payload.repo, payload.number);
      requirePullRequestState(pr);
      if (pr.number !== payload.number || !validHead(pr.headSha)) throw new Error("pull request head unavailable");
      const current = store.getWork(work.workId);
      if (current?.state === "blocked") return "deferred";
      if (pr.state !== "open" || pr.merged || current?.prNumber !== payload.number ||
          current.prHead?.toLowerCase() !== payload.head.toLowerCase()) return "superseded";
      if (pr.headSha.toLowerCase() !== payload.head.toLowerCase()) return "deferred";
    }
    const target = { repo: payload.repo, kind: "pr", number: payload.number, headSha: payload.head };
    const expiresAt = this.now() + DAY_MS;
    if (entry.purpose === "review") {
      // The reviewers to ask are chosen by readiness, not left to a claim race over every configured reviewer
      // (rfcclub/anima#736). Nobody free means no job: the pending entry is retried on the next slide.
      const slots = payload.slots ?? Math.min(2, config.reviewers.length);
      let expectedPayload = payload;
      // The choice is bound to this operation before Mesh is asked: the idempotency key is the same on every
      // attempt, so a retry must send the list the first attempt may already have delivered, never a fresh one.
      const persisted = payload.assignment ?? [];
      const choice: ReviewerChoice = persisted.length > 0
        ? { chosen: persisted, skipped: payload.skipped ?? [] }
        : await this.chooseReviewers(work, payload, payload.exclude ?? [], payload.excludeReasons ?? {});
      const chosen = choice.chosen.map((assignment) => assignment.meshId);
      if (chosen.length === 0) throw new Error("no reviewer is free to review this head yet");
      if (persisted.length === 0) {
        if ((payload.dispatchBinding ?? payload.previousBinding) && !(payload.dispatchBinding ?? payload.previousBinding)?.jobId) {
          throw new Error("review deferred: prior reviewer assignment is unavailable");
        }
        const updated = { ...payload, assignment: choice.chosen, skipped: choice.skipped };
        if (!store.setOutboxPayload(entry.key, payload, updated)) {
          return "deferred";
        }
        expectedPayload = updated;
      }
      const high = await this.highPriority(payload.repo, payload.number);
      const recordReview = (binding: DispatchBinding, assignment?: ReviewerChoice): "handled" | "deferred" =>
        store.completeVerifiedReview({
          expected: work, eventSeq, key: entry.key, target: payload, expectedPayload, binding, assignment,
          authorMeshId: config.authorMeshIdByAgent?.[work.author] ?? config.authorMeshIds[0] ?? null,
          authorLogin: this.authorActorFor(work),
        }) ? "handled" : "deferred";
      const priorChoice = (job: MeshJobDetails): ReviewerChoice | undefined => {
        const eligible = job.eligible ?? [];
        return persisted.length > 0 && eligible.length === chosen.length && eligible.every((id, i) => id === chosen[i])
          ? choice : undefined;
      };
      const disposition = await this.dispatchDisposition(work, payload);
      if (disposition !== "current") return disposition;
      const input = {
        type: "review", target, slots: Math.min(slots, chosen.length), eligible: chosen,
        excluded: config.authorMeshIds, ...(high ? { priority: HIGH_PRIORITY } : {}), expiresAt,
      };
      if (payload.bindingVersion !== 1 || payload.previousUnknown) {
        throw new Error("review deferred: legacy dispatch origin is unknown; investigation required");
      }
      const port = requireDispatchSession(mesh);
      let stored = payload.dispatchBinding ?? undefined;
      let binding = stored ?? payload.previousBinding;
      const returning = !!payload.previousDispatchKey;
      const isReturn = returning && !payload.previousUnsent;
      if (!binding && isReturn) throw new Error("review deferred: prior dispatch binding is unavailable");
      if (!binding) {
        binding = { version: 1, producer: port.enqueuer, key: payload.idempotencyKey ?? `review:work:${work.workId}:${payload.number}@${payload.head}` };
      }
      validateDispatchBinding(binding, port.enqueuer);
      if (returning) {
        // A head can have several review jobs after backfill. Checking just the latest one could replace it while an
        // earlier job is still running or claimable. Unknown history must defer too; it cannot prove there is no job.
        const seen = new Set<string>();
        for (const old of store.listOutbox(work.workId)) {
          if (old.key === entry.key || old.purpose !== "review") continue;
          const priorPayload = old.payload as {
            number?: number; head?: string; bindingVersion?: number; previousUnknown?: boolean;
            dispatchBinding?: DispatchBinding; previousBinding?: DispatchBinding;
          } | null;
          if (priorPayload?.number !== payload.number || priorPayload.head?.toLowerCase() !== payload.head.toLowerCase()) continue;
          if (priorPayload.bindingVersion !== 1 || priorPayload.previousUnknown) {
            throw new Error("review deferred: an earlier dispatch origin is unknown");
          }
          const bindings = [priorPayload.dispatchBinding, priorPayload.previousBinding].filter((item): item is DispatchBinding => !!item);
          if (bindings.length === 0 && old.status === "done") {
            throw new Error("review deferred: an earlier completed dispatch has no binding");
          }
          for (const other of bindings) {
            validateDispatchBinding(other, port.enqueuer);
            if (other.key === binding.key) {
              if (other.jobId && binding.jobId && other.jobId !== binding.jobId) {
                throw new Error("review deferred: a dispatch key has inconsistent job IDs");
              }
              // The ordinary return path inspects its current binding below. A previously-unsent latest row may
              // reuse an older key, so inspect that older job here before treating the send as a fresh operation.
              if (isReturn || !other.jobId) continue;
            }
            if (!other.jobId) throw new Error("review deferred: an earlier dispatch has no recorded job ID");
            if (seen.has(other.jobId)) continue;
            seen.add(other.jobId);
            const earlier = await port.getJob(other.jobId);
            validateDispatchJob(earlier, other, "review", payload);
            const usable = usableReviewJob(earlier, this.now());
            if (earlier.state === "queued" && usable) {
              throw new Error(`review deferred: earlier job ${other.jobId} can still be claimed`);
            }
          }
        }
      }
      if (!stored) {
        if (!store.setDispatchBinding(entry.key, undefined, binding)) return "deferred";
        expectedPayload = { ...expectedPayload, dispatchBinding: binding };
        stored = binding;
      }

      // A missing ID is safe to resolve only with the recorded producer and the same Mesh store.
      if (!binding.jobId) {
        const sent = await port.enqueue({ ...input, idempotencyKey: binding.key });
        if (typeof sent.id !== "string" || !sent.id) throw new Error("review deferred: Mesh job ID unavailable");
        const withId: DispatchBinding = { ...binding, jobId: sent.id };
        if (!store.setDispatchBinding(entry.key, binding, withId, true)) throw new Error("review deferred: dispatch binding changed");
        expectedPayload = { ...expectedPayload, dispatchBinding: withId };
        binding = withId;
        stored = withId;
        if (!isReturn) return recordReview(withId, choice);
      } else if (!isReturn) {
        const existing = await port.getJob(binding.jobId);
        validateDispatchJob(existing, binding, "review", payload);
        return recordReview(binding, priorChoice(existing));
      }

      const prior = await port.getJob(binding.jobId!);
      validateDispatchJob(prior, binding, "review", payload);
      let usable = usableReviewJob(prior, this.now());
      if (prior.state === "reported" || prior.state === "completed" ||
          prior.claims.filter((claim) => claim.state === "reported").length >= prior.slots) {
        const reading = readReviews(await this.deps.github.reviews(payload.repo, payload.number), {
          head: payload.head, authorActor: this.requireAuthorActor(work), reviewerLogins: config.reviewers.map((reviewer) => reviewer.login),
        });
        usable = reading.approvals.length > 0 || reading.standingChanges.length > 0;
      }

      // The head or work may have changed while the gateway answered.
      const pr = await this.deps.github.pullRequest(payload.repo, payload.number);
      requirePullRequestState(pr);
      if (pr.number !== payload.number || !validHead(pr.headSha)) throw new Error("pull request head unavailable");
      const current = store.getWork(work.workId);
      if (current?.state === "blocked") return "deferred";
      if (pr.state !== "open" || pr.merged || !current || current.generation !== work.generation || current.state !== work.state ||
          current.prNumber !== payload.number || current.prHead?.toLowerCase() !== payload.head.toLowerCase()) return "superseded";
      if (pr.headSha.toLowerCase() !== payload.head.toLowerCase()) return "deferred";
      if (usable) return recordReview(binding, priorChoice(prior));
      const firstReplacement = `review:work:${entry.key.slice("review:".length)}`;
      const replacementKey = payload.dispatchBinding == null ? firstReplacement
        : `${firstReplacement}:after:${createHash("sha256").update(binding.key).digest("hex").slice(0, 24)}`;
      const replacement: DispatchBinding = { version: 1, producer: port.enqueuer, key: replacementKey };
      if (!store.setDispatchBinding(entry.key, stored, replacement)) return "deferred";
      expectedPayload = { ...expectedPayload, dispatchBinding: replacement };
      const sent = await port.enqueue({ ...input, idempotencyKey: replacement.key });
      if (typeof sent.id !== "string" || !sent.id) throw new Error("review deferred: Mesh job ID unavailable");
      const withId = { ...replacement, jobId: sent.id };
      if (!store.setDispatchBinding(entry.key, replacement, withId, true)) {
        throw new Error("review deferred: replacement binding changed");
      }
      expectedPayload = { ...expectedPayload, dispatchBinding: withId };
      return recordReview(withId, choice);
    } else if (entry.purpose === "revise") {
      const pinned = config.authorMeshIdByAgent?.[work.author];
      if (config.authorMeshIdByAgent && !pinned) throw new Error("revise refused: the work's author has no mesh ID");
      const reviseEligible = pinned ? [pinned] : config.authorMeshIds;
      const session = retry ? mesh.retrySession?.() : requireDispatchSession(mesh);
      if (retry && config.authorMeshIdByAgent && !session) {
        throw new Error("retry refused: the producer identity cannot be pinned");
      }
      if (session && (typeof session.enqueuer !== "string" || !session.enqueuer || session.enqueuer.trim() !== session.enqueuer)) {
        throw new Error("retry refused: the producer identity is missing");
      }
      const port = session ?? mesh;
      // Read before the validation below: its final state check must stay the last remote read before the enqueue.
      const high = await this.highPriority(payload.repo, payload.number);
      if (!retry) {
        const disposition = await this.dispatchDisposition(work, payload);
        if (disposition !== "current") return disposition;
      }
      if (retry) {
        if (work.state !== "checkpointed" || work.repo !== payload.repo || work.prNumber !== payload.number ||
            !work.prHead || work.prHead.toLowerCase() !== payload.head.toLowerCase()) {
          throw new Error("retry refused: work state or recorded PR head changed");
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
        if (reviseEligible.length !== 1 || !author || old.id !== payload.failedJobId || old.type !== "revise" ||
            !enqueuer || old.enqueuer.toLowerCase() !== enqueuer.toLowerCase() ||
            !["queued", "expired"].includes(old.state) || old.slots !== 1 ||
            old.target.repo.toLowerCase() !== work.repo.toLowerCase() || old.target.kind !== "pr" ||
            old.target.number !== payload.number || old.target.headSha?.toLowerCase() !== payload.head.toLowerCase() ||
            old.workRef !== `${work.workId}.${work.approvedDigest.slice(0, 12)}` ||
            !Array.isArray(old.eligible) || old.eligible.length !== 1 || !matchesAuthor(old.eligible[0]!) ||
            !Array.isArray(old.claims) || old.claims.some((claim) => !matchesAuthor(claim.worker) ||
              !["failed", "lost", "released"].includes(claim.state)) ||
            !old.claims.some((claim) => matchesAuthor(claim.worker) && claim.state === "failed")) {
          throw new Error("retry refused: prior job is not the failed, single-author revision");
        }
        // An operator or another supervisor can change the work while the remote checks are in flight.
        const current = store.getWork(work.workId);
        if (!current || current.state !== "checkpointed" || current.generation !== work.generation ||
            current.prHead?.toLowerCase() !== payload.head.toLowerCase() || current.prNumber !== payload.number) {
          throw new Error("retry refused: work changed during validation");
        }
      }
      const input = {
        type: "revise", target, slots: 1, eligible: reviseEligible, priority: high ? HIGH_PRIORITY : REVISE_PRIORITY, expiresAt,
        workRef: `${work.workId}.${work.approvedDigest.slice(0, 12)}`,
      };
      const recordRevise = (jobId: string) => {
        if (!jobId) throw new Error("revise deferred: Mesh job ID unavailable");
        const recorded = store.listEvents(work.workId).some((event) => {
          const detail = event.detail as { jobId?: string; head?: string } | null;
          return event.kind === "revise-dispatched" && detail?.jobId === jobId &&
            detail.head?.toLowerCase() === payload.head.toLowerCase();
        });
        if (!recorded) store.appendEvent(work.workId, "revise-dispatched", {
          jobId, head: payload.head, number: payload.number,
        });
      };
      if (retry) {
        const sent = await port.enqueue({ ...input, idempotencyKey: entry.key });
        recordRevise(sent.id);
        return;
      }
      if (payload.bindingVersion !== 1) throw new Error("revise deferred: legacy dispatch origin is unknown; investigation required");
      const pinnedPort = requireDispatchSessionIdentity(session);
      let binding = payload.dispatchBinding ?? undefined;
      if (!binding) {
        binding = { version: 1, producer: pinnedPort.enqueuer, key: `revise:work:${work.workId}@${payload.head}` };
        if (!store.setDispatchBinding(entry.key, undefined, binding)) return "deferred";
      }
      validateDispatchBinding(binding, pinnedPort.enqueuer);
      const readAndRecord = async (pinned: DispatchBinding) => {
        if (!pinned.jobId) throw new Error("revise deferred: Mesh job ID unavailable");
        const previous = await pinnedPort.getJob(pinned.jobId);
        validateDispatchJob(previous, pinned, "revise", payload);
        if (previous.workRef !== input.workRef || !Array.isArray(previous.claims) ||
            !["queued", "reported", "completed", "expired"].includes(previous.state)) {
          throw new Error("revise deferred: previous Mesh job is inconsistent");
        }
        return store.completeVerifiedRevision(work, entry.key, payload, pinned) ? "handled" : "deferred";
      };
      if (binding.jobId) {
        return await readAndRecord(binding);
      }
      const sent = await pinnedPort.enqueue({ ...input, idempotencyKey: binding.key });
      if (typeof sent.id !== "string" || !sent.id) throw new Error("revise deferred: Mesh job ID unavailable");
      const withId = { ...binding, jobId: sent.id };
      if (!store.setDispatchBinding(entry.key, binding, withId, true)) {
        throw new Error("revise deferred: dispatch binding changed");
      }
      return await readAndRecord(withId);
    }
  }

  /** Last observed head and local work fence before a normal dispatch, after priority lookup. */
  private async dispatchDisposition(work: WorkRecord, target: { repo: string; number: number; head: string }): Promise<"current" | "superseded" | "deferred"> {
    const pr = await this.deps.github.pullRequest(target.repo, target.number);
    requirePullRequestState(pr);
    if (pr.number !== target.number || !validHead(pr.headSha)) throw new Error("pull request head unavailable");
    const current = this.deps.store.getWork(work.workId);
    if (current?.state === "blocked") return "deferred";
    const valid = pr.state === "open" && !pr.merged && !!current && current.repo === target.repo &&
      current.generation === work.generation && current.state === work.state &&
      current.prNumber === target.number && current.prHead?.toLowerCase() === target.head.toLowerCase();
    if (!valid) return "superseded";
    return pr.headSha.toLowerCase() === target.head.toLowerCase() ? "current" : "deferred";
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
        // job due and polled on every tick (rfcclub/anima#730).
        const pr = await github.pullRequest(job.repo, job.number);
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
        this.log("error", "unclaimed review check failed; will retry", { jobId: job.jobId, error: errorText(error) });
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
    payload: { number: number; slots?: number },
    exclude: Iterable<string> = [],
    excludeReasons: Record<string, string> = {},
  ): Promise<ReviewerChoice> {
    const { github, config } = this.deps;
    const authorActor = this.requireAuthorActor(work);
    const reviews = await github.reviews(work.repo, payload.number);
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
      ...(this.deps.random ? { random: this.deps.random } : {}),
    });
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
    // Read after observe: a pull request that this same slide merged or closed is no longer under review, so a dead
    // claim on its job needs no replacement (rfcclub/anima#737 review).
    if (work.state !== "in-review" && work.state !== "revising") return;
    if (work.prHead === null || work.prNumber === null || !mesh.getJob) return;
    // A returned head may already be reconciling a prior job. Let that decision finish before backfilling.
    if (store.listOutbox(work.workId).some((item) => {
      const target = item.payload as { number?: number; head?: string } | null;
      return item.purpose === "review" && item.status === "pending" &&
        target?.number === work.prNumber && target.head?.toLowerCase() === work.prHead?.toLowerCase();
    })) return;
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
      if (!Array.isArray(job.eligible) || !Array.isArray(job.claims)) {
        this.log("error", "a review job has unreadable claims; no backfill this slide", { workId: work.workId, jobId: detail.jobId });
        return;
      }
      const active = job.claims.find((claim) => claim.state === "active");
      if (active) {
        this.log("info", "a review job still has an active claim; no backfill this slide", {
          workId: work.workId, jobId: detail.jobId, worker: active.worker, state: active.state,
        });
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
    const inserted = store.enqueueReviewBackfill(work, {
      key: replacementKey,
      payload: {
        repo: work.repo, number: first.number, head: first.head, slots: replaceable.length,
        exclude, excludeReasons, idempotencyKey: replacementKey, bindingVersion: 1,
      },
    });
    if (!inserted) return;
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
   * One GitHub read of a fallback push, bounded by the part of the fallback deadline it has left (rfcclub/anima#726).
   * A read still pending at the deadline is abandoned: it can neither extend the bound nor become the push's evidence,
   * so the whole check stays inside it however slow - or hung - GitHub is.
   */
  private boundedRead<T>(read: Promise<T>, deadline: number): Promise<T> {
    const remaining = deadline - this.now();
    // A read the bound cannot cover is never started; the push is decided without it.
    if (remaining <= 0) {
      read.catch(() => {});
      return Promise.reject(new Error("GitHub read exceeded the fallback deadline"));
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("GitHub read exceeded the fallback deadline")), remaining);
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

function requirePullRequestState(pr: PullRequestInfo): void {
  if (!pr || (pr.state !== "open" && pr.state !== "closed") || typeof pr.merged !== "boolean" ||
      (pr.state === "open" && pr.merged)) {
    throw new Error("pull request state unavailable");
  }
}

type DispatchSession = NonNullable<ReturnType<NonNullable<MeshEnqueuer["retrySession"]>>> & { enqueuer: string };

function requireDispatchSessionIdentity(session: ReturnType<NonNullable<MeshEnqueuer["retrySession"]>> | undefined): DispatchSession {
  if (!session || typeof session.enqueuer !== "string" || !session.enqueuer ||
      session.enqueuer.trim() !== session.enqueuer || typeof session.getJob !== "function" ||
      typeof session.enqueue !== "function") {
    throw new Error("dispatch deferred: producer identity cannot be pinned");
  }
  return session as DispatchSession;
}

function requireDispatchSession(mesh: MeshEnqueuer): DispatchSession {
  return requireDispatchSessionIdentity(mesh.retrySession?.());
}

function validateDispatchBinding(binding: DispatchBinding, producer: string): void {
  if (!binding || binding.version !== 1 || typeof binding.producer !== "string" || !binding.producer ||
      binding.producer.trim() !== binding.producer || typeof binding.key !== "string" || !binding.key ||
      (binding.jobId !== undefined && (typeof binding.jobId !== "string" || !binding.jobId))) {
    throw new Error("dispatch deferred: stored dispatch binding is invalid");
  }
  if (binding.producer !== producer) throw new Error("dispatch deferred: Mesh producer changed");
}

function validateDispatchJob(
  job: MeshJobDetails, binding: DispatchBinding, type: "review" | "revise",
  target: { repo: string; number: number; head: string },
): void {
  if (!job || job.id !== binding.jobId || job.enqueuer !== binding.producer || job.type !== type ||
      !job.target || typeof job.target.repo !== "string" || job.target.repo.toLowerCase() !== target.repo.toLowerCase() ||
      job.target.kind !== "pr" || job.target.number !== target.number ||
      typeof job.target.headSha !== "string" || job.target.headSha.toLowerCase() !== target.head.toLowerCase()) {
    throw new Error(`${type} deferred: previous Mesh job identity is inconsistent`);
  }
}

/** A job with an active or claimable reviewer can still serve this head; unknown data fails closed. */
function usableReviewJob(job: MeshJobDetails, now: number): boolean {
  if (!["queued", "reported", "completed", "expired"].includes(job.state) ||
      !Number.isFinite(job.expiresAt) || !Number.isSafeInteger(job.slots) || job.slots < 1 ||
      !Array.isArray(job.eligible) ||
      !job.eligible.every((worker) => typeof worker === "string") ||
      !Array.isArray(job.excluded) || !job.excluded.every((worker) => typeof worker === "string") ||
      !Array.isArray(job.claims) || job.claims.some((claim) =>
        typeof claim.worker !== "string" || !["active", "reported", "failed", "lost", "released"].includes(claim.state))) {
    throw new Error("review return deferred: prior Mesh job has unknown state");
  }
  const activeClaim = job.claims.find((claim) => claim.state === "active");
  const reported = job.claims.filter((claim) => claim.state === "reported").length;
  // Any active claimant can still be working, even if the job snapshot is inconsistent.
  if (activeClaim) {
    throw new Error(`review return deferred: prior active claim from ${JSON.stringify(activeClaim.worker)} (state=${activeClaim.state})`);
  }
  if (job.state === "reported" || job.state === "completed") return true;
  // Mesh reads the job and its claims separately; all slots may report between those reads.
  if (reported >= job.slots) return true;
  if (job.state === "expired" || job.expiresAt <= now) {
    return false;
  }
  const excluded = new Set(job.excluded.map((worker) => worker.toLowerCase()));
  const eligible = job.eligible.map((worker) => worker.toLowerCase()).filter((worker) => !excluded.has(worker));
  const consumed = new Set(job.claims.filter((claim) => ["active", "reported", "failed"].includes(claim.state))
    .map((claim) => claim.worker.toLowerCase()));
  return eligible.some((worker) => !consumed.has(worker));
}

/** The outbox key and payload of the review operation for one head of a work's pull request. */
function reviewOperation(work: WorkRecord, number: number, head: string): { key: string; payload: { repo: string; number: number; head: string; bindingVersion: 1 } } {
  return { key: `review:${work.workId}:${number}@${head}`, payload: { repo: work.repo, number, head, bindingVersion: 1 } };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
