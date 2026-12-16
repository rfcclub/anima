/**
 * Issue dispatch for the work loop (mesh-agent-pipeline P2/B).
 *
 * An open issue that carries the approval label but has no active work is put on the Mesh job queue as one
 * `start-work` job for the configured author. The gateway enforces the idempotency key, so re-polling the same
 * approval never creates a second job; a changed issue body produces a new digest and may start a new work.
 *
 * Off by default: without a pipeline config file nothing here runs.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { MeshJobsClient } from "./client";
import {
  eligibleRoster, evaluateRevision, intentRevision as reviewIntentRevision, joinRosters, nextIntentReviewer,
  parseActorLogins, workApproved, type IntentComment,
} from "./intent-quorum";
import { spawnGh, type GhRunner } from "./github";
import type { ConsumerLog } from "./consumer";
import type { MeshJobsPresence } from "./start";
import type { MeshJobsWorkConfig } from "./config";
import { DEFAULT_REVISE_STALL_MS, LIMIT_BLOCK_REASON, WorkStore, latestReviseProgressMs, type WorkRecord, type WorkState } from "../work/store";
import { HIGH_PRIORITY, REVIEW_CR_PRIORITY, START_WORK_PRIORITY, hasHighPriority } from "../work/priority";
import { ghWorkGitHub } from "../work/gh-adapter";
import { notifyStandingReviewers, rereviewMessageId, rereviewNoticeKey, type RereviewNotify } from "../work/rereview";
import type { ReviewInfo } from "../work/evidence";
import {
  noteAsked, notePrReview, PR_REVIEW_LABEL_PREFIX, prReviewHandover, prReviewOverdue, prReviewTeam, transientPrReviewMemory,
  type PrReviewMemory, type PrReviewTeamInput,
} from "./pr-review-team";
import { meshRereviewNotify } from "../work/rereview-notify";
import { acquireWorkLock } from "../work/supervisor";
import { ASSIGNED_LABEL, DEFAULT_STALE_CLAIM_MS, claimLabelFor, findClaimedLabels, hasForeignClaimLabel, parseClaimedAgent } from "../work/approval";
import { createGhIssueClaimPort, type IssueClaimPort } from "../work/issue-claims";

const DAY_MS = 24 * 3_600_000;
/**
 * A blocked work is continued only while fewer continued works than this hold a slot (see holdsSlot). Only works that
 * already continued from a limit block count: new work keeps the lane busy all day, and counting it starved the backlog (#844).
 */
const BACKLOG_IN_FLIGHT_LIMIT = 2;
/** An approved issue that also carries this label is parked by the owner: no new work, no continuation, no re-dispatch. */
export const PARKED_LABEL = "orca:backlog";
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GITHUB_ACTOR_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?:\[bot\])?$/;
const ACTIVE_STATES: ReadonlySet<WorkState> = new Set(["queued", "running", "checkpointed", "in-review", "revising"]);

export type PipelineDispatchMode = "label" | "assignee";

export interface PipelineConfig {
  repos: string[];
  /** Repositories whose open pull requests are put on the review queue; defaults to `repos`. */
  reviewRepos: string[];
  intervalMs: number;
  issueLabel: string;
  /**
   * Optional second gate: when set, an approved issue is dispatched only if it also carries this label, so approved
   * issues meant for other agents are left alone. Unset leaves dispatch exactly as it was.
   */
  laneLabel?: string;
  /** Label that marks a draft intent awaiting review. */
  intentLabel: string;
  /** Only issues and PRs created at or after this instant (ms). Required so a missing field cannot drain a backlog. */
  notBefore: number;
  /** Maximum number of start-work jobs enqueued in one poll. */
  maxPerPoll: number;
  /** Maximum number of intent-review jobs enqueued in one poll. */
  maxIntentPerPoll: number;
  /** Maximum number of pull-request review jobs enqueued in one poll. */
  maxReviewPerPoll: number;
  /** How many times a start job that expired unclaimed is enqueued again for the same work (default 2). */
  maxStartRedispatch?: number;
  /** How long an idle `claimed:<agent>` label with no open PR or recent PR/commit activity is held before release (default 24h). */
  staleClaimMs?: number;
  /** Dispatch mode: `label` (default) polls by approval label; `assignee` polls issues and PRs assigned to `laneAssignee` (#686). */
  dispatchMode?: PipelineDispatchMode;
  /** GitHub user account that wakes the work and review lanes in `assignee` mode (#686). */
  laneAssignee?: string;
  /** GitHub actor logins allowed to assign `laneAssignee` in `assignee` mode (#686). */
  allowedAssigners?: string[];
}

/** `ANIMA_PIPELINE_CONFIG` wins; otherwise the file beside the other secrets. */
export function defaultPipelineConfigPath(env: Record<string, string | undefined> = process.env): string {
  return env.ANIMA_PIPELINE_CONFIG ?? join(env.HOME ?? "~", ".anima", "secrets", "pipeline.json");
}

