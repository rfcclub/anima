/**
 * What counts as evidence for a work (anima #135, WL-4 and WL-5). GitHub is the source: nothing the model
 * says, and no URL it reports, is trusted until these checks pass against what the host read itself.
 */

import type { WorkRecord } from "./store";

export interface PullRequestInfo {
  repo: string;
  number: number;
  url: string;
  state: "open" | "closed";
  merged: boolean;
  headSha: string;
  headRef: string;
  baseRef: string;
  body: string;
  authorLogin: string;
  /** GitHub's draft flag; absent means the adapter does not report it. */
  draft?: boolean;
  /** GitHub's mergeable flag; absent or null means unknown. */
  mergeable?: boolean | null;
  /** Label names on the pull request; absent means the adapter does not report them. */
  labels?: string[];
}

export interface CheckInfo {
  name: string;
  state: string;
}

/** Green only when GitHub reported at least one successful check and every check is a pass-like conclusion. */
export function checksGreen(checks: CheckInfo[]): boolean {
  if (checks.length === 0) return false;
  if (!checks.some((check) => check.state.toUpperCase() === "SUCCESS")) return false;
  return checks.every((check) => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(check.state.toUpperCase()));
}

const FAILING_CHECK_STATES = new Set([
  "FAILURE",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "ERROR",
  "CANCELLED",
]);

function normalizeCheckNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const raw of names) {
    const name = raw.replace(/[\r\n]+/g, " ").trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    clean.push(name);
  }
  return clean;
}

/** Unique check names whose terminal state indicates a failure rather than pass or in-progress. */
export function failingCheckNames(checks: readonly CheckInfo[]): string[] {
  return normalizeCheckNames(
    checks.filter((check) => FAILING_CHECK_STATES.has(check.state.toUpperCase())).map((check) => check.name),
  );
}

/** Formats failing check guidance for a `resolve-review` / revise prompt, or null when no checks failed. */
export function formatFailingChecksLine(failingChecks?: readonly string[]): string | null {
  if (!failingChecks || failingChecks.length === 0) return null;
  const names = normalizeCheckNames(failingChecks);
  if (names.length === 0) return null;
  return `Failing check(s) on the current head: ${names.join(", ")}. Fix the failing check(s) and push a new commit; the order is not done until a new head is pushed without failing checks. If a failure looks unrelated to this change (for example a timing-dependent test), report it clearly as blocked so a maintainer can rerun the check or file an issue instead of claiming done on an unchanged head.`;
}

export interface ReviewInfo {
  id: number;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING";
  commitId: string;
  authorLogin: string;
  authorType: string;
  url: string;
  submittedAt: string;
  /** The review text; used as the brief for a revise session. */
  body?: string;
}

export interface ReviewCommentInfo {
  reviewId: number;
  commitId: string;
  authorLogin: string;
  path: string;
  line: number | null;
  body: string;
}

/** Read-only GitHub access for the reconciler; the merge methods are optional so a read-only adapter stays valid. */
export interface WorkGitHub {
  findPullRequest(repo: string, headBranch: string): Promise<PullRequestInfo | null>;
  pullRequest(repo: string, number: number): Promise<PullRequestInfo>;
  /**
   * Whether the repository itself is readable with the current token. Used to tell a pull request that does not
   * exist from a 404 caused by a token that lost access to the repository (rfcclub/anima#1261): only with the
   * repository readable is a missing pull request a final answer. Absent means the check cannot be made, so a missing
   * pull request is never retired on its own.
   */
  repositoryReadable?(repo: string): Promise<boolean>;
  reviews(repo: string, number: number): Promise<ReviewInfo[]>;
  /** Inline comments on submitted PR reviews, with their review and commit IDs. */
  reviewComments?(repo: string, number: number): Promise<ReviewCommentInfo[]>;
  /** Checks reported on the current head; absent means the adapter cannot read them (auto-merge stays off). */
  checks?(repo: string, number: number): Promise<CheckInfo[]>;
  /** Unresolved review threads; absent means the adapter cannot read them (auto-merge stays off). */
  unresolvedThreads?(repo: string, number: number): Promise<number>;
  /** The unresolved review threads with file, line, author and first comment, for a resolve-review order prompt. */
  unresolvedThreadTexts?(repo: string, number: number): Promise<import("./order-threads").UnresolvedThread[]>;
  /** Merge the pull request, refusing a head that moved; absent means the adapter cannot merge. */
  merge?(repo: string, number: number, head: string): Promise<void>;
}

