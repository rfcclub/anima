/**
 * Assembles the work loop's pieces from the `work` config block (anima #135). Every outside dependency comes in
 * through `deps`, so the assembly is testable with fakes; `src/mesh-jobs/start.ts` supplies the real ones.
 */

import type { MeshJobsWorkConfig } from "../mesh-jobs/config";
import type { WorkJobHandler } from "../mesh-jobs/consumer";
import type { GitHubReader } from "../mesh-jobs/consumer";
import type { ConsumerLog } from "../mesh-jobs/consumer";
import { createWorkHandler, type ProvidedCapabilityIssuer, type ProvidedCheckpointPublisher, type ProvidedSessionRunner, type SessionExecutor, type StopCause } from "./consumer";
import { createSessionTelemetryRecorder, sessionCostReader, type SessionCost, type SessionTelemetryInput } from "./telemetry";
import { loadWorkConfig } from "./config";
import { authorActorFor, authorActorsByAgent, readReviews, type WorkGitHub } from "./evidence";
import type { IssueClaimPort } from "./issue-claims";
import type { HostCheckpointCommit } from "./publish-checkpoint";
import { Reconciler, type MeshEnqueuer } from "./reconciler";
import type { RereviewNotify } from "./rereview";
import type { SessionTelemetry, StopRecord, WorkRecord, WorkStore } from "./store";
import { checkContinuation, createStopRecorder, readWorkHead, reconcileLimitCheckpoints, recordInterruptedStops, type TreeRead } from "./stops";

export interface WorkRuntimeDeps {
  store: WorkStore;
  executor: SessionExecutor;
  github: GitHubReader;
  workGithub: WorkGitHub;
  enqueuer: MeshEnqueuer;
  heartbeatMs: number;
  /**
   * Read-only git on a work tree (production: the sandboxed tree-git). With it the handler writes a stop record for
   * every session end and recovery writes interrupted records (rfcclub/anima#238 AC-8). Absent keeps the old behavior.
   */
  treeRead?: TreeRead;
  onTrustedStop?: (work: WorkRecord, stop: StopRecord) => void;
  /** Host checkpoint commit of a dirty limit stop (rfcclub/anima#682); absent keeps the old behavior. */
  checkpointCommit?: HostCheckpointCommit;
  /**
   * What an agent can show when its budget is spent and a session is refused (rfcclub/anima#776): the trusted handoff
   * note of its last session, what is left in it, and the head it stopped on. Absent: the work's recorded PR head.
   */
  budgetEvidence?: (work: WorkRecord) => { done: string | null; left: string | null; head: string | null };
  /** How a re-review notice leaves the host (rfcclub/anima#730); absent means no notice is sent. */
  notify?: RereviewNotify;
  budgetNotice?: { target: string; notify: RereviewNotify };
  /**
   * Send one message to an agent over the mesh (issue 731). Used once per reviewer and head to ask a silent reviewer
   * to look again, and once more to tell the owner. Absent: nothing can be delivered, so no change request is ever
   * waived (issue 731).
   */
  contact?: (input: { meshId: string; content: string; messageId: string }) => Promise<void>;
  /**
   * The mesh ID that receives the owner's notices (issue 731): the work loop's own inbox, which the operator reads.
   * Absent: no owner notice can be delivered, so no change request is ever waived. A function is read at each notice.
   */
  ownerMeshId?: string | (() => string | null | undefined);
  /** Host-side publish safety net; absent keeps the old behavior. */
  /**
   * The commit a work branched from, for the commits and files its sessions added (production: `hostBaseSha`). With it
   * every ended session also gets a telemetry record (rfcclub/anima#715); absent, sessions record no tree facts.
   */
  baseSha?: (work: WorkRecord) => string | null;
  /** Reads one session's cost-ledger rows. Defaults to the local cost database; a test injects a fake. */
  readSessionCost?: (workId: string, sessionNo: number) => SessionCost | null;
  publishFallback?: (input: {
    work: WorkRecord;
    kind: "start-work" | "revise";
    stopCause: StopCause;
    guard?: () => void;
    settledGuard?: () => Promise<void>;
  }) => Promise<{ published: boolean; reason?: string; pushedSha?: string }>;
  /**
   * The agents the process records as working right now (a claim being run, a session open). It is the reconciler's
   * readiness signal (rfcclub/anima#736): a busy reviewer is skipped, and a busy change-request holder keeps a
   * reserved slot. Absent — or throwing — means nobody is busy, which is the behaviour before this existed.
   */
  busyAgents?: () => Iterable<string> | Promise<Iterable<string>>;
  /** Source of the random pick among free reviewers; a fixed one makes the assignment reproducible. */
  random?: () => number;
  /** Manages `claimed:<agent>` labels on approved issues (rfcclub/anima#833); absent skips claim label writes. */
  issueClaims?: IssueClaimPort;
  /** The host side of a provided session (anima #741); absent leaves provided works to a host that has it. */
  providedSession?: ProvidedSessionRunner;
  /** Issues the narrow broker capability a provided session gets instead of a GitHub credential. */
  providedCapability?: ProvidedCapabilityIssuer;
  /** Commits, pushes and proves one checkpoint on the work branch before the host acknowledges it. */
  providedCheckpoint?: ProvidedCheckpointPublisher;
  /** When true (`orderMode === "active"`), skips legacy crash/checkpoint recovery (#917) and revise rounds (#983). */
  skipLegacyRecovery?: boolean;
  /** True when a work order holds the pull request; the loop then sends it no revise round (#983). */
  orderHoldsPr?: (repo: string, prNumber: number) => boolean;
  /**
   * Set when the dispatcher works in assignee mode (#686): that dispatcher applies no review gate, because the owner's
   * assignment is the instruction, so the claim must not refuse the start for a missing approval label either
   * (rfcclub/anima#780 review). Absent keeps the label-mode claim-time gate.
   */
  skipApprovalGate?: boolean;
  log: ConsumerLog;
  now?: () => number;
}