/** Null when the file is absent (dispatch off). Every other problem throws, naming the field, never a value. */
export function loadPipelineConfig(path: string): PipelineConfig | null {
  if (!existsSync(path)) return null;
  const mode = statSync(path).mode & 0o777;
  if (mode !== 0o600) throw new Error(`pipeline config must be mode 0600, got ${mode.toString(8)}`);

  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  } catch {
    throw new Error("pipeline config must contain valid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("pipeline config must be an object");
  const known = new Set([
    "repos", "reviewRepos", "intervalMs", "issueLabel", "laneLabel", "intentLabel", "notBefore",
    "maxPerPoll", "maxIntentPerPoll", "maxReviewPerPoll", "maxStartRedispatch", "staleClaimMs",
    "dispatchMode", "laneAssignee", "allowedAssigners",
  ]);
  for (const key of Object.keys(raw)) if (!known.has(key)) throw new Error(`pipeline config: unknown field ${key}`);

  if (!Array.isArray(raw.repos) || raw.repos.length === 0) throw new Error("pipeline config: repos must be a non-empty array");
  const repos = raw.repos.map((value) => {
    if (typeof value !== "string" || !REPO.test(value)) throw new Error("pipeline config: invalid repo");
    return value;
  });
  if (new Set(repos).size !== repos.length) throw new Error("pipeline config: duplicate repo");

  const reviewReposRaw = raw.reviewRepos === undefined ? repos : raw.reviewRepos;
  if (!Array.isArray(reviewReposRaw) || reviewReposRaw.length === 0) throw new Error("pipeline config: reviewRepos must be a non-empty array");
  const reviewRepos = reviewReposRaw.map((value) => {
    if (typeof value !== "string" || !REPO.test(value)) throw new Error("pipeline config: invalid review repo");
    return value;
  });
  if (new Set(reviewRepos).size !== reviewRepos.length) throw new Error("pipeline config: duplicate review repo");

  const intervalMs = raw.intervalMs === undefined ? 300_000 : raw.intervalMs;
  if (typeof intervalMs !== "number" || !Number.isInteger(intervalMs) || intervalMs < 10_000 || intervalMs > 3_600_000) {
    throw new Error("pipeline config: intervalMs must be an integer between 10000 and 3600000");
  }

  const issueLabel = raw.issueLabel === undefined ? "orca:approved" : raw.issueLabel;
  if (typeof issueLabel !== "string" || !LABEL.test(issueLabel)) throw new Error("pipeline config: invalid issueLabel");

  if (raw.laneLabel !== undefined && (typeof raw.laneLabel !== "string" || !LABEL.test(raw.laneLabel))) {
    throw new Error("pipeline config: invalid laneLabel");
  }
  const laneLabel = raw.laneLabel as string | undefined;

  const intentLabel = raw.intentLabel === undefined ? "orca:intent" : raw.intentLabel;
  if (typeof intentLabel !== "string" || !LABEL.test(intentLabel)) throw new Error("pipeline config: invalid intentLabel");

  if (raw.notBefore === undefined) throw new Error("pipeline config: notBefore is required");
  const parsedNotBefore = typeof raw.notBefore === "string" ? Date.parse(raw.notBefore) : Number.NaN;
  if (!Number.isFinite(parsedNotBefore)) throw new Error("pipeline config: notBefore must be an ISO timestamp");
  const notBefore = parsedNotBefore;

  const maxPerPoll = raw.maxPerPoll === undefined ? 3 : raw.maxPerPoll;
  if (typeof maxPerPoll !== "number" || !Number.isInteger(maxPerPoll) || maxPerPoll < 1 || maxPerPoll > 10) {
    throw new Error("pipeline config: maxPerPoll must be an integer between 1 and 10");
  }
  const maxIntentPerPoll = raw.maxIntentPerPoll === undefined ? 2 : raw.maxIntentPerPoll;
  if (typeof maxIntentPerPoll !== "number" || !Number.isInteger(maxIntentPerPoll) || maxIntentPerPoll < 1 || maxIntentPerPoll > 10) {
    throw new Error("pipeline config: maxIntentPerPoll must be an integer between 1 and 10");
  }
  const maxReviewPerPoll = raw.maxReviewPerPoll === undefined ? 3 : raw.maxReviewPerPoll;
  if (typeof maxReviewPerPoll !== "number" || !Number.isInteger(maxReviewPerPoll) || maxReviewPerPoll < 1 || maxReviewPerPoll > 10) {
    throw new Error("pipeline config: maxReviewPerPoll must be an integer between 1 and 10");
  }

  const maxStartRedispatch = raw.maxStartRedispatch === undefined ? 2 : raw.maxStartRedispatch;
  if (typeof maxStartRedispatch !== "number" || !Number.isInteger(maxStartRedispatch) || maxStartRedispatch < 0 || maxStartRedispatch > 10) {
    throw new Error("pipeline config: maxStartRedispatch must be an integer between 0 and 10");
  }

  if (raw.staleClaimMs !== undefined && (typeof raw.staleClaimMs !== "number" || !Number.isInteger(raw.staleClaimMs) || raw.staleClaimMs < 60_000)) {
    throw new Error("pipeline config: staleClaimMs must be an integer >= 60000");
  }
  const staleClaimMs = raw.staleClaimMs as number | undefined;

  if (raw.dispatchMode !== undefined && raw.dispatchMode !== "label" && raw.dispatchMode !== "assignee") {
    throw new Error('pipeline config: dispatchMode must be "label" or "assignee"');
  }
  const dispatchMode = raw.dispatchMode as PipelineDispatchMode | undefined;

  if (raw.laneAssignee !== undefined && (typeof raw.laneAssignee !== "string" || !GITHUB_LOGIN.test(raw.laneAssignee))) {
    throw new Error("pipeline config: invalid laneAssignee");
  }
  const laneAssignee = raw.laneAssignee as string | undefined;

  let allowedAssigners: string[] | undefined;
  if (raw.allowedAssigners !== undefined) {
    if (!Array.isArray(raw.allowedAssigners) || raw.allowedAssigners.length === 0) {
      throw new Error("pipeline config: allowedAssigners must be a non-empty array");
    }
    const seenAssigners = new Set<string>();
    allowedAssigners = raw.allowedAssigners.map((value) => {
      if (typeof value !== "string" || !GITHUB_ACTOR_LOGIN.test(value)) {
        throw new Error("pipeline config: invalid allowedAssigner");
      }
      const key = value.toLowerCase();
      if (seenAssigners.has(key)) throw new Error("pipeline config: duplicate allowedAssigner");
      seenAssigners.add(key);
      return value;
    });
  }

  if (dispatchMode === "assignee") {
    if (laneAssignee === undefined) throw new Error("pipeline config: laneAssignee is required in assignee mode");
    if (allowedAssigners === undefined || allowedAssigners.length === 0) {
      throw new Error("pipeline config: allowedAssigners is required in assignee mode");
    }
  }

  return {
    repos, reviewRepos, intervalMs, issueLabel, ...(laneLabel === undefined ? {} : { laneLabel }), intentLabel, notBefore,
    maxPerPoll, maxIntentPerPoll, maxReviewPerPoll, maxStartRedispatch,
    ...(staleClaimMs === undefined ? {} : { staleClaimMs }),
    ...(dispatchMode === undefined ? {} : { dispatchMode }),
    ...(laneAssignee === undefined ? {} : { laneAssignee }),
    ...(allowedAssigners === undefined ? {} : { allowedAssigners }),
  };
}

/** The digest `mesh work` uses: SHA-256 over the issue body exactly as GitHub returns it. */
export function issueDigest(body: string | null | undefined): string {
  return createHash("sha256").update(String(body ?? ""), "utf8").digest("hex").slice(0, 12);
}

/**
 * The revision key for an intent review: title+body, so an edited intent gets a fresh review. It is the same hash the
 * review tool writes into every decision marker (`intentRevision` in the review budget, `${title}\n${body}`), so the
 * dispatcher, the tool and the workflow read one definition of "the current revision" (rfcclub/anima#780).
 *
 * This deliberately uses the marker's own formula rather than a different encoding of the same fields: every decision
 * that exists on GitHub was written by the tool, so any other formula would read those decisions as belonging to
 * revision "nobody approved" and silently drop approvals that are still current.
 */
export function intentRevision(title: string, body: string | null | undefined): string {
  return reviewIntentRevision(title, String(body ?? ""));
}

export interface StartWorkJobInput {
  repo: string;
  issue: number;
  digest: string;
  authorMeshId: string;
  /** Mesh IDs of the other authors that may carry the work (`work.extraAuthors`). */
  extraAuthorMeshIds?: string[];
  now: number;
  /** Re-dispatch of a work that already exists: the job carries that work's id so the claim finds it. */
  workId?: string;
  /** 0 (default) is the first job for the approval; each later attempt gets its own idempotency key. */
  attempt?: number;
  /** A continuation or operator-recovery event scopes replacement keys to that allowance. */
  continuation?: number;
  /** Queue priority; defaults to START_WORK_PRIORITY. An issue labelled orca:high-priority passes HIGH_PRIORITY. */
  priority?: number;
}

/** Same shape `mesh work` posts to the gateway, including the work reference the work runtime parses. */
export function buildStartWorkJob(input: StartWorkJobInput): Record<string, unknown> {
  return {
    type: "start-work",
    target: { repo: input.repo, kind: "issue", number: input.issue },
    slots: 1,
    eligible: input.workId ? [input.authorMeshId] : [input.authorMeshId, ...(input.extraAuthorMeshIds ?? [])],
    priority: input.priority ?? START_WORK_PRIORITY,
    workRef: `${input.workId ?? `w${randomBytes(5).toString("hex")}`}.${input.digest}`,
    expiresAt: input.now + DAY_MS,
    idempotencyKey: `work:${input.repo}#${input.issue}:${input.digest}${input.continuation ? `:c${input.continuation}` : ""}${input.attempt ? `:r${input.attempt}` : ""}`,
  };
}

export interface IntentReviewJobInput {
  repo: string;
  issue: number;
  revision: string;
  /** The one reviewer this job is offered to; it is also the job's eligible reviewer and part of its key. */
  reviewerMeshId: string;
  authorMeshId: string;
  /** Mesh IDs that may not claim the job; defaults to the work author. */
  excludedMeshIds?: string[];
  now: number;
  /** Queue priority; defaults to 0. An intent labelled orca:high-priority passes HIGH_PRIORITY. */
  priority?: number;
}

/**
 * One intent-review job, claimable by one reviewer (rfcclub/anima#780). Reviewing is sequential and stops early, so a
 * job is keyed by revision *and* reviewer: the next reviewer gets its own job, and the replay of a reviewer that has
 * not answered yet is the same job rather than a second one.
 */
export function buildIntentReviewJob(input: IntentReviewJobInput): Record<string, unknown> {
  return {
    type: "review-intent",
    target: { repo: input.repo, kind: "issue", number: input.issue },
    slots: 1,
    // The eligible list is derived from the one reviewer, never passed beside it: two sources for the same fact is how
    // a job ends up offered to nobody (#780 review).
    eligible: [input.reviewerMeshId],
    excluded: input.excludedMeshIds ?? [input.authorMeshId],
    priority: input.priority ?? 0,
    expiresAt: input.now + DAY_MS,
    idempotencyKey: `intent:${input.repo}#${input.issue}@${input.revision}:${input.reviewerMeshId}`,
  };
}

interface GitHubIssue {
  number: number;
  title?: string;
  body: string | null;
  createdAt?: string;
  labels: Array<{ name?: string }>;
  author?: { login?: string };
  assignees?: Array<{ login?: string }>;
}

/** Items labelled orca:high-priority first, each group in its original order. */
function labelledFirst<T>(items: T[], labelsOf: (item: T) => Array<{ name?: string }> | undefined): T[] {
  return [...items.filter((item) => hasHighPriority(labelsOf(item))), ...items.filter((item) => !hasHighPriority(labelsOf(item)))];
}

/** The comments on one issue, as every reader of an intent decision sees them. */
async function readIssueComments(gh: GhRunner, repo: string, number: number): Promise<IntentComment[]> {
  const out = await gh([
    "api", `repos/${repo}/issues/${number}/comments?per_page=100`, "--paginate", "--jq", ".[]",
  ]);
  return out.split("\n").filter((line) => line.trim()).map((line) => {
    const comment = JSON.parse(line) as { id?: number; body?: string; user?: { login?: string }; html_url?: string };
    return { id: Number(comment.id), body: String(comment.body ?? ""), author: String(comment.user?.login ?? ""), ...(comment.html_url ? { url: String(comment.html_url) } : {}) };
  });
}

/** The reviewer list a repository workflow reads on its default branch (`openspec/actors.yaml`). */
export const ACTORS_PATH = "openspec/actors.yaml";

/**
 * The reviewer logins on a repository's default branch, or null when the file cannot be read. The workflow counts this
 * roster, so the dispatcher reads it too: a login that approves on one side must be able to approve on the other
 * (rfcclub/anima#780 review).
 */
async function readBranchRoster(gh: GhRunner, repo: string): Promise<string[] | null> {
  try {
    const raw = await gh([
      "api", `repos/${repo}/contents/${ACTORS_PATH}`, "-H", "Accept: application/vnd.github.raw",
    ]);
    return parseActorLogins(raw);
  } catch {
    return null;
  }
}

/**
 * The eligible roster an intent on `repo` is decided against: the lane's configured reviewers joined with the
 * default-branch actor list, minus the intent's author. The two are read in different places, so joining them here is
 * what keeps the dispatcher and the workflow on one rule; a difference is logged, because a login one side counts and
 * the other does not would otherwise look like a revision that simply never reaches its quorum (#780 review).
 */
async function eligibleRosterFor(
  gh: GhRunner, repo: string, runtimeLogins: readonly string[], authorLogin: string, log: ConsumerLog,
): Promise<string[]> {
  const branch = await readBranchRoster(gh, repo);
  if (branch === null) {
    log("info", "intent reviewer roster: the default-branch actor list is unreadable", { repo, roster: "runtime" });
    return eligibleRoster(runtimeLogins, authorLogin);
  }
  const joined = joinRosters(runtimeLogins, branch, authorLogin);
  if (joined.onlyRuntime.length > 0 || joined.onlyBranch.length > 0) {
    log("info", "intent reviewer roster differs from the default branch", {
      repo, configuredOnly: joined.onlyRuntime, branchOnly: joined.onlyBranch,
    });
  }
  return joined.roster;
}

/** Why this revision is no longer dispatched: the workflow's label is already on, or the decisions ended it. */
function reviewOutcome(
  comments: readonly IntentComment[], revision: string, authorLogin: string, reviewers: readonly string[],
): "approved" | "not-ready" | "waiting" {
  const decision = evaluateRevision({ comments, revision, authorLogin, reviewers });
  if (decision.status === "not-ready") return "not-ready";
  return decision.status;
}

export interface IssueDispatchDeps {
  config: PipelineConfig;
  work: MeshJobsWorkConfig;
  store: Pick<WorkStore, "listWorks"> & Partial<Pick<WorkStore, "listEvents" | "appendEvent" | "setState" | "latestEndedSession" | "continueAfterLimit" | "rereviewNoticeSent" | "recordRereviewNotice" | "rereviewNoticePending" | "markRereviewNoticeSent" | "rereviewNoticeLogins">>;
  mesh: Pick<MeshJobsClient, "enqueue"> & Partial<Pick<MeshJobsClient, "getJob">>;
  gh: GhRunner;
  /** How a re-review notice leaves the host (rfcclub/anima#730); absent means no notice outside the lane. */
  notify?: RereviewNotify;
  /** Manages `claimed:<agent>` labels on approved issues (rfcclub/anima#833); absent skips claim label writes and stale release. */
  issueClaims?: IssueClaimPort;
  log: ConsumerLog;
  /** How long a revising work without progress holds reviseWaiting / a slot (default 2 hours). */
  reviseStallMs?: number;
  /** Overrides `config.staleClaimMs` for stale `claimed:<agent>` release (default 24h). */
  staleClaimMs?: number;
  now?: () => number;
  /** Mesh IDs of reviewers working right now; their handover clock waits. */
  busyReviewers?: () => Iterable<string> | Promise<Iterable<string>>;
  /** Refresh work states before deciding which author has a runnable revision. */
  beforeIssueDispatch?: () => Promise<void>;
  /**
   * Per-repository backoff for the outside-lane re-review poll (rfcclub/anima#730): a failing `gh` call is retried
   * with a growing delay instead of on every tick. The pipeline owns one map for its lifetime.
   */
  pollBackoff?: Map<string, { failures: number; retryAt: number }>;
}

/**
 * Whether a start job can no longer run: it expired with no live claim (a claim lease can outlast the job's expiry,
 * and re-dispatching then would start a second writer), or every worker it is eligible for already holds a failed or
 * reported claim on it, which the queue never lets them claim again. An unreadable job is not dead (fail closed).
 */
async function startJobIsDead(
  mesh: IssueDispatchDeps["mesh"], job: { id: string; state: string }, pinnedAuthor?: string,
): Promise<boolean> {
  if (job.state !== "expired" && job.state !== "queued") return false;
  if (!mesh.getJob) return false;
  let details: Awaited<ReturnType<NonNullable<typeof mesh.getJob>>>;
  try {
    details = await mesh.getJob(job.id);
  } catch {
    return false;
  }
  // The job may have completed between the caller's read and the claims read.
  if ((details.id !== undefined && details.id !== job.id) ||
      (details.state !== undefined && details.state !== job.state)) return false;
  if (details.claims.some((claim) => claim.state === "active")) return false;
  if (job.state === "expired") return true;
  const eligible = details.eligible ?? [];
  if (pinnedAuthor) {
    const pinned = pinnedAuthor.toLowerCase();
    if (details.eligible && !eligible.some((worker) => worker.toLowerCase() === pinned)) return true;
    return details.claims.some((claim) => claim.worker.toLowerCase() === pinned &&
      (claim.state === "failed" || claim.state === "reported"));
  }
  return eligible.length > 0 && eligible.every((worker) =>
    details.claims.some((claim) => claim.worker === worker && (claim.state === "failed" || claim.state === "reported")));
}

const REDISPATCH_EVENT = "start-job-redispatched";

/** The mesh ID of the author a work is pinned to, or null if it cannot be resolved (rfcclub/anima#716). */
function resolveAuthorMeshId(work: MeshJobsWorkConfig, agent: string): string | null {
  const id = agent === work.author
    ? work.authorMeshId
    : work.extraAuthors?.find((author) => author.agent === agent)?.meshId;
  const trimmed = id?.trim();
  return trimmed ? trimmed : null;
}

/** Best-effort removal of this work's own `claimed:<author>` label when abandoning or expiring a work. */
async function releaseOwnClaimBestEffort(
  deps: IssueDispatchDeps,
  record: Pick<WorkRecord, "workId" | "repo" | "issue" | "author">,
): Promise<void> {
  if (!deps.issueClaims) return;
  try {
    await deps.issueClaims.releaseIssueClaim({ repo: record.repo, issue: record.issue, author: record.author });
  } catch (error) {
    deps.log("error", "could not release issue claim", {
      repo: record.repo, issue: record.issue, workId: record.workId, author: record.author, error: errorText(error),
    });
  }
}

/**
 * A work that was created for a start job but never ran (`queued`, no session) is orphaned when that job expires
 * unclaimed: the work stays queued and every later poll skips the issue. Returns true when the issue is handled here
 * (an orphan was re-dispatched, blocked or is still waiting on a live job) and must not be dispatched again.
 */
async function recoverQueuedWork(
  deps: IssueDispatchDeps, repo: string, issue: number, digest: string, record: WorkRecord, now: () => number,
  priority?: number,
): Promise<boolean> {
  const { config, work, store, mesh, log } = deps;
  const { listEvents, appendEvent, setState } = store;
  if (!listEvents || !appendEvent || !setState) {
    log("info", "issue dispatch skipped: work already active", { repo, issue });
    return false;
  }
  const attempts = listEvents.call(store, record.workId).filter((event) => event.kind === REDISPATCH_EVENT).length;
  const max = config.maxStartRedispatch ?? 2;
  const authorMeshId = resolveAuthorMeshId(work, record.author);
  if (!authorMeshId) {
    log("error", "start job recovery skipped: work author has no mesh ID", { repo, issue, workId: record.workId });
    return false;
  }
  const input = { repo, issue, digest, authorMeshId, now: now(), workId: record.workId, ...(priority === undefined ? {} : { priority }) };
  try {
    // A replay of the current attempt's key returns the existing job, so its state tells whether it can still run.
    const current = await mesh.enqueue(buildStartWorkJob({ ...input, attempt: attempts }));
    if (!(await startJobIsDead(mesh, current, authorMeshId))) {
      log("info", "issue dispatch skipped: work already active", { repo, issue });
      return false;
    }
    // The remote reads above can take a while: act only if the work is still the one that was decided on.
    const fresh = store.listWorks().find((w) => w.workId === record.workId);
    if (!fresh || fresh.state !== "queued" || fresh.sessionsUsed !== 0 || fresh.generation !== record.generation) {
      log("info", "start job recovery skipped: the work changed while the job was read", { repo, issue, workId: record.workId });
      return false;
    }
    if (config.dispatchMode === "assignee") {
      if (!config.laneAssignee || !config.allowedAssigners?.length) {
        log("error", "start job recovery skipped: assignee mode requires laneAssignee and allowedAssigners", { repo, issue, workId: record.workId });
        return false;
      }
      const verified = await verifyAssigneeDispatch(deps.gh, repo, "issue", issue, config.laneAssignee, config.allowedAssigners);
      if (!verified.ok) {
        log("info", "issue dispatch skipped: invalid or disallowed assignee", {
          repo, issue, workId: record.workId, ...(verified.actor ? { actor: verified.actor } : {}), reason: verified.reason,
        });
        return false;
      }
      const afterVerify = store.listWorks().find((w) => w.workId === record.workId);
      if (!afterVerify || afterVerify.state !== "queued" || afterVerify.sessionsUsed !== 0 || afterVerify.generation !== record.generation) {
        log("info", "start job recovery skipped: the work changed while the job was read", { repo, issue, workId: record.workId });
        return false;
      }
    }
    if (attempts >= max) {
      setState.call(store, record.workId, "blocked", `start job expired ${attempts + 1} times without running`);
      log("info", "work blocked: start job expired", { repo, issue, workId: record.workId, attempts: attempts + 1 });
      await releaseOwnClaimBestEffort(deps, record);
      return false;
    }
    const next = await mesh.enqueue(buildStartWorkJob({ ...input, attempt: attempts + 1 }));
    // Charged only once the replacement job was accepted, so a failing gateway does not use the attempts up.
    appendEvent.call(store, record.workId, REDISPATCH_EVENT, { attempt: attempts + 1, expiredJob: current.id, jobId: next.id });
    log("info", "start job re-dispatched", { repo, issue, workId: record.workId, attempt: attempts + 1, jobId: next.id });
    return next.state === "queued" || next.state === "reported";
  } catch (error) {
    log("error", "start job recovery failed", { repo, issue, error: errorText(error) });
    return false;
  }
}

/** Normalize a GraphQL Actor (`User` or `Bot`) so bot actors match REST-style `<slug>[bot]` allowlist entries. */
function normalizeGraphQlActor(actor: { __typename?: unknown; login?: unknown } | null | undefined): string | null {
  const login = typeof actor?.login === "string" ? actor.login.trim() : "";
  if (!login) return null;
  if (actor?.__typename === "Bot" && !login.toLowerCase().endsWith("[bot]")) {
    return `${login}[bot]`;
  }
  return login;
}

export type AssigneeVerificationResult =
  | { ok: true; actor: string }
  | { ok: false; actor?: string; reason: string };

/**
 * Verify in one fail-closed GraphQL query that `laneAssignee` is currently assigned on the issue or pull request and
 * that the latest `ASSIGNED_EVENT` for `laneAssignee` was performed by an actor on `allowedAssigners` (#686).
 */
export async function verifyAssigneeDispatch(
  gh: GhRunner,
  repo: string,
  kind: "issue" | "pr",
  number: number,
  laneAssignee: string,
  allowedAssigners: string[],
): Promise<AssigneeVerificationResult> {
  const [owner, name] = repo.split("/");
  if (!owner || !name) return { ok: false, reason: "invalid repository" };
  const field = kind === "issue" ? "issue" : "pullRequest";
  const query = [
    "query($owner:String!,$name:String!,$number:Int!){",
    `repository(owner:$owner,name:$name){${field}(number:$number){`,
    "assignees(first:100){nodes{login} pageInfo{hasNextPage}} ",
    "timelineItems(last:100,itemTypes:[ASSIGNED_EVENT]){",
    "nodes{__typename ... on AssignedEvent{createdAt actor{__typename login} assignee{__typename ... on User{login} ... on Bot{login} ... on Mannequin{login}}}}",
    "}}}}",
  ].join("");

  let parsed: {
    errors?: unknown;
    data?: {
      repository?: Record<string, {
        assignees?: { nodes?: Array<{ login?: unknown } | null>; pageInfo?: { hasNextPage?: unknown } };
        timelineItems?: {
          nodes?: Array<{
            __typename?: unknown;
            createdAt?: unknown;
            actor?: { __typename?: unknown; login?: unknown } | null;
            assignee?: { __typename?: unknown; login?: unknown } | null;
          } | null>;
        };
      } | null>;
    };
  };
  try {
    const raw = await gh([
      "api", "graphql",
      "-f", `query=${query}`,
      "-f", `owner=${owner}`,
      "-f", `name=${name}`,
      "-F", `number=${number}`,
    ]);
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return { ok: false, reason: "assignment timeline unreadable" };
  }

  const subject = parsed.data?.repository?.[field];
  const assignees = subject?.assignees;
  const timeline = subject?.timelineItems;
  if (
    parsed.errors
    || !subject
    || !Array.isArray(assignees?.nodes)
    || assignees.pageInfo?.hasNextPage !== false
    || !Array.isArray(timeline?.nodes)
  ) {
    return { ok: false, reason: "assignment timeline unreadable" };
  }

  const targetLower = laneAssignee.toLowerCase();
  const isAssigned = assignees.nodes.some(
    (entry) => typeof entry?.login === "string" && entry.login.toLowerCase() === targetLower,
  );
  if (!isAssigned) {
    return { ok: false, reason: "lane assignee not assigned" };
  }

  let matchedActor: string | null = null;
  for (let i = timeline.nodes.length - 1; i >= 0; i -= 1) {
    const node = timeline.nodes[i];
    if (!node) continue;
    const typeName = typeof node.__typename === "string" ? node.__typename : "";
    if (typeName !== "AssignedEvent" && typeName !== "ASSIGNED_EVENT") continue;
    const assignedLogin = typeof node.assignee?.login === "string" ? node.assignee.login.trim() : "";
    if (assignedLogin.toLowerCase() !== targetLower) continue;
    matchedActor = normalizeGraphQlActor(node.actor);
    if (!matchedActor) return { ok: false, reason: "assignment actor unreadable" };
    break;
  }

  if (!matchedActor) {
    return { ok: false, reason: "no matching assignment event" };
  }

  const allowed = allowedAssigners.some((entry) => entry.toLowerCase() === matchedActor!.toLowerCase());
  if (!allowed) {
    return { ok: false, actor: matchedActor, reason: "assigner not allowed" };
  }
  return { ok: true, actor: matchedActor };
}

/** Post one short visibility comment when assignee mode takes an issue or PR; failures are logged and never fatal. */
async function postDispatchCommentBestEffort(
  gh: GhRunner,
  log: ConsumerLog,
  repo: string,
  number: number,
  body: string,
): Promise<void> {
  try {
    await gh(["api", "-X", "POST", `repos/${repo}/issues/${number}/comments`, "-f", `body=${body}`]);
  } catch (error) {
    log("error", "could not post dispatch comment", { repo, number, error: errorText(error) });
  }
}

/** Whether the issue's current labels leave it to the lane: readable, unassigned, and unclaimed. */
async function issueIsLaneEligible(
  gh: GhRunner, repo: string, issue: number,
): Promise<{ ok: true } | { ok: false; claimed?: string[] }> {
  try {
    const raw = await gh(["api", `repos/${repo}/issues/${issue}`, "--jq", "[.labels[].name]"]);
    const names = JSON.parse(raw) as unknown;
    if (!Array.isArray(names) || !names.every((name) => typeof name === "string")) return { ok: false };
    if (names.includes(ASSIGNED_LABEL)) return { ok: false };
    const claimed = findClaimedLabels(names);
    if (claimed.length > 0) return { ok: false, claimed };
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

/**
 * Confirm a blocked issue is still approved (and, when a lane label is configured, still in the lane), not parked,
 * not claimed by another agent, and has no merged closing PR. Any incomplete response fails closed.
 */
export async function issueStillNeedsWork(
  gh: GhRunner, repo: string, issue: number, digest: string, label: string, laneLabel?: string, ownClaimLabel?: string,
  options?: { assigneeMode?: { laneAssignee: string } },
): Promise<boolean> {
  const [owner, name] = repo.split("/");
  const assigneeField = options?.assigneeMode ? " assignees(first:100){nodes{login} pageInfo{hasNextPage}}" : "";
  const query = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){state body labels(first:100){nodes{name} pageInfo{hasNextPage}}${assigneeField} closedByPullRequestsReferences(first:100,includeClosedPrs:true){nodes{merged} pageInfo{hasNextPage}}}}}`;
  try {
    const raw = await gh(["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${issue}`]);
    const parsed = JSON.parse(raw) as { errors?: unknown; data?: { repository?: { issue?: {
      state?: unknown; body?: unknown; labels?: { nodes?: Array<{ name?: unknown }>; pageInfo?: { hasNextPage?: unknown } };
      assignees?: { nodes?: Array<{ login?: unknown } | null>; pageInfo?: { hasNextPage?: unknown } };
      closedByPullRequestsReferences?: { nodes?: Array<{ merged?: unknown }>; pageInfo?: { hasNextPage?: unknown } };
    } } } };
    const current = parsed.data?.repository?.issue;
    const labels = current?.labels;
    const prs = current?.closedByPullRequestsReferences;
    const labelNames = Array.isArray(labels?.nodes)
      ? labels.nodes.map((entry) => (typeof entry?.name === "string" ? entry.name : "")).filter(Boolean)
      : [];
    const ownAgent = ownClaimLabel ? parseClaimedAgent(ownClaimLabel) : null;
    const isBugInAssigneeMode = Boolean(options?.assigneeMode) && labelNames.some((entry) => entry.toLowerCase() === "bug");
    const assigneeOk = !options?.assigneeMode || (
      Array.isArray(current?.assignees?.nodes)
      && current.assignees.pageInfo?.hasNextPage === false
      && current.assignees.nodes.some((entry) =>
        typeof entry?.login === "string" && entry.login.toLowerCase() === options.assigneeMode!.laneAssignee.toLowerCase())
    );
    return !parsed.errors && current?.state === "OPEN" && typeof current.body === "string" && issueDigest(current.body) === digest &&
      Array.isArray(labels?.nodes) && labels.pageInfo?.hasNextPage === false &&
      (isBugInAssigneeMode || labelNames.includes(label)) &&
      assigneeOk &&
      (laneLabel === undefined || labelNames.includes(laneLabel)) &&
      !labelNames.includes(PARKED_LABEL) &&
      !labelNames.includes(ASSIGNED_LABEL) &&
      !hasForeignClaimLabel(labelNames, ownAgent) &&
      Array.isArray(prs?.nodes) && prs.pageInfo?.hasNextPage === false && prs.nodes.every((entry) => entry.merged === false);
  } catch {
    return false;
  }
}

