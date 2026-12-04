/**
 * Evidence, outbox and the review/revise cycle for castle works (anima #135, WL-4).
 *
 * `collectEvidence` is what the work handler calls when a session says it is done: it finds the pull request
 * on GitHub, checks it belongs to this work, records its head and queues the review. `tick` executes the
 * outbox and watches open pull requests. Every outward operation is keyed by work, pull request and head, and
 * the same key goes to Mesh as the idempotency key, so a crash or a lost response at any point leaves one
 * review job per head and one revise job per head.
 */

import { HIGH_PRIORITY, hasHighPriority } from "./priority";
import { baseForRepo } from "./config";
import { DEFAULT_REREVIEW_FIRST_DEADLINE_MS, DEFAULT_REREVIEW_SECOND_DEADLINE_MS, buildExhaustedNotice, buildOfferNotice, isNotifiablePullRequest, notifyStandingReviewers, pickResendReviewer, rereviewMessageId, rereviewNoticeKey, type RereviewNotify } from "./rereview";
import { anyCurrentChangeRequest, authorActorFor, isActorMismatchBlock, checksGreen, decideAcceptance, readReviews, verifyPullRequest, type WorkGitHub } from "./evidence";
import type { MeshJobDetails } from "../mesh-jobs/client";
import type { Evidence } from "./consumer";
import type { PullRequestInfo, ReviewInfo } from "./evidence";
import type { OutboxEntry, WorkRecord, WorkStore } from "./store";

/** Above start-work jobs (-10): a pull request that is waiting for its author is finished before new work starts. */
export const REVISE_PRIORITY = 0;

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
  log?: (level: "info" | "error", message: string, fields?: Record<string, unknown>) => void;
}

const DAY_MS = 24 * 3_600_000;

export class Reconciler {
  private readonly now: () => number;
  /** Head key → earliest time a merge may be attempted again after a failure. */
  private readonly mergeRetry = new Map<string, number>();

