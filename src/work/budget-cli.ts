/**
 * The operator's path to a budget decision (rfcclub/anima#776): `anima work budget` lists what an agent holds and
 * what it is waiting on, and grants or refuses a filed request.
 *
 * A grant here extends the agent's ledger only. The next dispatch claims the waiting work's job again and reserves a
 * session against the new balance, so nothing has to be re-armed by hand. The requesting agent is never the granter:
 * the store refuses that, and so does this parser.
 */

import type { AgentBudget, BudgetRequest, WorkStore } from "./store";

const WHO = /^[A-Za-z0-9_.@:-]{1,120}$/;

/** A local CLI call is read-only; decisions are messages from a verified Mesh identity. */
export function parseBudgetArgs(args: string[]): { action: "list"; agent?: string } {
  if (args[1] === "grant" || args[1] === "refuse") {
    throw new Error("Budget decisions require a verified Mesh sender; send a /work-budget command to the work-loop inbox");
  }
  if (args[1] !== "list") throw new Error("usage: anima work budget list [--agent <agent>]");
  if (args.length === 2) return { action: "list" };
  const agent = args[2] === "--agent" && args.length === 4 ? args[3]
    : args.length === 3 && args[2]?.startsWith("--agent=") ? args[2].slice(8) : undefined;
  if (!agent || !WHO.test(agent)) throw new Error("usage: anima work budget list [--agent <agent>]");
  return { action: "list", agent };
}

export interface BudgetReport {
  budgets: AgentBudget[];
  openRequests: BudgetRequest[];
  waitingWorks: Array<{ workId: string; agent: string; reason: string }>;
}

/** What the operator sees: each agent's remaining budget, its open requests, and the works waiting on them. */
export function readBudgetReport(store: WorkStore, agent?: string): BudgetReport {
  const budgets = store.listAgentBudgets().filter((budget) => agent === undefined || budget.agent === agent);
  const openRequests = (agent === undefined
    ? [...new Set(store.listAgentBudgets().map((budget) => budget.agent))].flatMap((name) => store.listBudgetRequests(name))
    : store.listBudgetRequests(agent)
  ).filter((request) => request.status === "pending");
  // A waiting work is one that cannot run for want of budget, not every non-running work: a queued or in-review
  // work whose agent still has spendable budget and no open request is not waiting on a grant (#776 review).
  const waitingWorks = store.listWorks()
    .filter((work) => (agent === undefined || work.author === agent) &&
      work.state !== "accepted" && work.state !== "blocked" && work.state !== "running" &&
      (store.agentBudget(work.author).exhausted ||
        store.listBudgetRequests(work.author).some((request) => request.workId === work.workId && request.status === "pending")))
    .map((work) => ({ workId: work.workId, agent: work.author, reason: work.prNumber === null ? "unfinished, waiting for its agent's budget" : "open pull request, waiting for its agent's budget" }));
  return { budgets, openRequests, waitingWorks };
}