/** Whether a revising work has had job progress within `reviseStallMs` (rfcclub/anima#781). */
function reviseWithinLimit(store: IssueDispatchDeps["store"], record: WorkRecord, now: number, limitMs: number): boolean {
  if (record.state !== "revising") return true;
  const events = store.listEvents ? store.listEvents(record.workId) : [];
  const progress = latestReviseProgressMs(events, record.prHead);
  const lastAt = progress ? progress.lastProgressAt : (Date.parse(record.updatedAt) || 0);
  return now - lastAt < limitMs;
}

/**
 * Whether a work counts against the backlog limit: running always; revising only while progress is within
 * reviseStallMs; queued or checkpointed only while something touched it within a job's lifetime.
 */
function holdsSlot(store: IssueDispatchDeps["store"], record: WorkRecord, now: number, reviseStallMs = DEFAULT_REVISE_STALL_MS): boolean {
  if (record.state === "running") return true;
  if (record.state === "revising") return reviseWithinLimit(store, record, now, reviseStallMs);
  if (record.state !== "queued" && record.state !== "checkpointed") return false;
  const last = Math.max(Date.parse(record.updatedAt) || 0,
    ...(store.listEvents ? store.listEvents(record.workId).map((event) => Date.parse(event.at) || 0) : []));
  return now - last < DAY_MS;
}

