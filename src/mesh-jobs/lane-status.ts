/**
 * The lane always has something to do (rfcclub/anima#801).
 *
 * One read answers what the orchestrator needs: the slots in use, every blocked work with its reason class and
 * whether its raise went out, and a list of candidates the owner can approve from. When no work holds a slot and no
 * approved issue is waiting to start, the lane records one `idle` event for that candidate set, so a second poll in
 * the same idle stretch writes nothing.
 *
 * The candidate list is an offer, never a start: an issue is `lane` only when it carries the labels the dispatcher
 * polls for, has no open work against it, and a configured author is free — the gates `dispatchApprovedIssues`
 * applies — and even then the decision stays with the dispatcher.
 *
 * A blocked work is a candidate only in the classes that can ever take a bounded step, and whether the lane takes
 * that step itself is `boundedStep` — the dispatcher's own decision, over the same author pool, tree reader and
 * refusal bound — never the reason class alone. A block the dispatcher would refuse is still listed, marked `owner`,
 * so the read never advertises an automatic step the lane does not take (rfcclub/anima#801 review).
 */

import type { GhRunner } from "./github";
import type { MeshJobsWorkConfig } from "./config";
import { PARKED_LABEL } from "./labels";
import { boundedStep, type BoundedStepStore } from "./bounded-step";
import { ACTIVE_WORK_STATES, freeAuthorsForNewWork, slotsInUse } from "./slots";
import { blockRaiseStatus, blockReasonClass, currentBlockRaiseKey, type BlockReasonClass } from "../work/block-raise";
import { ASSIGNED_LABEL, findClaimedLabels, hasForeignClaimLabel, issueDigest12 } from "../work/approval";
import { sameApprovalDigest, type WorkRecord, type WorkStore } from "../work/store";
import type { TreeRead } from "../work/stops";

/**
 * How many labelled issues one poll reads. `gh issue list` has no `--paginate` flag — it follows pages itself up to
 * `--limit` — so this bound is what keeps a repository with more than a hundred labelled issues (the lane's own
 * backlog had 307 open issues and 79 intents on 2026-12-08) from truncating the candidates the owner is offered
 * (rfcclub/anima#801 review).
 */
const ISSUE_POLL_LIMIT = 1000;

/** What kind of candidate the owner is offered: an approved issue to unblock, or an intent to approve. */
export type CandidateKind = "approved" | "intent";

/**
 * Who can act on a candidate: `lane` when the dispatcher takes the bounded next step on its own, `owner` when only a
 * person can move it (approve an intent, or decide how to unblock a work whose block has no safe step left).
 */
export type CandidateAction = "lane" | "owner";

export interface LaneCandidate {
  kind: CandidateKind;
  repo: string;
  issue: number;
  title: string;
  createdAt: string | null;
  /** Why it is a candidate: the block's reason class for an approved work, `unattempted` for an approved issue. */
  reason: string;
  /**
   * Whether the lane takes the next step itself or needs the owner. A blocked work is `lane` only when the same
   * bounded-step decision the dispatcher reads allows it; otherwise it is offered as `owner`, never as a retry the
   * dispatcher would refuse (rfcclub/anima#801 review).
   */
  action: CandidateAction;
}

/** One blocked work, with the class of its block and whether its one raise has gone out. */
export interface BlockedLaneWork {
  workId: string;
  repo: string;
  issue: number;
  reason: string;
  reasonClass: BlockReasonClass;
  /** The approval this block answers: a block for older text is not the retry of an edited, re-approved issue. */
  approvedDigest: string;
  /** `delivered`: the owner was told; `pending`: recorded, not yet delivered; `not-yet`: no raise recorded. */
  raised: "delivered" | "pending" | "not-yet";
}

export interface LaneStatus {
  slots: number;
  idle: boolean;
  blocked: BlockedLaneWork[];
  candidates: LaneCandidate[];
}

/** One line of JSON: what the orchestrator reads in a single call, with no secret and no work start implied. */
export function formatLaneStatus(status: LaneStatus): string {
  return JSON.stringify(status);
}

