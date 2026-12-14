/**
 * Who a review job is offered to (rfcclub/anima#736). The eligible list used to be every configured reviewer,
 * and the reviewers polled and claimed in their own order, so the first few always won. Instead, when the job is
 * created for a head, a level is computed for every configured reviewer and only the chosen ones are eligible:
 *
 * - level 1: the reviewer holds a standing change request on this pull request (from GitHub's review state) —
 *   asked first, and their slot stays reserved while they are only temporarily busy;
 * - level 2: any other reviewer that is not busy (one who approved this head or never reviewed it alike);
 * - level 3: the reviewer is busy, per the system's own record of active claims and sessions.
 *
 * Level 1 is chosen before level 2, level 2 is picked at random, level 3 is not chosen now, and the pull
 * request's author is never eligible. The result records a level and a reason for everyone, so a job can be
 * explained after the fact.
 */

export interface ConfiguredReviewer {
  agent: string;
  meshId: string;
  login: string;
  /**
   * Whether the reviewer belongs to the main reviewer pool (default true). A reviewer outside it (an external
   * reviewer, or one run on another host) is neither counted against the review load caps nor refused by them
   * (rfcclub/anima#823).
   */
  pool?: boolean;
}

export interface ReviewerAssignment {
  meshId: string;
  /** 0 means never eligible (the author); 1, 2 and 3 are the readiness levels of the intent. */
  level: 0 | 1 | 2 | 3;
  reason: string;
  /** A holder of a standing change request that is busy: the slot waits for them. */
  reserved?: true;
}

export interface ReviewerChoice {
  chosen: ReviewerAssignment[];
  skipped: ReviewerAssignment[];
}

export interface ChooseReviewersInput {
  reviewers: ConfiguredReviewer[];
  /** How many reviewers this job needs; never more than the configured set. */
  slots: number;
  /** Mesh IDs of the authors of the work; never eligible. */
  authorMeshIds: string[];
  /** The GitHub actor of the work's pinned author; a reviewer that posts as it is the author, never eligible. */
  authorActor: string | null;
  /** GitHub logins whose latest review of this head is still a change request. */
  standingChangeLogins: string[];
  /** Mesh IDs the system records as working right now (active claims, open sessions), never self-reported. */
  busy: Iterable<string>;
  /**
   * Mesh IDs that must not be chosen this time even though they are free: a reviewer whose claim on an earlier job
   * for this head failed or was lost, or a holder whose reserved slot is already waiting on the live job.
   */
  exclude?: Iterable<string>;
  /** Why each excluded Mesh ID is left out, keyed by lower-cased Mesh ID. */
  excludeReasons?: Record<string, string>;
  /**
   * How many open pull requests one pool reviewer may hold at a time (rfcclub/anima#823); absent means no cap.
   * `reviewerLoad` is that count per reviewer, read from the service's own records and never from GitHub.
   */
  loadCap?: number;
  reviewerLoad?: Record<string, number> | Map<string, number>;
  /** How many pool reviewers may work one pull request head (rfcclub/anima#823); absent means no cap. */
  perPullRequestCap?: number;
  /** Pool reviewers already on this head: a review on it, or a live claim. */
  poolReviewersOnHead?: number;
  /** Among free reviewers, pick those with the lowest `reviewerLoad` first. */
  leastLoadedFirst?: boolean;
  /** Source of the random pick; a fixed one makes the selection reproducible. */
  random?: () => number;
}

/**
 * The eligible reviewers for one review job, and why everyone else was left out. An empty `chosen` means no
 * reviewer qualifies at all: the caller keeps the job pending and tries again on the next slide.
 */