/** True once the work has been continued after an execution limit, so it belongs to the draining backlog. */
function hasContinuedAfterLimit(store: IssueDispatchDeps["store"], record: WorkRecord): boolean {
  return store.listEvents ? store.listEvents(record.workId).some((event) => event.kind === "limit-continuation") : false;
}

/**
 * Configured authors that currently have no open PR waiting for or running a revision (rfcclub/anima#712, #716, #781).
 * Reserving a revision changes the work to running, so that author keeps priority while the session executes,
 * while other idle authors in the pool remain eligible for newly approved issues.
 * A revising work whose last progress event is past reviseStallMs does not hold the author busy.
 */
function freeAuthorsForNewWork(
  store: IssueDispatchDeps["store"],
  work: MeshJobsWorkConfig,
  now: number,
  reviseStallMs = DEFAULT_REVISE_STALL_MS,
): Array<{ agent: string; meshId: string }> {
  const busy = new Set(
    store.listWorks()
      .filter((record) =>
        record.prNumber !== null &&
        (record.state === "running" || (record.state === "revising" && reviseWithinLimit(store, record, now, reviseStallMs))))
      .map((record) => record.author),
  );
  const configured = [
    { agent: work.author, meshId: work.authorMeshId },
    ...(work.extraAuthors ?? []).map((extra) => ({ agent: extra.agent, meshId: extra.meshId })),
  ];
  return configured.filter((entry) => !busy.has(entry.agent));
}

/**
 * Cheap, local checks first: only a limit block with a work root may cost remote calls. A work carries no allowance
 * any more (rfcclub/anima#776): the store re-arms it once per trusted limit stop, and the next session is then
 * decided by the agent's budget.
 */
function mayContinue(store: IssueDispatchDeps["store"], record: WorkRecord): boolean {
  return LIMIT_BLOCK_REASON.test(record.blockedReason ?? "") && existsSync(record.root);
}

/** Recover an existing checkpoint without guessing about the original job or racing a local supervisor. */
async function recoverCheckpointedWork(
  deps: IssueDispatchDeps, repo: string, issue: number, digest: string, record: WorkRecord, now: () => number,
  priority?: number,
): Promise<boolean> {
  const { store, mesh, config, work, log } = deps;
  if (!store.listEvents || !store.appendEvent || !store.setState || !store.latestEndedSession || !mesh.getJob ||
      (record.state === "blocked" && !store.continueAfterLimit)) return false;
  const authorMeshId = resolveAuthorMeshId(work, record.author);
  if (!authorMeshId) {
    log("error", "checkpoint recovery skipped: work author has no mesh ID", { repo, issue, workId: record.workId });
    return false;
  }
  let continued = false;
  try {
    const lock = acquireWorkLock(record.root);
    if (!lock) return false;
    try {
      const fresh = () => store.listWorks().find((candidate) => candidate.workId === record.workId);
      const unchanged = (candidate: WorkRecord | undefined) => candidate && candidate.state === record.state &&
        candidate.generation === record.generation && candidate.root === record.root && candidate.sessionsUsed === record.sessionsUsed &&
        candidate.approvedDigest.toLowerCase() === digest;
      if (!unchanged(fresh())) return false;
      const session = store.latestEndedSession(record.workId);
      if (!session || session.generation !== record.generation) return false;
      let events = store.listEvents(record.workId);
      const reservedSeq = events.filter((event) => event.kind === "session-reserved" &&
        (event.detail as { no?: unknown } | null)?.no === session.no).at(-1)?.seq ?? 0;
      const latestDispatch = events.filter((event) => event.kind === REDISPATCH_EVENT && event.seq > reservedSeq).at(-1);
      const dispatchedId = (latestDispatch?.detail as { jobId?: unknown } | undefined)?.jobId;
      const currentId = typeof dispatchedId === "string" ? dispatchedId : session.jobId;
      const current = await mesh.getJob(currentId);
      if (current.id !== currentId || !(await startJobIsDead(mesh, current, authorMeshId))) return false;
      // Every replacement enqueue rechecks the issue, including a retry after an allowance was already granted.
      if (config.dispatchMode === "assignee" && (!config.laneAssignee || !config.allowedAssigners?.length)) {
        log("error", "checkpoint recovery skipped: assignee mode requires laneAssignee and allowedAssigners", { repo, issue, workId: record.workId });
        return false;
      }
      const assigneeOpt = config.dispatchMode === "assignee" && config.laneAssignee
        ? { assigneeMode: { laneAssignee: config.laneAssignee } }
        : undefined;
      if (!(await issueStillNeedsWork(deps.gh, repo, issue, digest, config.issueLabel, config.laneLabel, claimLabelFor(record.author), assigneeOpt))) return false;
      if (!unchanged(fresh())) return false;
      const competing = store.listWorks().some((candidate) => candidate.workId !== record.workId &&
        candidate.repo.toLowerCase() === repo.toLowerCase() && candidate.issue === issue && ACTIVE_STATES.has(candidate.state));
      if (competing) return false;
      if (config.dispatchMode === "assignee") {
        const verified = await verifyAssigneeDispatch(deps.gh, repo, "issue", issue, config.laneAssignee!, config.allowedAssigners!);
        if (!verified.ok) {
          log("info", "issue dispatch skipped: invalid or disallowed assignee", {
            repo, issue, workId: record.workId, ...(verified.actor ? { actor: verified.actor } : {}), reason: verified.reason,
          });
          return false;
        }
        if (!unchanged(fresh())) return false;
      }
      if (record.state === "blocked") {
        const resumed = store.continueAfterLimit!({ workId: record.workId, root: record.root, generation: record.generation,
          sessionId: session.sessionId, jobType: "start-work", state: "blocked" });
        if (!resumed) return false;
        continued = true;
        events = store.listEvents(record.workId);
      }
      const reset = events.filter((event) => event.kind === "limit-continuation" || event.kind === "operator-recovery").at(-1);
      const attempts = events.filter((event) => event.kind === REDISPATCH_EVENT && event.seq > (reset?.seq ?? 0)).length;
      if (attempts >= (config.maxStartRedispatch ?? 2)) {
        store.setState(record.workId, "blocked", `start job expired ${attempts + 1} times without running`);
        await releaseOwnClaimBestEffort(deps, record);
        return continued;
      }
      const next = await mesh.enqueue(buildStartWorkJob({ repo, issue, digest, authorMeshId,
        now: now(), workId: record.workId, attempt: attempts + 1, ...(reset ? { continuation: reset.seq } : {}),
        ...(priority === undefined ? {} : { priority }) }));
      const after = fresh();
      if (!after || after.state !== "checkpointed" || after.generation !== record.generation || after.root !== record.root) return continued;
      store.appendEvent(record.workId, REDISPATCH_EVENT, { attempt: attempts + 1, expiredJob: current.id, jobId: next.id });
      log("info", "start job re-dispatched", { repo, issue, workId: record.workId, attempt: attempts + 1, jobId: next.id });
      return continued || next.state === "queued" || next.state === "reported";
    } finally {
      lock.release();
    }
  } catch (error) {
    log("error", "checkpointed start job recovery failed", { repo, issue, error: errorText(error) });
    return continued;
  }
}