export interface WorkRuntime {
  handler: WorkJobHandler;
  reconciler: Reconciler;
}

/** Records telemetry for a session a restart closed, so crash recovery leaves a record too. */
function recordRecoveredTelemetry(
  store: WorkStore,
  record: (input: SessionTelemetryInput) => SessionTelemetry | null,
  sessions: Array<{ workId: string; sessionId: string; no: number }>,
): void {
  for (const session of sessions) {
    const work = store.getWork(session.workId);
    const closed = store.getSession(session.sessionId);
    if (!work || !closed || !closed.endedAt) continue;
    // An interrupted session is recorded as what it was: the adapter it ran, the kind it was reserved for, and a
    // stop cause of `unknown`. The kind lives in the session ledger, so a revise recovered after a crash stays a revise.
    record({
      work, session: closed, adapter: store.sessionAdapter(session.sessionId) ?? "loop",
      kind: closed.kind, model: work.model,
    });
  }
}

export function buildWorkRuntime(config: MeshJobsWorkConfig, deps: WorkRuntimeDeps): WorkRuntime {
  // Every ended session leaves one local telemetry record (rfcclub/anima#715). Recording rides inside the handler:
  // a failure is logged and the session's own result is untouched. Built first so recovery records its sessions too.
  const recordTelemetry = createSessionTelemetryRecorder({
    store: deps.store,
    readCost: deps.readSessionCost ?? sessionCostReader(),
    ...(deps.treeRead ? { read: deps.treeRead } : {}),
    ...(deps.baseSha ? { baseSha: deps.baseSha } : {}),
    // Each session counts from the checkpoint the session before it left, so an earlier session's commits are never
    // charged to this one; the first session falls back to the work base above.
    sessionStart: (workId, sessionNo) => deps.store.sessionStartSha(workId, sessionNo),
    log: deps.log,
  });
  const recoveredSessions: Array<{ workId: string; sessionId: string; no: number }> = [];
  // A process that died mid-session leaves it open. Charge it in full before anything new can start; always settle
  // such legacy sessions once on startup so stale `running` rows do not remain wedged across cutover (#917).
  const recovered = deps.store.recoverOpenSessions();
  if (recovered.length > 0) deps.log("info", "work sessions left open by a restart were charged in full", { sessions: recovered.length });
  recoveredSessions.push(...recovered);
  // Read before the interrupted records are written: these are the sessions the restart closed without one, and
  // they carry no telemetry record either. Recovery of them does not depend on a tree reader.
  recoveredSessions.push(...deps.store.unrecordedEndedSessions());
  if (deps.treeRead) {
    const interrupted = recordInterruptedStops(deps.store);
    if (interrupted.length > 0) deps.log("info", "interrupted sessions recorded after a restart", { sessions: interrupted.length });
    if (!deps.skipLegacyRecovery) {
      // A host that died between the checkpoint commit and its record left a moved tree: finish or refuse it now.
      const reconciled = reconcileLimitCheckpoints(deps.store, deps.treeRead);
      if (reconciled.adopted.length + reconciled.refused.length > 0) {
        deps.log("info", "limit checkpoint adoption reconciled after a restart", reconciled);
      }
    }
  }
  try {
    recordRecoveredTelemetry(deps.store, recordTelemetry, recoveredSessions);
  } catch (error) {
    deps.log("error", "recovered session telemetry failed", { error: error instanceof Error ? error.message : String(error) });
  }

  const reconciler = new Reconciler({
    store: deps.store,
    github: deps.workGithub,
    mesh: deps.enqueuer,
    ...(deps.skipLegacyRecovery ? { orderLaneRevises: true } : {}),
    ...(deps.orderHoldsPr ? { orderHoldsPr: deps.orderHoldsPr } : {}),
    ...(config.reviewOrderMode === "active" ? { reviewOrderLane: true } : {}),
    config: {
      base: config.base,
      ...(config.repoBases ? { repoBases: config.repoBases } : {}),
      authorActorByAgent: authorActorsByAgent(config),
      authorMeshIds: [config.authorMeshId, ...(config.extraAuthors ?? []).map((extra) => extra.meshId)],
      authorMeshIdByAgent: {
        [config.author]: config.authorMeshId,
        ...Object.fromEntries((config.extraAuthors ?? []).map((extra) => [extra.agent, extra.meshId])),
      },
      // An outside reviewer (its login is an external reviewer) is not part of the pool the load caps count (#823).
      reviewers: config.reviewers.map((reviewer) => (config.externalReviewers ?? []).some(
        (login) => login.toLowerCase() === reviewer.login.toLowerCase())
        ? { ...reviewer, pool: false as const }
        : reviewer),
      ...(config.reviewerLoadCap !== undefined ? { reviewerLoadCap: config.reviewerLoadCap } : {}),
      ...(config.reviewersPerPullRequestCap !== undefined ? { reviewersPerPullRequestCap: config.reviewersPerPullRequestCap } : {}),
      externalReviewers: config.externalReviewers,
      ...(config.ownerMeshId ? { ownerMeshId: config.ownerMeshId } : {}),
      ...(config.rereviewFirstDeadlineMs !== undefined ? { rereviewFirstDeadlineMs: config.rereviewFirstDeadlineMs } : {}),
      ...(config.rereviewSecondDeadlineMs !== undefined ? { rereviewSecondDeadlineMs: config.rereviewSecondDeadlineMs } : {}),
      staleChangeRequestMs: config.staleChangeRequestMs,
      reviseStallMs: config.reviseStallMs,
      retryBackoffMs: config.releaseBackoffMs * 2,
    },
    ...(deps.treeRead ? { read: deps.treeRead } : {}),
    ...(deps.notify ? { notify: deps.notify } : {}),
    ...(deps.budgetNotice ? { budgetNotice: deps.budgetNotice } : {}),
    ...(deps.busyAgents ? { busyReviewers: busyReviewerMeshIds(config, deps.busyAgents) } : {}),
    ...(deps.random ? { random: deps.random } : {}),
    now: deps.now,
    log: deps.log,
    // Both belong to the one `ReconcilerDeps` object: a second constructor argument is silently dropped.
    ...(deps.contact ? { contact: deps.contact } : {}),
    ...(deps.ownerMeshId ? { ownerMeshId: deps.ownerMeshId } : {}),
    ...(deps.issueClaims ? { issueClaims: deps.issueClaims } : {}),
  });

  const recordStop = deps.treeRead ? createStopRecorder({ store: deps.store, read: deps.treeRead }) : undefined;
  const handler = createWorkHandler({
    store: deps.store,
    executor: deps.executor,
    github: deps.github,
    // A start is admitted only for the revision an independent quorum approved (rfcclub/anima#780).
    intentReviewers: config.reviewers.map((reviewer) => reviewer.login),
    ...(deps.skipApprovalGate ? { skipApprovalGate: true } : {}),
    heartbeatMs: deps.heartbeatMs,
    collectEvidence: (workId, options) => reconciler.collectEvidence(workId, options),
    findPublishedPr: async (repo, branch) => (await deps.workGithub.findPullRequest(repo, branch)) !== null,
    validateRevision: deps.skipLegacyRecovery
      ? orderLaneRevision(deps.store, validateRevisionFeedback(deps.workGithub, config, deps.store))
      : validateRevisionFeedback(deps.workGithub, config, deps.store),
    ...(deps.budgetEvidence ? { budgetEvidence: deps.budgetEvidence } : {}),
    ...(deps.publishFallback ? { publishFallback: deps.publishFallback } : {}),
    recordSessionTelemetry: (input: SessionTelemetryInput) => recordTelemetry(input),
    ...(deps.checkpointCommit ? { checkpointCommit: deps.checkpointCommit } : {}),
    ...(deps.treeRead ? {
      reconcileCheckpoint: (workId: string) => {
        const result = reconcileLimitCheckpoints(deps.store, deps.treeRead!, workId);
        return result.adopted.includes(workId) ? "adopted" as const : "refused" as const;
      },
    } : {}),
    ...(recordStop ? { recordStop: (input) => {
      const stop = recordStop(input);
      if (stop.trusted) deps.onTrustedStop?.(input.work, stop);
      return stop;
    } } : {}),
    ...(deps.treeRead ? { continuation: (work: WorkRecord) => checkContinuation(deps.store, work, deps.treeRead!) } : {}),
    // The tree's own HEAD as the session starts is the baseline an automatic budget grant is proven against; without a
    // readable tree no baseline is claimed, and a later request is treated as unproven (#776 review).
    ...(deps.treeRead ? { readStartHead: (work: WorkRecord) => readWorkHead(deps.treeRead!, work) } : {}),
    authors: (config.extraAuthors ?? []).map((extra) => extra.agent),
    extraAuthors: config.extraAuthors ?? [],
    providedClaimers: config.providedClaimers,
    providedCaps: config.providedCaps,
    ...(deps.providedSession ? { providedSession: deps.providedSession } : {}),
    ...(deps.providedCapability ? { providedCapability: deps.providedCapability } : {}),
    ...(deps.providedCheckpoint ? { providedCheckpoint: deps.providedCheckpoint } : {}),
    maxConcurrentWorks: config.maxConcurrentWorks,
    config: loadWorkConfig({
      author: config.author,
      externalAdapter: config.externalAdapter,
      ...(config.provider && config.model ? { provider: config.provider, model: config.model } : {}),
      ...(config.walker ? { walker: config.walker } : {}),
      ...(config.caps !== undefined ? { caps: config.caps } : {}),
      ...(config.budget !== undefined ? { budget: config.budget } : {}),
      ...(config.silentToolRepairs ? { silentToolRepairs: true } : {}),
      ...(config.profiles ? { profiles: config.profiles } : {}),
      ...(config.providerCaps ? { providerCaps: config.providerCaps } : {}),
    }),
    ...(deps.treeRead ? { read: deps.treeRead } : {}),
    ...(deps.issueClaims ? { issueClaims: deps.issueClaims } : {}),
    now: deps.now,
    log: deps.log,
  });

  return { handler, reconciler };
}

