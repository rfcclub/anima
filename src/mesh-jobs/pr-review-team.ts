/**
 * Who reviews a pull request outside the work loop. Reviewers stand in one queue: a pull request takes from the front
 * and they go to the back. A reviewer holds at most four pull requests, counting standing change requests and reviews
 * in progress, so an approval frees the place. A pull request keeps at most two pool reviewers. A new head goes back
 * to whoever requested changes, even past the quota. A picked reviewer who is free and does not take the job in time
 * is replaced by the next in the queue.
 */
import type { MeshJobsWorkConfig } from "./config";
import type { ReviewInfo } from "../work/evidence";
import { DEFAULT_REREVIEW_SECOND_DEADLINE_MS } from "../work/rereview";
import type { PrReviewerRecord } from "../work/store";

export const PR_REVIEW_TEAM_SIZE = 2;
export const PR_REVIEW_QUOTA = 4;
export const PR_REVIEW_HANDOVER_MS = 10 * 60_000;
export const PR_REVIEW_LABEL_PREFIX = "animareview-";
// The queue's numbers are fixed here on purpose: the older reviewer caps and re-review deadlines in the config mean
// something else and must not change them.
/** Stand-ins one head may get, so a silent pool is not asked one by one until everyone holds the job. */
const MAX_STAND_INS_PER_HEAD = 2;

/** What the queue keeps between ticks; the work store implements it. */
export interface PrReviewMemory {
  prReviewers(repo: string, number: number): PrReviewerRecord[];
  addPrReviewer(repo: string, number: number, meshId: string, offeredHead?: string | null): void;
  coverPrReviewer(repo: string, number: number, meshId: string, head: string, replaced: boolean): void;
  markPrReviewer(repo: string, number: number, meshId: string, mark: { heldCr?: boolean; askedHead?: string; waitingSince?: number }): void;
  /** Place of each reviewer in the queue; the lowest is served first, and one never picked is in front. */
  reviewQueue(): Record<string, number>;
  moveReviewerToBack(meshId: string): void;
  prHeadFirstAsked(repo: string, number: number, head: string): number;
}

export interface PrReviewTeamInput {
  work: MeshJobsWorkConfig;
  memory: PrReviewMemory;
  repo: string;
  number: number;
  head: string;
  authorLogin: string;
  /** Every review on the pull request, as GitHub lists them. */
  reviews: ReviewInfo[];
  /** Mesh IDs never to ask: the work author and the pull request's author. */
  excluded: string[];
  labels: string[];
  busy: string[];
  now: number;
  /** Pull requests each Mesh ID holds across this poll; shared by every pull request and updated as they are asked. */
  load: Record<string, number>;
}

/** Labels a pull request with the pool reviewer whose review landed; an outside reviewer leaves no label. */
export function reviewerMarker(
  reviewers: MeshJobsWorkConfig["reviewers"], gh: (args: string[]) => Promise<string>,
): (input: { repo: string; pr: number; agent: string }) => Promise<void> {
  return async ({ repo, pr, agent }) => {
    if (!reviewers.some((reviewer) => reviewer.agent === agent && reviewer.pool !== false)) return;
    const label = `${PR_REVIEW_LABEL_PREFIX}${agent}`;
    // Fails when the label is already there, which is the usual case; adding it is what has to succeed.
    await gh(["label", "create", label, "--repo", repo]).catch(() => {});
    await gh(["api", "-X", "POST", `repos/${repo}/issues/${pr}/labels`, "-f", `labels[]=${label}`]);
  };
}

/** Memory that lasts one dispatch, for a caller whose store keeps none. */
export function transientPrReviewMemory(): PrReviewMemory {
  const rows = new Map<string, PrReviewerRecord[]>();
  const queue: Record<string, number> = {};
  let last = 0;
  const of = (repo: string, number: number): PrReviewerRecord[] => {
    const key = `${repo.toLowerCase()}#${number}`;
    const list = rows.get(key) ?? [];
    rows.set(key, list);
    return list;
  };
  const change = (repo: string, number: number, meshId: string, patch: Partial<PrReviewerRecord>): void => {
    const row = of(repo, number).find((entry) => entry.meshId === meshId);
    if (row) Object.assign(row, patch);
  };
  return {
    prReviewers: (repo, number) => of(repo, number).map((row) => ({ ...row })),
    addPrReviewer: (repo, number, meshId, offeredHead = null) => {
      if (of(repo, number).some((row) => row.meshId === meshId)) return;
      of(repo, number).push({ meshId, replaced: false, coveredHead: null, offeredHead, heldCr: false, askedHead: null, waitingSince: null });
    },
    coverPrReviewer: (repo, number, meshId, head, replaced) => change(repo, number, meshId, { coveredHead: head, replaced }),
    markPrReviewer: change,
    reviewQueue: () => ({ ...queue }),
    moveReviewerToBack: (meshId) => { queue[meshId] = ++last; },
    prHeadFirstAsked: () => Number.POSITIVE_INFINITY,
  };
}

