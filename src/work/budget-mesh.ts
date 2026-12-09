import type { A2AInboxRequest } from "../continuity/mesh-ingress";
import { verifiedMeshSender } from "../mesh-a2a/inbox-envelope";
import type { WorkStore } from "./store";

export type BudgetDecision =
  | { action: "grant"; requestId: string; grantMs?: number }
  | { action: "refuse"; requestId: string; reason?: string };
export type BudgetDecisionPolicy = (verifiedSender: string, author: string) => "owner" | "orchestrator" | null;
export class BudgetDecisionRejected extends Error {}

const PREFIX = /^\/work-budget(?:\s|$)/;
const GRANT = /^\/work-budget grant (br[0-9a-f]{10})(?: ([1-9][0-9]{0,15}))?$/;
const REFUSE = /^\/work-budget refuse (br[0-9a-f]{10})(?: ([^\r\n]{1,240}))?$/;

export function parseBudgetDecision(body: string): BudgetDecision {
  const grant = GRANT.exec(body);
  if (grant) {
    const grantMs = grant[2] === undefined ? undefined : Number(grant[2]);
    if (grantMs !== undefined && !Number.isSafeInteger(grantMs)) throw new BudgetDecisionRejected("invalid grant amount");
    return { action: "grant", requestId: grant[1]!, ...(grantMs === undefined ? {} : { grantMs }) };
  }
  const refuse = REFUSE.exec(body);
  if (refuse) return { action: "refuse", requestId: refuse[1]!, ...(refuse[2] ? { reason: refuse[2] } : {}) };
  throw new BudgetDecisionRejected("invalid command; use /work-budget grant <requestId> [ms] or /work-budget refuse <requestId> [reason]");
}

/** Only a dedicated operator identity may be owner. No work author's identity may decide that author's requests. */
export function budgetDecisionPolicy(input: {
  owner?: string;
  orchestrator?: string;
  isHosted(sender: string): boolean;
  isAuthor(sender: string, author: string): boolean;
}): BudgetDecisionPolicy {
  return (sender, author) => {
    const id = sender.toLowerCase();
    if (input.isHosted(id) || input.isAuthor(id, author)) return null;
    if (id === input.owner) return "owner";
    if (id === input.orchestrator && id !== input.owner) return "orchestrator";
    return null;
  };
}

/** Called before a model turn; no free-form message or forwarded reply can mutate the budget ledger. */
export function createMeshBudgetDecision(options: {
  inbox: string;
  isAllowedSender(sender: string): boolean;
  openStore(): WorkStore;
}): (agent: string, request: A2AInboxRequest) => string | undefined {
  return (agent, request) => {
    if (request.replyTo || !PREFIX.test(request.body)) return undefined;
    if (agent !== options.inbox) return "Budget decision refused: send the command to the work-loop inbox.";
    const sender = verifiedMeshSender(request);
    if (!sender || !options.isAllowedSender(sender.toLowerCase())) return "Budget decision refused: unauthorized Mesh sender.";
    try {
      const store = options.openStore();
      try {
        const result = store.decideBudgetFromMesh(request);
        return `Budget decision recorded: ${result.requestId} is ${result.status}.`;
      } finally {
        store.close();
      }
    } catch (error) {
      if (error instanceof BudgetDecisionRejected || error instanceof RangeError) return `Budget decision refused: ${error.message}.`;
      throw error; // a transient store failure leaves the inbox cursor in place
    }
  };
}
