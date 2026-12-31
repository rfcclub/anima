import { animaPaths } from "../core/paths";
import { homedir } from "node:os";
import { join } from "node:path";
import { MeshJobsClient } from "./client";
import { loadMeshJobsConfig, type MeshJobsWorkConfig } from "./config";
import { MeshJobConsumer, type ConsumerLog, type TurnRunner, type WorkJobHandler } from "./consumer";
import { ghReader, spawnGh } from "./github";
import { formatIntentTarget, INTENT_REVIEW_ENV, type IntentTarget } from "../tools/review-budget";
import { GITHUB_PROFILE_ENV } from "../tools/github-actions";
import { createReviewerImpact, reviewPoster, reviewTreePreparer } from "./review-tree";
import { formatReviewHead, REVIEW_DIFF_ONLY_ENV, REVIEW_HEAD_ENV } from "../tools/review-head";
import { mintGithubReadToken } from "../tools/github-app";
import { reviewStdoutText } from "./review-text";
import { reviewerMarker } from "./pr-review-team";
import { reviewVerdictRetainer } from "./verdict-retain";
import { reviewLoadGuard, type ReviewLoadGuard } from "./review-limits";
import { WorkStore } from "../work/store";
import { redactSecrets } from "../work/publish-secrets";

/**
 * Where a review tree clones from: the work loop's `cloneUrl` when it is configured, else the repository's GitHub
 * URL. Same source and credential as a work, so a review adds no new network or secret path (#725).
 */
export function cloneSource(config: { work?: { cloneUrl: string } }, repo: string): string {
  // A job target may already name the repository with its `.git` suffix; the URL template already adds one, so
  // strip it rather than asking for `name.git.git`, which no server serves (#725).
  const name = repo.replace(/\.git$/i, "");
  return (config.work?.cloneUrl ?? "https://github.com/{repo}.git").replace("{repo}", name);
}

/** How often the scheduled lane report checks its wall-clock slot; it fires at most once a day. */
const LANE_REPORT_POLL_MS = 5 * 60_000;

/** The machine part of a mesh ID (`<local>@<machine>`), or null when the value is not one. */
function machineOf(meshId: string): string | null {
  const at = meshId.lastIndexOf("@");
  return at > 0 && at < meshId.length - 1 ? meshId.slice(at + 1) : null;
}

/**
 * Whether the scheduled lane report may be sent to `ownerMeshId`. The report is this machine's work telemetry, so it
 * never leaves the machine: the recipient must be enrolled on the same machine as the lane's own worker, whose mesh ID
 * (`localMeshId`) this process holds. An unreadable local ID, or any other machine, refuses the send — the caller then
 * keeps the report on the local log instead. This is the enforcement boundary, not the config comment: `ownerMeshId`
 * is operator config, and a syntactically valid mesh ID says nothing about where it lives.
 */
export function isLocalReportRecipient(ownerMeshId: string, localMeshId: string | null): boolean {
  const local = localMeshId === null ? null : machineOf(localMeshId);
  return local !== null && machineOf(ownerMeshId) === local;
}

/** The part of the server's mesh presence the workers need (rfcclub/anima#103). */
export interface MeshJobsPresence {
  meshId(agent: string): string | null;
  inbox(agent: string): { address: string; capability: string } | null;
  /**
   * A direct message to another agent's mesh ID (rfcclub/anima#730, #731). Optional: a presence without it still runs
   * the work loop, but no notice can be delivered, so nothing is waived and no change request stops blocking.
   */
  send?(agent: string, input: { target: string; content: string; messageId?: string }): Promise<{ status: number; body?: unknown }>;
}

export interface StartMeshJobConsumerOptions {
  configPath: string;
  /** Null when ANIMA_MESH_PRESENCE is off: the workers then have no mesh ID to work as. */
  presence: MeshJobsPresence | null;
  log: ConsumerLog;
  /** The deployment's room root, for the per-agent `memory.hindsightBank` gate (#664). Defaults to `ANIMA_ROOMS_DIR` or `./rooms`. */
  roomsDir?: string;
}

