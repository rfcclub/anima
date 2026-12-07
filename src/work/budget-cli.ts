/**
 * The operator's path to a budget decision (rfcclub/anima#776): `anima work budget` lists what an agent holds and
 * what it is waiting on, and grants or refuses a filed request.
 *
 * A grant here extends the agent's ledger only. The next dispatch claims the waiting work's job again and reserves a
 * session against the new balance, so nothing has to be re-armed by hand. The requesting agent is never the granter:
 * the store refuses that, and so does this parser.
 */

import type { AgentBudget, BudgetRequest, WorkStore } from "./store";

export interface BudgetDecisionArgs {
  action: "list" | "grant" | "refuse";
  agent?: string;
  requestId?: string;
  /** Who decides: the orchestrating agent's name, or the owner. */
  grantedBy?: string;
  role: "orchestrator" | "owner";
  grantMs?: number;
  reason?: string;
}

const WHO = /^[A-Za-z0-9_.@:-]{1,120}$/;

export function parseBudgetArgs(args: string[]): BudgetDecisionArgs {
  const action = args[1];
  if (action !== "list" && action !== "grant" && action !== "refuse") {
    throw new Error("usage: anima work budget <list|grant|refuse> [requestId] [--by <granter>] [--agent <agent>] [--ms <n>] [--owner] [--reason <text>]");
  }
  const out: BudgetDecisionArgs = { action, role: "orchestrator" };
  let positional = 0;
  for (let i = 2; i < args.length; i++) {
    const flag = args[i]!;
    const value = (name: string) => (flag === `--${name}` ? args[++i] : flag.startsWith(`--${name}=`) ? flag.slice(name.length + 3) : undefined);
    const by = value("by");
    if (by !== undefined) {
      if (!WHO.test(by)) throw new Error("--by requires the granter's name");
      out.grantedBy = by;
      continue;
    }
    const agent = value("agent");
    if (agent !== undefined) {
      if (!WHO.test(agent)) throw new Error("--agent requires an agent name");
      out.agent = agent;
      continue;
    }
    const ms = value("ms");
    if (ms !== undefined) {
      if (!/^[1-9][0-9]*$/.test(ms)) throw new Error("--ms requires a positive whole number of milliseconds");
      out.grantMs = Number(ms);
      continue;
    }
    const reason = value("reason");
    if (reason !== undefined) { out.reason = reason; continue; }
    if (flag === "--owner") { out.role = "owner"; continue; }
    if (flag.startsWith("-")) throw new Error(`unknown work budget option ${flag}`);
    if (positional === 0) { out.requestId = flag; positional++; continue; }
    throw new Error(`unexpected work budget argument ${flag}`);
  }
  if (action === "list") return out;
  if (!out.requestId) throw new Error(`work budget ${action} requires a request id`);
  if (!out.grantedBy) throw new Error(`work budget ${action} requires --by <granter>: a grant is recorded with who made it`);
  if (action === "grant" && out.role === "orchestrator" && out.grantedBy === "owner") out.role = "owner";
  return out;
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
      (store.agentBudget(work.author).remainingMs <= 0 ||
        store.listBudgetRequests(work.author).some((request) => request.workId === work.workId && request.status === "pending")))
    .map((work) => ({ workId: work.workId, agent: work.author, reason: work.prNumber === null ? "unfinished, waiting for its agent's budget" : "open pull request, waiting for its agent's budget" }));
  return { budgets, openRequests, waitingWorks };
}

/** Apply one decision. A refusal leaves every work waiting and listed; a grant lets the next claim reserve. */
export function decideBudget(store: WorkStore, input: BudgetDecisionArgs): BudgetRequest {
  if (input.action === "list") throw new Error("list is not a decision");
  if (!input.requestId || !input.grantedBy) throw new Error("a decision requires a request id and a granter");
  if (input.action === "refuse") {
    return store.refuseBudgetRequest(input.requestId, {
      refusedBy: input.grantedBy, ...(input.reason === undefined ? {} : { reason: input.reason }),
    });
  }
  return store.grantBudgetRequest(input.requestId, {
    grantedBy: input.grantedBy, role: input.role, ...(input.grantMs === undefined ? {} : { grantMs: input.grantMs }),
  });
}