/**
 * Whether a block's class is one the lane can ever follow with a bounded next step: a limit block may continue while
 * the work root is still there and the backlog has capacity, and a "no progress" block may be retried once with
 * another configured author whose agent budget can pay for a session. The class alone does not make a block
 * eligible — whether the step may be taken *now* is `boundedStep`, which reads the same conditions the dispatcher
 * does, and the candidates carry that answer as their `action` (rfcclub/anima#801 review).
 *
 * A `start-expired` block is *not* of such a class: the work was blocked because its start-job re-dispatch bound
 * (`maxStartRedispatch`) was already spent, so there is no bounded step left — it is raised for a person.
 */
export function retryEligible(cls: BlockReasonClass): boolean {
  return cls === "limit" || cls === "no-progress";
}

/** A body section is present when a heading on its own line starts with one of the accepted wordings. */
const SECTIONS: Record<"problem" | "outcome" | "non-goals", RegExp> = {
  problem: /^#{1,6}\s*problem\b/im,
  outcome: /^#{1,6}\s*(?:desired\s+outcome|outcome)\b/im,
  "non-goals": /^#{1,6}\s*(?:non-?goals?|out of scope)\b/im,
};

/**
 * Whether an intent already carries the sections the owner reads before approving: the problem, the outcome and
 * the non-goals. The wording may vary (a document may say "Outcome and scope" or "Non-goals and limits"), but an
 * intent missing any of the three is not offered for approval.
 */
export function hasIntentSections(body: string | null | undefined): boolean {
  const text = body ?? "";
  if (text.trim() === "") return false;
  return SECTIONS.problem.test(text) && SECTIONS.outcome.test(text) && SECTIONS["non-goals"].test(text);
}

interface GitHubIssueRow {
  number?: unknown;
  title?: unknown;
  body?: unknown;
  createdAt?: unknown;
  labels?: Array<{ name?: unknown }>;
}

/** An open issue as the poll reads it, or null when the row is unusable. */
function toIssue(raw: unknown): { number: number; title: string; body: string | null; createdAt: string | null; labels: string[] } | null {
  const row = raw as GitHubIssueRow;
  if (typeof row !== "object" || row === null) return null;
  if (typeof row.number !== "number" || !Number.isInteger(row.number) || row.number <= 0) return null;
  return {
    number: row.number,
    title: typeof row.title === "string" ? row.title : "",
    body: typeof row.body === "string" ? row.body : null,
    createdAt: typeof row.createdAt === "string" ? row.createdAt : null,
    labels: (Array.isArray(row.labels) ? row.labels : []).flatMap((label) => (typeof label?.name === "string" ? [label.name] : [])),
  };
}

export interface LaneStatusDeps {
  store: Pick<WorkStore, "listWorks" | "listEvents" | "appendLaneEvent" | "latestLaneEvent"> &
    Partial<Pick<WorkStore, "latestEndedSession" | "getStop" | "listSessions" | "agentBudget" | "setState">>;
  repos: string[];
  gh: GhRunner;
  /**
   * The author pool and the work-tree reader the bounded step needs. Without them the read cannot prove a step is
   * safe, so every block is offered as needing the owner — never as a step the dispatcher would refuse.
   */
  work?: MeshJobsWorkConfig;
  readTree?: TreeRead;
  /** How often a gateway may refuse one block's transfer before it waits for a person (default 2). */
  maxStartRedispatch?: number;
  /** Labels read as approved and as a draft intent; defaults to the lane's own labels. */
  issueLabel?: string;
  intentLabel?: string;
  /** An issue carrying this label is parked by the owner: never a candidate; defaults to the shared `PARKED_LABEL`. */
  parkedLabel?: string;
  /**
   * The lane's own label when the dispatcher polls by it: an approved issue without it is never dispatched, so it is
   * not a candidate this read offers (rfcclub/anima#801 review).
   */
  laneLabel?: string;
  /**
   * How long a revising work without progress holds a slot and an author (default 2 hours). The dispatcher counts with
   * `work.reviseStallMs`; the read must use the same bound, or it reports a busy lane the dispatcher sees as idle
   * (rfcclub/anima#801 review).
   */
  reviseStallMs?: number;
  /** The dispatcher's cutoff: an issue created before it is not started, so it is not offered as a lane start either. */
  notBefore?: number;
  /**
   * The dispatcher's start mode. In `assignee` mode a start needs a remote verification of the assigning actor, which
   * this read does not make, so an unattempted issue is offered to the owner rather than promised to the lane.
   */
  dispatchMode?: "label" | "assignee";
  now?: () => number;
}

