/** Plain-language lines for a work on the castle's work page (WL-7). */

import type { ProjectedWork } from "../../../../work/projection";

export interface WorkDescription {
  title: string;
  stateLabel: string;
  /** What the work used and the budget of the agent that carries it; a work carries no allowance. */
  usageLine: string;
  progressLine: string;
  profileLine: string | null;
  blockedLine: string | null;
  prLink: { label: string; url: string } | null;
}

function duration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  // Budgets are hours, sessions are minutes: whole hours keep the line short at the scale a grant has.
  if (total >= 3_600) return `${Math.round(total / 3_600)}h`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m === 0) return `${s}s`;
  return s === 0 ? `${m}m` : `${m}m${s}s`;
}

export function describeWork(work: ProjectedWork): WorkDescription {
  const u = work.usage;
  const b = work.budget;
  const budgetLine = b
    ? `agent ${b.agent}: ${duration(b.remainingMs)} left of ${duration(b.grantedMs)}` +
      (b.openRequests.length > 0
        ? ` · ${b.openRequests.length} open request${b.openRequests.length === 1 ? "" : "s"}` +
          (b.openRequests.some((r) => r.needsPerson) ? " (needs a person)" : "")
        : "") +
      (b.waitingWorks.length > 0 ? ` · waiting: ${b.waitingWorks.length}` : "")
    : "agent budget: unknown";
  return {
    title: `${work.repo}#${work.issue}`,
    stateLabel: work.state,
    usageLine: `sessions ${u.sessionsUsed} · time ${duration(u.execMsUsed)} · ${budgetLine}`,
    profileLine: work.profile ? `profile ${work.profile} · ${work.provider}/${work.model}` : null,
    progressLine: work.lastProgress ? `last: ${work.lastProgress.kind} at ${work.lastProgress.at}` : "no progress yet",
    blockedLine: work.blockedReason ? `Blocked: ${work.blockedReason}` : null,
    prLink: work.pr && work.pr.url ? { label: `PR #${work.pr.number}`, url: work.pr.url } : null,
  };
}