/** The latest review per reviewer that decides something; a plain comment leaves the earlier decision standing. */
function opinions(reviews: ReviewInfo[]): Map<string, ReviewInfo> {
  const last = new Map<string, ReviewInfo>();
  for (const review of [...reviews].sort((a, b) => a.id - b.id)) {
    if (review.state !== "COMMENTED" && review.state !== "PENDING") last.set(review.authorLogin.toLowerCase(), review);
  }
  return last;
}

const reviewerOf = (work: MeshJobsWorkConfig, meshId: string) => work.reviewers.find((reviewer) => reviewer.meshId === meshId);

/** Logins that already approved or requested changes on this head. */
function decided(input: PrReviewTeamInput): Set<string> {
  return new Set(input.reviews
    .filter((review) => review.commitId.toLowerCase() === input.head.toLowerCase()
      && (review.state === "APPROVED" || review.state === "CHANGES_REQUESTED"))
    .map((review) => review.authorLogin.toLowerCase()));
}

function pending(input: PrReviewTeamInput, meshIds: string[]): string[] {
  const done = decided(input);
  return meshIds.filter((meshId) => {
    const reviewer = reviewerOf(input.work, meshId);
    return reviewer !== undefined && !input.excluded.includes(meshId) && !done.has(reviewer.login.toLowerCase());
  });
}

/**
 * Brings the record of one pull request up to date (earlier reviewers, labels, standing change requests) and returns
 * the reviewers it counts against: those with a standing change request and those still reviewing this head.
 */
export function notePrReview(input: PrReviewTeamInput): string[] {
  const { memory, repo, number, work } = input;
  const last = opinions(input.reviews);
  if (memory.prReviewers(repo, number).length === 0) {
    const soFar = [...last.values()].sort((a, b) => b.id - a.id)
      .flatMap((review) => work.reviewers.filter((reviewer) => reviewer.login.toLowerCase() === review.authorLogin.toLowerCase()))
      .filter((reviewer) => !input.excluded.includes(reviewer.meshId));
    for (const reviewer of soFar.slice(0, PR_REVIEW_TEAM_SIZE)) {
      memory.addPrReviewer(repo, number, reviewer.meshId);
    }
  }
  const standing: string[] = [];
  for (const reviewer of work.reviewers) {
    if (input.excluded.includes(reviewer.meshId)) continue;
    if (input.labels.includes(`${PR_REVIEW_LABEL_PREFIX}${reviewer.agent}`)) memory.addPrReviewer(repo, number, reviewer.meshId);
    const state = last.get(reviewer.login.toLowerCase())?.state;
    if (state === "CHANGES_REQUESTED") {
      standing.push(reviewer.meshId);
      memory.addPrReviewer(repo, number, reviewer.meshId);
      memory.markPrReviewer(repo, number, reviewer.meshId, { heldCr: true });
    } else if (state === "APPROVED") {
      memory.markPrReviewer(repo, number, reviewer.meshId, { heldCr: false });
    }
  }
  const reviewing = memory.prReviewers(repo, number)
    .filter((row) => !row.replaced && row.askedHead === input.head)
    .map((row) => row.meshId);
  return [...new Set([...standing, ...pending(input, reviewing)])];
}

/** Takes the next free pool reviewers from the front of the queue and sends them to the back. */
function pickNext(input: PrReviewTeamInput, slots: number, leftOut: string[]): string[] {
  const { work, memory } = input;
  const place = memory.reviewQueue();
  const picked = work.reviewers
    .filter((reviewer) => reviewer.pool !== false
      && reviewer.login.toLowerCase() !== input.authorLogin
      && !input.excluded.includes(reviewer.meshId)
      && !leftOut.includes(reviewer.meshId)
      && (input.load[reviewer.meshId] ?? 0) < PR_REVIEW_QUOTA)
    // The sort is stable, so reviewers never picked keep the configured order.
    .sort((a, b) => (place[a.meshId] ?? 0) - (place[b.meshId] ?? 0))
    .slice(0, slots)
    .map((reviewer) => reviewer.meshId);
  for (const meshId of picked) memory.moveReviewerToBack(meshId);
  return picked;
}