export type Verdict = { ok: true } | { ok: false; reason: string };

/** Prefixes the consumer puts before an evidence reason when it blocks a work without a verified pull request. */
export const NO_VERIFIED_PR_PREFIX = "no verified pull request: ";
export const PUBLISH_FALLBACK_NO_PR_PREFIX = "publish fallback produced no verified pull request: ";
const AUTHOR_MISMATCH_PREFIX = "pull request author is ";

/**
 * GitHub's own answer for a pull request number that does not exist, as `gh api` words it (`gh: Not Found (HTTP 404)`)
 * or as GraphQL does. Anything vaguer may be an outage in disguise and is never read as a missing pull request.
 */
const PULL_REQUEST_GONE = /HTTP 404\b|could not resolve to a pull ?request with the number/i;

/**
 * True when GitHub answered that the pull request number does not exist (rfcclub/anima#1261). A 404 can also come
 * from a token that lost access to the repository, so this alone is never proof: the caller confirms the repository
 * itself is readable before it retires the number.
 */
export function isPullRequestNotFound(error: unknown): boolean {
  return PULL_REQUEST_GONE.test(error instanceof Error ? error.message : String(error));
}

/**
 * True for a block written by the consumer (either path) only because the pull request's author did not match the
 * expected actor (rfcclub/anima#714). Any other evidence failure is not recovered automatically.
 */
export function isActorMismatchBlock(reason: string | null | undefined): boolean {
  const r = reason ?? "";
  return [NO_VERIFIED_PR_PREFIX, PUBLISH_FALLBACK_NO_PR_PREFIX].some((prefix) => r.startsWith(prefix + AUTHOR_MISMATCH_PREFIX));
}

/**
 * The block written when a fallback push's own commit never showed up as the pull request head (rfcclub/anima#726).
 * It names the commit the host pushed and the head GitHub returned, so the reason alone lets the reconciler recover:
 * when that head becomes the pushed commit, the work returns to review.
 */
const FALLBACK_HEAD_PREFIX = "publish fallback head not visible: ";

export function fallbackHeadNotVisible(pushed: string, head: string): string {
  return `${FALLBACK_HEAD_PREFIX}pushed ${pushed}, GitHub head ${head}`;
}

/** True for a block written only because a fallback push's commit was not yet the pull request head. */
export function isFallbackHeadBlock(reason: string | null | undefined): boolean {
  const r = reason ?? "";
  return [NO_VERIFIED_PR_PREFIX, PUBLISH_FALLBACK_NO_PR_PREFIX].some((prefix) => r.startsWith(prefix + FALLBACK_HEAD_PREFIX));
}

/** The commit such a block names as pushed, or null when the reason is not one. */
export function fallbackPushedHead(reason: string | null | undefined): string | null {
  const match = /publish fallback head not visible: pushed ([0-9a-f]{40})\b/i.exec(reason ?? "");
  return match ? match[1]!.toLowerCase() : null;
}

const LINK = /(?:closes|fixes|resolves)\s+#(\d+)/gi;

/** The pull request is this work's: same repository, expected base, the work branch, the approved issue, the pinned author. */
export function verifyPullRequest(work: WorkRecord, pr: PullRequestInfo, expect: { base: string; authorActor: string }): Verdict {
  if (pr.repo.toLowerCase() !== work.repo.toLowerCase()) return { ok: false, reason: `pull request is in ${pr.repo}, not ${work.repo}` };
  if (pr.state !== "open" && !pr.merged) return { ok: false, reason: `pull request #${pr.number} is ${pr.state}` };
  if (pr.baseRef !== expect.base) return { ok: false, reason: `pull request base is ${pr.baseRef}, expected ${expect.base}` };
  if (pr.headRef !== work.branch) return { ok: false, reason: `pull request head is ${pr.headRef}, expected ${work.branch}` };
  const linked = [...(pr.body ?? "").matchAll(LINK)].map((m) => Number(m[1]));
  if (!linked.includes(work.issue)) return { ok: false, reason: `pull request does not link the approved issue #${work.issue}` };
  if (pr.authorLogin.toLowerCase() !== expect.authorActor.toLowerCase()) return { ok: false, reason: `${AUTHOR_MISMATCH_PREFIX}${pr.authorLogin}, expected ${expect.authorActor}` };
  return { ok: true };
}