/** One poll. Returns the number of jobs the gateway accepted (a replay counts as zero for logging). */
export async function dispatchApprovedIssues(deps: IssueDispatchDeps): Promise<number> {
  const { config, work, store, mesh, gh, log } = deps;
  // Do not guess whether a blocked revision is runnable. An error aborts this poll and is reported by the caller.
  await deps.beforeIssueDispatch?.();
  const now = deps.now ?? Date.now;
  const startedAt = now();
  let dispatched = 0;

  const assigneeMode = config.dispatchMode === "assignee";
  if (assigneeMode && (!config.laneAssignee || !config.allowedAssigners?.length)) {
    log("error", "issue dispatch skipped: assignee mode requires laneAssignee and allowedAssigners", { repos: config.repos });
    return 0;
  }

  const polled: Array<{ repo: string; issue: GitHubIssue }> = [];
  for (const repo of config.repos) {
    let raw: string;
    try {
      // `title` and `author` are read with every listing because the approval decision below is bound to the exact
      // revision (title+body) and excludes the intent's author (rfcclub/anima#780).
      raw = assigneeMode
        ? await gh([
          "issue", "list", "--repo", repo, "--state", "open", "--assignee", config.laneAssignee!,
          "--json", "number,title,body,author,labels,createdAt,assignees", "--limit", "100",
        ])
        : await gh([
          "issue", "list", "--repo", repo, "--state", "open", "--label", config.issueLabel,
          ...(config.laneLabel === undefined ? [] : ["--label", config.laneLabel]),
          "--json", "number,title,body,author,labels,createdAt", "--limit", "100",
        ]);
    } catch (error) {
      log("error", "issue dispatch poll failed", { repo, error: errorText(error) });
      continue;
    }

    let issues: GitHubIssue[];
    try {
      // The labels are re-checked on the listing because a snapshot can race an edit; the approval decision below then
      // reads the issue's own labels and comments for the exact revision, so a label that no longer matches starts
      // nothing instead of authorising a job on an assumption (rfcclub/anima#780).
      issues = (JSON.parse(raw) as GitHubIssue[]).filter((issue) => {
        const labels = issue.labels ?? [];
        const isBug = assigneeMode && labels.some((label) => label?.name?.toLowerCase() === "bug");
        const assignedOk = !assigneeMode || issue.assignees === undefined
          || issue.assignees.some((entry) =>
            typeof entry?.login === "string" && entry.login.toLowerCase() === config.laneAssignee!.toLowerCase());
        return Number.isInteger(issue?.number) && issue.number > 0
          && assignedOk
          && (isBug || labels.some((label) => label?.name === config.issueLabel))
          && (config.laneLabel === undefined || labels.some((label) => label?.name === config.laneLabel))
          && !labels.some((label) => label?.name === PARKED_LABEL)
          && !labels.some((label) => label?.name === ASSIGNED_LABEL)
          && (config.notBefore === undefined
            || (typeof issue.createdAt === "string" && Date.parse(issue.createdAt) >= config.notBefore));
      });
    } catch {
      log("error", "issue dispatch poll returned invalid JSON", { repo });
      continue;
    }
    for (const issue of issues) polled.push({ repo, issue });
  }

  // Give already-started backlog work a turn before fresh issues consume the shared poll cap (#844).
  // This snapshot only sets the order; recovery still re-reads the work, issue and old claim under the same gates.
  const approvalKey = (repo: string, number: number, digest: string) => `${repo.toLowerCase()}#${number}@${digest.toLowerCase()}`;
  const latestByApproval = new Map<string, WorkRecord>(store.listWorks().map((record) =>
    [approvalKey(record.repo, record.issue, record.approvedDigest), record]));
  const recovering: typeof polled = [];
  const other: typeof polled = [];
  for (const entry of labelledFirst(polled, ({ issue }) => issue.labels)) {
    const latest = latestByApproval.get(approvalKey(entry.repo, entry.issue.number, issueDigest(entry.issue.body)));
    const continuation = latest?.prNumber === null && latest.sessionsUsed > 0 && (
      (latest.state === "blocked" && LIMIT_BLOCK_REASON.test(latest.blockedReason ?? "")) ||
      (latest.state === "checkpointed" && hasContinuedAfterLimit(store, latest))
    );
    (continuation ? recovering : other).push(entry);
  }
  for (const { repo, issue } of [...recovering, ...other]) {
    if (dispatched >= config.maxPerPoll) break;
    const high = hasHighPriority(issue.labels);
    const priority = high ? HIGH_PRIORITY : undefined;
    const digest = issueDigest(issue.body);
    const records = store.listWorks().filter((record) =>
      record.repo.toLowerCase() === repo.toLowerCase() && record.issue === issue.number);
    let open = records.filter((record) => ACTIVE_STATES.has(record.state));
    // A work that never started and was approved for older text is superseded by the edited issue.
    for (const stale of open.filter((r) => r.state === "queued" && r.sessionsUsed === 0 && r.approvedDigest.toLowerCase() !== digest)) {
      if (!store.setState) continue;
      store.setState(stale.workId, "blocked", "superseded: the approved issue text changed before the work started");
      log("info", "queued work superseded by a new approval", { repo, issue: issue.number, workId: stale.workId });
      await releaseOwnClaimBestEffort(deps, stale);
      open = open.filter((r) => r.workId !== stale.workId);
    }
    if (open.length > 0) {
      const orphan = open.find((r) => r.state === "queued" && r.sessionsUsed === 0 && r.approvedDigest.toLowerCase() === digest);
      const checkpoint = open.find((r) => r.state === "checkpointed" && r.sessionsUsed > 0 && r.prNumber === null && r.approvedDigest.toLowerCase() === digest);
      if (orphan && open.length === 1) {
        if (await recoverQueuedWork(deps, repo, issue.number, digest, orphan, now, priority)) dispatched += 1;
      } else if (checkpoint && open.length === 1) {
        if (await recoverCheckpointedWork(deps, repo, issue.number, digest, checkpoint, now, priority)) dispatched += 1;
      } else log("info", "issue dispatch skipped: work already active", { repo, issue: issue.number });
      continue;
    }
    const matching = records.filter((record) => record.approvedDigest.toLowerCase() === digest);
    const latest = matching.at(-1);
    if (latest?.state === "blocked" && latest.sessionsUsed > 0 && latest.prNumber === null && mayContinue(store, latest)) {
      // Drain the blocked backlog slowly: a start job expires a day after it is queued, so flooding the queue
      // behind one author would only expire the jobs and block the works again.
      const inFlight = store.listWorks().filter((record) =>
        holdsSlot(store, record, now(), deps.reviseStallMs) && hasContinuedAfterLimit(store, record)).length;
      if (inFlight >= BACKLOG_IN_FLIGHT_LIMIT) {
        log("info", "blocked work continuation deferred: other works are in flight", { repo, issue: issue.number, inFlight });
        continue;
      }
      if (await recoverCheckpointedWork(deps, repo, issue.number, digest, latest, now, priority)) dispatched += 1;
      continue;
    }
    // Any terminal work for the same approval digest is final: accepted, blocked, or otherwise. An edited
    // issue changes the digest and is the only way to ask for a new attempt.
    if (records.some((record) => record.approvedDigest === digest)) {
      log("info", "issue dispatch skipped: work already exists for this approval", { repo, issue: issue.number });
      continue;
    }
    // The label names no text, so it authorises work only together with evidence bound to the revision read here
    // (rfcclub/anima#780): a quorum of independent reviewers on this title and body, the workflow's own grant for it,
    // or the owner's. An edit that lands after the workflow's last look leaves a label that starts nothing. In
    // assignee mode the owner's own assignment is the instruction, so this review gate does not apply there.
    if (!assigneeMode) {
      let evidence: IntentComment[];
      try {
        evidence = await readIssueComments(gh, repo, issue.number);
      } catch (error) {
        log("error", "issue approval evidence read failed", { repo, issue: issue.number, error: errorText(error) });
        continue;
      }
      const currentRevision = intentRevision(String(issue.title ?? ""), issue.body);
      // Whether the label is on is read from the issue, never assumed: a poll that raced the owner's removal, or a
      // listing that answered with an item the filter no longer matches, must not authorise work the label does not
      // cover (rfcclub/anima#780).
      const approved = workApproved({
        comments: evidence, revision: currentRevision, authorLogin: String(issue.author?.login ?? ""),
        // The same joined roster the intent poll and the repository workflow decide against: a quorum the workflow
        // applied for this revision must admit the work here too (rfcclub/anima#780 review).
        reviewers: await eligibleRosterFor(gh, repo, work.reviewers.map((reviewer) => reviewer.login),
          String(issue.author?.login ?? ""), log),
        labelled: (issue.labels ?? []).some((label) => label?.name === config.issueLabel),
      });
      if (!approved) {
        log("info", "issue dispatch skipped: the label does not cover this revision", {
          repo, issue: issue.number, revision: currentRevision,
        });
        continue;
      }
    }
    // No own active or recoverable work exists for this approval: any `claimed:*` label on the snapshot belongs to
    // another agent. Release it only when stale and idle; otherwise skip the issue so nobody duplicates work (#833).
    const snapshotClaims = findClaimedLabels(issue.labels);
    if (snapshotClaims.length > 0) {
      const staleClaimMs = deps.staleClaimMs ?? config.staleClaimMs ?? DEFAULT_STALE_CLAIM_MS;
      const stillClaimed: string[] = [];
      for (const claimedLabel of snapshotClaims) {
        if (!deps.issueClaims) {
          stillClaimed.push(claimedLabel);
          continue;
        }
        try {
          const released = await deps.issueClaims.releaseStaleClaimIfIdle({
            repo, issue: issue.number, claimedLabel, staleClaimMs, now: now(),
          });
          if (!released.released) stillClaimed.push(claimedLabel);
        } catch (error) {
          log("error", "stale claim check failed", { repo, issue: issue.number, claimedLabel, error: errorText(error) });
          stillClaimed.push(claimedLabel);
        }
      }
      if (stillClaimed.length > 0) {
        log("info", "issue dispatch skipped: claimed by another agent", { repo, issue: issue.number, labels: stillClaimed });
        continue;
      }
    }
    // The list above is a snapshot; the owner or another agent may have taken the issue since it was read. Read the
    // labels again right before the first enqueue and fail closed when they cannot be read.
    const eligibility = await issueIsLaneEligible(deps.gh, repo, issue.number);
    if (!eligibility.ok) {
      if (eligibility.claimed && eligibility.claimed.length > 0) {
        log("info", "issue dispatch skipped: claimed by another agent", { repo, issue: issue.number, labels: eligibility.claimed });
      } else {
        log("info", "issue dispatch skipped: assigned directly or labels unreadable", { repo, issue: issue.number });
      }
      continue;
    }
    // Open pull requests come first per author (rfcclub/anima#712, #716, #781): defer only when every configured
    // author is revising (within reviseStallMs) or running a PR. Keep all configured authors eligible on a new-issue
    // job because Mesh idempotency preserves the original row's eligible list across polls; busy authors release
    // new-work claims in the consumer until their own revision settles.
    const eligibleAuthors = freeAuthorsForNewWork(store, work, now(), deps.reviseStallMs);
    if (eligibleAuthors.length === 0) {
      log("info", "issue dispatch deferred: the author has a pull request waiting for changes", { repo, issue: issue.number });
      continue;
    }
    let assignedBy: string | undefined;
    if (assigneeMode) {
      const verified = await verifyAssigneeDispatch(gh, repo, "issue", issue.number, config.laneAssignee!, config.allowedAssigners!);
      if (!verified.ok) {
        log("info", "issue dispatch skipped: invalid or disallowed assignee", {
          repo, issue: issue.number, ...(verified.actor ? { actor: verified.actor } : {}), reason: verified.reason,
        });
        continue;
      }
      assignedBy = verified.actor;
    }
    try {
      const base = {
        repo, issue: issue.number, digest, authorMeshId: work.authorMeshId,
        extraAuthorMeshIds: (work.extraAuthors ?? []).map((extra) => extra.meshId), now: now(),
        ...(priority === undefined ? {} : { priority }),
      };
      let job = await mesh.enqueue(buildStartWorkJob(base));
      // A replay of an approval whose job expired unclaimed (no work exists yet to recover): try the next attempt
      // key, bounded, so the approval is not stuck behind a dead job.
      const maxAttempts = config.maxStartRedispatch ?? 2;
      let dead = await startJobIsDead(mesh, job);
      for (let attempt = 1; dead && attempt <= maxAttempts; attempt += 1) {
        job = await mesh.enqueue(buildStartWorkJob({ ...base, attempt }));
        dead = await startJobIsDead(mesh, job);
      }
      if (dead) {
        log("info", "issue dispatch stopped: every start job for this approval is dead", { repo, issue: issue.number, digest });
        continue;
      }
      const acceptedFresh = (job.state === "queued" || job.state === "reported") && freshJob(job, startedAt);
      if (acceptedFresh) dispatched += 1;
      log("info", "issue dispatched", { repo, issue: issue.number, jobId: job.id, digest });
      if (acceptedFresh && assigneeMode && assignedBy) {
        await postDispatchCommentBestEffort(
          gh, log, repo, issue.number,
          `Dispatched start-work job \`${job.id}\` for assignee \`${config.laneAssignee!}\` (assigned by \`${assignedBy}\`).`,
        );
      }
    } catch (error) {
      log("error", "issue dispatch enqueue failed", { repo, issue: issue.number, error: errorText(error) });
    }
  }
  return dispatched;
}