/** The Mesh IDs to ask about this head; a reviewer who already decided on it is left alone. */
export function prReviewTeam(input: PrReviewTeamInput): string[] {
  const { memory, repo, number, work } = input;
  const rows = memory.prReviewers(repo, number);
  const active = rows.filter((row) => !row.replaced);
  // Holders still to look at this head go first and alone; once they have decided, the usual two apply.
  const holders = pending(input, active.filter((row) => row.heldCr).map((row) => row.meshId));
  if (holders.length > 0) return holders;
  // Anyone else already on this pull request waits while they are full; their place is not given to a third.
  const full = new Set(active
    .filter((row) => row.askedHead !== input.head && (input.load[row.meshId] ?? 0) >= PR_REVIEW_QUOTA
      && reviewerOf(work, row.meshId)?.pool !== false)
    .map((row) => row.meshId));
  const pool = active.filter((row) => reviewerOf(work, row.meshId)?.pool !== false).map((row) => row.meshId);
  const outside = active.filter((row) => reviewerOf(work, row.meshId)?.pool === false).map((row) => row.meshId);
  const team = pool.slice(0, PR_REVIEW_TEAM_SIZE);
  if (team.length < PR_REVIEW_TEAM_SIZE) {
    for (const meshId of pickNext(input, PR_REVIEW_TEAM_SIZE - team.length, rows.map((row) => row.meshId))) {
      memory.addPrReviewer(repo, number, meshId);
      team.push(meshId);
    }
  }
  return pending(input, [...team, ...outside]).filter((meshId) => !full.has(meshId));
}

/** Records that this reviewer now has this head in hand, which counts toward their quota. */
export function noteAsked(input: PrReviewTeamInput, meshId: string): void {
  const row = input.memory.prReviewers(input.repo, input.number).find((entry) => entry.meshId === meshId);
  if (!row || row.askedHead === input.head) return;
  input.memory.markPrReviewer(input.repo, input.number, meshId, { askedHead: input.head });
  // A change request still standing on this pull request was already counted; one GitHub dismissed was not.
  const login = reviewerOf(input.work, meshId)?.login.toLowerCase() ?? "";
  if (opinions(input.reviews).get(login)?.state !== "CHANGES_REQUESTED") input.load[meshId] = (input.load[meshId] ?? 0) + 1;
}

/** The next reviewer in the queue for one who has been free and silent past the deadline, or null. */
export function prReviewHandover(input: PrReviewTeamInput, silent: string, askedAt: number): string | null {
  const { memory, repo, number, head } = input;
  // Reviews run one at a time, so waiting behind another one is not silence: the clock starts when they are free.
  if (input.busy.includes(silent)) {
    memory.markPrReviewer(repo, number, silent, { waitingSince: input.now });
    return null;
  }
  const rows = memory.prReviewers(repo, number);
  const since = Math.max(askedAt, rows.find((row) => row.meshId === silent)?.waitingSince ?? 0);
  if (input.now - since < PR_REVIEW_HANDOVER_MS) return null;
  // One approval merges, so a head that has one needs nobody else.
  // An approval from an excluded (not independent) reviewer does not count.
  const notIndependent = new Set(input.excluded.map((id) => reviewerOf(input.work, id)?.login.toLowerCase()));
  if (input.reviews.some((review) => review.state === "APPROVED" && review.commitId.toLowerCase() === head.toLowerCase()
    && !notIndependent.has(review.authorLogin.toLowerCase()))) return null;
  if (rows.filter((row) => row.offeredHead === head).length >= MAX_STAND_INS_PER_HEAD) return null;
  // Someone reviewing something else would only sit on it, so they are passed over while anyone else is there.
  const taken = rows.map((row) => row.meshId);
  const [next = pickNext(input, 1, taken)[0]] = pickNext(input, 1, [...taken, ...input.busy]);
  if (!next) return null;
  memory.coverPrReviewer(repo, number, silent, head, true);
  memory.markPrReviewer(repo, number, silent, { heldCr: false });
  memory.addPrReviewer(repo, number, next, head);
  return next;
}

/** True once a head has waited for the second deadline. */
export function prReviewOverdue(input: PrReviewTeamInput): boolean {
  const first = input.memory.prHeadFirstAsked(input.repo, input.number, input.head);
  return input.now - first >= (input.work.rereviewSecondDeadlineMs ?? DEFAULT_REREVIEW_SECOND_DEADLINE_MS);
}
