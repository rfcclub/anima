/**
 * Re-review notices (rfcclub/anima#730): when the head of an open pull request moves, the reviewers who hold a
 * standing review on an earlier head are told once that the new head needs a review. A notice never invents,
 * edits or dismisses a review, and it carries no secret: the pull request, the new head and what that reviewer
 * last said.
 *
 * The same module decides when a lane review job that nobody claimed is offered to one other reviewer and when
 * the owner is told, once, that it is still unclaimed.
 */

import type { ReviewInfo, WorkGitHub } from "./evidence";
import type { WorkStore } from "./store";

/** How long a lane review job may sit unclaimed before one other reviewer is offered it (15 minutes). */
export const DEFAULT_REREVIEW_FIRST_DEADLINE_MS = 15 * 60_000;
/** How long the offer may sit unclaimed before the owner is told once and the escalation stops (45 minutes). */
export const DEFAULT_REREVIEW_SECOND_DEADLINE_MS = 45 * 60_000;

/**
 * How one notice leaves the host: the reviewer's mesh ID is the target and the text is the whole message. The
 * reconciler is handed this port, so nothing in `src/work` reaches the mesh itself.
 */
export type RereviewNotify = (input: { target: string; text: string; messageId?: string }) => Promise<void>;

export interface RereviewReviewer {
  agent: string;
  meshId: string;
  login: string;
}

export interface EarlierStandingReview {
  login: string;
  /** What the reviewer last said on an earlier head. */
  state: "APPROVED" | "CHANGES_REQUESTED";
  /** The head that review was written on. */
  commitId: string;
  reviewId: number;
}

/**
 * The Mesh message ID of one notice, derived from its durable key: a retry after a send the mesh may or may not have
 * taken reuses the same ID, so an ambiguous answer cannot deliver the same notice twice.
 */
export function rereviewMessageId(key: string): string {
  return `rereview:${key}`;
}

/** The durable key of one notice: a repository, pull request, head, kind and the login (or owner) it went to. */
export function rereviewNoticeKey(input: {
  repo: string;
  number: number;
  head: string;
  kind: "review" | "offer" | "owner";
  login: string;
}): string {
  return `${input.repo.toLowerCase()}#${input.number}@${input.head.toLowerCase()}:${input.kind}:${input.login.toLowerCase()}`;
}

/**
 * The latest review per configured reviewer, kept only when it stands on a head other than `head`. Reviewers
 * outside `reviewerLogins` (an outside account) and the author's own reviews are never part of it.
 */
export function standingOnEarlierHeads(
  reviews: ReviewInfo[], ctx: { head: string; authorActor: string; reviewerLogins: string[] },
): EarlierStandingReview[] {
  const allowed = new Set(ctx.reviewerLogins.map((login) => login.toLowerCase()));
  const author = ctx.authorActor.toLowerCase();
  const latest = new Map<string, ReviewInfo>();
  for (const review of [...reviews].sort((a, b) => a.id - b.id)) {
    const login = review.authorLogin.toLowerCase();
    if (login === author || !allowed.has(login)) continue;
    if (review.state === "COMMENTED" || review.state === "PENDING" || review.state === "DISMISSED") continue;
    latest.set(login, review);
  }
  return [...latest.values()]
    .filter((review) => review.commitId.toLowerCase() !== ctx.head.toLowerCase())
    .map((review) => ({
      login: review.authorLogin,
      state: review.state as "APPROVED" | "CHANGES_REQUESTED",
      commitId: review.commitId,
      reviewId: review.id,
    }));
}

/**
 * The one text a reviewer gets. It names the pull request, the new head and what that reviewer last said; it
 * asks for a review and carries nothing else. Not shaped like a job notice, so the job consumer never takes it.
 */
export function buildRereviewNotice(input: {
  repo: string;
  number: number;
  url: string;
  head: string;
  standing: EarlierStandingReview;
}): string {
  const said = input.standing.state === "APPROVED" ? "you approved" : "you asked for changes";
  return [
    `Re-review needed: ${input.repo}#${input.number} has a new head ${input.head}.`,
    `On an earlier head (${input.standing.commitId}) ${said}; that review does not cover the new head.`,
    `Pull request: ${input.url}`,
    "Please review the new head when you can.",
  ].join("\n");
}