/**
 * One poll for draft intents: an open issue with the intent label, without the approval label, created after the
 * cutoff, gets one review-intent job per title+body revision. The reviewer's tick of the workflow-owned approval
 * box is the evidence; the workflow then applies the approval label and the next work poll starts the work.
 */
export async function dispatchIntentReviews(deps: IssueDispatchDeps): Promise<number> {
  const { config, work, mesh, gh, log } = deps;
  const now = deps.now ?? Date.now;
  const startedAt = now();
  let dispatched = 0;
  let eligible = 0;
  const logged = new Set<string>();
  const polledRepos: string[] = [];

  const polled: Array<{ repo: string; issue: GitHubIssue }> = [];
  for (const repo of config.repos) {
    let raw: string;
    try {
      raw = await gh([
        "issue", "list", "--repo", repo, "--state", "open", "--label", config.intentLabel,
        "--json", "number,title,body,labels,createdAt,author", "--limit", "100",
      ]);
    } catch (error) {
      log("error", "intent dispatch poll failed", { repo, error: errorText(error) });
      continue;
    }

    let issues: GitHubIssue[];
    try {
      issues = (JSON.parse(raw) as GitHubIssue[]).filter((issue) => {
        const labels = (issue.labels ?? []).map((label) => label?.name);
        return Number.isInteger(issue?.number) && issue.number > 0
          && labels.includes(config.intentLabel)
          && !labels.includes(config.issueLabel)
          && (config.notBefore === undefined
            || (typeof issue.createdAt === "string" && Date.parse(issue.createdAt) >= config.notBefore));
      });
    } catch {
      log("error", "intent dispatch poll returned invalid JSON", { repo });
      continue;
    }
    polledRepos.push(repo);
    eligible += issues.length;
    for (const issue of issues) polled.push({ repo, issue });
  }

  for (const { repo, issue } of labelledFirst(polled, (entry) => entry.issue.labels)) {
    if (dispatched >= config.maxIntentPerPoll) break;
    const revision = intentRevision(String(issue.title ?? ""), issue.body);
    const authorLogin = String(issue.author?.login ?? "");
    // Reviewing is sequential and stops early (rfcclub/anima#780): the decisions already on the issue say who, if
    // anyone, is next. A quorum, or one "not ready", ends the revision here and spends nobody.
    let comments: IntentComment[];
    try {
      comments = await readIssueComments(gh, repo, issue.number);
    } catch (error) {
      log("error", "intent review decision read failed", { repo, issue: issue.number, error: errorText(error) });
      continue;
    }
    // The dispatcher decides against the same roster the repository workflow counts: the lane's reviewers joined with
    // the default-branch actor list, minus the intent's author. Reading them separately let a login count on one side
    // and not the other, which stalls a revision that already has its quorum (rfcclub/anima#780 review).
    const roster = await eligibleRosterFor(gh, repo, work.reviewers.map((reviewer) => reviewer.login), authorLogin, log);
    const next = nextIntentReviewer({
      // Only a lane reviewer can be sent a review job, so the dispatch side stays the configured slots; the decision
      // it takes is against the joined roster, so a quorum that includes a branch-only login ends the review here
      // instead of spending another reviewer (rfcclub/anima#780 review).
      reviewers: work.reviewers, roster, authorLogin, comments, revision,
    });
    if (!next) {
      log("info", "intent review finished for this revision", {
        repo, issue: issue.number, revision, reason: reviewOutcome(comments, revision, authorLogin, roster),
      });
      continue;
    }
    const excluded = [...new Set([
      work.authorMeshId,
      ...work.reviewers.filter((reviewer) => reviewer.meshId !== next.meshId).map((reviewer) => reviewer.meshId),
    ])];
    try {
      const job = await mesh.enqueue(buildIntentReviewJob({
        repo, issue: issue.number, revision, reviewerMeshId: next.meshId,
        authorMeshId: work.authorMeshId, excludedMeshIds: excluded, now: now(),
        ...(hasHighPriority(issue.labels) ? { priority: HIGH_PRIORITY } : {}),
      }));
      if ((job.state === "queued" || job.state === "reported") && freshJob(job, startedAt)) dispatched += 1;
      // This is the same timestamp heuristic used for the cap, not proof of creation: a rapid restart or clock
      // skew may classify a replay as fresh. An authoritative distinction requires a gateway response field.
      if ((job.state === "queued" || job.state === "reported") && freshJob(job, startedAt) && !logged.has(job.id)) {
        logged.add(job.id);
        log("info", "intent review dispatch observed (approximate)", {
          repo, issue: issue.number, jobId: job.id, revision, createdAt: job.createdAt, freshness: "approximate",
        });
      }
    } catch (error) {
      log("error", "intent review enqueue failed", { repo, issue: issue.number, error: errorText(error) });
    }
  }
  // One heartbeat per poll so an operator can see that the poll ran and which intents are waiting for review.
  log("info", "intent review poll", { repos: polledRepos, eligible, dispatched, freshness: "approximate" });
  return dispatched;
}

interface GitHubPullRequest {
  number: number;
  headRefOid?: string;
  headRefName?: string;
  isDraft?: boolean;
  createdAt?: string;
  author?: { login?: string };
  labels?: Array<{ name?: string }>;
  assignees?: Array<{ login?: string }>;
}

/** The fields of GitHub's REST pull object the open-pull list is read for. */
interface GitHubRestPull {
  number?: unknown;
  draft?: unknown;
  created_at?: unknown;
  user?: { login?: unknown } | null;
  head?: { sha?: unknown; ref?: unknown } | null;
}

/** `gh api --paginate --jq '.[]'` prints no lines, one JSON object, or one JSON object per line. */
function parsePullList(text: string): unknown[] {
  const lines = text.split("\n").filter((line) => line.trim());
  if (lines.length === 0) return [];
  try {
    const items = lines.map((line) => JSON.parse(line));
    return items.length === 1 && Array.isArray(items[0]) ? items[0] as unknown[] : items;
  } catch {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [parsed];
  }
}