/** Timer and dispatcher share an in-flight reconciliation rather than racing two ticks. */
export function singleFlightReconcile(run: () => Promise<void>): () => Promise<void> {
  let pending: Promise<void> | undefined;
  return () => {
    if (!pending) pending = Promise.resolve().then(run).finally(() => { pending = undefined; });
    return pending;
  };
}

/**
 * The part of the issue dispatcher's options that comes from the work config (rfcclub/anima#781). `reviseStallMs` is
 * always present: `parseWork` fills the two-hour default, so the dispatcher's reviseWaiting honours the same deadline
 * the reconciler parks on. Order mode replaces only approved-issue dispatch; reviews keep being dispatched.
 */
export function issueDispatchOptions(
  work: MeshJobsWorkConfig,
): { issueDispatch: boolean; prReviewDispatch: boolean; reviseStallMs: number } {
  return {
    issueDispatch: work.orderMode !== "active",
    prReviewDispatch: work.reviewOrderMode !== "active",
    reviseStallMs: work.reviseStallMs,
  };
}

/**
 * Whether the work handler's claim-time approval gate must be skipped for the loaded dispatcher config (#780 review).
 *
 * The dispatcher applies no review gate in assignee mode (the owner's assignment of the lane account is the
 * instruction, and an assigned issue carries no approval label), so the claim that follows must not apply one either:
 * it would block every assignee-mode start as "approval changed". Label mode keeps the gate on both sides, so an edit
 * between enqueue and claim still spends no session.
 */
export function skipClaimApprovalGate(
  pipelineConfig: Pick<import("./pipeline").PipelineConfig, "dispatchMode"> | null,
): boolean {
  return pipelineConfig?.dispatchMode === "assignee";
}

/** The child's environment: ours, with the intent-review target, its session profile and the reviewed head set per
 *  turn, never inherited. */
export function intentReviewEnv(
  intent?: IntentTarget,
  head?: { repo: string; pr: number; headSha: string },
  diffOnly?: boolean,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  if (intent) {
    env[INTENT_REVIEW_ENV] = formatIntentTarget(intent);
    // The child is where the GitHub tool runs, so it is told which profile's action allowlist applies (#280).
    env[GITHUB_PROFILE_ENV] = "intent-review";
  } else {
    delete env[INTENT_REVIEW_ENV];
    delete env[GITHUB_PROFILE_ENV];
  }
  // A review's GitHub tool binds its POST to this exact revision, so a verdict on the old checkout cannot land on
  // a newer head (#725).
  if (head && /^[0-9a-f]{40}$/i.test(head.headSha)) {
    env[REVIEW_HEAD_ENV] = formatReviewHead(head);
    if (diffOnly) env[REVIEW_DIFF_ONLY_ENV] = "1";
    else delete env[REVIEW_DIFF_ONLY_ENV];
  } else {
    delete env[REVIEW_HEAD_ENV];
    delete env[REVIEW_DIFF_ONLY_ENV];
  }
  return env;
}

/**
 * The reviewer path used by request-review.sh: `anima talk --permission auto`
 * in a child process, killed when the consumer aborts the turn.
 */
