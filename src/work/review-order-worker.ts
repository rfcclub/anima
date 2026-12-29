/**
 * Pull-based review-lane worker orchestration for `work.reviewOrderMode === "active"` (#935 slice 4).
 *
 * Pure dependency-injected loop over `WorkOrderQueue` (`lane: "review"`): all live GitHub / git-checkout /
 * review-posting ports are injected by `src/work/production.ts` (`createProductionReviewOrderWorker`).
 */
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { MeshJobsWorkConfig } from "../mesh-jobs/config";
import { findReview, type ConsumerLog, type GitHubReader, type PullRequestReview, type TurnRunner } from "../mesh-jobs/consumer";
import { buildReviewMessage } from "../mesh-jobs/review-message";
import { parseReviewText, reviewConclusion, type ReviewEvent } from "../mesh-jobs/review-text";
import type { ReviewTree } from "../mesh-jobs/review-tree";
import type { ReviewVerdict } from "../mesh-jobs/verdict-retain";
import { createKiroAdapter, type KiroProcessSpawner } from "./adapter-kiro";
import { baseForRepo } from "./config";
import type { ReviewInfo } from "./evidence";
import { laneAgents } from "./lane-agents";
import type { LaneProvider } from "./lane-providers";
import {
  createOrderDoneVerifier,
  orderConcurrencyFromEnv,
  startWorkOrderWorkerTick,
  type SharedLaneBudget,
  type WorkOrderWorkerHandle,
} from "./order-production";
import type { WorkOrderQueue } from "./order-queue";
import type { WorkOrderCredits } from "./order-queue";
import type { OrderSessionOutcome } from "./order-runner";
import type { OpenPrCandidate, PrFeedbackSummary } from "./order-scanner";
import { agentActivity } from "../mesh-a2a/agent-activity";
import { redactSecrets } from "./publish-secrets";

const DEFAULT_REVIEW_TURN_TIMEOUT_MS = 30 * 60_000;
const KIRO_REVIEW_FILE = "review.md";
const KIRO_REVIEW_MAX_BYTES = 256 * 1024;
/** Reads a file the session wrote: no-follow open, regular file only, bounded size. Anything else yields null. */
export function readRegularFile(path: string, maxBytes: number): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

const KIRO_RETRY_AFTER_MS = 5_000;
const KIRO_SLOT_REST_MS = 5 * 60_000;
const FULL_SHA = /^[0-9a-f]{40}$/i;