/**
 * One REST pull object as the list row the poll reasons about, or null when it is not a pull request at all. Fields
 * are carried through as they are, so a row without a head SHA or with an unusable number is dropped by the caller's
 * filter rather than guessed at.
 */
function toListRow(raw: unknown): GitHubPullRequest | null {
  if (typeof raw !== "object" || raw === null) return null;
  const pull = raw as GitHubRestPull;
  return {
    number: Number(pull.number),
    ...(typeof pull.head?.sha === "string" ? { headRefOid: pull.head.sha } : {}),
    ...(typeof pull.head?.ref === "string" ? { headRefName: pull.head.ref } : {}),
    isDraft: pull.draft === true,
    ...(typeof pull.created_at === "string" ? { createdAt: pull.created_at } : {}),
    ...(typeof pull.user?.login === "string" ? { author: { login: pull.user.login } } : {}),
  };
}

/**
 * A work-lane branch, `work/<issue>-w<workId>` (src/work/store.ts). A pull request on one belongs to the work
 * reconciler, which watches its head and its review job; the outside-lane poll must never notify it as well.
 */
const LANE_BRANCH = /^work\/[0-9]+-w[0-9a-f]{6,16}$/;

/** The shortest backoff after a failed re-review poll; longer poll intervals start at half the interval. */
const REREVIEW_POLL_BACKOFF_BASE_MS = 60_000;

/**
 * One poll for open pull requests outside the work loop whose head moved on: a reviewer with a standing review
 * (approval or change request) on an earlier head is told once that the new head needs one (rfcclub/anima#730).
 * Duck-typed PRs, drafts, closed pull requests and lane pull requests produce nothing. The notice is recorded in
 * the store before it is sent, so a restart never notifies twice. Returns the number of reviewers told.
 */
export async function notifyRereviews(deps: IssueDispatchDeps): Promise<number> {
  const { config, work, gh, log, notify } = deps;
  if (!notify || work.reviewers.length === 0 || !deps.store.rereviewNoticeSent
    || !deps.store.recordRereviewNotice || !deps.store.rereviewNoticePending
    || !deps.store.markRereviewNoticeSent) return 0;
  const workPrs = new Set(deps.store.listWorks()
    .filter((record) => record.prNumber !== null)
    .map((record) => `${record.repo.toLowerCase()}#${record.prNumber}`));
  const github = ghWorkGitHub(gh);
  let told = 0;

  const now = deps.now ?? Date.now;
  for (const repo of config.reviewRepos) {
    // A repository whose poll failed is not asked again until its backoff passed, so a broken or slow `gh` is not
    // re-read on every tick (rfcclub/anima#730). A success clears the entry.
    const backoff = deps.pollBackoff?.get(repo);
    if (backoff && now() < backoff.retryAt) continue;
    let raw: string;
    try {
      // Every open pull request, not the first page of them: a truncated list would silently leave standing
      // reviewers on the pull requests beyond it waiting (rfcclub/anima#730). `--paginate` with `--jq '.[]'` prints
      // one REST pull object per line.
      raw = await gh([
        "api", `repos/${repo}/pulls?state=open&per_page=100`, "--paginate", "--jq", ".[]",
      ]);
    } catch (error) {
      // The first retry waits half a poll interval, each further failure doubles it, and the delay never exceeds one
      // interval, so a broken repository is retried at most once per tick and never on every tick.
      const base = Math.max(REREVIEW_POLL_BACKOFF_BASE_MS, Math.round(config.intervalMs / 2));
      deps.pollBackoff?.set(repo, {
        failures: (backoff?.failures ?? 0) + 1,
        retryAt: now() + Math.min(config.intervalMs, base * 2 ** (backoff?.failures ?? 0)),
      });
      log("error", "re-review poll failed", { repo, error: errorText(error) });
      continue;
    }
    deps.pollBackoff?.delete(repo);

    let prs: GitHubPullRequest[];
    try {
      prs = parsePullList(raw).map(toListRow).filter((pr): pr is GitHubPullRequest => pr !== null).filter((pr) =>
        pr.number > 0
        && pr.isDraft !== true
        && typeof pr.headRefOid === "string" && /^[0-9a-f]{40}$/i.test(pr.headRefOid)
        // A lane pull request belongs to the work reconciler even when the store has no row for it.
        && !(typeof pr.headRefName === "string" && LANE_BRANCH.test(pr.headRefName))
        && (config.notBefore === undefined
          || (typeof pr.createdAt === "string" && Date.parse(pr.createdAt) >= config.notBefore))
        && !workPrs.has(`${repo.toLowerCase()}#${pr.number}`));
    } catch {
      log("error", "re-review poll returned invalid JSON", { repo });
      continue;
    }

    for (const pr of prs) {
      const authorActor = (pr.author?.login ?? "").trim();
      if (!authorActor) continue;
      try {
        told += (await notifyStandingReviewers({
          store: deps.store as Pick<WorkStore, "rereviewNoticeSent" | "recordRereviewNotice" | "rereviewNoticePending" | "markRereviewNoticeSent">,
          github, reviewers: work.reviewers, notify, log,
          // In assignee mode only assigned pull requests get jobs, so there the notice still has to go out.
          changeRequestsHaveJobs: config.dispatchMode !== "assignee",
          pr: {
            repo, number: pr.number, url: `https://github.com/${repo}/pull/${pr.number}`,
            head: pr.headRefOid!, authorActor,
            // The poll lists open pull requests only, but the notice path is told the state it saw, so a draft
            // written between the list and the reviews read is still refused (rfcclub/anima#730). The list is
            // stale by now in the general case, so the notice path re-reads the pull request below.
            state: "open", merged: false, draft: pr.isDraft === true,
          },
          // The list was read a moment ago; a pull request that closed, merged or became a draft since then must
          // never be notified, so the notice path asks GitHub again before it tells anybody (rfcclub/anima#730).
          // The fresh head is handed over too: a push that landed since the list must be what the notice names and
          // what its once-per-head key carries, never the head the list saw (rfcclub/anima#730).
          refresh: async () => {
            const fresh = await github.pullRequest(repo, pr.number);
            return { state: fresh.state, merged: fresh.merged, draft: fresh.draft === true, head: fresh.headSha };
          },
        })).length;
      } catch (error) {
        log("error", "re-review notice failed", { repo, pr: pr.number, error: errorText(error) });
      }
    }
  }
  return told;
}

function isPrReviewMemory(store: IssueDispatchDeps["store"]): store is IssueDispatchDeps["store"] & PrReviewMemory {
  return typeof (store as Partial<PrReviewMemory>).prReviewers === "function";
}

/** One notice to the owner for a head nobody has taken. */
async function tellOwnerUnclaimed(deps: IssueDispatchDeps, repo: string, number: number, head: string): Promise<void> {
  const { store, work, notify, log } = deps;
  const notice = { repo, number, head, kind: "owner" as const, login: "unclaimed-review" };
  if (!store.recordRereviewNotice || !store.markRereviewNoticeSent) return;
  if (store.rereviewNoticeSent?.(notice)) return;
  const first = store.recordRereviewNotice(notice);
  if (!work.ownerMeshId || !notify) {
    if (first) log("error", "nobody has taken a review and no owner inbox is configured", { repo, pr: number });
    return;
  }
  try {
    await notify({ target: work.ownerMeshId, text: `No reviewer has taken ${repo}#${number} at ${head.slice(0, 9)}.`, messageId: rereviewMessageId(rereviewNoticeKey(notice)) });
    store.markRereviewNoticeSent(notice);
  } catch (error) {
    log("error", "unclaimed review notice failed", { repo, pr: number, error: errorText(error) });
  }
}

/**
 * One poll for open pull requests outside the work loop: a non-draft PR created after the cutoff, not already
 * tracked by a work, gets one review job per current head for the independent reviewers. Work-loop PRs are
 * excluded because the work reconciler already queues their reviews.
 */