export function cliTurnRunner(cliPath = join(homedir(), ".anima", "dist", "cli.js"), log?: ConsumerLog): TurnRunner {
  return async ({ agent, message, signal, provider, model, profile, repo, pr, headSha, intent, reviewTree }) => {
    // The message goes through stdin: a long diff would exceed Linux's per-argument limit.
    const reviewModel = provider && model ? ["--provider", provider, "--model", model] : [];
    if (profile === "review" && !repo) throw new Error("headless review requires a repository");
    const headless = profile === "review"
      ? ["--headless-review", "--review-repo", repo!, ...(pr ? ["--review-pr", String(pr)] : []), ...(reviewTree ? ["--review-tree", reviewTree] : [])]
      : [];
    const proc = Bun.spawn([process.execPath, cliPath, "talk", "-a", agent, "-m", "-", "--permission", "auto", ...reviewModel, ...headless], {
      stdin: new Blob([message]),
      // The child is where the GitHub tool runs, so it is told which issue it reviews (#300) and, for a review,
      // which revision its verdict is for (#725). Never inherited.
      env: intentReviewEnv(intent, profile === "review" && repo && pr && headSha ? { repo, pr, headSha } : undefined, !reviewTree),
      // A review's stdout is the turn's final text: the host may post it when the agent skipped the review tool.
      stdout: profile === "review" ? "pipe" : "ignore",
      stderr: "pipe",
      signal,
    });
    const stderrOutput = profile === "review" && log
      ? captureReviewStderr(proc.stderr, agent, log)
      : new Response(proc.stderr).text();
    const stdoutOutput = profile === "review" && proc.stdout ? new Response(proc.stdout).text() : Promise.resolve("");
    const [stderr, stdout, code] = await Promise.all([stderrOutput, stdoutOutput, proc.exited]);
    if (code !== 0) {
      // Keep the start of the child's error (the status line or page title names the failure) as well as the tail, so
      // a page returned instead of a model answer can be told apart from a rate limit or a refusal.
      const clean = redactSecrets(stderr.replace(/\s+/g, " ").trim());
      const rawTitle = /<title>([^<]{1,200})<\/title>/i.exec(stderr)?.[1]?.replace(/\s+/g, " ").trim();
      const title = rawTitle ? redactSecrets(rawTitle) : undefined;
      const excerpt = clean.length > 600
        ? `${clean.slice(0, 300)}${title ? ` … title: ${title}` : ""} … ${clean.slice(-200)}`
        : clean;
      throw new Error(`anima talk exited ${code}: ${excerpt}`);
    }
    // The child frames its answer with one newline; the review itself is kept exactly as the agent wrote it, with
    // its own whitespace, so the host never edits review content before posting it (#725).
    if (profile === "review") return { finalText: reviewStdoutText(stdout) };
  };
}

/** Forward only the child's bounded profile metadata; keep arbitrary stderr out of the server log. */
async function captureReviewStderr(stream: ReadableStream<Uint8Array>, agent: string, log: ConsumerLog): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let stderr = "";
  let pending = "";
  let forwarded = false;
  while (true) {
    const { value, done } = await reader.read();
    const chunk = done ? decoder.decode() : decoder.decode(value, { stream: true });
    stderr += chunk;
    pending += chunk;
    let end: number;
    while ((end = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      if (forwarded) continue;
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!record || record.level !== "info" || record.msg !== "headless profile" || record.profile !== "work-review"
        || typeof record.promptStaticHash !== "string" || !/^[0-9a-f]{64}$/.test(record.promptStaticHash)
        || typeof record.sessionId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(record.sessionId)) continue;
      try {
        log("info", "headless profile", {
          agent, sessionId: record.sessionId, profile: "work-review", promptStaticHash: record.promptStaticHash,
        });
      } catch {
        // A logger failure must not alter the review session.
      }
      forwarded = true;
    }
    if (done) break;
  }
  return stderr;
}

/**
 * Starts the job consumer when its config file exists. Never throws: a bad
 * config must not crash-loop the ANIMA process. Returns a stop function, or
 * null when the consumer is off.
 */
