/**
 * CLI helpers for `anima work orders ...` (#917).
 * Kept separate from `cli.ts` so argument parsing and formatting are directly testable.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { normalizeEnqueueInput, type WorkOrder, type WorkOrderKind, type WorkOrderLane, type WorkOrderQueue, type WorkOrderState } from "./order-queue";
import { migrateBlockedWorksToOrders, type MigrateBlockedWorksResult, type OrderMigrationGitHub } from "./order-migration";
import { cleanupFinishedOrderWorktrees } from "./order-workspace";
import type { WorkStore } from "./store";

export type WorkOrdersCommand =
  | { sub: "list"; agent?: string; state?: WorkOrderState; repo?: string; lane?: WorkOrderLane; json: boolean }
  | { sub: "pull"; agent: string; lane?: WorkOrderLane; json: boolean }
  | { sub: "claim"; orderId: string; agent: string; lane?: WorkOrderLane; json: boolean }
  | { sub: "complete"; orderId: string; agent: string; prNumber?: number; prHead?: string; json: boolean }
  | { sub: "handoff"; orderId: string; agent: string; note: string; maxDepth?: number; json: boolean }
  | { sub: "drop"; orderId: string; note?: string; json: boolean }
  | { sub: "cleanup"; root?: string; apply: boolean; force: boolean; archive: boolean; json: boolean }
  | { sub: "stats"; json: boolean }
  | { sub: "migrate"; apply: boolean; json: boolean }
  /** The orchestrator's write path: one order, created on an agent's behalf when the agent cannot write it (#917). */
  | {
      sub: "create";
      kind: WorkOrderKind;
      repo: string;
      issue?: number;
      prNumber?: number;
      prHead?: string;
      reviewRound?: number;
      assignee?: string;
      priority?: number;
      note?: string;
      json: boolean;
    };

const USAGE = [
  "usage: anima work orders <subcommand> [options]",
  "  create --kind implement|resolve-review|review --repo <owner/repo> (--issue <n> | --pr <n> --head <sha>)",
  "         [--round <n>] [--assignee <id>] [--priority <n>] [--note <text>] [--json]",
  "  list [--agent <id>] [--state open|claimed|done|dropped] [--repo <owner/repo>] [--lane work|review] [--json]",
  "  pull --agent <id> [--lane work|review] [--json]   (no --lane means the work lane)",
  "  claim <orderId> --agent <id> [--lane work|review] [--json]",
  "  complete <orderId> --agent <id> [--pr <number>] [--head <sha>] [--json]",
  "  handoff <orderId> --agent <id> --note <text> [--max-depth <n>] [--json]",
  "  drop <orderId> [--note <text>] [--json]",
  "  cleanup [--root <dir>] [--apply] [--force] [--no-archive] [--json]",
  "  stats [--json]",
  "  migrate [--apply] [--json]",
].join("\n");

/**
 * The orchestrator's write path (#917): parse one order creation and refuse anything malformed before a row is
 * written. It runs the same validation `enqueue` does, so a `create` that parses is a `create` that writes.
 */
function parseCreate(
  kind: string | undefined,
  repo: string | undefined,
  issue: number | undefined,
  prNumber: number | undefined,
  prHead: string | undefined,
  reviewRound: number | undefined,
  assignee: string | undefined,
  priority: number | undefined,
  note: string | undefined,
  positional: readonly string[],
  json: boolean,
): Extract<WorkOrdersCommand, { sub: "create" }> {
  const usage = "usage: anima work orders create --kind implement|resolve-review|review --repo <owner/repo> (--issue <n> | --pr <n> --head <sha>) [--round <n>] [--assignee <id>] [--priority <n>] [--note <text>] [--json]";
  if (positional.length > 0) throw new Error(usage);
  if (kind === undefined) throw new Error(usage);
  if (repo === undefined) throw new Error(usage);
  // Throws the same RangeError `enqueue` would, so an order that parses here cannot fail to be written below.
  normalizeEnqueueInput({
    kind: kind as WorkOrderKind,
    repo,
    issue,
    prNumber,
    prHead,
    reviewRound,
    assignee,
    priority,
    handoffNote: note,
  });
  return {
    sub: "create",
    kind: kind as WorkOrderKind,
    repo,
    issue,
    prNumber,
    prHead,
    reviewRound,
    assignee,
    priority,
    note,
    json,
  };
}

function takeValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (!value || value.startsWith("-")) {
    throw new Error(`work orders option ${flag} requires a value`);
  }
  return value;
}

export function parseWorkOrdersArgs(args: readonly string[]): WorkOrdersCommand {
  if (args[0] !== "orders" || !args[1]) {
    throw new Error(USAGE);
  }
  const sub = args[1];
  let json = false;
  let agent: string | undefined;
  let state: WorkOrderState | undefined;
  let repo: string | undefined;
  let lane: WorkOrderLane | undefined;
  let prNumber: number | undefined;
  let prHead: string | undefined;
  let note: string | undefined;
  let root: string | undefined;
  let apply = false;
  let force = false;
  let archive = true;
  let maxDepth: number | undefined;
  let kind: string | undefined;
  let issue: number | undefined;
  let reviewRound: number | undefined;
  let priority: number | undefined;
  const positional: string[] = [];

  for (let i = 2; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      json = true;
    } else if (token === "--apply") {
      apply = true;
    } else if (token === "--force") {
      force = true;
    } else if (token === "--no-archive") {
      archive = false;
    } else if (token === "--max-depth") {
      const n = Number(takeValue(args, i, token));
      if (!Number.isSafeInteger(n) || n < 1) throw new Error("--max-depth must be a positive integer");
      maxDepth = n;
      i += 1;
    } else if (token === "--root") {
      root = takeValue(args, i, token);
      i += 1;
    } else if (token === "--agent" || token === "--assignee") {
      // `--assignee` is the order's own field name; it writes the same value `--agent` does.
      agent = takeValue(args, i, token);
      i += 1;
    } else if (token === "--state") {
      const raw = takeValue(args, i, token);
      if (raw !== "open" && raw !== "claimed" && raw !== "done" && raw !== "dropped") {
        throw new Error(`invalid state "${raw}" (expected open|claimed|done|dropped)`);
      }
      state = raw;
      i += 1;
    } else if (token === "--repo") {
      repo = takeValue(args, i, token);
      i += 1;
    } else if (token === "--lane") {
      const raw = takeValue(args, i, token);
      if (raw !== "work" && raw !== "review") {
        throw new Error(`invalid lane "${raw}" (expected work|review)`);
      }
      lane = raw;
      i += 1;
    } else if (token === "--kind") {
      const raw = takeValue(args, i, token);
      if (raw !== "implement" && raw !== "resolve-review" && raw !== "review") {
        throw new Error(`invalid kind "${raw}" (expected implement|resolve-review|review)`);
      }
      kind = raw;
      i += 1;
    } else if (token === "--issue") {
      const n = Number(takeValue(args, i, token));
      if (!Number.isSafeInteger(n) || n < 1) throw new Error("--issue must be a positive integer");
      issue = n;
      i += 1;
    } else if (token === "--round") {
      const n = Number(takeValue(args, i, token));
      if (!Number.isSafeInteger(n) || n < 0) throw new Error("--round must be a non-negative integer");
      reviewRound = n;
      i += 1;
    } else if (token === "--priority") {
      const n = Number(takeValue(args, i, token));
      if (!Number.isSafeInteger(n)) throw new Error("--priority must be an integer");
      priority = n;
      i += 1;
    } else if (token === "--pr") {
      const n = Number(takeValue(args, i, token));
      if (!Number.isSafeInteger(n) || n < 1) throw new Error("--pr must be a positive integer");
      prNumber = n;
      i += 1;
    } else if (token === "--head") {
      prHead = takeValue(args, i, token);
      i += 1;
    } else if (token === "--note") {
      note = takeValue(args, i, token);
      i += 1;
    } else if (token.startsWith("-")) {
      throw new Error(`unknown work orders option: ${token}`);
    } else {
      positional.push(token);
    }
  }

  switch (sub) {
    case "create":
      return parseCreate(kind, repo, issue, prNumber, prHead, reviewRound, agent, priority, note, positional, json);
    case "list":
      if (positional.length > 0) throw new Error(USAGE);
      return { sub, agent, state, repo, lane, json };
    case "pull":
      if (positional.length > 0 || !agent) throw new Error("usage: anima work orders pull --agent <id> [--lane work|review] [--json]");
      return { sub, agent, lane, json };
    case "claim":
      if (positional.length !== 1 || !agent) throw new Error("usage: anima work orders claim <orderId> --agent <id> [--lane work|review] [--json]");
      return { sub, orderId: positional[0]!, agent, lane, json };
    case "complete":
      if (positional.length !== 1 || !agent) {
        throw new Error("usage: anima work orders complete <orderId> --agent <id> [--pr <number>] [--head <sha>] [--json]");
      }
      return { sub, orderId: positional[0]!, agent, prNumber, prHead, json };
    case "handoff":
      if (positional.length !== 1 || !agent || !note) {
        throw new Error("usage: anima work orders handoff <orderId> --agent <id> --note <text> [--max-depth <n>] [--json]");
      }
      return { sub, orderId: positional[0]!, agent, note, ...(maxDepth !== undefined ? { maxDepth } : {}), json };
    case "drop":
      if (positional.length !== 1) throw new Error("usage: anima work orders drop <orderId> [--note <text>] [--json]");
      return { sub, orderId: positional[0]!, note, json };
    case "cleanup":
      if (positional.length > 0) throw new Error("usage: anima work orders cleanup [--root <dir>] [--apply] [--force] [--no-archive] [--json]");
      return { sub, root, apply, force, archive, json };
    case "stats":
      if (positional.length > 0) throw new Error("usage: anima work orders stats [--json]");
      return { sub, json };
    case "migrate":
      if (positional.length > 0) throw new Error("usage: anima work orders migrate [--apply] [--json]");
      return { sub, apply, json };
    default:
      throw new Error(USAGE);
  }
}

