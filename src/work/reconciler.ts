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
import { anyCurrentChangeRequest, authorActorFor, isActorMismatchBlock, checksGreen, decideAcceptance, readReviews, verifyPullRequest, type WorkGitHub } from "./evidence";
import type { MeshJobDetails } from "../mesh-jobs/client";
import type { Evidence } from "./consumer";
import type { PullRequestInfo, ReviewInfo } from "./evidence";
import type { DispatchBinding, OutboxEntry, WorkRecord, WorkStore } from "./store";

/** Above start-work jobs (-10): a pull request that is waiting for its author is finished before new work starts. */
export const REVISE_PRIORITY = 0;

export interface MeshEnqueuer {
  enqueue(input: Record<string, unknown>): Promise<{ id: string }>;
  confirm(jobId: string): Promise<void>;
  /** Required by the legacy explicit operator retry when no pinned session is available. */
  getJob?(jobId: string): Promise<MeshJobDetails>;
  /** Pin one producer and capability for reads and dispatch, even if the live presence rejoins. */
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
  /** Outside reviewers whose standing change request starts a revise; never counted as approvals. */
  externalReviewers?: string[];
  retryBackoffMs: number;
}

export interface ReconcilerDeps {
  store: WorkStore;
  github: WorkGitHub;
  mesh: MeshEnqueuer;
  config: ReconcilerConfig;
  now?: () => number;
  log?: (level: "info" | "error", message: string, fields?: Record<string, unknown>) => void;
}