export function startMeshJobConsumer(options: StartMeshJobConsumerOptions): (() => void) | null {
  const { configPath, presence, log } = options;
  const roomsDir = options.roomsDir ?? animaPaths().roomsDir;
  try {
    const config = loadMeshJobsConfig(configPath);
    if (!config) return null;
    if (!presence) {
      log("error", "mesh job consumer needs mesh presence (ANIMA_MESH_PRESENCE=on) — off");
      return null;
    }
    let approvalLabel = "orca:approved";
    // Review load caps (rfcclub/anima#823): the guard counts a reviewer's open pull requests and the reviewers on one
    // head from the work store, so a claim costs no GitHub call. Built lazily and once, so every consumer shares one
    // store connection; absent when neither cap is configured, which keeps the old behavior.
    let guard: ReviewLoadGuard | null = null;
    const loadGuard = (): ReviewLoadGuard | null => {
      const work = config.work;
      if (!work) return null;
      if (work.reviewerLoadCap === undefined && work.reviewersPerPullRequestCap === undefined) return null;
      guard ??= reviewLoadGuard({
        store: WorkStore.open(),
        // A reviewer declared outside the pool (`pool: false`) is never counted and never refused (rfcclub/anima#823).
        reviewers: work.reviewers.filter((reviewer) => reviewer.pool !== false),
        limits: {
          ...(work.reviewerLoadCap !== undefined ? { maxOpenReviewsPerReviewer: work.reviewerLoadCap } : {}),
          ...(work.reviewersPerPullRequestCap !== undefined ? { maxReviewersPerPr: work.reviewersPerPullRequestCap } : {}),
        },
      });
      return guard;
    };
    const makeConsumer = (work?: WorkJobHandler, denyReadRoots?: string[]) => {
      const reviewLoad = loadGuard();
      return new MeshJobConsumer({
        workers: config.workers.map((worker) => ({
          agent: worker.agent,
          // Read on every call: the credential changes when the agent rejoins.
          jobs: new MeshJobsClient(config.gatewayUrl, () => presence.inbox(worker.agent)?.capability ?? null),
          ...(worker.provider && worker.model ? { provider: worker.provider, model: worker.model } : {}),
        })),
        github: ghReader(spawnGh()),
        runTurn: cliTurnRunner(undefined, log),
        // A review reads the code at its head, and a review the agent wrote but never submitted is posted for it
        // through the agent's own App (#725). The body is passed through unchanged and never logged here.
        prepareReviewTree: reviewTreePreparer((repo) => cloneSource(config, repo), {
          tokenForRepo: ({ agent, repo }) => (agent ? mintGithubReadToken(agent, repo) : Promise.resolve(null)),
        }),
        ...(config.work?.codeMap?.enabled ? {
          reviewImpact: createReviewerImpact(config.work.codeMap, {
            defaultBase: config.work.base,
            ...(config.work.repoBases ? { repoBases: config.work.repoBases } : {}),
            ...(denyReadRoots ? { denyReadRoots } : {}),
          }),
        } : {}),
        postReview: reviewPoster(),
        ...(config.work ? { markReviewed: reviewerMarker(config.work.reviewers, spawnGh()) } : {}),
        // A landed review's verdict also reaches her own Hindsight bank and the colony bank (#664), gated per agent
        // on `memory.hindsightBank`: a room that did not opt in makes no network call.
        retainReviewVerdict: reviewVerdictRetainer(roomsDir, { log: (level, msg, fields) => log(level === "info" ? "info" : "error", msg, fields) }),
        heartbeatMs: config.heartbeatMs,
        turnTimeoutMs: config.turnTimeoutMs,
        ...(work ? { work } : {}),
        ...(config.work ? {
          releaseBackoffMs: config.work.releaseBackoffMs,
          intentReviewers: config.work.reviewers.map(({ agent, login }) => ({ agent, login })),
          approvalLabel,
          ...(reviewLoad ? { reviewLoad } : {}),
        } : {}),
        log,
      });
    };
    const describeWorkers = () => config.workers.map((w) => {
      const id = presence.meshId(w.agent) ?? `${w.agent} (not yet online)`;
      return w.model ? `${id} (${w.provider}/${w.model})` : id;
    });

    if (!config.work) {
      const consumer = makeConsumer();
      // tick() skips busy workers, so an overlapping interval never starts a second job.
      const timer = setInterval(() => { void consumer.tick(); }, config.intervalMs);
      log("info", "mesh job consumer started", { workers: describeWorkers(), intervalMs: config.intervalMs });
      return () => clearInterval(timer);
    }

    // The work loop is on: build its parts (they load heavy modules, so lazily), then start both ticks. If the
    // parts cannot be built the consumer still starts for reviews and hands work jobs back untouched.
    const work = config.work;
    const timers: Array<ReturnType<typeof setInterval>> = [];
    // homedir(), not process.env.HOME: an unset HOME must not write the marker into a literal "~" directory.
    const markerPath = join(homedir(), ".anima", "staging", ".work-lane-report.json");
    const sendLaneReport = async (text: string): Promise<boolean> => {
      // The report is this machine's work telemetry and never leaves the machine. A recipient that does not resolve
      // to the lane's own machine keeps the report on the local log, whatever the config says: `ownerMeshId` is an
      // operator field and a syntactically valid mesh ID says nothing about where it is enrolled.
      const owner = work.ownerMeshId;
      if (!owner || !isLocalReportRecipient(owner, presence.meshId(work.enqueuer))) {
        if (owner) {
          log("info", "work lane telemetry report kept local: the owner is not on this machine", { report: text });
        } else {
          log("info", "work lane telemetry report", { report: text });
        }
        return false;
      }
      const { runMeshTool } = await import("../mesh-a2a/agent-tools");
      const answer = await runMeshTool("mesh_send", { to: owner, content: text }, work.enqueuer);
      if (answer.startsWith("Error")) throw new Error(answer.slice(0, 200));
      return true;
    };
    let stopped = false;
    let stopPipeline: (() => void) | null = null;
    void (async () => {
      let handler: WorkJobHandler | undefined;
      let reconcile: (() => Promise<void>) | undefined;
      let denyReadRoots: string[] | undefined;
      // The consumer is built after the runtime (it needs the handler), but the reconciler needs the consumer's busy
      // set. The closure is only read on a reconcile tick, long after both exist, so the reference is safe.
      let consumerRef: MeshJobConsumer | null = null;
      // Read-only git in a work tree, so a bounded no-progress transfer can prove its checkpoint before moving.
      let readTree: ((tree: string, args: string[]) => string) | undefined;
      // Read before the runtime is built: the dispatcher's mode decides whether the work handler's claim-time
      // approval gate applies at all (assignee mode has none, see `dispatchApprovedIssues`).
      let pipelineConfig: ReturnType<typeof import("./pipeline").loadPipelineConfig> | null = null;
      let stopOrderScanner: (() => void) | null = null;
      // Set once the order queue is open; the work loop sends no revise round to a pull request an order holds (#983).
      let orderHoldsPr: (repo: string, prNumber: number) => boolean = () => false;
      try {
        const { defaultPipelineConfigPath, loadPipelineConfig } = await import("./pipeline");
        pipelineConfig = loadPipelineConfig(defaultPipelineConfigPath());
        approvalLabel = pipelineConfig?.issueLabel ?? approvalLabel;
      } catch {
        // The pipeline start below reports a bad config; the consumer keeps the default label.
      }
      try {
        const { createProductionWorkRuntime, defaultDenyReadRoots, gitInTree } = await import("../work/production");
        denyReadRoots = defaultDenyReadRoots();
        readTree = gitInTree;
        const runtime = await createProductionWorkRuntime({
          config: work, gatewayUrl: config.gatewayUrl, heartbeatMs: config.heartbeatMs, presence, log,
          orderHoldsPr: (repo, prNumber) => orderHoldsPr(repo, prNumber),
          busyAgents: () => consumerRef?.busyAgents() ?? [],
          // The claim must apply the same review gate the dispatcher did, or an assignee-mode start is blocked here.
          ...(skipClaimApprovalGate(pipelineConfig) ? { skipApprovalGate: true } : {}),
        });
        handler = runtime.handler;
        reconcile = singleFlightReconcile(() => runtime.reconciler.tick());
      } catch (error) {
        log("error", "work loop could not start — reviews only, work jobs handed back", { error: error instanceof Error ? error.message : String(error) });
      }
      if (stopped) return;
      const consumer = makeConsumer(handler, denyReadRoots);
      consumerRef = consumer;
      timers.push(setInterval(() => { void consumer.tick(); }, config.intervalMs));
      if (reconcile) {
        let running = false;
        timers.push(setInterval(() => {
          if (running) return;
          running = true;
          void reconcile!().catch((error) => log("error", "work reconcile failed", { error: error instanceof Error ? error.message : String(error) })).finally(() => { running = false; });
        }, work.reconcileIntervalMs));
      }
      // The lane report (rfcclub/anima#715): the same windowed report the CLI and the API serve, sent to the owner
      // once a day on the fleet's wall-clock gate. A missing ownerMeshId writes it to the log; a failure is logged
      // and never affects the lane.
      timers.push(setInterval(() => {
        void (async () => {
          const { runLaneReportIfDue } = await import("../work/lane-report-job");
          const { resolveWorkDbPath } = await import("../work/store");
          await runLaneReportIfDue({
            dbPath: resolveWorkDbPath(), markerPath, log, send: sendLaneReport,
          });
        })().catch((error) => log("error", "work lane report failed", { error: error instanceof Error ? error.message : String(error) }));
      }, LANE_REPORT_POLL_MS));
      if (pipelineConfig) {
        try {
          const { WorkOrderQueue } = await import("../work/order-queue");
          const { ghOrderScannerGitHub } = await import("../work/gh-adapter");
          const { computeStaleClaimTimeoutMs, startWorkOrderScanner } = await import("../work/order-scanner");
          const { startWorkOrderBackops } = await import("../work/order-workspace");
          const {
            createProductionOrderWorker,
            createProductionReviewOrderWorker,
            createSharedLaneBudget,
            orderConcurrencyFromEnv,
            splitOrderLaneConcurrency,
          } = await import("../work/production");
          const { laneAgents } = await import("../work/lane-agents");
          const { default: appRegistry } = await import("../../data/github-apps.json");
          const { DEFAULT_CAPS } = await import("../work/config");
          const orderQueue = WorkOrderQueue.open();
          orderHoldsPr = (repo, prNumber) => orderQueue.hasActiveOrder({ kind: "resolve-review", repo, prNumber });
          const lane = laneAgents(work);
          const actorToAgent: Record<string, string> = {};
          for (const [agent, login] of Object.entries(lane.actors)) {
            actorToAgent[login.toLowerCase()] = agent;
          }
          const workRootBase = process.env.ANIMA_WORK_ROOT ?? join(homedir(), ".anima", "work");
          const stopScan = startWorkOrderScanner({
            queue: orderQueue,
            github: ghOrderScannerGitHub(spawnGh(), {
              approvalLabel,
              reviewerLogins: [
                ...work.reviewers.map((r) => r.login),
                ...work.externalReviewers,
              ],
            }),
            repos: pipelineConfig.repos,
            reviewRepos: pipelineConfig.reviewRepos,
            reviewNotBefore: pipelineConfig.notBefore,
            ...(pipelineConfig.dispatchMode === "assignee" && pipelineConfig.laneAssignee
              ? { reviewAssignee: pipelineConfig.laneAssignee }
              : {}),
            knownAgents: new Set(lane.agents),
            labelAgents: lane.authors,
            actorToAgent,
            automationLogins: [
              ...Object.values(appRegistry).map((app) => app.slug),
              ...work.reviewers.map((r) => r.login),
              ...work.externalReviewers,
            ],
            // Only pool reviewers are assigned; a reviewer outside the pool is never offered review orders.
            reviewers: work.reviewers.filter((r) => r.pool !== false).map((r) => ({ agent: r.agent, login: r.login })),
            requiredReviews: work.reviewersPerPullRequestCap,
            staleClaimTimeoutMs: computeStaleClaimTimeoutMs(work.caps?.sessionWallMs ?? DEFAULT_CAPS.sessionWallMs),
            log,
          });
          const stopBackops = startWorkOrderBackops({
            queue: orderQueue,
            workRootBase,
            baseBranch: work.base,
            runOnStart: false,
            log,
          });
          const reviewPoolCount = work.reviewers.filter((r) => r.pool !== false).length;
          const totalConcurrency = orderConcurrencyFromEnv();
          const bothActive = work.orderMode === "active" && work.reviewOrderMode === "active";
          const laneConcurrency = splitOrderLaneConcurrency(totalConcurrency, bothActive, reviewPoolCount);
          // Share one slot between both active lanes when total budget is 1 so review is not starved (#1103).
          const sharedBudget = bothActive && laneConcurrency.review === 0 && reviewPoolCount > 0
            ? createSharedLaneBudget(totalConcurrency)
            : undefined;
          const stopWorker = work.orderMode === "active"
            ? await createProductionOrderWorker({
                config: work,
                queue: orderQueue,
                workRootBase,
                concurrency: sharedBudget ? 1 : laneConcurrency.work,
                ...(sharedBudget ? { sharedBudget } : {}),
                log,
              })
            : null;
          const stopReviewWorker = work.reviewOrderMode === "active"
            ? await createProductionReviewOrderWorker({
                config: work,
                workers: config.workers,
                queue: orderQueue,
                workRootBase,
                roomsDir,
                concurrency: sharedBudget ? 1 : laneConcurrency.review,
                ...(sharedBudget ? { sharedBudget } : {}),
                turnTimeoutMs: config.turnTimeoutMs,
                log,
                runTurn: cliTurnRunner(undefined, log),
              })
            : null;
          stopOrderScanner = () => {
            void Promise.all([
              stopScan(),
              stopBackops(),
              ...(stopWorker ? [stopWorker()] : []),
              ...(stopReviewWorker ? [stopReviewWorker()] : []),
            ]).finally(() => {
              orderHoldsPr = () => false;
              orderQueue.close();
            });
          };
        } catch (error) {
          log("error", "work order scanner failed to start — non-fatal", { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (handler) {
        try {
          const { defaultPipelineConfigPath, startPipeline } = await import("./pipeline");
          const { busyReviewerMeshIds } = await import("../work/runtime");
          // `orderMode` replaces issue dispatch; `reviewOrderMode` replaces PR review dispatch (#935).
          const { issueDispatch, prReviewDispatch, reviseStallMs } = issueDispatchOptions(work);
          stopPipeline = startPipeline({
            configPath: defaultPipelineConfigPath(), gatewayUrl: config.gatewayUrl, work, presence, log,
            beforeIssueDispatch: reconcile,
            busyReviewers: busyReviewerMeshIds(work, () => consumerRef?.busyAgents() ?? []),
            ...(readTree ? { readTree } : {}),
            issueDispatch,
            prReviewDispatch,
            reviseStallMs,
          });
        } catch (error) {
          log("error", "issue dispatch failed to start — non-fatal", { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (work.orderMode === "active") {
        log(
          "info",
          work.reviewOrderMode === "active"
            ? "pull-based work and review order modes active — legacy issue and PR review dispatch skipped"
            : "pull-based work order mode active — legacy issue dispatch and crash recovery skipped; review dispatch stays on",
        );
      } else if (work.reviewOrderMode === "active") {
        log("info", "pull-based review order mode active — legacy PR review dispatch skipped");
      }
      if (stopped) {
        stopOrderScanner?.();
        return;
      }
      log("info", "mesh job consumer started", { workers: describeWorkers(), intervalMs: config.intervalMs, work: handler ? "on" : "unavailable" });
      if (stopOrderScanner) {
        const prevStopPipeline = stopPipeline;
        stopPipeline = () => {
          stopOrderScanner?.();
          prevStopPipeline?.();
        };
      }
    })();
    return () => { stopped = true; for (const timer of timers) clearInterval(timer); stopPipeline?.(); };
  } catch (error) {
    log("error", "mesh job consumer failed to start — non-fatal", { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}