export function chooseReviewers(input: ChooseReviewersInput): ReviewerChoice {
  const authors = new Set(input.authorMeshIds.map((id) => id.toLowerCase()));
  const authorActor = input.authorActor?.toLowerCase() ?? null;
  const busy = new Set([...input.busy].map((id) => id.toLowerCase()));
  const excluded = new Set([...input.exclude ?? []].map((id) => id.toLowerCase()));
  const standing = new Set(input.standingChangeLogins.map((login) => login.toLowerCase()));
  const load = input.reviewerLoad instanceof Map
    ? new Map([...input.reviewerLoad].map(([id, count]) => [id.toLowerCase(), count]))
    : new Map(Object.entries(input.reviewerLoad ?? {}).map(([id, count]) => [id.toLowerCase(), count]));

  const first: ReviewerAssignment[] = [];
  const second: ReviewerAssignment[] = [];
  const skipped: ReviewerAssignment[] = [];

  for (const reviewer of input.reviewers) {
    const meshId = reviewer.meshId;
    if (authors.has(meshId.toLowerCase()) || (authorActor !== null && reviewer.login.toLowerCase() === authorActor)) {
      skipped.push({ meshId, level: 0, reason: "the work's author is never a reviewer of its pull request" });
      continue;
    }
    // The load caps apply to the main pool only: an outside reviewer keeps its current behavior (rfcclub/anima#823).
    if (reviewer.pool !== false) {
      const held = load.get(meshId.toLowerCase()) ?? 0;
      if (input.loadCap !== undefined && held >= input.loadCap) {
        skipped.push({ meshId, level: 3, reason: `limit: ${input.loadCap} open reviews held` });
        continue;
      }
      if (input.perPullRequestCap !== undefined && (input.poolReviewersOnHead ?? 0) >= input.perPullRequestCap) {
        skipped.push({ meshId, level: 3, reason: `limit: ${input.perPullRequestCap} pool reviewers on this head` });
        continue;
      }
    }
    if (excluded.has(meshId.toLowerCase())) {
      skipped.push({
        meshId, level: 3,
        reason: input.excludeReasons?.[meshId.toLowerCase()] ?? "left out of this choice; a later slide can ask them",
      });
      continue;
    }
    const isBusy = busy.has(meshId.toLowerCase());
    if (standing.has(reviewer.login.toLowerCase())) {
      // A standing change request is the most useful review there is: the holder is asked first, and keeps the
      // slot while they are busy so a temporary overlap cannot hand their re-review to someone else.
      first.push(isBusy
        ? { meshId, level: 1, reserved: true, reason: "holds a standing change request; the slot waits until they are free" }
        : { meshId, level: 1, reason: "holds a standing change request on this head" });
      continue;
    }
    if (isBusy) {
      skipped.push({ meshId, level: 3, reason: "busy: the system records an active claim or session for them" });
      continue;
    }
    second.push({ meshId, level: 2, reason: "free and not the author" });
  }

  const chosen: ReviewerAssignment[] = [];
  const random = input.random ?? Math.random;
  // Holders who are free take their slot at once; holders who are busy keep at most one reserved slot, and free
  // reviewers fill the rest: while a free reviewer could start now, every remaining slot goes to one (SC-2).
  for (const pick of first.filter((candidate) => !candidate.reserved)) {
    if (chosen.length >= input.slots) { skipped.push({ ...pick, reason: "no slot left after the other change-request holders" }); continue; }
    chosen.push(pick);
  }
  // The shuffle before the stable sort settles equals at random.
  const held = (pick: ReviewerAssignment): number => load.get(pick.meshId.toLowerCase()) ?? 0;
  const mixed = shuffle(second, random);
  const free = input.leastLoadedFirst ? mixed.sort((a, b) => held(a) - held(b)) : mixed;
  const capacity = input.slots - chosen.length;
  // At most one slot is ever reserved for a busy change-request holder, and free reviewers fill the remaining slots
  // first: a reservation is kept only when no free reviewer could take every remaining slot (SC-2).
  const reservable = capacity > 0 && !(free.length > 0 && capacity === 1) ? 1 : 0;
  let reserved = 0;
  for (const pick of first.filter((candidate) => candidate.reserved)) {
    if (excluded.has(pick.meshId.toLowerCase())) {
      skipped.push({ ...pick, reason: "left out of this choice; a later slide can ask them" });
      continue;
    }
    if (chosen.length >= input.slots || reserved >= reservable) {
      skipped.push({
        ...pick,
        reason: free.length > 0
          ? "holds a standing change request but is busy; the remaining slots go to free reviewers so the review moves"
          : reserved >= 1
            ? "holds a standing change request but is busy; only one slot is held for a change-request holder"
            : "no slot left after the other change-request holders",
      });
      continue;
    }
    chosen.push(pick);
    reserved += 1;
  }
  for (const pick of free) {
    if (chosen.length >= input.slots) { skipped.push({ ...pick, level: 2, reason: "not picked this time; the remaining slots went to other free reviewers" }); continue; }
    chosen.push(pick);
  }
  return { chosen, skipped };
}

/** Fisher–Yates over a copy: every free reviewer has the same chance of any slot, and it repeats under a fixed seed. */
function shuffle<T>(items: T[], random: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.min(i, Math.max(0, Math.floor(random() * (i + 1))));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}