export async function dispatchPrReviews(deps: IssueDispatchDeps): Promise<number> {
  const { config, work, mesh, gh, log } = deps;
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const workPrs = new Set(deps.store.listWorks()
    .filter((record) => record.prNumber !== null)
    .map((record) => `${record.repo.toLowerCase()}#${record.prNumber}`));
  let dispatched = 0;
  const github = ghWorkGitHub(gh);
  const memory: PrReviewMemory = isPrReviewMemory(deps.store) ? deps.store : transientPrReviewMemory();
  let busy: string[] = [];
  try {
    busy = [...(await deps.busyReviewers?.()) ?? []];
  } catch (error) {
    log("error", "PR review dispatch could not read who is busy", { error: errorText(error) });
  }

  const assigneeMode = config.dispatchMode === "assignee";
  if (assigneeMode && (!config.laneAssignee || !config.allowedAssigners?.length)) {
    log("error", "PR review dispatch skipped: assignee mode requires laneAssignee and allowedAssigners", { repos: config.reviewRepos });
    return 0;
  }

  const polled: Array<{ repo: string; pr: GitHubPullRequest }> = [];
  for (const repo of config.reviewRepos) {
    let raw: string;
    try {
      raw = assigneeMode
        ? await gh([
          "pr", "list", "--repo", repo, "--state", "open", "--assignee", config.laneAssignee!,
          "--json", "number,headRefOid,isDraft,author,createdAt,labels,assignees", "--limit", "100",
        ])
        : await gh([
          "pr", "list", "--repo", repo, "--state", "open",
          "--json", "number,headRefOid,isDraft,author,createdAt,labels", "--limit", "100",
        ]);
    } catch (error) {
      log("error", "PR review dispatch poll failed", { repo, error: errorText(error) });
      continue;
    }

    let prs: GitHubPullRequest[];
    try {
      prs = (JSON.parse(raw) as GitHubPullRequest[]).filter((pr) =>
        Number.isInteger(pr?.number) && pr.number > 0
        && pr.isDraft !== true
        && typeof pr.headRefOid === "string" && /^[0-9a-f]{40}$/i.test(pr.headRefOid)
        && (!assigneeMode || pr.assignees === undefined
          || pr.assignees.some((entry) =>
            typeof entry?.login === "string" && entry.login.toLowerCase() === config.laneAssignee!.toLowerCase()))
        && (config.notBefore === undefined
          || (typeof pr.createdAt === "string" && Date.parse(pr.createdAt) >= config.notBefore))
        && !workPrs.has(`${repo.toLowerCase()}#${pr.number}`));
    } catch {
      log("error", "PR review dispatch poll returned invalid JSON", { repo });
      continue;
    }
    for (const pr of prs) polled.push({ repo, pr });
  }

  // First every pull request is brought up to date, so a reviewer's quota counts all of them before anyone is picked.
  const load: Record<string, number> = {};
  const inputs: Array<{ repo: string; pr: GitHubPullRequest; team: PrReviewTeamInput }> = [];
  for (const { repo, pr } of labelledFirst(polled, (entry) => entry.pr.labels)) {
    const authorLogin = String(pr.author?.login ?? "").toLowerCase();
    const excluded = [...new Set([
      work.authorMeshId,
      // A reviewer never reviews its own pull request.
      ...work.reviewers.filter((reviewer) => reviewer.login.toLowerCase() === authorLogin).map((reviewer) => reviewer.meshId),
    ])];
    let reviews: ReviewInfo[] = [];
    try {
      reviews = await github.reviews(repo, pr.number);
    } catch (error) {
      log("error", "PR review dispatch could not read the reviews", { repo, pr: pr.number, error: errorText(error) });
    }
    const team: PrReviewTeamInput = {
      work, memory, repo, number: pr.number, head: pr.headRefOid!, authorLogin, reviews, excluded,
      labels: (pr.labels ?? []).map((label) => label?.name ?? ""), busy, now: now(), load,
    };
    for (const meshId of notePrReview(team)) load[meshId] = (load[meshId] ?? 0) + 1;
    inputs.push({ repo, pr, team });
  }

  for (const { repo, pr, team } of inputs) {
    if (dispatched >= config.maxReviewPerPoll) break;
    let assignedBy: string | undefined;
    if (assigneeMode) {
      const verified = await verifyAssigneeDispatch(gh, repo, "pr", pr.number, config.laneAssignee!, config.allowedAssigners!);
      if (!verified.ok) {
        log("info", "PR review dispatch skipped: invalid or disallowed assignee", {
          repo, pr: pr.number, ...(verified.actor ? { actor: verified.actor } : {}), reason: verified.reason,
        });
        continue;
      }
      assignedBy = verified.actor;
    }
    const fresh: string[] = [];
    let taken = false;
    const asked = prReviewTeam(team);
    // One job per reviewer, so each can be taken, run and handed on alone. The list grows on a handover.
    const offers = [...asked];
    for (let i = 0; i < offers.length; i++) {
      const meshId = offers[i]!;
      try {
        const returning = memory.prReviewers(repo, pr.number).find((row) => row.meshId === meshId)?.heldCr === true;
        const priority = returning ? REVIEW_CR_PRIORITY : hasHighPriority(pr.labels) ? HIGH_PRIORITY : undefined;
        const job = await mesh.enqueue({
          type: "review",
          target: { repo, kind: "pr", number: pr.number, headSha: pr.headRefOid },
          slots: 1,
          eligible: [meshId],
          excluded: team.excluded,
          ...(priority === undefined ? {} : { priority }),
          expiresAt: now() + DAY_MS,
          idempotencyKey: `review:${repo}#${pr.number}@${pr.headRefOid}:reviewer:${meshId.toLowerCase()}`,
        });
        noteAsked(team, meshId);
        memory.prHeadFirstAsked(repo, pr.number, pr.headRefOid!);
        if ((job.state === "queued" || job.state === "reported") && freshJob(job, startedAt)) {
          fresh.push(job.id);
          log("info", "PR review dispatched", { repo, pr: pr.number, jobId: job.id, reviewers: [meshId.split("-")[0]] });
        }
        if (!mesh.getJob || job.state === "reported" || job.state === "completed") { taken = true; continue; }
        if (freshJob(job, startedAt)) continue;
        const claims = (await mesh.getJob(job.id)).claims;
        if (claims.some((claim) => claim.state === "active" || claim.state === "reported")) { taken = true; continue; }
        const next = prReviewHandover(team, meshId, job.createdAt);
        if (next) {
          await releaseReviewer(deps, repo, team, meshId);
          offers.push(next);
        }
      } catch (error) {
        log("error", "PR review dispatch enqueue failed", { repo, pr: pr.number, error: errorText(error) });
      }
    }
    if (fresh.length > 0) {
      dispatched += 1;
      if (assigneeMode && assignedBy) {
        await postDispatchCommentBestEffort(
          gh, log, repo, pr.number,
          `Dispatched review job ${fresh.map((id) => `\`${id}\``).join(" and ")} for head \`${pr.headRefOid!.slice(0, 8)}\` (assigned by \`${assignedBy}\`).`,
        );
      }
    }
    if (asked.length > 0 && !taken && prReviewOverdue(team)) await tellOwnerUnclaimed(deps, repo, pr.number, pr.headRefOid!);
  }
  return dispatched;
}

/**
 * Takes a pull request away from a reviewer who did not pick up its new head: their mark goes, and a change request
 * they left on an older head is dismissed so it no longer blocks what someone else now reviews.
 */
async function releaseReviewer(
  deps: IssueDispatchDeps, repo: string, team: PrReviewTeamInput, meshId: string,
): Promise<void> {
  const reviewer = team.work.reviewers.find((entry) => entry.meshId === meshId);
  if (!reviewer) return;
  const write = async (what: string, args: string[]): Promise<void> => {
    try {
      await deps.gh(args);
    } catch (error) {
      deps.log("error", what, { repo, pr: team.number, reviewer: reviewer.agent, error: errorText(error) });
    }
  };
  const label = `${PR_REVIEW_LABEL_PREFIX}${reviewer.agent}`;
  if (team.labels.includes(label)) {
    await write("could not remove the reviewer's label", ["api", "-X", "DELETE", `repos/${repo}/issues/${team.number}/labels/${label}`]);
  }
  for (const review of team.reviews) {
    if (review.authorLogin.toLowerCase() !== reviewer.login.toLowerCase()) continue;
    if (review.state !== "CHANGES_REQUESTED" || review.commitId.toLowerCase() === team.head.toLowerCase()) continue;
    await write("could not dismiss the old change request", [
      "api", "-X", "PUT", `repos/${repo}/pulls/${team.number}/reviews/${review.id}/dismissals`,
      "-f", "message=Handed to another reviewer: the new head was not picked up in time.", "-f", "event=DISMISS",
    ]);
  }
}

export interface StartPipelineOptions {
  configPath: string;
  gatewayUrl: string;
  work: MeshJobsWorkConfig;
  presence: MeshJobsPresence | null;
  log: ConsumerLog;
  gh?: GhRunner;
  store?: WorkStore;
  /** Manages `claimed:<agent>` labels on approved issues (rfcclub/anima#833); defaults to the gh-backed port. */
  issueClaims?: IssueClaimPort;
  /** How long a revising work without progress holds reviseWaiting / a slot (default 2 hours). */
  reviseStallMs?: number;
  /** Overrides `config.staleClaimMs` for stale `claimed:<agent>` release (default 24h). */
  staleClaimMs?: number;
  now?: () => number;
  beforeIssueDispatch?: () => Promise<void>;
  /** Start work from approved issues. Off when the pull-based order lane owns that; the review dispatches stay on. Default true. */
  issueDispatch?: boolean;
  /** Mesh IDs of reviewers working right now; their handover clock waits. */
  busyReviewers?: () => Iterable<string> | Promise<Iterable<string>>;
}

/**
 * The dispatchers one pipeline tick runs. Approved-issue dispatch is the only one order mode replaces: intent and
 * pull request reviews are not work orders, so they keep running either way.
 */
export function pipelineDispatchers(issueDispatch: boolean): Array<(deps: IssueDispatchDeps) => Promise<number>> {
  return issueDispatch
    ? [dispatchApprovedIssues, dispatchIntentReviews, dispatchPrReviews]
    : [dispatchIntentReviews, dispatchPrReviews];
}

/** Starts the poller when its config exists. Never throws; returns null when it is off. */
export function startPipeline(options: StartPipelineOptions): (() => void) | null {
  const { configPath, gatewayUrl, work, presence, log } = options;
  try {
    const config = loadPipelineConfig(configPath);
    if (!config) return null;
    if (!presence) {
      log("error", "issue dispatch needs mesh presence — off");
      return null;
    }
    const store = options.store ?? WorkStore.open();
    const mesh = new MeshJobsClient(gatewayUrl, () => presence.inbox(work.enqueuer)?.capability ?? null);
    const gh = options.gh ?? spawnGh();
    const issueClaims = options.issueClaims ?? createGhIssueClaimPort(gh);
    // The same port the reconciler uses: a reviewer's mesh ID is the target and the text is the message. Without a
    // presence that can send, pull requests outside the lane get no re-review notice (rfcclub/anima#730).
    const notify = meshRereviewNotify({
      presence,
      reviewers: work.reviewers,
      ...(work.ownerMeshId ? { ownerMeshId: work.ownerMeshId } : {}),
      from: work.enqueuer,
    });
    let running = false;
    // One backoff map for the pipeline's lifetime: a failing outside-lane poll backs off per repository instead of
    // being re-read on every tick (rfcclub/anima#730).
    const pollBackoff = new Map<string, { failures: number; retryAt: number }>();
    // A re-review poll is a read of every open pull request plus its reviews, so it runs beside the lane dispatch
    // instead of inside it: a slow or failing `gh` call never delays a start-work or review job. It is never allowed
    // to overlap itself, which keeps one tick from stacking another poll on top of a slow one.
    let polling = false;
    const pollRereviews = async (deps: Omit<IssueDispatchDeps, "pollBackoff">): Promise<void> => {
      if (polling) return;
      polling = true;
      try {
        await notifyRereviews({ ...deps, pollBackoff });
      } catch (error) {
        log("error", "re-review poll failed", { error: errorText(error) });
      } finally {
        polling = false;
      }
    };

    const tick = async (): Promise<void> => {
      if (running) return;
      running = true;
      try {
        const deps = {
          config, work, store, mesh, gh, issueClaims, log,
          now: options.now,
          beforeIssueDispatch: options.beforeIssueDispatch,
          ...(options.busyReviewers ? { busyReviewers: options.busyReviewers } : {}),
          ...(options.reviseStallMs !== undefined ? { reviseStallMs: options.reviseStallMs } : {}),
          ...(options.staleClaimMs !== undefined ? { staleClaimMs: options.staleClaimMs } : {}),
          ...(notify ? { notify } : {}),
        };
        await Promise.all(pipelineDispatchers(options.issueDispatch !== false).map((dispatch) => dispatch(deps)));
        // Started, not awaited: the lane dispatch above is what a tick owes; the notice poll keeps its own cadence.
        void pollRereviews(deps);
      } catch (error) {
        log("error", "issue dispatch tick failed", { error: errorText(error) });
      } finally {
        running = false;
      }
    };

    void tick();
    const timer = setInterval(() => { void tick(); }, config.intervalMs);
    log("info", "issue dispatch started", { repos: config.repos, intervalMs: config.intervalMs, author: work.author });
    return () => clearInterval(timer);
  } catch (error) {
    log("error", "issue dispatch failed to start — non-fatal", { error: errorText(error) });
    return null;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Approximate freshness for the cap; a replay within the window or clock skew can count as fresh. */
export function freshJob(job: { createdAt?: number }, startedAt: number): boolean {
  return typeof job.createdAt === "number" && job.createdAt >= startedAt - 5_000;
}
