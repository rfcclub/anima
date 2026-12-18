/**
 * Production review-lane worker wiring for `work.reviewOrderMode === "active"` (#935 slice 4).
 *
 * Executes `review` orders from the pull-based `WorkOrderQueue` (`lane: "review"`) using the same read-only
 * review checkout, diff/intent prompt, host verdict posting fallback, verdict retention, and fail-closed
 * completion verification as legacy mesh PR reviews, while letting `dispatchPrReviews` retire cleanly.
 */
import type { MeshJobsWorkConfig } from "../mesh-jobs/config";
import { findReview, type ConsumerLog, type GitHubReader, type PullRequestReview, type TurnRunner } from "../mesh-jobs/consumer";
import { ghReader, spawnGh } from "../mesh-jobs/github";
import { buildReviewMessage } from "../mesh-jobs/review-message";
import { parseReviewText, reviewConclusion, type ReviewEvent } from "../mesh-jobs/review-text";
import { reviewerMarker } from "../mesh-jobs/pr-review-team";
import { createReviewerImpact, reviewPoster, reviewTreePreparer, type ReviewTree } from "../mesh-jobs/review-tree";
import { reviewVerdictRetainer, type ReviewVerdict } from "../mesh-jobs/verdict-retain";
import type { ReviewInfo } from "./evidence";
import { ghOrderScannerGitHub } from "./gh-adapter";
import { laneAgents } from "./lane-agents";
import { createOrderDoneVerifier, orderConcurrencyFromEnv, startWorkOrderWorkerTick } from "./order-production";
import type { WorkOrderQueue } from "./order-queue";
import type { OrderSessionOutcome } from "./order-runner";
import type { OpenPrCandidate, PrFeedbackSummary } from "./order-scanner";
import { redactSecrets } from "./publish-secrets";
import { defaultDenyReadRoots } from "./sandbox";

const DEFAULT_REVIEW_TURN_TIMEOUT_MS = 30 * 60_000;
const FULL_SHA = /^[0-9a-f]{40}$/i;