/**
 * The GitHub actor of each author agent (rfcclub/anima#714): the primary `author`'s is `authorActor`, and an extra
 * author has one only when it names its own `actor`.
 */
export function authorActorsByAgent(config: {
  author: string; authorActor: string; extraAuthors?: Array<{ agent: string; actor?: string }>;
}): Record<string, string> {
  return {
    ...Object.fromEntries((config.extraAuthors ?? []).flatMap((extra) => (extra.actor ? [[extra.agent, extra.actor]] : []))),
    [config.author]: config.authorActor,
  };
}

/**
 * The GitHub actor of the agent a work is pinned to, from `authorActorsByAgent`. The one resolver every path uses
 * (evidence, review reading, acceptance, revision and retry). Null, so the caller fails closed, for any agent the map
 * does not name: an extra author without an actor, or one since removed from the config. A work is never verified
 * against a guessed actor.
 */
export function authorActorFor(byAgent: Record<string, string>, author: string | undefined): string | null {
  return author !== undefined && Object.hasOwn(byAgent, author) ? byAgent[author]! : null;
}

export interface ReviewContext {
  head: string;
  authorActor: string;
  /** GitHub logins allowed to count as independent reviewers. */
  reviewerLogins: string[];
  /**
   * Logins whose standing change request is treated as unanswered past the deadline (issue 731). Their request no
   * longer blocks a merge; nothing about their review is edited or dismissed, and their approval is still an approval.
   */
  ignored?: string[];
}

export interface ReviewReading {
  /** Independent reviewers whose latest review of this head is changes-requested. */
  standingChanges: ReviewInfo[];
  /** Independent reviewers whose latest review of this head is an approval. */
  approvals: ReviewInfo[];
  /** Reviews of other heads: history, never acted on. */
  stale: ReviewInfo[];
}

/**
 * The newest review per reviewer on `head`, plus every review of another head. Reviews by the author, by a login the
 * caller does not admit, and states that decide nothing (`COMMENTED`, `PENDING`) are dropped. One helper for every
 * reader of a head: reviews are ordered by id, so the last review a reviewer submitted is the one that decides, and a
 * review of a previous head is history — it never shadows the current head, whatever order GitHub returned them in.
 */
function latestReviewsOnHead(
  reviews: ReviewInfo[], head: string, authorActor: string, admits: (login: string) => boolean = () => true,
): { standing: ReviewInfo[]; stale: ReviewInfo[] } {
  const author = authorActor.toLowerCase();
  const latest = new Map<string, ReviewInfo>();
  const stale: ReviewInfo[] = [];
  for (const review of [...reviews].sort((a, b) => a.id - b.id)) {
    const login = review.authorLogin.toLowerCase();
    if (login === author || !admits(login)) continue;
    if (!sameHead(review.commitId, head)) { stale.push(review); continue; }
    if (review.state === "COMMENTED" || review.state === "PENDING") continue;
    latest.set(login, review);
  }
  return { standing: [...latest.values()], stale };
}

/** Latest review per independent reviewer on the current head decides; other heads are history. */
export function readReviews(reviews: ReviewInfo[], ctx: ReviewContext): ReviewReading {
  const allowed = new Set(ctx.reviewerLogins.map((login) => login.toLowerCase()));
  const { standing, stale } = latestReviewsOnHead(reviews, ctx.head, ctx.authorActor, (login) => allowed.has(login));
  const ignored = new Set((ctx.ignored ?? []).map((login) => login.toLowerCase()));
  return {
    standingChanges: standing.filter((r) => r.state === "CHANGES_REQUESTED" && !ignored.has(r.authorLogin.toLowerCase())),
    approvals: standing.filter((r) => r.state === "APPROVED"),
    stale,
  };
}

/**
 * One head means one commit, never a shared prefix or a short SHA. A review of any other commit is history, so a
 * standing change request of another head can never be waived for this one and its approval never counts here.
 */
function sameHead(full: string, other: string): boolean {
  return full.toLowerCase() === other.toLowerCase();
}

/**
 * The independent reviewers whose latest review of the pull request, on any head, still asks for changes
 * (rfcclub/anima#736). Such a reviewer is the most useful one to ask for a new head, because their standing request
 * is exactly what the new head has to answer; only their own later review ends it. Read from GitHub's review state
 * alone: nothing else is taken as evidence that a reviewer has asked for changes.
 */
