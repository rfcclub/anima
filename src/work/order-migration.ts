/**
 * One-shot idempotent migration from legacy `blocked` works to `work_orders` (#917).
 *
 * Rules from #917:
 * - Blocked work whose PR is still open: create a `resolve-review` order if the PR
 *   has feedback (change requests or unresolved comments), otherwise create nothing.
 * - Blocked work with no PR but an approved, open issue: create an `implement` order
 *   carrying the old work's latest handoff note when available; never reopen old workspace.
 * - Everything else: archive the record cleanly while keeping any branch that has commits.
 */

import { readHandoffNote } from "./handoff-note";
import type { WorkOrder, WorkOrderQueue } from "./order-queue";
import type { PrFeedbackSummary } from "./order-scanner";
import type { WorkRecord, WorkStore } from "./store";

export const ARCHIVED_TO_ORDER_EVENT = "archived-to-work-order";

export interface OrderMigrationGitHub {
  readPrFeedback(repo: string, number: number): Promise<PrFeedbackSummary>;
  isIssueOpenAndApproved(repo: string, number: number): Promise<{ open: boolean; approved: boolean }>;
}

export interface MigrateBlockedWorksDeps {
  store: WorkStore;
  queue: WorkOrderQueue;
  github: OrderMigrationGitHub;
  /** Optional read-only handoff lookup; defaults to reading the last session's AGENT_HANDOFF file. */
  readHandoff?: (work: WorkRecord) => string | undefined;
  /** Default false (dry-run preview). Pass true to write work orders and archive events. */
  apply?: boolean;
}

export interface MigratedWorkEntry {
  workId: string;
  action: "resolve-review" | "implement" | "archive-only" | "skipped-already-archived";
  order?: WorkOrder;
  reason: string;
}

export interface MigrateBlockedWorksResult {
  dryRun: boolean;
  inspected: number;
  createdOrders: WorkOrder[];
  archived: number;
  skipped: number;
  entries: MigratedWorkEntry[];
  errors: string[];
}

function defaultReadHandoff(store: WorkStore, work: WorkRecord): string | undefined {
  const session = store.latestEndedSession(work.workId);
  if (!session) return undefined;
  return readHandoffNote(work.root, session.sessionId);
}

/**
 * Inspects (or migrates when `apply: true`) every `blocked` work in `store`.
 * Re-running is idempotent: works carrying `archived-to-work-order` are skipped,
 * and failed remote checks leave that work untouched so a retry can handle it.
 */
export async function migrateBlockedWorksToOrders(
  deps: MigrateBlockedWorksDeps,
): Promise<MigrateBlockedWorksResult> {
  const dryRun = deps.apply !== true;
  const blocked = deps.store.listWorks().filter((w) => w.state === "blocked");
  const createdOrders: WorkOrder[] = [];
  const entries: MigratedWorkEntry[] = [];
  const errors: string[] = [];
  let archived = 0;
  let skipped = 0;

  for (const work of blocked) {
    const events = deps.store.listEvents(work.workId);
    if (events.some((e) => e.kind === ARCHIVED_TO_ORDER_EVENT)) {
      skipped += 1;
      entries.push({
        workId: work.workId,
        action: "skipped-already-archived",
        reason: "already archived to work_orders",
      });
      continue;
    }

    if (work.prNumber !== null) {
      let feedback: PrFeedbackSummary;
      try {
        feedback = await deps.github.readPrFeedback(work.repo, work.prNumber);
      } catch (error) {
        errors.push(`readPrFeedback(${work.repo}#${work.prNumber}, ${work.workId}): ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }

      if (feedback.state === "open" && !feedback.merged && (feedback.changeRequests > 0 || feedback.unresolvedComments > 0)) {
        if (dryRun) {
          entries.push({
            workId: work.workId,
            action: "resolve-review",
            reason: `open PR #${work.prNumber} has ${feedback.changeRequests} change request(s) and ${feedback.unresolvedComments} unresolved comment(s)`,
          });
        } else {
          const enq = deps.queue.enqueue({
            kind: "resolve-review",
            repo: work.repo,
            prNumber: work.prNumber,
            prHead: feedback.headSha,
            reviewRound: Math.max(0, feedback.reviewRound),
            assignee: work.author,
            priority: 10,
          });
          if (enq.created) createdOrders.push(enq.order);
          deps.store.appendEvent(work.workId, ARCHIVED_TO_ORDER_EVENT, {
            action: "resolve-review",
            orderId: enq.order.orderId,
            prNumber: work.prNumber,
            prHead: feedback.headSha,
          });
          archived += 1;
          entries.push({
            workId: work.workId,
            action: "resolve-review",
            order: enq.order,
            reason: `archived work and queued resolve-review ${enq.order.orderId}`,
          });
        }
      } else {
        if (!dryRun) {
          deps.store.appendEvent(work.workId, ARCHIVED_TO_ORDER_EVENT, {
            action: "archive-only",
            prNumber: work.prNumber,
            prState: feedback.merged ? "merged" : feedback.state,
          });
          archived += 1;
        }
        entries.push({
          workId: work.workId,
          action: "archive-only",
          reason: feedback.state === "open" && !feedback.merged
            ? `open PR #${work.prNumber} has no standing feedback`
            : `PR #${work.prNumber} is ${feedback.merged ? "merged" : "closed"}`,
        });
      }
      continue;
    }

    // No PR on the blocked work: check whether its issue is still open and approved.
    let issueStatus: { open: boolean; approved: boolean };
    try {
      issueStatus = await deps.github.isIssueOpenAndApproved(work.repo, work.issue);
    } catch (error) {
      errors.push(`isIssueOpenAndApproved(${work.repo}#${work.issue}, ${work.workId}): ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }

    if (issueStatus.open && issueStatus.approved) {
      const handoffNote = deps.readHandoff
        ? deps.readHandoff(work)
        : defaultReadHandoff(deps.store, work);
      if (dryRun) {
        entries.push({
          workId: work.workId,
          action: "implement",
          reason: `open approved issue #${work.issue}${handoffNote ? " (with handoff note)" : ""}`,
        });
      } else {
        const enq = deps.queue.enqueue({
          kind: "implement",
          repo: work.repo,
          issue: work.issue,
          assignee: work.author,
          handoffNote: handoffNote ?? null,
          reviewRound: 0,
        });
        if (enq.created) createdOrders.push(enq.order);
        deps.store.appendEvent(work.workId, ARCHIVED_TO_ORDER_EVENT, {
          action: "implement",
          orderId: enq.order.orderId,
          issue: work.issue,
          hasHandoffNote: Boolean(handoffNote),
        });
        archived += 1;
        entries.push({
          workId: work.workId,
          action: "implement",
          order: enq.order,
          reason: `archived work and queued implement ${enq.order.orderId}`,
        });
      }
    } else {
      if (!dryRun) {
        deps.store.appendEvent(work.workId, ARCHIVED_TO_ORDER_EVENT, {
          action: "archive-only",
          issue: work.issue,
          issueOpen: issueStatus.open,
          issueApproved: issueStatus.approved,
        });
        archived += 1;
      }
      entries.push({
        workId: work.workId,
        action: "archive-only",
        reason: issueStatus.open
          ? `issue #${work.issue} is no longer approved`
          : `issue #${work.issue} is closed`,
      });
    }
  }

  return {
    dryRun,
    inspected: blocked.length,
    createdOrders,
    archived,
    skipped,
    entries,
    errors,
  };
}