/** The one text a second reviewer gets when nobody claimed the review job for a new head. */
export function buildOfferNotice(input: { repo: string; number: number; url: string; head: string }): string {
  return [
    `Review job unclaimed: ${input.repo}#${input.number} at head ${input.head} was handed to the reviewers and nobody took it.`,
    `Pull request: ${input.url}`,
    "Please take the review of the new head when you can.",
  ].join("\n");
}

/** The one owner notice, sent once when a review job stayed unclaimed past both deadlines. */
export function buildExhaustedNotice(input: { repo: string; number: number; head: string; asked: string[] }): string {
  const asked = input.asked.length > 0 ? input.asked.join(", ") : "nobody";
  return `Review job unclaimed: ${input.repo}#${input.number} at head ${input.head} was offered to ${asked} and nobody claimed it.`;
}

/**
 * One reviewer to offer an unclaimed review job to, or null when every configured reviewer was already asked or
 * is an author of the work. The first configured reviewer not asked yet wins, so the choice never depends on order.
 */
export function pickResendReviewer<T extends RereviewReviewer>(
  reviewers: T[],
  ctx: { asked: string[]; authorMeshIds: string[]; authorActor?: string | null },
): T | null {
  const asked = new Set(ctx.asked.map((id) => id.toLowerCase()));
  const authors = new Set(ctx.authorMeshIds.map((id) => id.toLowerCase()));
  const author = ctx.authorActor?.toLowerCase();
  return reviewers.find((reviewer) =>
    !asked.has(reviewer.login.toLowerCase()) &&
    !authors.has(reviewer.meshId.toLowerCase()) &&
    (!author || reviewer.login.toLowerCase() !== author),
  ) ?? null;
}

/**
 * True only for a pull request that can still take a review: open, not merged and not a draft (rfcclub/anima#730).
 * A missing `state` counts as open, because the outside-lane poll only lists open pull requests; an explicit
 * `state`, `merged` or `draft` that says otherwise always refuses. Every notice path asks this one question, so no
 * caller can tell a reviewer about a pull request that closed, merged or became a draft.
 */
export function isNotifiablePullRequest(pr: { state?: string; merged?: boolean; draft?: boolean }): boolean {
  if (pr.state !== undefined && pr.state !== "open") return false;
  return pr.merged !== true && pr.draft !== true;
}

/**
 * Tell exactly the reviewers whose standing review is on another head. One notice per reviewer per head, recorded
 * before it is sent and marked delivered only after the mesh took it, so a restart never notifies twice and a send
 * that failed is retried; `reviewers` is the configured pool, so an outside account is never notified.
 */