export function standingChangeRequestLogins(
  reviews: ReviewInfo[], ctx: { authorActor: string; reviewerLogins: string[] },
): string[] {
  const allowed = new Set(ctx.reviewerLogins.map((login) => login.toLowerCase()));
  const author = ctx.authorActor.toLowerCase();
  const latest = new Map<string, ReviewInfo>();
  for (const review of [...reviews].sort((a, b) => a.id - b.id)) {
    const login = review.authorLogin.toLowerCase();
    if (login === author || !allowed.has(login)) continue;
    if (review.state === "COMMENTED" || review.state === "PENDING") continue;
    latest.set(login, review);
  }
  return [...latest.values()].filter((review) => review.state === "CHANGES_REQUESTED").map((review) => review.authorLogin);
}

/**
 * Any non-author review on the current head whose latest state is CHANGES_REQUESTED, including reviewers outside
 * the configured reviewer set (an external review bot or a human). Such a standing request blocks a merge even
 * when an independent configured reviewer approved.
 */
export function anyCurrentChangeRequest(
  reviews: ReviewInfo[], ctx: { head: string; authorActor: string; ignored?: string[] },
): ReviewInfo | null {
  const ignored = new Set((ctx.ignored ?? []).map((login) => login.toLowerCase()));
  const { standing } = latestReviewsOnHead(reviews, ctx.head, ctx.authorActor);
  return standing.find((review) => review.state === "CHANGES_REQUESTED" && !ignored.has(review.authorLogin.toLowerCase())) ?? null;
}

/**
 * The standing change requests of one head, split into those left unanswered past the deadline and the live ones
 * (issue 731). A request is ignored only when the reviewer was contacted over the mesh about this head, that contact
 * was **confirmed delivered** at a known time, the deadline since that delivery has passed, and the reviewer posted
 * nothing newer on the head: a review submitted at or after the contact decides by its own state. A reviewer with no
 * confirmed contact keeps its request live — a queued job, an attempted send or a dedupe reservation is not a notice.
 *
 * The clock starts at the delivery of the direct contact, not at the earlier "please review this head again" job:
 * a change request written in answer to that job is newer than it, and would otherwise stay live forever.
 */
export function staleChangeRequests(input: {
  standingChanges: ReviewInfo[];
  /** Lower-cased reviewer login → the time a contact about this head was confirmed delivered (ms). */
  contactedAt: ReadonlyMap<string, number>;
  now: number;
  deadlineMs: number;
}): { ignored: ReviewInfo[]; live: ReviewInfo[] } {
  const ignored: ReviewInfo[] = [];
  const live: ReviewInfo[] = [];
  for (const review of input.standingChanges) {
    const at = input.contactedAt.get(review.authorLogin.toLowerCase());
    const submitted = Date.parse(review.submittedAt);
    // An unparsable timestamp is not evidence that the reviewer looked again: the request keeps blocking.
    const renewed = Number.isNaN(submitted) || (at !== undefined && submitted >= at);
    const unanswered = at !== undefined && input.now >= at + input.deadlineMs && !renewed;
    (unanswered ? ignored : live).push(review);
  }
  return { ignored, live };
}

export type Acceptance =
  | { kind: "open" }
  | { kind: "accepted"; approvals: ReviewInfo[] }
  | { kind: "blocked"; reason: string };

/**
 * Acceptance needs a merged pull request and, for the merged head, at least one approval by an independent
 * reviewer and no independent changes-requested review standing. A merge without that is flagged for
 * reconciliation, never accepted; a pull request closed without a merge blocks the work.
 */
export function decideAcceptance(pr: PullRequestInfo, reviews: ReviewInfo[], ctx: ReviewContext): Acceptance {
  if (pr.merged) {
    const reading = readReviews(reviews, ctx);
    if (reading.approvals.length >= 1 && reading.standingChanges.length === 0) return { kind: "accepted", approvals: reading.approvals };
    const why = reading.standingChanges.length > 0
      ? "merged while an independent review still asked for changes"
      : "merged without an independent approval of the merged head";
    return { kind: "blocked", reason: `${why}: needs reconciliation` };
  }
  if (pr.state === "closed") return { kind: "blocked", reason: `pull request #${pr.number} closed without merge` };
  return { kind: "open" };
}