const DAY_MS = 24 * 3_600_000;
const validHead = (head: unknown): head is string => typeof head === "string" && /^[a-f0-9]{40}$/i.test(head);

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
    if (!validHead(pr.headSha)) return { ok: false, reason: "pull request head unavailable" };
    const authorActor = this.authorActorFor(work);
    if (!authorActor) return { ok: false, reason: `the work's author ${work.author} has no GitHub actor` };
    const verdict = verifyPullRequest(work, pr, { base: baseForRepo(config.repoBases, config.base, work.repo), authorActor });
    if (!verdict.ok) return { ok: false, reason: verdict.reason };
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
    return { ok: true, url: pr.url };
  }

  /** Watches open pull requests and runs the outbox. Safe to run again at any time. */
  async tick(): Promise<void> {
    for (const work of this.deps.store.listWorks()) {
      if (work.prNumber !== null && (work.state === "in-review" || work.state === "revising" || work.state === "checkpointed")) {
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
  }

  private async observe(work: WorkRecord): Promise<void> {
    const { store, github, config } = this.deps;
    const pr = await github.pullRequest(work.repo, work.prNumber!);
    const current = store.getWork(work.workId);
    if (!current || current.generation !== work.generation || current.state !== work.state ||
        current.prNumber !== work.prNumber || current.prHead !== work.prHead) return;
    requirePullRequestState(pr);
    if (pr.number !== work.prNumber || !validHead(pr.headSha)) throw new Error("pull request head unavailable");
    if (pr.merged || pr.state !== "open") {
      if (work.state !== "checkpointed") await this.settle(work, pr);
      return;
    }
    const head = pr.headSha.toLowerCase();
    const moved = head !== work.prHead?.toLowerCase();
    if (work.state === "checkpointed" && !moved) return;
    if (!store.recordReviewHead(work, { number: pr.number, head, url: pr.url }, moved)) return;
    if (moved || work.state !== "in-review") return;
    const authorActor = this.requireAuthorActor(work);
    const reviews = await github.reviews(work.repo, work.prNumber!);
    const reviewerLogins = config.reviewers.map((r) => r.login);
    const reading = readReviews(reviews, { head: pr.headSha, authorActor, reviewerLogins });
    // A listed outside reviewer can ask for changes (it starts a revise) but never approves for the merge.
    const standingChanges = (config.externalReviewers?.length ?? 0) > 0
      ? readReviews(reviews, { head: pr.headSha, authorActor, reviewerLogins: [...reviewerLogins, ...config.externalReviewers!] }).standingChanges
      : reading.standingChanges;
    if (standingChanges.length > 0) {
      const key = `revise:${work.workId}@${head}`;
      const inserted = store.enqueueOutbox({
        key, workId: work.workId, purpose: "revise",
        payload: { repo: work.repo, number: pr.number, head, reviews: standingChanges.map((r) => r.id), bindingVersion: 1 },
      });
      if (inserted) {
        store.setState(work.workId, "revising");
        store.appendEvent(work.workId, "changes-requested", { head, reviews: standingChanges.map((r) => r.id) });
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

  private async runOutbox(): Promise<void> {
    const { store } = this.deps;
    for (const entry of store.dueOutbox(this.now())) {
      try {
        const status = await this.execute(entry);
        if (status === "deferred") continue;
        store.completeOutbox(entry.key, status ?? "done");
      } catch (error) {
        store.retryOutbox(entry.key, this.now() + this.deps.config.retryBackoffMs, errorText(error));
        this.log("error", "outbox operation failed; will retry", { key: entry.key, error: errorText(error) });
      }
    }
  }

  private async execute(entry: OutboxEntry): Promise<"superseded" | "deferred" | undefined> {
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
    // A paused work may be resumed by an operator; keep its outbox item without dispatching it.
    if (work.state === "blocked") return "deferred";
    // An accepted work no longer needs any outstanding review or revision requests.
    if (work.state === "accepted") return "superseded";
    const payload = entry.payload as {
      repo: string; number: number; head: string; failedJobId?: string; reviewers?: string[];
      bindingVersion?: number; dispatchBinding?: DispatchBinding | null; previousBinding?: DispatchBinding;
      previousDispatchKey?: string; previousUnknown?: boolean; previousUnsent?: boolean;
    };
    const retry = entry.purpose === "revise" && entry.key.startsWith("revise-retry:");
    if (!retry) {
      const pr = await this.deps.github.pullRequest(payload.repo, payload.number);
      requirePullRequestState(pr);
      if (pr.number !== payload.number || !validHead(pr.headSha)) throw new Error("pull request head unavailable");
      const current = store.getWork(work.workId);
      if (current?.state === "blocked") return "deferred";
      if (pr.state !== "open" || pr.merged || pr.headSha.toLowerCase() !== payload.head.toLowerCase() ||
          current?.prNumber !== payload.number || current.prHead?.toLowerCase() !== payload.head.toLowerCase()) return "superseded";
    }
    const target = { repo: payload.repo, kind: "pr", number: payload.number, headSha: payload.head };
    const expiresAt = this.now() + DAY_MS;
    if (entry.purpose === "review") {
      const high = await this.highPriority(payload.repo, payload.number);
      const disposition = await this.dispatchDisposition(work, payload);
      if (disposition !== "current") return disposition;
      const input = {
        type: "review", target, slots: Math.min(2, config.reviewers.length), eligible: config.reviewers.map((r) => r.meshId),
        excluded: config.authorMeshIds, ...(high ? { priority: HIGH_PRIORITY } : {}), expiresAt,
      };
      if (payload.bindingVersion !== 1 || payload.previousUnknown) {
        throw new Error("review deferred: legacy dispatch origin is unknown; investigation required");
      }
      const port = requireDispatchSession(mesh);
      let stored = payload.dispatchBinding ?? undefined;
      let binding = stored ?? payload.previousBinding;
      const isReturn = !!payload.previousDispatchKey && !payload.previousUnsent;
      if (!binding && isReturn) throw new Error("review deferred: prior dispatch binding is unavailable");
      if (!binding) {
        binding = { version: 1, producer: port.enqueuer, key: `review:work:${work.workId}:${payload.number}@${payload.head}` };
      }
      validateDispatchBinding(binding, port.enqueuer);
      if (!stored) {
        if (!store.setDispatchBinding(entry.key, undefined, binding)) return "deferred";
        stored = binding;
      }

      // A missing ID is safe to resolve only with the recorded producer and the same Mesh store.
      if (!binding.jobId) {
        const sent = await port.enqueue({ ...input, idempotencyKey: binding.key });
        if (typeof sent.id !== "string" || !sent.id) throw new Error("review deferred: Mesh job ID unavailable");
        const withId: DispatchBinding = { ...binding, jobId: sent.id };
        if (!store.setDispatchBinding(entry.key, binding, withId, true)) throw new Error("review deferred: dispatch binding changed");
        binding = withId;
        stored = withId;
        if (!isReturn) return;
      } else if (!isReturn) {
        const existing = await port.getJob(binding.jobId);
        validateDispatchJob(existing, binding, "review", payload);
        return;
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
      if (pr.state !== "open" || pr.merged || pr.headSha.toLowerCase() !== payload.head.toLowerCase() ||
          !current || current.generation !== work.generation || current.state !== work.state ||
          current.prNumber !== payload.number || current.prHead?.toLowerCase() !== payload.head.toLowerCase()) return "superseded";
      if (usable) return;
      const firstReplacement = `review:work:${entry.key.slice("review:".length)}`;
      const replacementKey = payload.dispatchBinding == null ? firstReplacement
        : `${firstReplacement}:after:${createHash("sha256").update(binding.key).digest("hex").slice(0, 24)}`;
      const replacement: DispatchBinding = { version: 1, producer: port.enqueuer, key: replacementKey };
      if (!store.setDispatchBinding(entry.key, stored, replacement)) return "deferred";
      const sent = await port.enqueue({ ...input, idempotencyKey: replacement.key });
      if (typeof sent.id !== "string" || !sent.id) throw new Error("review deferred: Mesh job ID unavailable");
      if (!store.setDispatchBinding(entry.key, replacement, { ...replacement, jobId: sent.id }, true)) {
        throw new Error("review deferred: replacement binding changed");
      }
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
      if (retry) {
        await port.enqueue({ ...input, idempotencyKey: entry.key });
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
      if (binding.jobId) {
        const previous = await pinnedPort.getJob(binding.jobId);
        validateDispatchJob(previous, binding, "revise", payload);
        if (previous.workRef !== input.workRef || !Array.isArray(previous.claims) ||
            !["queued", "reported", "completed", "expired"].includes(previous.state)) {
          throw new Error("revise deferred: previous Mesh job is inconsistent");
        }
        return;
      }
      const sent = await pinnedPort.enqueue({ ...input, idempotencyKey: binding.key });
      if (typeof sent.id !== "string" || !sent.id) throw new Error("revise deferred: Mesh job ID unavailable");
      if (!store.setDispatchBinding(entry.key, binding, { ...binding, jobId: sent.id }, true)) {
        throw new Error("revise deferred: dispatch binding changed");
      }
    }
  }

  /** Last observed head and local work fence before a normal dispatch, after priority lookup. */
  private async dispatchDisposition(work: WorkRecord, target: { repo: string; number: number; head: string }): Promise<"current" | "superseded" | "deferred"> {
    const pr = await this.deps.github.pullRequest(target.repo, target.number);
    requirePullRequestState(pr);
    if (pr.number !== target.number || !validHead(pr.headSha)) throw new Error("pull request head unavailable");
    const current = this.deps.store.getWork(work.workId);
    if (current?.state === "blocked") return "deferred";
    const valid = pr.state === "open" && !pr.merged && pr.headSha.toLowerCase() === target.head.toLowerCase() &&
      !!current && current.repo === target.repo && current.generation === work.generation && current.state === work.state &&
      current.prNumber === target.number && current.prHead?.toLowerCase() === target.head.toLowerCase();
    return valid ? "current" : "superseded";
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