/**
 * Turn the agents the process records as working into the reviewers' Mesh IDs (rfcclub/anima#736). The consumer
 * names agents, the reconciler compares Mesh IDs, so the mapping goes through the configured reviewer set. A provider
 * that throws, or an agent that is not a reviewer, contributes nothing: absence means nobody is busy.
 */
export function busyReviewerMeshIds(
  config: Pick<MeshJobsWorkConfig, "reviewers">,
  busyAgents: () => Iterable<string> | Promise<Iterable<string>>,
): () => Promise<string[]> {
  return async () => {
    let busy: Iterable<string>;
    try {
      busy = await busyAgents();
    } catch {
      return [];
    }
    const names = new Set<string>();
    for (const agent of busy) names.add(agent.toLowerCase());
    // A provider may already report Mesh IDs; both forms are accepted so the mapping never depends on which one it is.
    return config.reviewers
      .filter((reviewer) => names.has(reviewer.agent.toLowerCase()) || names.has(reviewer.meshId.toLowerCase()))
      .map((reviewer) => reviewer.meshId);
  };
}

function authorizedExtraReviewers(
  work: { workId?: string; prHead: string | null },
  store?: Pick<WorkStore, "listEvents">,
): string[] {
  const events = work.workId && work.prHead && store ? store.listEvents(work.workId) : [];
  const recovery = events.filter((event) => event.kind === "operator-recovery").at(-1);
  const authorization = recovery && events.filter((event) => {
    const detail = event.detail as { head?: unknown; recoverySeq?: unknown };
    return event.kind === "operator-revise-retry" && event.seq > recovery.seq &&
      detail.recoverySeq === recovery.seq && detail.head === work.prHead;
  }).at(-1);
  const extra = (authorization?.detail as { reviewers?: unknown } | undefined)?.reviewers;
  return Array.isArray(extra) ? extra.filter((login): login is string => typeof login === "string") : [];
}