export async function notifyStandingReviewers(deps: {
  store: Pick<WorkStore, "rereviewNoticeSent" | "recordRereviewNotice" | "rereviewNoticePending" | "markRereviewNoticeSent">;
  github: Pick<WorkGitHub, "reviews">;
  reviewers: RereviewReviewer[];
  notify?: RereviewNotify;
  log?: (level: "info" | "error", message: string, fields?: Record<string, unknown>) => void;
  pr: { repo: string; number: number; url: string; head: string; authorActor: string; state?: string; merged?: boolean; draft?: boolean };
  /**
   * Re-reads the pull request just before anyone is told, for a caller whose `pr.state`/`pr.draft` come from an
   * earlier list: a pull request can close, merge or become a draft between that read and this notice, and no
   * notice may ever name one of those (rfcclub/anima#730). Absent means the caller's state is current.
   */
  refresh?: () => Promise<{ state?: string; merged?: boolean; draft?: boolean; head?: string }>;
  /**
   * The review list the caller already reads on the same observation, shared so a caller that watches a head does not
   * read the reviews twice per tick (rfcclub/anima#730). It is only called when this path would read them anyway;
   * absent means the reviews are read here.
   */
  loadReviews?: () => Promise<ReviewInfo[]>;
  /**
   * Set when the caller's pull requests get a review job for every standing change request (rfcclub/anima#953): a
   * notice beside that job would ask the same reviewer for a second review of the same head.
   */
  changeRequestsHaveJobs?: boolean;
}): Promise<string[]> {
  const { store, github, reviewers, notify, log, pr, refresh, loadReviews, changeRequestsHaveJobs } = deps;
  if (!notify || reviewers.length === 0) return [];
  // A draft, closed or merged pull request needs no review, so nobody is told about it here (rfcclub/anima#730).
  // The caller's state is checked first so a stale list never even costs a fetch.
  if (!isNotifiablePullRequest(pr)) return [];
  const reviews = await (loadReviews ? loadReviews() : github.reviews(pr.repo, pr.number));
  // Everything below is computed from one head: a notice names it and its key carries it, so the head a notice is
  // built for is never mixed with the head the pull request had a moment ago.
  const notifiableFor = (head: string) => standingOnEarlierHeads(reviews, {
    head, authorActor: pr.authorActor, reviewerLogins: reviewers.map((reviewer) => reviewer.login),
  }).flatMap((review) => {
    if (changeRequestsHaveJobs && review.state === "CHANGES_REQUESTED") return [];
    const reviewer = reviewers.find((entry) => entry.login.toLowerCase() === review.login.toLowerCase());
    if (!reviewer) return [];
    const notice = { repo: pr.repo, number: pr.number, head, kind: "review" as const, login: reviewer.login };
    // A notice the mesh already took is never sent again, whatever a later tick observes: the sent flag is the
    // authority, so a previously accepted send cannot be delivered twice (rfcclub/anima#730).
    if (store.rereviewNoticeSent(notice)) return [];
    return [{ review, reviewer, notice }];
  });
  let head = pr.head;
  let notifiable = notifiableFor(head);
  // Only the reviewers who would actually be told are considered, so the fresh read below costs nothing on the
  // routine observation of a head where every notice already went out.
  if (notifiable.length === 0) return [];
  // A list read a moment ago can already be stale: the pull request may have closed, merged or become a draft
  // since. Nobody is told about one of those, so the caller hands over a fresh read and it decides
  // (rfcclub/anima#730); a caller with no `refresh` states that its own state is current.
  const fresh = refresh ? await refresh() : undefined;
  if (fresh && !isNotifiablePullRequest({ state: "open", merged: false, ...fresh })) {
    log?.("info", "re-review notice skipped: pull request is no longer reviewable", {
      repo: pr.repo, number: pr.number, head: pr.head,
    });
    return [];
  }
  // A push can land between the list and the fresh read. The notice must name the head that is current then, and so
  // must the standing reviews and the notice key: a reviewer told about a head that is already gone is asked for
  // nothing, and a stale head would make the once-per-head dedupe key wrong (rfcclub/anima#730).
  if (fresh?.head && fresh.head.toLowerCase() !== head.toLowerCase()) {
    head = fresh.head;
    notifiable = notifiableFor(head);
    if (notifiable.length === 0) return [];
  }
  const told: string[] = [];
  for (const { review, reviewer, notice } of notifiable) {
    // Recorded before it is sent and marked delivered only once the mesh took it: a send that failed is retried on
    // the next tick with the same message ID instead of being lost (rfcclub/anima#730).
    if (!store.rereviewNoticePending(notice) && !store.recordRereviewNotice(notice)) continue;
    try {
      await notify({
        target: reviewer.meshId,
        text: buildRereviewNotice({ ...pr, head, standing: review }),
        messageId: rereviewMessageId(rereviewNoticeKey(notice)),
      });
      store.markRereviewNoticeSent(notice);
      told.push(reviewer.login);
    } catch (error) {
      log?.("error", "re-review notice could not be sent", {
        repo: pr.repo, number: pr.number, head, reviewer: reviewer.agent, error: errorText(error),
      });
    }
  }
  if (told.length > 0) log?.("info", "re-review notices sent", { repo: pr.repo, number: pr.number, head, reviewers: told });
  return told;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
