import { join } from "node:path";
import { issueDigest12 } from "./approval";
import { baseForRepo } from "./config";
import { authorActorFor, authorActorsByAgent, readReviews, verifyPullRequest, type WorkGitHub } from "./evidence";
import { isCleanStopStatus } from "./generated-excludes";
import { verifyRecoveryTree } from "./recovery-tree";
import { REVISE_STALLED_REASON, type WorkStore } from "./store";
import type { TreeRead } from "./stops";
import { acquireWorkLock } from "./supervisor";
import type { MeshJobsWorkConfig } from "../mesh-jobs/config";

export interface RetryRevisionInput {
  workId: string;
  head: string;
  failedJobId: string;
  reviewers: string[];
}

const FULL_SHA = /^[0-9a-f]{40}$/i;

/**
 * Whether the work loop config lists this work's author (rfcclub/anima#781). An operator retries any author the lane
 * carries — the primary one or an extra one — and no other: the retry re-enqueues a revise job eligible only for the
 * author the work is pinned to, so an agent the config does not list could never run it. Every existing check below
 * still applies unchanged; this only decides who may ask.
 */
function isConfiguredAuthor(config: Pick<MeshJobsWorkConfig, "author" | "extraAuthors">, author: string): boolean {
  return author === config.author || (config.extraAuthors ?? []).some((extra) => extra.agent === author);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOGIN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?(?:\[bot\])?$/i;

/** Request, but do not directly dispatch, a revision retry after explicit recovery. */
export async function requestRevisionRetry(deps: {
  store: WorkStore;
  read: TreeRead;
  github: WorkGitHub;
  issue: (repo: string, number: number) => Promise<{ title: string; body: string }>;
  config: Pick<MeshJobsWorkConfig, "author" | "extraAuthors" | "authorActor" | "authorMeshId" | "base" | "repoBases" | "reviewers">;
}, input: RetryRevisionInput): Promise<{ key: string; inserted: boolean }> {
  if (!FULL_SHA.test(input.head)) throw new Error("retry requires the full PR head SHA");
  if (!UUID.test(input.failedJobId)) throw new Error("retry requires the failed Mesh job UUID");
  if (input.reviewers.length > 10 || input.reviewers.some((login) => !LOGIN.test(login))) {
    throw new Error("retry reviewers must be valid GitHub logins (at most 10)");
  }
  const head = input.head.toLowerCase();
  const reviewers = [...new Set(input.reviewers.map((login) => login.toLowerCase()))].sort();
  if (reviewers.length !== input.reviewers.length) throw new Error("retry reviewer was specified more than once");
  const initial = deps.store.getWork(input.workId);
  if (!initial) throw new Error(`work ${input.workId} not found`);
  const initialStalled = initial.state === "blocked" && initial.blockedReason === REVISE_STALLED_REASON;
  if ((initial.state !== "checkpointed" && !initialStalled) ||
      !isConfiguredAuthor(deps.config, initial.author) ||
      initial.prNumber === null || initial.prHead?.toLowerCase() !== head) {
    throw new Error("retry refused: recovered work, author or recorded PR head does not match");
  }
  const lock = acquireWorkLock(initial.root);
  if (!lock) throw new Error("retry refused: another supervisor holds the work lock");
  try {
    const work = deps.store.getWork(initial.workId);
    const workStalled = work?.state === "blocked" && work.blockedReason === REVISE_STALLED_REASON;
    if (!work || (work.state !== "checkpointed" && !workStalled) || work.state !== initial.state ||
        work.blockedReason !== initial.blockedReason || work.root !== initial.root ||
        work.generation !== initial.generation || work.prNumber !== initial.prNumber ||
        work.prHead?.toLowerCase() !== head) {
      throw new Error("retry refused: work or recorded PR head changed");
    }
    const session = deps.store.latestEndedSession(work.workId);
    const stop = session && deps.store.getStop(session.sessionId);
    if (!session || !stop || !stop.trusted || stop.cessation !== "proven" || stop.interrupted ||
        stop.head.toLowerCase() !== head || !isCleanStopStatus(stop.status)) {
      throw new Error("retry refused: no matching trusted stopped checkpoint");
    }
    const tree = join(work.root, "tree");
    try {
      const actualHead = deps.read(tree, ["rev-parse", "HEAD"]).trim().toLowerCase();
      const branch = `refs/heads/${work.branch}`;
      if (actualHead !== head || deps.read(tree, ["symbolic-ref", "--quiet", "HEAD"]).trim() !== branch ||
          deps.read(tree, ["rev-parse", "--verify", `${branch}^{commit}`]).trim().toLowerCase() !== head) {
        throw new Error("head or work branch differs from checkpoint");
      }
      verifyRecoveryTree(tree, head, deps.read);
    } catch {
      throw new Error("retry refused: work tree, branch or checkpoint contents cannot be verified");
    }
    const issue = await deps.issue(work.repo, work.issue);
    if (issueDigest12(issue.body) !== work.approvedDigest.slice(0, 12)) {
      throw new Error("retry refused: issue approval digest changed");
    }
    const pr = await deps.github.pullRequest(work.repo, work.prNumber!);
    const authorActor = authorActorFor(authorActorsByAgent(deps.config), work.author);
    if (!authorActor) throw new Error(`retry refused: the work's author ${work.author} has no GitHub actor`);
    const verdict = verifyPullRequest(work, pr, { base: baseForRepo(deps.config.repoBases, deps.config.base, work.repo), authorActor });
    if (!verdict.ok || pr.number !== work.prNumber || pr.state !== "open" || pr.merged || pr.headSha.toLowerCase() !== head) {
      throw new Error("retry refused: pull request provenance or head changed");
    }
    const reading = readReviews(await deps.github.reviews(work.repo, pr.number), {
      head, authorActor,
      reviewerLogins: [...deps.config.reviewers.map((reviewer) => reviewer.login), ...reviewers],
    });
    const standing = new Set(reading.standingChanges.map((review) => review.authorLogin.toLowerCase()));
    if (standing.size === 0 || reviewers.some((reviewer) => !standing.has(reviewer))) {
      throw new Error("retry refused: requested reviewer has no standing change request on this head");
    }
    const anchorKind = workStalled ? "revise-stalled" : "operator-recovery";
    const recovery = deps.store.listEvents(work.workId).filter((event) => event.kind === anchorKind).at(-1);
    if (!recovery) {
      throw new Error(workStalled ? "retry refused: no revise-stalled event recorded" : "retry refused: no operator recovery recorded");
    }
    if (workStalled) {
      const detail = recovery.detail as { head?: unknown; jobId?: unknown } | null;
      if (typeof detail?.head !== "string" || detail.head.toLowerCase() !== head ||
          typeof detail?.jobId !== "string" || detail.jobId.toLowerCase() !== input.failedJobId.toLowerCase()) {
        throw new Error("retry refused: failed job does not match the stalled revision");
      }
    }
    return deps.store.enqueueRecoveredRevision({
      workId: work.workId, root: work.root, generation: work.generation, number: pr.number, head,
      recoverySeq: recovery.seq, failedJobId: input.failedJobId.toLowerCase(), reviewers,
    });
  } finally {
    lock.release();
  }
}

/** What the `anima work retry-revise` command needs besides its arguments. */
export interface RetryRevisionCommandDeps {
  store: WorkStore;
  read: TreeRead;
  github: WorkGitHub;
  issue: (repo: string, number: number) => Promise<{ title: string; body: string }>;
  /** The loaded `work` block, or null when the work loop is not configured. */
  config: Pick<MeshJobsWorkConfig, "author" | "extraAuthors" | "authorActor" | "authorMeshId" | "base" | "repoBases" | "reviewers"> | null;
  write: (text: string) => void;
}

/**
 * The `anima work retry-revise` command itself (rfcclub/anima#781). The author rule lives in
 * `requestRevisionRetry` — any configured author — and this layer only parses the arguments, insists the loop is
 * configured, and reports the queued request. It reads no author of its own, so the command cannot narrow the retry
 * to the primary author behind the checked rule's back.
 */
export async function runRetryRevisionCommand(deps: RetryRevisionCommandDeps, args: string[]): Promise<void> {
  const input = parseRetryRevisionArgs(args);
  if (!deps.config) throw new Error("retry refused: the work loop is not configured");
  const result = await requestRevisionRetry({
    store: deps.store, read: deps.read, github: deps.github, issue: deps.issue, config: deps.config,
  }, input);
  deps.write(`Revision retry ${result.inserted ? "requested" : "already requested"}: ${result.key}; the reconciler validates and dispatches it.\n`);
}

export function parseRetryRevisionArgs(args: string[]): RetryRevisionInput {
  if (args[0] !== "retry-revise" || !args[1] || args[1].startsWith("-")) {
    throw new Error("usage: anima work retry-revise <workId> --job <failed-job-id> --head <full-sha> [--reviewer <login> ...]");
  }
  let failedJobId: string | undefined;
  let head: string | undefined;
  const reviewers: string[] = [];
  for (let i = 2; i < args.length; i++) {
    const flag = args[i];
    const value = args[++i];
    if (!value || value.startsWith("-")) throw new Error(`retry option ${flag} needs a value`);
    if (flag === "--job") {
      if (failedJobId) throw new Error("duplicate --job");
      failedJobId = value;
    } else if (flag === "--head") {
      if (head) throw new Error("duplicate --head");
      head = value;
    } else if (flag === "--reviewer") reviewers.push(value);
    else throw new Error(`unknown retry option ${flag}`);
  }
  if (!failedJobId || !head) throw new Error("retry requires --job <failed-job-id> and --head <full-sha>");
  if (!FULL_SHA.test(head)) throw new Error("retry requires the full 40-character PR head SHA");
  return { workId: args[1], failedJobId, head, reviewers };
}