/** The work-loop config the revision reads need, including the author-to-actor mapping (rfcclub/anima#714). */
type RevisionConfig = Pick<MeshJobsWorkConfig, "author" | "authorActor" | "reviewers" | "extraAuthors"> & { externalReviewers?: string[] };

/**
 * With the order lane active, its orders revise pull requests: a revise job still in the mesh queue runs no session
 * (rfcclub/anima#983). An operator's retry that has not been run yet is the exception.
 */
export function orderLaneRevision(
  store: Pick<WorkStore, "listEvents">,
  validate: (work: WorkRecord) => Promise<{ ok: true } | { ok: false; reason: string }>,
): (work: WorkRecord) => Promise<{ ok: true } | { ok: false; reason: string }> {
  return async (work) => {
    const events = store.listEvents(work.workId);
    const lastSession = events.filter((event) => event.kind === "session-reserved").at(-1)?.seq ?? 0;
    const retry = events.some((event) => event.kind === "operator-revise-retry" && event.seq > lastSession &&
      (event.detail as { head?: unknown } | null)?.head === work.prHead);
    return retry ? validate(work) : { ok: false, reason: "the order lane revises this pull request" };
  };
}

/** Refuse an obsolete request before reserving a session, including any explicitly selected reviewer. */
export function validateRevisionFeedback(
  github: WorkGitHub,
  config: RevisionConfig,
  store?: Pick<WorkStore, "listEvents">,
): (work: WorkRecord) => Promise<{ ok: true } | { ok: false; reason: string }> {
  return async (work) => {
    if (work.prNumber === null || !work.prHead) return { ok: false, reason: "work has no recorded PR head" };
    const authorActor = authorActorFor(authorActorsByAgent(config), work.author);
    if (!authorActor) return { ok: false, reason: `the work's author ${work.author} has no GitHub actor` };
    const extra = authorizedExtraReviewers(work, store);
    const reading = readReviews(await github.reviews(work.repo, work.prNumber), {
      head: work.prHead, authorActor, reviewerLogins: [...config.reviewers.map((r) => r.login), ...(config.externalReviewers ?? []), ...extra],
    });
    const standing = new Set(reading.standingChanges.map((review) => review.authorLogin.toLowerCase()));
    if (standing.size === 0 || extra.some((reviewer) => !standing.has(reviewer.toLowerCase()))) {
      return { ok: false, reason: "requested review no longer stands on this head" };
    }
    return { ok: true };
  };
}