function sameHead(a: string, b: string): boolean {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  return al.length >= 7 && bl.length >= 7 && (al.startsWith(bl) || bl.startsWith(al));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A provider or gateway failure that leaves the review undone without saying anything about the pull request:
 * rate/concurrency limits, gateway pages, 5xx responses and closed sockets. Re-queued for the same reviewer.
 */
const TRANSIENT_HTTP_STATUS = new RegExp(
  "\\b(?:http(?:\\/\\d(?:\\.\\d)?)?(?:\\s+status)?|status(?:[ _-]?code)?|response(?:\\s+status)?|error(?:\\s+code)?)\\s*[:=]?\\s*(?:429|500|502|503|504|520|521|522|523|524|525|526)\\b",
  "i",
);
const TRANSIENT_REVIEW_FAILURE =
  /concurrency limit reached|concurrency_limit_exceeded|rate[ _-]?limit(?:ed|error)?|too many requests|overloaded|try again later|bad gateway|service unavailable|gateway time-?out|a timeout occurred|socket connection was closed|connection closed unexpectedly|fetch failed|ECONNRESET|ETIMEDOUT|cloudflare|error-footer|cf-footer|<html[\s>]|\b(?:request|connection|connect|socket|read|operation|upstream|gateway|fetch|headers|body|tls|ssl)\s+(?:timed out|timeout)\b|\btimeout (?:exceeded|after \d+)/i;

export function isTransientReviewFailure(message: string): boolean {
  return TRANSIENT_REVIEW_FAILURE.test(message) || TRANSIENT_HTTP_STATUS.test(message);
}

function reviewRoundNumber(reviews: PullRequestReview[], headSha: string): number {
  const earlier = reviews.filter(
    (review) => review.authorType === "Bot" && Boolean(review.body?.trim()) && !sameHead(review.commitId, headSha),
  );
  return new Set(earlier.map((review) => review.commitId)).size + 1;
}

export interface ReviewOrderWorkerDeps {
  config: MeshJobsWorkConfig;
  workers?: ReadonlyArray<{ agent: string; provider?: string; model?: string }>;
  queue: WorkOrderQueue;
  workRootBase: string;
  turnTimeoutMs?: number;
  intervalMs?: number;
  concurrency?: number;
  sharedBudget?: SharedLaneBudget;
  /**
   * Provider slots of the review lane (#1358), in priority order. When given, `concurrency` is ignored: the lane
   * runs at most the sum of the slots, and a review turn runs on the provider and model of the slot it holds.
   */
  lanes?: readonly LaneProvider[];
  /**
   * How a review order on a `kiro` slot runs (#1466). Without it a Kiro slot returns the order to the queue. The
   * session never gets trust approval and never gets a GitHub token: the child sees a sanitized environment, the
   * read-only review checkout as its working directory, and writes its verdict to a file in the order's scratch
   * directory, which the host reads and posts.
   */
  kiro?: { binary: string; agent?: string; budget?: number; spawnProcess?: KiroProcessSpawner };
  runOnStart?: boolean;
  signal?: AbortSignal;
  log: ConsumerLog;
  runTurn: TurnRunner;
  github: Pick<GitHubReader, "pullRequest" | "diff" | "issue" | "reviews" | "repositoryVisibility">;
  listOpenPrs: (repo: string) => Promise<OpenPrCandidate[]>;
  readPrFeedback: (repo: string, prNumber: number) => Promise<PrFeedbackSummary>;
  readPrReviews: (repo: string, prNumber: number) => Promise<ReviewInfo[]>;
  prepareReviewTree?: (input: {
    repo: string;
    headSha: string;
    baseRef?: string;
    signal?: AbortSignal;
  }) => Promise<ReviewTree | null>;
  reviewImpact?: (input: {
    repo: string;
    pr: number;
    headSha: string;
    baseRef?: string;
    tree: string;
    signal?: AbortSignal;
  }) => Promise<string | null>;
  postReview: (input: {
    agent: string;
    repo: string;
    pr: number;
    headSha: string;
    event: ReviewEvent;
    body: string;
  }) => Promise<void>;
  markReviewed?: (input: { repo: string; pr: number; agent: string }) => Promise<void>;
  retainReviewVerdict?: (entry: ReviewVerdict) => Promise<void>;
}

/**
 * Starts the pull-based `review`-lane consumer tick with injected GitHub, review-checkout,
 * turn execution, verdict retention, and fail-closed completion checks (#935).
 */
export async function createReviewOrderWorkerTick(
  input: ReviewOrderWorkerDeps,
): Promise<WorkOrderWorkerHandle> {
  const { config, queue, log, github, listOpenPrs, readPrFeedback, readPrReviews, postReview, prepareReviewTree, reviewImpact, markReviewed, retainReviewVerdict } = input;

  const workerModel = new Map<string, { provider: string; model: string }>();
  for (const w of input.workers ?? []) {
    if (w.provider && w.model) workerModel.set(w.agent, { provider: w.provider, model: w.model });
  }
  const { actors } = laneAgents(config);
  for (const r of config.reviewers) actors[r.agent] = r.login;
  const reviewAgents = config.reviewers.filter((r) => r.pool !== false).map((r) => r.agent);
  const turnTimeoutMs = input.turnTimeoutMs ?? DEFAULT_REVIEW_TURN_TIMEOUT_MS;
  log("info", "review order lane agents", { agents: reviewAgents.join(",") });

  const retainLandedReview = async (agent: string, repo: string, prNumber: number, body: string): Promise<void> => {
    if (!retainReviewVerdict) return;
    const parsed = parseReviewText(body, agent);
    if (!parsed) return;
    let visibility: "public" | "private" | "internal" | "unknown" = "unknown";
    try {
      visibility = (await github.repositoryVisibility?.(repo)) ?? "unknown";
    } catch {
      visibility = "unknown";
    }
    try {
      await retainReviewVerdict({
        agent,
        repo,
        number: prNumber,
        on: "pr",
        kind: "change",
        visibility,
        verdict: parsed.event,
        conclusion: reviewConclusion(body, agent),
      });
    } catch (error) {
      log("error", "hindsight retain of the review verdict failed", {
        agent,
        repo,
        number: prNumber,
        error: redactSecrets(errorText(error)),
      });
    }
  };

  const linkedIntent = async (repo: string, body: string): Promise<{ number: number; title: string; body: string } | null> => {
    const match = /(?:closes|fixes|resolves)\s+#(\d+)/i.exec(body ?? "");
    if (!match) return null;
    const number = Number(match[1]);
    try {
      return { number, ...(await github.issue(repo, number)) };
    } catch {
      return null;
    }
  };

  const stopTick = startWorkOrderWorkerTick({
    queue,
    agents: reviewAgents,
    activity: agentActivity,
    lane: "review",
    workRootBase: input.workRootBase,
    resolveRepoSource: (repo) => config.cloneUrl.replace("{repo}", repo.replace(/\.git$/i, "")),
    baseBranch: config.base,
    ...(input.intervalMs !== undefined ? { intervalMs: input.intervalMs } : {}),
    ...(input.runOnStart !== undefined ? { runOnStart: input.runOnStart } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    concurrency: input.concurrency ?? Math.max(1, Math.min(Math.max(1, reviewAgents.length), orderConcurrencyFromEnv())),
    ...(input.sharedBudget ? { sharedBudget: input.sharedBudget } : {}),
    ...(input.lanes?.length ? { lanes: input.lanes } : {}),
    verifyDone: createOrderDoneVerifier({
      listOpenPrs,
      readPrFeedback,
      readPrReviews,
      authorActorByAgent: actors,
    }),
    log,
    manualRunningBoundary: true,
    // The work tree starts from the pull request's own base branch. One configured base for every repository drops
    // each order of a repository whose default branch differs from it before the reviewer gets a turn.
    resolveContext: async (order) => {
      let baseRef: string | undefined;
      if (order.prNumber !== null) {
        try {
          baseRef = (await github.pullRequest(order.repo, order.prNumber)).baseRef;
        } catch {
          // Fall back to the configured base; the turn reads the pull request again and reports its own failure.
        }
      }
      return { base: baseRef || baseForRepo(config.repoBases, config.base, order.repo) };
    },
    runSession: async (sessionInput): Promise<OrderSessionOutcome> => {
      let kiroCredits: WorkOrderCredits | undefined;
      const outcome = await (async ({ order, signal, markRunning, lane, workspace }: typeof sessionInput): Promise<OrderSessionOutcome> => {
      const agentName = order.assignee?.trim() ?? "";
      const targetHead = order.prHead?.trim() ?? "";
      if (!agentName || order.prNumber === null || !FULL_SHA.test(targetHead)) {
        return { status: "error", reason: "review order missing reviewer, PR number, or full head SHA" };
      }
      const actorLower = actors[agentName]?.trim().toLowerCase() ?? "";
      const isSelfAuthor = (login: string): boolean => {
        const lower = login.trim().toLowerCase();
        return lower.length > 0 && (lower === actorLower || lower === agentName.toLowerCase());
      };
      const prNumber = order.prNumber;
      const startedAt = Date.now();
      const pr = await github.pullRequest(order.repo, prNumber);
      if (pr.state !== "open" || pr.merged) {
        return { status: "limit", reason: `PR #${prNumber} is no longer open` };
      }
      if (!sameHead(pr.headSha, targetHead)) {
        return { status: "limit", reason: `stale-head: PR moved to ${pr.headSha}` };
      }
      if (isSelfAuthor(pr.author)) {
        return { status: "limit", reason: `reviewer ${agentName} cannot review own pull request` };
      }

      let tree: ReviewTree | null = null;
      let timedOut = false;
      let kiroRetry: string | null = null;
      let finalText = "";
      let turnError: unknown = null;
      try {
        try {
          tree = (await prepareReviewTree?.({
            repo: order.repo,
            headSha: targetHead,
            ...(pr.baseRef ? { baseRef: pr.baseRef } : {}),
            signal,
          })) ?? null;
        } catch (error) {
          log("error", "review order checkout unavailable", {
            orderId: order.orderId,
            agent: agentName,
            repo: order.repo,
            error: redactSecrets(errorText(error)),
          });
        }
        const diff = await github.diff(order.repo, prNumber);
        const atDiff = await github.pullRequest(order.repo, prNumber);
        if (atDiff.state !== "open" || atDiff.merged || !sameHead(atDiff.headSha, targetHead)) {
          return { status: "limit", reason: "stale-head after reading diff" };
        }
        if (isSelfAuthor(atDiff.author)) {
          return { status: "limit", reason: `reviewer ${agentName} cannot review own pull request` };
        }
        let impact: string | null = null;
        if (tree && reviewImpact) {
          try {
            impact = await reviewImpact({
              repo: order.repo,
              pr: prNumber,
              headSha: targetHead,
              ...((atDiff.baseRef ?? pr.baseRef) ? { baseRef: atDiff.baseRef ?? pr.baseRef } : {}),
              tree: tree.dir,
              signal,
            });
          } catch {
            impact = null;
          }
        }
        const existingReviews = await github.reviews(order.repo, prNumber);
        const intent = await linkedIntent(order.repo, atDiff.body || pr.body);
        const message = buildReviewMessage({
          textOnly: lane?.kind === "kiro",
          agent: agentName,
          repo: order.repo,
          pr: prNumber,
          headSha: targetHead,
          title: atDiff.title || pr.title,
          author: atDiff.author || pr.author,
          diff,
          intent,
          description: atDiff.body || pr.body,
          round: reviewRoundNumber(existingReviews, targetHead),
          readable: Boolean(tree),
          ...(impact ? { impact } : {}),
        });
        // No forced provider/model: without an explicit per-worker override the turn runs through the reviewer's
        // own configured provider chain (the work config's default provider timed out on real review prompts).
        // A review lane slot (#1358) names the provider and model of the turn; it wins over the reviewer's own entry.
        const useModel = lane ? { provider: lane.provider, model: lane.model } : workerModel.get(agentName) ?? {};
        const turnAc = new AbortController();
        const onOuterAbort = () => turnAc.abort();
        if (signal.aborted) turnAc.abort();
        else signal.addEventListener("abort", onOuterAbort, { once: true });
        const timeout = setTimeout(() => {
          timedOut = true;
          turnAc.abort();
        }, turnTimeoutMs);
        try {
          markRunning?.();
          if (lane?.kind === "kiro") {
            // Fail closed and never run the untrusted diff without a checkout the session can only read.
            if (!input.kiro || !input.kiro.agent || !tree) {
              kiroRetry = !input.kiro ? "kiro review is not configured" : !input.kiro.agent ? "kiro review agent with isolation is not configured" : "review checkout unavailable";
            } else {
              const reviewFile = join(workspace.tmp, KIRO_REVIEW_FILE);
              rmSync(reviewFile, { force: true });
              const now = new Date().toISOString();
              const adapter = createKiroAdapter({
                buildTask: () =>
                  `${message}\n\nDo not use any tool except writing the review file. Write the complete review text, in the format above, to ${reviewFile}. Do not post it anywhere.`,
                allowedRepos: [order.repo],
                binary: input.kiro.binary,
                agent: input.kiro.agent,
                trust: false,
                ...(input.kiro.budget !== undefined ? { budget: input.kiro.budget } : {}),
                ...(input.kiro.spawnProcess ? { spawnProcess: input.kiro.spawnProcess } : {}),
                log: (line) => log("info", line, { orderId: order.orderId }),
              });
              const res = await adapter.run({
                work: {
                  workId: order.orderId, repo: order.repo, issue: 0, lane: "anima", approvedDigest: "0".repeat(12),
                  author: agentName, provider: "kiro", model: "auto", profile: null, state: "running", generation: 1,
                  branch: workspace.branch, root: workspace.root,
                  caps: { maxStalledRounds: 1, maxIterationsPerSession: 1, sessionWallMs: turnTimeoutMs },
                  sessionsUsed: 0, iterationsUsed: 0, execMsUsed: 0, prNumber, prHead: targetHead, prUrl: null,
                  blockedReason: null, startJobId: null, createdAt: now, updatedAt: now,
                },
                session: {
                  sessionId: `ses_${order.orderId}`, workId: order.orderId, no: 1, jobId: order.orderId, claimId: order.orderId,
                  generation: 1, profile: null, provider: "kiro", deadlineMs: turnTimeoutMs, graceMs: 0, heldMs: 0,
                  startedAt: now, endedAt: null, stopCause: null, iterations: 0, execMs: 0, endedUnknown: false,
                  handoffNote: null, kind: "start-work",
                },
                claim: { id: order.orderId, jobId: order.orderId },
                kind: "start-work",
                maxIterations: 1,
                deadlineMs: turnTimeoutMs,
                signal: turnAc.signal,
                workspace: {
                  root: workspace.root, tree: tree.dir, gitDir: join(workspace.root, "git"), tmp: workspace.tmp,
                  home: workspace.home, branch: workspace.branch, created: true,
                },
              });
              if (res.credits !== undefined) kiroCredits = res.credits;
              if (res.cessation !== "proven") {
                turnError = new Error(res.cessationCheck ?? "kiro child process tree cessation unproven");
              } else if (res.stopCause === "deadline") {
                timedOut = true;
              } else if (res.stopCause === "done") {
                // Only a regular file the session wrote counts; anything else leaves no verdict.
                finalText = readRegularFile(reviewFile, KIRO_REVIEW_MAX_BYTES) ?? "";
              } else if (res.stopCause === "interrupted") {
                // The cancel path below decides what that means.
              } else if (res.stopCause === "question") {
                // An approval request means the session lacks a grant: the order goes back for another slot, never dropped.
                kiroRetry = `kiro asked for approval: ${res.blockedReason ?? "approval requested"}`;
              } else {
                // Failure, no credits left or the budget stop: never an approval, and the order is not dropped.
                kiroRetry = res.blockedReason ?? res.stopCause;
              }
            }
          } else {
          const out = await input.runTurn({
            agent: agentName,
            message,
            signal: turnAc.signal,
            ...useModel,
            profile: "review",
            repo: order.repo,
            pr: prNumber,
            headSha: targetHead,
            ...(tree ? { reviewTree: tree.dir } : {}),
          });
          finalText = out?.finalText ?? "";
          }
        } catch (error) {
          turnError = error;
        } finally {
          clearTimeout(timeout);
          signal.removeEventListener("abort", onOuterAbort);
        }
      } finally {
        try {
          tree?.dispose();
        } catch (error) {
          log("error", "review order checkout cleanup failed", {
            orderId: order.orderId,
            agent: agentName,
            error: redactSecrets(errorText(error)),
          });
        }
      }

      const landed = async (): Promise<PullRequestReview | null> => {
        const reviews = await github.reviews(order.repo, prNumber);
        const bySignature = findReview(reviews, agentName, targetHead, startedAt);
        if (bySignature) return bySignature;
        if (!readPrReviews) return null;
        const actor = actors[agentName]?.toLowerCase();
        if (!actor) return null;
        const since = Math.floor(startedAt / 1000) * 1000;
        const matching = (await readPrReviews(order.repo, prNumber)).find(
          (r) =>
            r.commitId.toLowerCase() === targetHead.toLowerCase() &&
            r.authorLogin.toLowerCase() === actor &&
            r.state.toUpperCase() !== "PENDING" &&
            r.state.toUpperCase() !== "DISMISSED" &&
            Date.parse(r.submittedAt) >= since,
        );
        return matching
          ? { commitId: matching.commitId, body: matching.body ?? "", submittedAt: matching.submittedAt, url: matching.url, authorType: matching.authorType }
          : null;
      };

      const completeLanded = async (evidence: PullRequestReview): Promise<OrderSessionOutcome> => {
        await retainLandedReview(agentName, order.repo, prNumber, evidence.body);
        try { await markReviewed?.({ repo: order.repo, pr: prNumber, agent: agentName }); } catch (error) {
          log("error", "could not mark the pull request as reviewed", { agent: agentName, repo: order.repo, pr: prNumber, error: redactSecrets(errorText(error)) });
        }
        return { status: "done", prNumber, prHead: targetHead };
      };

      const cancelled = signal.aborted && !timedOut;
      let evidence: PullRequestReview | null = null;
      if (cancelled) {
        try {
          evidence = await landed();
        } catch {
          return { status: "error", reason: "order cancelled", cancelled: true };
        }
      } else {
        evidence = await landed();
      }
      if (evidence) return completeLanded(evidence);
      if (cancelled) {
        return { status: "error", reason: "order cancelled", cancelled: true };
      }

      if (timedOut) return { status: "limit", reason: "turn-timeout" };
      if (kiroRetry !== null) return { status: "retry", reason: redactSecrets(kiroRetry).slice(0, 300), retryAfterMs: KIRO_RETRY_AFTER_MS, slotRestMs: KIRO_SLOT_REST_MS };
      if (turnError) {
        const message = redactSecrets(errorText(turnError));
        if (isTransientReviewFailure(message)) {
          return { status: "retry", reason: message.slice(0, 300), retryAfterMs: 45_000 };
        }
        return { status: "error", reason: message };
      }

      const written = parseReviewText(finalText, agentName);
      if (!written) {
        return { status: "error", reason: finalText.trim() === "" ? "no-review-written" : "review-not-posted" };
      }
      const current = await github.pullRequest(order.repo, prNumber);
      if (current.state !== "open" || current.merged || !sameHead(current.headSha, targetHead)) {
        return { status: "limit", reason: "stale-head before postReview" };
      }
      await postReview({
        agent: agentName,
        repo: order.repo,
        pr: prNumber,
        headSha: targetHead,
        event: written.event,
        body: written.body,
      });
      const posted = await landed();
      if (!posted) {
        return { status: "error", reason: "review-not-posted after host fallback" };
      }
      return completeLanded(posted);
      })(sessionInput);
      return kiroCredits !== undefined && outcome.credits === undefined ? { ...outcome, credits: kiroCredits } : outcome;
    },
  });

  return stopTick;
}