/**
 * The blocked works, each with its class and the raise status of the block it is in now. The status is read against
 * the current block's own key, so an earlier block that was delivered never reports the current one as delivered
 * (rfcclub/anima#801 review).
 */
function blockedWorks(store: LaneStatusDeps["store"]): BlockedLaneWork[] {
  return store.listWorks().filter((work) => work.state === "blocked").flatMap((work) => {
    const reason = work.blockedReason ?? "blocked";
    const events = store.listEvents(work.workId);
    const key = currentBlockRaiseKey({ workId: work.workId, prHead: work.prHead, blockedReason: work.blockedReason }, events);
    const raised = blockRaiseStatus(events, key);
    return [{ workId: work.workId, repo: work.repo, issue: work.issue, reason, reasonClass: blockReasonClass(reason),
      approvedDigest: work.approvedDigest, raised }];
  });
}

const FINGERPRINT_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * The canonical identity of one idle candidate set: each candidate as `owner/name#number`, sorted, joined by commas.
 * A row whose repository or number is not of the expected shape is left out rather than written as free text, so the
 * persisted detail is always a string this module built.
 */
export function laneFingerprint(candidates: ReadonlyArray<Pick<LaneCandidate, "repo" | "issue">>): string {
  return candidates
    .filter((candidate) => FINGERPRINT_REPO.test(candidate.repo) && Number.isSafeInteger(candidate.issue) && candidate.issue > 0)
    .map((candidate) => `${candidate.repo.toLowerCase()}#${candidate.issue}`)
    .sort()
    .join(",");
}

/**
 * One read for the orchestrator: the slots, every blocked work with its raise status, and the candidate list the
 * owner can approve from. Records one `idle` event per idle stretch (same candidate set) and one `idle-end` when the
 * lane stops being idle, so a later stretch with the same candidates is recorded again, and never starts anything.
 */