function sameHead(a: string, b: string): boolean {
  return b.length >= 7 && a.toLowerCase().startsWith(b.toLowerCase());
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function reviewRoundNumber(reviews: PullRequestReview[], headSha: string): number {
  const earlier = reviews.filter(
    (review) => review.authorType === "Bot" && Boolean(review.body?.trim()) && !sameHead(review.commitId, headSha),
  );
  return new Set(earlier.map((review) => review.commitId)).size + 1;
}

export interface ProductionReviewOrderWorkerInput {
  config: MeshJobsWorkConfig;
  workers?: ReadonlyArray<{ agent: string; provider?: string; model?: string }>;
  queue: WorkOrderQueue;
  workRootBase: string;
  roomsDir?: string;
  turnTimeoutMs?: number;
  intervalMs?: number;
  concurrency?: number;
  runOnStart?: boolean;
  log: ConsumerLog;
  runTurn: TurnRunner;
  github?: Pick<GitHubReader, "pullRequest" | "diff" | "issue" | "reviews" | "repositoryVisibility">;
  listOpenPrs?: (repo: string) => Promise<OpenPrCandidate[]>;
  readPrFeedback?: (repo: string, prNumber: number) => Promise<PrFeedbackSummary>;
  readPrReviews?: (repo: string, prNumber: number) => Promise<ReviewInfo[]>;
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
  postReview?: (input: {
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
 * Starts the pull-based `review`-lane consumer tick wired to live GitHub, read-only review checkouts,
 * turn execution, verdict retention, and fail-closed completion checks (#935).
 */
export async function createProductionReviewOrderWorker(
  input: ProductionReviewOrderWorkerInput,
): Promise<() => Promise<void>> {
  const { config, queue, log } = input;
  const gh = spawnGh();
  const github = input.github ?? ghReader(gh);
  const scannerGh = ghOrderScannerGitHub(gh, {
    reviewerLogins: [...config.reviewers.map((r) => r.login), ...config.externalReviewers],
  });
  const listOpenPrs = input.listOpenPrs ?? scannerGh.listOpenPrs;
  const readPrFeedback = input.readPrFeedback ?? scannerGh.readPrFeedback;
  const readPrReviews = input.readPrReviews ?? scannerGh.readPrReviews;
  const denyReadRoots = defaultDenyReadRoots();
  const prepareReviewTree =
    input.prepareReviewTree ?? reviewTreePreparer((repo) => config.cloneUrl.replace("{repo}", repo.replace(/\.git$/i, "")));
  const reviewImpact =
    input.reviewImpact ??
    (config.codeMap?.enabled
      ? createReviewerImpact(config.codeMap, {
          defaultBase: config.base,
          ...(config.repoBases ? { repoBases: config.repoBases } : {}),
          denyReadRoots,
        })
      : undefined);
  const postReview = input.postReview ?? reviewPoster();
  const markReviewed = input.markReviewed ?? reviewerMarker(config.reviewers, gh);
  const retainReviewVerdict =
    input.retainReviewVerdict ??
    (input.roomsDir
      ? reviewVerdictRetainer(input.roomsDir, {
          log: (level, msg, fields) => log(level === "info" ? "info" : "error", msg, fields),
        })
      : undefined);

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
    lane: "review",
    workRootBase: input.workRootBase,
    resolveRepoSource: (repo) => config.cloneUrl.replace("{repo}", repo.replace(/\.git$/i, "")),
    baseBranch: config.base,
    ...(input.intervalMs !== undefined ? { intervalMs: input.intervalMs } : {}),
    ...(input.runOnStart !== undefined ? { runOnStart: input.runOnStart } : {}),
    concurrency: input.concurrency ?? orderConcurrencyFromEnv(),
    verifyDone: createOrderDoneVerifier({
      listOpenPrs,
      readPrFeedback,
      readPrReviews,
      authorActorByAgent: actors,
    }),
    log,
    resolveContext: async () => ({ base: config.base }),
    runSession: async ({ order, signal }): Promise<OrderSessionOutcome> => {
      const agentName = order.assignee?.trim() ?? "";
      const targetHead = order.prHead?.trim() ?? "";
      if (!agentName || order.prNumber === null || !FULL_SHA.test(targetHead)) {
        return { status: "error", reason: "review order missing reviewer, PR number, or full head SHA" };
      }
      const prNumber = order.prNumber;
      const startedAt = Date.now();
      const pr = await github.pullRequest(order.repo, prNumber);
      if (pr.state !== "open" || pr.merged) {
        return { status: "limit", reason: `PR #${prNumber} is no longer open` };
      }
      if (!sameHead(pr.headSha, targetHead)) {
        return { status: "limit", reason: `stale-head: PR moved to ${pr.headSha}` };
      }

      let tree: ReviewTree | null = null;
      let timedOut = false;
      let finalText = "";
      let turnError: unknown = null;
      try {
        try {
          tree = await prepareReviewTree({
            repo: order.repo,
            headSha: targetHead,
            ...(pr.baseRef ? { baseRef: pr.baseRef } : {}),
            signal,
          });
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
        const useModel =
          workerModel.get(agentName) ??
          (config.provider && config.model ? { provider: config.provider, model: config.model } : {});
        const turnAc = new AbortController();
        const onOuterAbort = () => turnAc.abort();
        if (signal.aborted) turnAc.abort();
        else signal.addEventListener("abort", onOuterAbort, { once: true });
        const timeout = setTimeout(() => {
          timedOut = true;
          turnAc.abort();
        }, turnTimeoutMs);
        try {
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

      if (signal.aborted && !timedOut) {
        return { status: "error", reason: "order cancelled", cancelled: true };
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

      const evidence = await landed();
      if (evidence) {
        await retainLandedReview(agentName, order.repo, prNumber, evidence.body);
        try { await markReviewed({ repo: order.repo, pr: prNumber, agent: agentName }); } catch (error) {
          log("error", "could not mark the pull request as reviewed", { agent: agentName, repo: order.repo, pr: prNumber, error: redactSecrets(errorText(error)) });
        }
        return { status: "done", prNumber, prHead: targetHead };
      }

      if (timedOut) return { status: "limit", reason: "turn-timeout" };
      if (turnError) return { status: "error", reason: redactSecrets(errorText(turnError)) };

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
      await retainLandedReview(agentName, order.repo, prNumber, posted.body);
      try { await markReviewed({ repo: order.repo, pr: prNumber, agent: agentName }); } catch (error) {
        log("error", "could not mark the pull request as reviewed", { agent: agentName, repo: order.repo, pr: prNumber, error: redactSecrets(errorText(error)) });
      }
      return { status: "done", prNumber, prHead: targetHead };
    },
  });

  return stopTick;
}