  constructor(private readonly deps: ReconcilerDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Verified pull request evidence for a session that claims to be done; records it and queues the review. */
  async collectEvidence(workId: string, options: { revise?: boolean; guard?: () => void | Promise<void> } = {}): Promise<Evidence> {
    const { store, github, config } = this.deps;
    const work = store.getWork(workId);
    if (!work) return { ok: false, reason: "unknown work" };
    const pr = await github.findPullRequest(work.repo, work.branch);
    // A writer whose lease or generation went while GitHub answered must not record the PR or queue a review.
    await options.guard?.();
    if (!pr) return { ok: false, reason: `no pull request from branch ${work.branch}` };
    const authorActor = this.authorActorFor(work);
    if (!authorActor) return { ok: false, reason: `the work's author ${work.author} has no GitHub actor` };
    const verdict = verifyPullRequest(work, pr, { base: baseForRepo(config.repoBases, config.base, work.repo), authorActor });
    if (!verdict.ok) return { ok: false, reason: verdict.reason };
    // Decided by the kind of session that ran, not by the work's state: closing the session has already moved
    // the state on from `revising` by the time the evidence is collected.
    if (options.revise && work.prHead && pr.headSha.toLowerCase() === work.prHead.toLowerCase()) {
      return { ok: false, reason: "no new commit since the review that asked for changes" };
    }
    store.recordPullRequest(workId, { number: pr.number, head: pr.headSha, url: pr.url });
    this.queueReview(work, pr.number, pr.headSha);
    // A revision session's push is a head change too: the reviewers who asked on the earlier head are told here,
    // because the reconciler may never observe this head as a change (rfcclub/anima#730). A draft, closed or merged
    // pull request is never notified, even though `verifyPullRequest` accepts a merged one for settling.
    if (isNotifiablePullRequest(pr)) await this.notifyHeadChange(work, pr);
    return { ok: true, url: pr.url };
  }

  /** Watches open pull requests and runs the outbox. Safe to run again at any time. */
  async tick(): Promise<void> {
    for (const work of this.deps.store.listWorks()) {
      if ((work.state === "in-review" || work.state === "revising") && work.prNumber !== null) {
        try {
          await this.observe(work);
        } catch (error) {
          this.log("error", "work observation failed", { workId: work.workId, error: errorText(error) });
        }
      } else if (work.state === "blocked" && isActorMismatchBlock(work.blockedReason)) {
        try {
          await this.recheckActorMismatch(work);
        } catch (error) {
          this.log("error", "work actor re-check failed", { workId: work.workId, error: errorText(error) });
        }
      }
    }
    await this.runOutbox();
    await this.escalateUnclaimedReviews();
  }

  private async observe(work: WorkRecord): Promise<void> {
    const { store, github, config } = this.deps;
    const pr = await github.pullRequest(work.repo, work.prNumber!);
    if (pr.merged || pr.state !== "open") {
      await this.settle(work, pr);
      return;
    }
    if (work.prHead && pr.headSha.toLowerCase() !== work.prHead.toLowerCase()) {
      store.recordPullRequest(work.workId, { number: pr.number, head: pr.headSha, url: pr.url });
      store.setState(work.workId, "in-review");
      this.queueReview(work, pr.number, pr.headSha);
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
    if (work.state !== "in-review") return;
    const authorActor = this.requireAuthorActor(work);
    const reviews = await loadReviews();
    const reviewerLogins = config.reviewers.map((r) => r.login);
    const reading = readReviews(reviews, { head: pr.headSha, authorActor, reviewerLogins });
    // A listed outside reviewer can ask for changes (it starts a revise) but never approves for the merge.
    const standingChanges = (config.externalReviewers?.length ?? 0) > 0
      ? readReviews(reviews, { head: pr.headSha, authorActor, reviewerLogins: [...reviewerLogins, ...config.externalReviewers!] }).standingChanges
      : reading.standingChanges;
    if (standingChanges.length > 0) {
      const key = `revise:${work.workId}@${pr.headSha}`;
      const inserted = store.enqueueOutbox({
        key, workId: work.workId, purpose: "revise",
        payload: { repo: work.repo, number: pr.number, head: pr.headSha, reviews: standingChanges.map((r) => r.id) },
      });
      if (inserted) {
        store.setState(work.workId, "revising");
        store.appendEvent(work.workId, "changes-requested", { head: pr.headSha, reviews: standingChanges.map((r) => r.id) });
      }
      return;
    }
    const externalChange = anyCurrentChangeRequest(reviews, { head: pr.headSha, authorActor });
    if (externalChange) {
      this.log("info", "work merge blocked by a standing change request", {
        workId: work.workId, number: pr.number, reviewer: externalChange.authorLogin,
      });
      return;
    }
    await this.maybeMerge(work, pr, reading.approvals);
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
    this.mergeRetry.set(key, this.now() + 5 * 60_000);
    try {
      await github.merge(work.repo, pr.number, pr.headSha);
      store.appendEvent(work.workId, "merge-requested", {
        number: pr.number, head: pr.headSha, approvals: approvals.map((r) => r.id),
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
    const decision = decideAcceptance(pr, reviews, {
      head: pr.headSha, authorActor: this.requireAuthorActor(work), reviewerLogins: config.reviewers.map((r) => r.login),
    });
    if (decision.kind === "blocked") {
      store.setState(work.workId, "blocked", decision.reason);
      store.appendEvent(work.workId, "not-accepted", { reason: decision.reason, number: pr.number });
    } else if (decision.kind === "accepted") {
      store.setState(work.workId, "accepted");
      store.appendEvent(work.workId, "accepted", { number: pr.number, head: pr.headSha, approvals: decision.approvals.map((r) => r.id) });
      const jobIds = store.listEvents(work.workId)
        .filter((event) => event.kind === "job-reported")
        .map((event) => (event.detail as { jobId?: string }).jobId)
        .filter((id): id is string => typeof id === "string");
      // The transport jobs are confirmed only now, and a failed confirmation is retried without re-running anything.
      store.enqueueOutbox({ key: `confirm:${work.workId}`, workId: work.workId, purpose: "confirm", payload: { jobIds: [...new Set(jobIds)] } });
    }
  }

  private queueReview(work: WorkRecord, number: number, head: string): void {
    this.deps.store.enqueueOutbox({ ...reviewOperation(work, number, head), workId: work.workId, purpose: "review" });
  }

  private async runOutbox(): Promise<void> {
    const { store } = this.deps;
    for (const entry of store.dueOutbox(this.now())) {
      try {
        await this.execute(entry);
        store.completeOutbox(entry.key);
      } catch (error) {
        store.retryOutbox(entry.key, this.now() + this.deps.config.retryBackoffMs, errorText(error));
        this.log("error", "outbox operation failed; will retry", { key: entry.key, error: errorText(error) });
      }
    }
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
    const payload = entry.payload as { repo: string; number: number; head: string; failedJobId?: string; reviewers?: string[] };
    const target = { repo: payload.repo, kind: "pr", number: payload.number, headSha: payload.head };
    const expiresAt = this.now() + DAY_MS;
    if (entry.purpose === "review") {
      const high = await this.highPriority(payload.repo, payload.number);
      const job = await mesh.enqueue({
        type: "review", target, slots: Math.min(2, config.reviewers.length), eligible: config.reviewers.map((r) => r.meshId),
        excluded: config.authorMeshIds, ...(high ? { priority: HIGH_PRIORITY } : {}),
        expiresAt, idempotencyKey: `review:work:${work.workId}:${payload.number}@${payload.head}`,
      });
      // The entry is done once the job is handed over; the job itself is watched until a reviewer claims it.
      store.recordRereviewJob({
        jobId: job.id, repo: payload.repo, number: payload.number, head: payload.head,
        authorMeshId: config.authorMeshIdByAgent?.[work.author] ?? config.authorMeshIds[0] ?? null,
        authorLogin: this.authorActorFor(work),
      });
    } else if (entry.purpose === "revise") {
      const pinned = config.authorMeshIdByAgent?.[work.author];
      if (config.authorMeshIdByAgent && !pinned) throw new Error("revise refused: the work's author has no mesh ID");
      const reviseEligible = pinned ? [pinned] : config.authorMeshIds;
      const retry = entry.key.startsWith("revise-retry:");
      const session = retry ? mesh.retrySession?.() : undefined;
      if (retry && config.authorMeshIdByAgent && !session) {
        throw new Error("retry refused: the producer identity cannot be pinned");
      }
      if (session && (typeof session.enqueuer !== "string" || !session.enqueuer || session.enqueuer.trim() !== session.enqueuer)) {
        throw new Error("retry refused: the producer identity is missing");
      }
      const port = session ?? mesh;
      // Read before the validation below: its final state check must stay the last remote read before the enqueue.
      const high = await this.highPriority(payload.repo, payload.number);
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
      await port.enqueue({
        type: "revise", target, slots: 1, eligible: reviseEligible, priority: high ? HIGH_PRIORITY : REVISE_PRIORITY, expiresAt,
        workRef: `${work.workId}.${work.approvedDigest.slice(0, 12)}`,
        idempotencyKey: retry ? entry.key : `revise:work:${work.workId}@${payload.head}`,
      });
    }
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

  private log(level: "info" | "error", message: string, fields?: Record<string, unknown>): void {
    this.deps.log?.(level, message, fields);
  }
}

/** The outbox key and payload of the review operation for one head of a work's pull request. */
function reviewOperation(work: WorkRecord, number: number, head: string): { key: string; payload: { repo: string; number: number; head: string } } {
  return { key: `review:${work.workId}:${number}@${head}`, payload: { repo: work.repo, number, head } };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