export async function laneStatus(deps: LaneStatusDeps): Promise<LaneStatus> {
  const { store, repos, gh } = deps;
  const now = deps.now ?? Date.now;
  const issueLabel = deps.issueLabel ?? "orca:approved";
  const intentLabel = deps.intentLabel ?? "orca:intent";
  // The one shared default: the dispatcher and this read must never disagree on which label is parked
  // (rfcclub/anima#801 review).
  const parkedLabel = deps.parkedLabel ?? PARKED_LABEL;

  const works = store.listWorks();
  const reviseStallMs = deps.reviseStallMs;
  const slots = slotsInUse({ listWorks: () => works, listEvents: (workId) => store.listEvents(workId) }, now(), reviseStallMs);
  const blocked = blockedWorks(store);

  const approved: Array<{ repo: string; issue: NonNullable<ReturnType<typeof toIssue>> }> = [];
  const intents: Array<{ repo: string; issue: NonNullable<ReturnType<typeof toIssue>> }> = [];
  let polled = true;
  // A closing-pull-request probe that could not be read says nothing about whether the issue still needs work, so it
  // is kept apart from `polled` and only stops the read from claiming the lane idle (rfcclub/anima#801 review).
  let probeUnreadable = false;
  for (const repo of repos) {
    for (const [label, into] of [[issueLabel, approved], [intentLabel, intents]] as const) {
      let raw: string;
      try {
        raw = await gh(["issue", "list", "--repo", repo, "--state", "open", "--label", label,
          "--json", "number,title,body,createdAt,labels", "--limit", String(ISSUE_POLL_LIMIT)]);
      } catch {
        // An unreadable poll is not an idle lane: nothing is claimed about what waits, and no idle event is written.
        polled = false;
        continue;
      }
      // The parse and the walk over its rows are one read: a reply that parses to something other than a list (an
      // error object, say) is an unreadable poll, not an idle lane, and never crashes the status read
      // (rfcclub/anima#801 review).
      try {
        const rows = JSON.parse(raw) as unknown;
        if (!Array.isArray(rows)) throw new TypeError("issue list is not an array");
        for (const row of rows) {
          const issue = toIssue(row);
          if (!issue || !issue.labels.includes(label)) continue;
          // The owner parked it: never a candidate for a start or an approval.
          if (issue.labels.includes(parkedLabel)) continue;
          // The dispatcher's approved poll adds the lane label and drops an issue without it, so such an issue is
          // never started and is not offered as a start here either. The intent poll reads no lane label, so this
          // drop is the approved poll's alone (rfcclub/anima#801 review).
          if (label === issueLabel && deps.laneLabel !== undefined && !issue.labels.includes(deps.laneLabel)) continue;
          // An issue carrying both labels is approved already: it is a start the work loop owes, so it is read from
          // the approved poll only and never offered again as an intent to approve (rfcclub/anima#801 review).
          if (label === intentLabel && issue.labels.includes(issueLabel)) continue;
          into.push({ repo, issue });
        }
      } catch {
        polled = false;
        continue;
      }
    }
  }

  // An approved issue waits to start only when no work exists for its *current* approval; a blocked or accepted work
  // for an older digest is a decision already taken, but an edited issue is approved anew and does wait to start
  // (rfcclub/anima#801 review). The digest is the one dispatch uses, over the body exactly as GitHub returns it.
  // An issue created without text comes back with a null body; it is read as the empty text the digest is taken
  // over, never passed on as a null (rfcclub/anima#801 review).
  const hasWork = (repo: string, issue: { number: number; body: string | null }): boolean => {
    const digest = issueDigest12(issue.body ?? "");
    // The stored digest may be longer than the 12 hex `issueDigest12` produces; one shared comparison reads it.
    return works.some((work) => work.repo.toLowerCase() === repo.toLowerCase() && work.issue === issue.number &&
      sameApprovalDigest(work.approvedDigest, digest));
  };
  /**
   * Whether the dispatcher would skip this issue because a work for it is still open, whatever its approval digest:
   * `dispatchApprovedIssues` skips every issue with an active work ("work already active"), so an edited, re-approved
   * issue behind a live work is not a start the lane makes (rfcclub/anima#801 review). The one exception is the one
   * the dispatcher resolves itself: a single `queued` work that never started, approved for older text, is
   * superseded and the edited approval is started. Both read the shared active-state set, so the two can never
   * disagree.
   */
  const openWorkBlocksStart = (repo: string, issue: { number: number; body: string | null }): boolean => {
    const open = works.filter((work) => work.repo.toLowerCase() === repo.toLowerCase() && work.issue === issue.number &&
      ACTIVE_WORK_STATES.has(work.state));
    if (open.length === 0) return false;
    // Without the write the dispatcher supersedes a stale queued work with, it cannot start the edited approval either:
    // the open work blocks it (rfcclub/anima#801 review).
    if (!store.setState) return true;
    const digest = issueDigest12(issue.body ?? "");
    return !(open.length === 1 && open[0]!.state === "queued" && open[0]!.sessionsUsed === 0 &&
      !sameApprovalDigest(open[0]!.approvedDigest, digest));
  };

  const candidates: LaneCandidate[] = [];
  // A blocked work whose approval is still open is an approved candidate. Whether the lane may take the next step on
  // its own is not the reason class: it is `boundedStep`, the same decision the dispatcher reads (the alternative
  // author and their agent budget, the work root and backlog capacity, the verified checkpoint). A block outside is
  // still listed, marked `owner`, so the read never advertises a retry the dispatcher would refuse, yet the owner
  // still sees the issue the raise is about (rfcclub/anima#801 review).
  // Keyed by issue *and* approval digest, so a block for older text is never offered as the retry of an edited,
  // re-approved issue: only the block of the approval now being dispatched can be retried (rfcclub/anima#801 review).
  const boundedStore: BoundedStepStore = {
    listEvents: (workId) => store.listEvents(workId),
    // The slot count the dispatcher's backlog step is bounded by: a continuation the lane has no room for is the
    // owner's to decide, never a step the read advertises and the dispatch defers (rfcclub/anima#801 review).
    listWorks: () => works,
    ...(store.latestEndedSession ? { latestEndedSession: (workId) => store.latestEndedSession!(workId) } : {}),
    ...(store.getStop ? { getStop: (sessionId) => store.getStop!(sessionId) } : {}),
    ...(store.listSessions ? { listSessions: (workId) => store.listSessions!(workId) } : {}),
    // The balance the next session spends: a retry whose author has no budget left is not a step the lane takes.
    ...(store.agentBudget ? { agentBudget: (agent) => store.agentBudget!(agent) } : {}),
  };
  const stepDeps = {
    store: boundedStore,
    ...(deps.work ? { work: deps.work } : {}),
    ...(deps.readTree ? { readTree: deps.readTree } : {}),
    ...(deps.maxStartRedispatch === undefined ? {} : { maxStartRedispatch: deps.maxStartRedispatch }),
    ...(reviseStallMs === undefined ? {} : { reviseStallMs }),
    now,
  };
  const blockedByIssue = new Map<string, { work: BlockedLaneWork; record: WorkRecord }>();
  for (const work of blocked) {
    // Only a class that could ever take a bounded step is offered; a start-expired or operator block is raised for a
    // person and is not a candidate the owner needs to be told about again.
    if (!retryEligible(work.reasonClass)) continue;
    const record = works.find((candidate) => candidate.workId === work.workId);
    if (!record) continue;
    blockedByIssue.set(`${work.repo.toLowerCase()}#${work.issue}#${work.approvedDigest.toLowerCase().slice(0, 12)}`, { work, record });
  }
  /**
   * The three answers the closing-pull-request probe can give: `open` when the dispatcher's own predicate holds (every
   * closing reference is unmerged), `closed` when it refuses the issue, and `unknown` when the answer cannot be read.
   * Keeping `unknown` apart from `closed` is what stops an unreadable probe from being reported as an idle lane
   * (rfcclub/anima#801 review).
   */
  const mergedCloser = new Map<string, "open" | "closed" | "unknown">();
  /**
   * Whether a merged pull request already closes this issue. `issueStillNeedsWork` allows only when
   * `nodes.every((entry) => entry.merged === false)`, so the probe reads that same predicate: any node whose `merged`
   * is missing or null is refused by the dispatcher, and refused here too (rfcclub/anima#801 review). This is the one
   * gate the poll cannot answer, so it costs one GraphQL read per retry-eligible blocked work; an unreadable answer
   * blocks the step the same way the dispatcher fails closed, and is reported as `unknown` so it never becomes an idle
   * claim about the lane (rfcclub/anima#801 review).
   */
  const closingPullRequestState = async (repo: string, issue: number): Promise<"open" | "closed" | "unknown"> => {
    const key = `${repo.toLowerCase()}#${issue}`;
    const cached = mergedCloser.get(key);
    if (cached !== undefined) return cached;
    const [owner, name] = repo.split("/");
    const query = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){closedByPullRequestsReferences(first:100,includeClosedPrs:true){nodes{merged} pageInfo{hasNextPage}}}}}`;
    let state: "open" | "closed" | "unknown" = "unknown";
    try {
      const raw = await gh(["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${issue}`]);
      const parsed = JSON.parse(raw) as { errors?: unknown; data?: { repository?: { issue?: {
        closedByPullRequestsReferences?: { nodes?: Array<{ merged?: unknown }>; pageInfo?: { hasNextPage?: unknown } };
      } } } };
      const refs = parsed.data?.repository?.issue?.closedByPullRequestsReferences;
      if (!parsed.errors && Array.isArray(refs?.nodes) && refs.pageInfo?.hasNextPage === false) {
        // The dispatcher's predicate, not "some node merged": a node with a missing `merged` refuses the step. It also
        // answers nothing, so it is reported as `unknown` rather than `closed` — the step is refused, and the lane is
        // never called idle on an answer nobody read (rfcclub/anima#801 review).
        state = refs.nodes.some((entry) => entry?.merged === true) ? "closed" : refs.nodes.every((entry) => entry?.merged === false) ? "open" : "unknown";
      }
    } catch {
      state = "unknown";
    }
    mergedCloser.set(key, state);
    return state;
  };

  /**
   * The issue-level gates the dispatcher applies before it moves *any* work for an issue: an `orca:assigned` issue,
   * one carrying a `claimed:<agent>` label, one created before `notBefore`, one whose own read would fail closed, and
   * `assignee` mode's remote verification of the assigning actor (which this read does not make). Both branches that
   * can offer the lane a step read them: an unattempted approval's start, and a blocked work's continuation, whose
   * dispatcher path (`recoverCheckpointedWork`) re-reads the issue with `issueStillNeedsWork` and
   * `verifyAssigneeDispatch` before it enqueues (rfcclub/anima#801 review).
   *
   * `ownAgent` is the author of the work being continued. A continuation reads the claim as
   * `issueStillNeedsWork(…, claimLabelFor(record.author))` does — the work's own claim is expected, only a foreign one
   * refuses it — while an unattempted start reads any claim as someone else's, the way `issueIsLaneEligible` does
   * (rfcclub/anima#801 review).
   */
  const issueGatesOpen = (repo: string, issue: NonNullable<ReturnType<typeof toIssue>>, ownAgent?: string): boolean => {
    if (deps.dispatchMode === "assignee") return false;
    if (issue.labels.includes(ASSIGNED_LABEL)) return false;
    if (ownAgent === undefined
      ? findClaimedLabels(issue.labels).length > 0
      : hasForeignClaimLabel(issue.labels, ownAgent)) return false;
    const notBefore = deps.notBefore;
    if (notBefore !== undefined && !(typeof issue.createdAt === "string" && Date.parse(issue.createdAt) >= notBefore)) {
      return false;
    }
    // A work for the same issue is still open, whatever its approval digest: the dispatcher skips the start
    // ("work already active"), so an edited, re-approved issue behind a live work is the owner's to resolve
    // (rfcclub/anima#801 review).
    return !openWorkBlocksStart(repo, issue);
  };
  /**
   * Whether the dispatcher starts this unattempted approval on its own: the issue gates above, plus a free author in
   * the configured pool (the dispatcher defers a start otherwise). A `lane` offer must survive every one of them, or
   * the read promises a start that never happens (rfcclub/anima#801 review).
   */
  const startAction = (repo: string, issue: NonNullable<ReturnType<typeof toIssue>>): CandidateAction => {
    if (!issueGatesOpen(repo, issue)) return "owner";
    // No configured author pool, or every author busy with a pull request: the dispatcher defers the start.
    if (!deps.work || freeAuthorsForNewWork(
      { listWorks: () => works, listEvents: (workId) => store.listEvents(workId) }, deps.work, now(), reviseStallMs,
    ).length === 0) return "owner";
    return "lane";
  };

  const approvedCandidates: LaneCandidate[] = [];
  for (const { repo, issue } of approved) {
    const key = `${repo.toLowerCase()}#${issue.number}#${issueDigest12(issue.body ?? "")}`;
    const entry = blockedByIssue.get(key);
    if (entry) {
      // The bounded step is necessary but not sufficient: the dispatcher's continuation path also re-reads the issue
      // before it enqueues — the poll filters and `issueStillNeedsWork` (labels, claim, cutoff, assignee mode) and its
      // merged-closing-PR check, the one gate that costs a remote read (rfcclub/anima#801 review).
      const step = boundedStep(stepDeps, entry.record);
      // The remote probe is read only once every cheaper gate has passed, so a block the step decision already refuses
      // costs no remote call. An unreadable answer is not an idle lane: like an unreadable poll it says nothing about
      // what waits, so the read stops short of claiming the lane is idle (rfcclub/anima#801 review).
      let action: CandidateAction = "owner";
      if (step && issueGatesOpen(repo, issue, entry.record.author)) {
        const closers = await closingPullRequestState(repo, issue.number);
        if (closers === "unknown") probeUnreadable = true;
        if (closers === "open") action = "lane";
      }
      approvedCandidates.push({ kind: "approved", repo, issue: issue.number, title: issue.title, createdAt: issue.createdAt,
        reason: entry.work.reasonClass, action });
      blockedByIssue.delete(key);
    } else if (!hasWork(repo, issue)) {
      approvedCandidates.push({ kind: "approved", repo, issue: issue.number, title: issue.title, createdAt: issue.createdAt,
        reason: "unattempted", action: startAction(repo, issue) });
    }
  }
  // Approved candidates are offered oldest first too, whatever order the poll returned them in, so the whole list is
  // ordered by age (rfcclub/anima#801 review).
  approvedCandidates.sort((a, b) => (Date.parse(a.createdAt ?? "") || 0) - (Date.parse(b.createdAt ?? "") || 0) ||
    a.repo.localeCompare(b.repo) || a.issue - b.issue);
  candidates.push(...approvedCandidates);
  // An intent the owner can approve: every required section is present. Oldest first, so the oldest offer is at the top.
  const complete = intents.filter(({ issue }) => hasIntentSections(issue.body));
  complete.sort((a, b) => (Date.parse(a.issue.createdAt ?? "") || 0) - (Date.parse(b.issue.createdAt ?? "") || 0) || a.issue.number - b.issue.number);
  for (const { repo, issue } of complete) {
    candidates.push({ kind: "intent", repo, issue: issue.number, title: issue.title, createdAt: issue.createdAt,
      reason: "complete-intent", action: "owner" });
  }

  // The lane is idle only when it holds no slot and offers itself no start: an approved issue the dispatcher's gates
  // would refuse (or one behind a still-open work) is the owner's, so it never keeps the lane from being called idle
  // (rfcclub/anima#801 review). A blocked work whose candidate action is `lane` is such a start too — a bounded step
  // the dispatcher takes on its own — so it keeps the lane busy just as an unattempted start does.
  //
  // An unreadable closing-pull-request probe is neither: it proves nothing about the work behind the block, so the
  // read makes no idle claim and writes no `idle` event — the same refusal an unreadable poll makes
  // (rfcclub/anima#801 review).
  const offersStart = candidates.some((candidate) => candidate.action === "lane");
  const idle = polled && !probeUnreadable && slots === 0 && !offersStart;

  // An idle *stretch* is what is recorded, not the last fingerprint: the stretch ends when the lane stops being idle,
  // and the next idle poll — even with the same candidates — starts a new one (rfcclub/anima#801 review).
  const fingerprint = laneFingerprint(candidates);
  const latest = store.latestLaneEvent();
  if (idle) {
    // The idle record carries one canonical, validated string — never raw issue metadata inside a JSON object — so no
    // field read from GitHub can shape the persisted detail (rfcclub/anima#801 review).
    const latestKey = latest?.kind === "idle" ? latest.detail : undefined;
    if (latestKey !== fingerprint) store.appendLaneEvent("idle", fingerprint);
  } else if (polled && !probeUnreadable && latest?.kind === "idle") {
    // The lane left the idle stretch it had recorded. The exit carries that stretch's own fingerprint, so a later
    // idle poll with the same candidate set is a new stretch and is recorded, instead of matching a stale fingerprint.
    // An unreadable probe does not end the stretch either: nothing was proven about the work behind the block.
    store.appendLaneEvent("idle-end", latest.detail);
  }

  return { slots, idle, blocked, candidates };
}
