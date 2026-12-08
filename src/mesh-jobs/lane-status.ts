/**
 * The lane always has something to do (rfcclub/anima#801).
 *
 * One read answers what the orchestrator needs: the slots in use, every blocked work with its reason class and
 * whether its raise went out, and a list of candidates the owner can approve from. When no work holds a slot and no
 * approved issue is waiting to start, the lane records one `idle` event for that candidate set, so a second poll in
 * the same idle stretch writes nothing.
 *
 * The candidate list is an offer, never a start: only an issue already labelled `orca:approved` and free of a work
 * for its current approval may be dispatched, and that decision stays with `dispatchApprovedIssues`.
 */

import type { GhRunner } from "./github";
import { PARKED_LABEL } from "./labels";
import { blockRaiseStatus, blockReasonClass, currentBlockRaiseKey, type BlockReasonClass } from "../work/block-raise";
import { issueDigest12 } from "../work/approval";
import { sameApprovalDigest, type WorkRecord, type WorkStore } from "../work/store";

const DAY_MS = 24 * 3_600_000;
/**
 * How many labelled issues one poll reads. `gh issue list` has no `--paginate` flag — it follows pages itself up to
 * `--limit` — so this bound is what keeps a repository with more than a hundred labelled issues (the lane's own
 * backlog had 307 open issues and 79 intents on 2026-12-08) from truncating the candidates the owner is offered
 * (rfcclub/anima#801 review).
 */
const ISSUE_POLL_LIMIT = 1000;

/** What kind of candidate the owner is offered: an approved issue to unblock, or an intent to approve. */
export type CandidateKind = "approved" | "intent";

export interface LaneCandidate {
  kind: CandidateKind;
  repo: string;
  issue: number;
  title: string;
  createdAt: string | null;
  /** Why it is a candidate: the block's reason class for an approved work, `unattempted` for an approved issue. */
  reason: string;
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
 * Whether a block may be followed by an automatic, bounded next step instead of only a raise.
 *
 * Only the classes the dispatcher actually takes a step for are offered: a limit block continues within its
 * continuation budget, and a "no progress" block is retried once with another configured author. A `start-expired`
 * block is *not* eligible: the work was blocked because its start-job re-dispatch bound (`maxStartRedispatch`) was
 * already spent, so there is no bounded step left to advertise — it is raised for a person
 * (rfcclub/anima#801 review).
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

/** Whether a work counts against the lane: running or revising always, queued/checkpointed while recently touched. */
function holdsSlot(store: Pick<WorkStore, "listEvents">, record: WorkRecord, now: number): boolean {
  if (record.state === "running" || record.state === "revising") return true;
  if (record.state !== "queued" && record.state !== "checkpointed") return false;
  const last = Math.max(Date.parse(record.updatedAt) || 0,
    ...store.listEvents(record.workId).map((event) => Date.parse(event.at) || 0));
  return now - last < DAY_MS;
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
  store: Pick<WorkStore, "listWorks" | "listEvents" | "appendLaneEvent" | "latestLaneEvent">;
  repos: string[];
  gh: GhRunner;
  /** Labels read as approved and as a draft intent; defaults to the lane's own labels. */
  issueLabel?: string;
  intentLabel?: string;
  /** An issue carrying this label is parked by the owner: never a candidate; defaults to the shared `PARKED_LABEL`. */
  parkedLabel?: string;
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
  const slots = works.filter((work) => holdsSlot(store, work, now())).length;
  const blocked = blockedWorks(store);

  const approved: Array<{ repo: string; issue: NonNullable<ReturnType<typeof toIssue>> }> = [];
  const intents: Array<{ repo: string; issue: NonNullable<ReturnType<typeof toIssue>> }> = [];
  let polled = true;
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
  const approvedWaiting = approved.some(({ repo, issue }) => !hasWork(repo, issue));
  const idle = polled && slots === 0 && !approvedWaiting;

  const candidates: LaneCandidate[] = [];
  // A blocked work whose approval is still open and whose block is retry-eligible is an approved candidate: the
  // owner can let the lane take the bounded next step for it.
  // Keyed by issue *and* approval digest, so a block for older text is never offered as the retry of an edited,
  // re-approved issue: only the block of the approval now being dispatched can be retried (rfcclub/anima#801 review).
  const blockedByIssue = new Map<string, BlockedLaneWork>();
  for (const work of blocked) {
    if (!retryEligible(work.reasonClass)) continue;
    blockedByIssue.set(`${work.repo.toLowerCase()}#${work.issue}#${work.approvedDigest.toLowerCase().slice(0, 12)}`, work);
  }
  const approvedCandidates: LaneCandidate[] = [];
  for (const { repo, issue } of approved) {
    const key = `${repo.toLowerCase()}#${issue.number}#${issueDigest12(issue.body ?? "")}`;
    const work = blockedByIssue.get(key);
    if (work) {
      approvedCandidates.push({ kind: "approved", repo, issue: issue.number, title: issue.title, createdAt: issue.createdAt, reason: work.reasonClass });
      blockedByIssue.delete(key);
    } else if (!hasWork(repo, issue)) {
      approvedCandidates.push({ kind: "approved", repo, issue: issue.number, title: issue.title, createdAt: issue.createdAt, reason: "unattempted" });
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
    candidates.push({ kind: "intent", repo, issue: issue.number, title: issue.title, createdAt: issue.createdAt, reason: "complete-intent" });
  }

  // An idle *stretch* is what is recorded, not the last fingerprint: the stretch ends when the lane stops being idle,
  // and the next idle poll — even with the same candidates — starts a new one (rfcclub/anima#801 review).
  const fingerprint = laneFingerprint(candidates);
  const latest = store.latestLaneEvent();
  if (idle) {
    // The idle record carries one canonical, validated string — never raw issue metadata inside a JSON object — so no
    // field read from GitHub can shape the persisted detail (rfcclub/anima#801 review).
    const latestKey = latest?.kind === "idle" ? latest.detail : undefined;
    if (latestKey !== fingerprint) store.appendLaneEvent("idle", fingerprint);
  } else if (polled && latest?.kind === "idle") {
    // The lane left the idle stretch it had recorded. The exit carries that stretch's own fingerprint, so a later
    // idle poll with the same candidate set is a new stretch and is recorded, instead of matching a stale fingerprint.
    store.appendLaneEvent("idle-end", latest.detail);
  }

  return { slots, idle, blocked, candidates };
}