/** What the independent reviewers asked for on the work's current head: the brief for a revise session. */
export function reviewFeedback(
  github: WorkGitHub,
  config: RevisionConfig,
  store?: Pick<WorkStore, "listEvents">,
  actors: Record<string, string> = authorActorsByAgent(config),
): (work: { workId?: string; author?: string; repo: string; prNumber: number | null; prHead: string | null }) => Promise<string> {
  return async (work) => {
    if (work.prNumber === null || !work.prHead) return "";
    const authorActor = authorActorFor(actors, work.author);
    if (!authorActor) return ""; // the pinned author has no actor: nothing is known to be a reviewer's finding
    const reviewers = authorizedExtraReviewers(work, store);
    const reading = readReviews(await github.reviews(work.repo, work.prNumber), {
      head: work.prHead, authorActor, reviewerLogins: [...config.reviewers.map((r) => r.login), ...(config.externalReviewers ?? []), ...reviewers],
    });
    const comments = github.reviewComments ? await github.reviewComments(work.repo, work.prNumber) : [];
    const entries = reading.standingChanges.map((review) => {
      const inline = comments.filter((comment) => comment.reviewId === review.id &&
        comment.commitId.toLowerCase() === work.prHead!.toLowerCase() &&
        comment.authorLogin.toLowerCase() === review.authorLogin.toLowerCase());
      const visible = inline.slice(0, 25).map((comment) => {
        const body = comment.body.slice(0, 8_000);
        const suffix = comment.body.length > body.length ? "\n[inline comment truncated]" : "";
        return `${comment.path}${comment.line === null ? "" : `:${comment.line}`}:\n${body}${suffix}`;
      });
      if (inline.length > visible.length) visible.push(`[${inline.length - visible.length} additional inline comments omitted]`);
      return `${review.authorLogin}:\n${(review.body ?? "").trim() || "(changes requested without text)"}${visible.length ? `\n\n${visible.join("\n\n")}` : ""}`;
    });
    return entries.join("\n\n");
  };
}
