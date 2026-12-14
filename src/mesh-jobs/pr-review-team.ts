/**
 * Who is asked to review a pull request outside the work loop. Two people stay with it: a new head asks whoever
 * requested changes, or else the same two, never somebody extra. A reviewer who does not take the job in time gets
 * one stand-in, and a head nobody takes is reported to the owner once.
 */
import type { MeshJobsWorkConfig } from "./config";
import type { ReviewInfo } from "../work/evidence";
import { DEFAULT_REREVIEW_FIRST_DEADLINE_MS, DEFAULT_REREVIEW_SECOND_DEADLINE_MS } from "../work/rereview";
import { chooseReviewers } from "../work/review-assignees";
import type { PrReviewerRecord } from "../work/store";

export const PR_REVIEW_TEAM_SIZE = 2;
/** Stand-ins one head may get, so a silent pool is not asked one by one until everyone holds the job. */
const MAX_STAND_INS_PER_HEAD = 2;
const LOAD_WINDOW_MS = 24 * 60 * 60_000;

/** What the team keeps between ticks; the work store implements it. */
export interface PrReviewMemory {
  prReviewers(repo: string, number: number): PrReviewerRecord[];
  addPrReviewer(repo: string, number: number, meshId: string, offeredHead?: string | null): void;
  coverPrReviewer(repo: string, number: number, meshId: string, head: string, replaced: boolean): void;
  prReviewerLoad(since: number): Record<string, number>;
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
  /** Reviewers whose change request stands on an earlier head. */
  standing: string[];
  /** Mesh IDs never to ask: the work author and the pull request's author. */
  excluded: string[];
  busy: string[];
  now: number;
  random?: () => number;
}

/** Memory that lasts one dispatch, for a caller whose store keeps none. */
export function transientPrReviewMemory(): PrReviewMemory {
  const rows = new Map<string, PrReviewerRecord[]>();
  const of = (repo: string, number: number): PrReviewerRecord[] => {
    const key = `${repo.toLowerCase()}#${number}`;
    const list = rows.get(key) ?? [];
    rows.set(key, list);
    return list;
  };
  return {
    prReviewers: (repo, number) => [...of(repo, number)],
    addPrReviewer: (repo, number, meshId, offeredHead = null) => {
      if (!of(repo, number).some((row) => row.meshId === meshId)) of(repo, number).push({ meshId, replaced: false, coveredHead: null, offeredHead });
    },
    coverPrReviewer: () => {},
    prReviewerLoad: () => ({}),
    prHeadFirstAsked: () => Number.POSITIVE_INFINITY,
  };
}

/** Free reviewers first; busy ones fill what is left, since a job can wait in their queue. */
function pick(input: PrReviewTeamInput, slots: number, leftOut: string[]): string[] {
  const free = pickFrom(input, slots, leftOut, input.busy);
  if (free.length >= slots) return free;
  return [...free, ...pickFrom(input, slots - free.length, [...leftOut, ...free], [])];
}

function pickFrom(input: PrReviewTeamInput, slots: number, leftOut: string[], busy: string[]): string[] {
  return chooseReviewers({
    reviewers: input.work.reviewers, slots, authorMeshIds: input.excluded, authorActor: input.authorLogin,
    standingChangeLogins: [], busy, exclude: leftOut,
    reviewerLoad: input.memory.prReviewerLoad(input.now - LOAD_WINDOW_MS),
    leastLoadedFirst: true,
    ...(input.random ? { random: input.random } : {}),
  }).chosen.map((assignment) => assignment.meshId);
}

/** The last reviewers of a pull request that was already under review before it had a recorded team. */
function reviewersSoFar(input: PrReviewTeamInput): string[] {
  const found: string[] = [];
  for (const review of [...input.reviews].sort((a, b) => b.id - a.id)) {
    if (review.state === "COMMENTED" || review.state === "PENDING") continue;
    const login = review.authorLogin.toLowerCase();
    const reviewer = input.work.reviewers.find((entry) => entry.login.toLowerCase() === login);
    if (!reviewer || input.excluded.includes(reviewer.meshId) || found.includes(reviewer.meshId)) continue;
    found.push(reviewer.meshId);
  }
  return found.slice(0, PR_REVIEW_TEAM_SIZE);
}

/** The Mesh IDs to ask about this head; a reviewer who already decided on it is left alone. */
export function prReviewTeam(input: PrReviewTeamInput): string[] {
  const { memory, repo, number, head } = input;
  let rows = memory.prReviewers(repo, number);
  if (rows.length === 0) {
    const soFar = reviewersSoFar(input);
    const more = soFar.length < PR_REVIEW_TEAM_SIZE ? pick(input, PR_REVIEW_TEAM_SIZE - soFar.length, soFar) : [];
    for (const meshId of [...soFar, ...more]) memory.addPrReviewer(repo, number, meshId);
    rows = memory.prReviewers(repo, number);
  }
  const standing = input.standing.filter((meshId) => !input.excluded.includes(meshId));
  for (const meshId of standing) memory.addPrReviewer(repo, number, meshId);
  // In the order they joined, so a stand-in only moves up into the place of a reviewer who was dropped.
  const team = standing.length > 0
    ? standing
    : rows.filter((row) => !row.replaced).map((row) => row.meshId).slice(0, PR_REVIEW_TEAM_SIZE);
  const standIns = rows.filter((row) => !row.replaced && row.offeredHead === head).map((row) => row.meshId);
  const decided = new Set(input.reviews
    .filter((review) => review.commitId.toLowerCase() === head.toLowerCase()
      && (review.state === "APPROVED" || review.state === "CHANGES_REQUESTED"))
    .map((review) => review.authorLogin.toLowerCase()));
  const known = new Set(input.work.reviewers.map((reviewer) => reviewer.meshId));
  return [...new Set([...team, ...standIns])].filter((meshId) => known.has(meshId) && !input.excluded.includes(meshId)
    && !decided.has(input.work.reviewers.find((reviewer) => reviewer.meshId === meshId)!.login.toLowerCase()));
}

/** A stand-in for a reviewer who let the first deadline pass, or null when none is due. */
export function prReviewStandIn(input: PrReviewTeamInput, silent: string, askedAt: number): string | null {
  const { memory, repo, number, head } = input;
  if (input.now - askedAt < (input.work.rereviewFirstDeadlineMs ?? DEFAULT_REREVIEW_FIRST_DEADLINE_MS)) return null;
  // One approval merges, so a head that has one needs nobody else.
  if (input.reviews.some((review) => review.state === "APPROVED" && review.commitId.toLowerCase() === head.toLowerCase())) return null;
  const rows = memory.prReviewers(repo, number);
  if (rows.find((row) => row.meshId === silent)?.coveredHead === head) return null;
  if (rows.filter((row) => row.offeredHead === head).length >= MAX_STAND_INS_PER_HEAD) return null;
  const [other] = pick(input, 1, [...rows.map((row) => row.meshId), ...input.standing]);
  if (!other) return null;
  // A holder of a change request stays asked, since only their review lifts it.
  memory.coverPrReviewer(repo, number, silent, head, !input.standing.includes(silent));
  memory.addPrReviewer(repo, number, other, head);
  return other;
}

/** True once a head has waited for the second deadline. */
export function prReviewOverdue(input: PrReviewTeamInput): boolean {
  const first = input.memory.prHeadFirstAsked(input.repo, input.number, input.head);
  return input.now - first >= (input.work.rereviewSecondDeadlineMs ?? DEFAULT_REREVIEW_SECOND_DEADLINE_MS);
}