function formatOrder(order: WorkOrder): string {
  const target = order.kind === "implement"
    ? `${order.repo}#${order.issue}`
    : `${order.repo}#PR-${order.prNumber}@${order.prHead ?? "-"}`;
  const who = order.assignee ?? "unassigned";
  const credits = order.credits !== null ? ` credits=${order.credits}` : "";
  return `${order.orderId} [${order.state}] ${order.kind} ${target} assignee=${who} priority=${order.priority} round=${order.reviewRound}${credits}`;
}

/** Execute a parsed `anima work orders` command against `queue` and return printable stdout lines. */
export function runWorkOrdersCommand(queue: WorkOrderQueue, cmd: WorkOrdersCommand): string {
  switch (cmd.sub) {
    case "create": {
      // Idempotent by unique key, exactly as the scan is: an orchestrator that retries a write gets the first order
      // back rather than a duplicate (#917).
      const res = queue.enqueue({
        kind: cmd.kind,
        repo: cmd.repo,
        issue: cmd.issue,
        prNumber: cmd.prNumber,
        prHead: cmd.prHead,
        reviewRound: cmd.reviewRound,
        assignee: cmd.assignee,
        priority: cmd.priority,
        handoffNote: cmd.note,
      });
      if (cmd.json) return JSON.stringify(res, null, 2) + "\n";
      return `${res.created ? "created" : "exists"} ${formatOrder(res.order)}\n`;
    }
    case "list": {
      const orders = queue.list({
        ...(cmd.agent !== undefined ? { assignee: cmd.agent } : {}),
        ...(cmd.state !== undefined ? { state: cmd.state } : {}),
        ...(cmd.repo !== undefined ? { repo: cmd.repo } : {}),
        ...(cmd.lane !== undefined ? { lane: cmd.lane } : {}),
      });
      if (cmd.json) return JSON.stringify({ orders }, null, 2) + "\n";
      return orders.length === 0 ? "No work orders.\n" : orders.map(formatOrder).join("\n") + "\n";
    }
    case "pull": {
      const lane = cmd.lane ?? "work";
      const order = queue.pullAndClaim(cmd.agent, lane);
      if (cmd.json) return JSON.stringify({ order }, null, 2) + "\n";
      return order ? `${formatOrder(order)}\n` : `No open ${lane}-lane orders for ${cmd.agent}.\n`;
    }
    case "claim": {
      const res = queue.claim(cmd.orderId, cmd.agent, cmd.lane);
      if (!res.ok) throw new Error(`claim refused (${res.reason}): ${cmd.orderId}`);
      return cmd.json ? JSON.stringify(res, null, 2) + "\n" : `${formatOrder(res.order)}\n`;
    }
    case "complete": {
      const res = queue.complete(cmd.orderId, cmd.agent, { prNumber: cmd.prNumber, prHead: cmd.prHead });
      if (!res.ok) throw new Error(`complete refused (${res.reason}): ${cmd.orderId}`);
      return cmd.json ? JSON.stringify(res, null, 2) + "\n" : `${formatOrder(res.order)}\n`;
    }
    case "handoff": {
      const res = queue.handoff(cmd.orderId, cmd.agent, cmd.note, {
        ...(cmd.maxDepth !== undefined ? { maxDepth: cmd.maxDepth } : {}),
      });
      if (!res.ok) {
        if (res.reason === "depth-cap-reached" && res.order) {
          return cmd.json
            ? JSON.stringify({ capReached: true, order: res.order }, null, 2) + "\n"
            : `dropped ${res.order.orderId} (handoff depth cap reached)\n`;
        }
        throw new Error(`handoff refused (${res.reason}): ${cmd.orderId}`);
      }
      return cmd.json
        ? JSON.stringify(res, null, 2) + "\n"
        : `dropped ${res.previous.orderId}; opened ${formatOrder(res.next)}\n`;
    }
    case "drop": {
      const res = queue.drop(cmd.orderId, cmd.note);
      if (!res.ok) throw new Error(`drop refused (${res.reason}): ${cmd.orderId}`);
      return cmd.json ? JSON.stringify(res, null, 2) + "\n" : `${formatOrder(res.order)}\n`;
    }
    case "cleanup": {
      const workRootBase = cmd.root ?? process.env.ANIMA_WORK_ROOT ?? join(homedir(), ".anima", "work");
      const res = cleanupFinishedOrderWorktrees({
        queue,
        workRootBase,
        dryRun: !cmd.apply,
        force: cmd.force,
        archiveUnpushed: cmd.archive,
      });
      if (cmd.json) return JSON.stringify({ dryRun: !cmd.apply, force: cmd.force, archive: cmd.archive, ...res }, null, 2) + "\n";
      return `cleanup (${cmd.apply ? "applied" : "dry-run"}): removed=${res.removed.length} archived=${res.archived.length} skipped=${res.skipped.length} errors=${res.errors.length}\n`;
    }
    case "stats": {
      const s = queue.stats();
      if (cmd.json) return JSON.stringify(s, null, 2) + "\n";
      const bucketLine = (name: string, b: { total: number; counts: Record<string, number>; oldestActiveAt: string | null; oldestOpenAt: string | null }) =>
        `  ${name}: total=${b.total} open=${b.counts.open} claimed=${b.counts.claimed} done=${b.counts.done} dropped=${b.counts.dropped} oldestActive=${b.oldestActiveAt ?? "none"} oldestOpen=${b.oldestOpenAt ?? "none"}\n`;
      return `orders: total=${s.total} open=${s.counts.open} claimed=${s.counts.claimed} done=${s.counts.done} dropped=${s.counts.dropped} reclaims=${s.reclaimsTotal} maxDepth=${s.maxHandoffDepth} oldestActive=${s.oldestActiveAt ?? "none"}\n${bucketLine("work", s.lanes.work)}${bucketLine("review", s.lanes.review)}${bucketLine("implement", s.kinds.implement)}${bucketLine("resolve-review", s.kinds["resolve-review"])}${bucketLine("kind:review", s.kinds.review)}`;
    }
    case "migrate":
      throw new Error("migrate requires async execution via runWorkOrdersMigrateCommand");
  }
}

export async function runWorkOrdersMigrateCommand(
  deps: { store: WorkStore; queue: WorkOrderQueue; github: OrderMigrationGitHub },
  cmd: Extract<WorkOrdersCommand, { sub: "migrate" }>,
): Promise<string> {
  const res: MigrateBlockedWorksResult = await migrateBlockedWorksToOrders({
    store: deps.store,
    queue: deps.queue,
    github: deps.github,
    apply: cmd.apply,
  });
  if (cmd.json) return JSON.stringify(res, null, 2) + "\n";
  return `migrate (${res.dryRun ? "dry-run" : "applied"}): inspected=${res.inspected} created=${res.createdOrders.length} archived=${res.archived} skipped=${res.skipped} errors=${res.errors.length}\n`;
}
