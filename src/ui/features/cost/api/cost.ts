import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { Database } from "bun:sqlite";
import { CostReporter } from "../../../../cost/reporter";
import { json } from "../../../utils/http";


/** How long a read waits for the writer's lock before answering 503. */
export const COST_BUSY_TIMEOUT_MS = Number(process.env.ANIMA_COST_BUSY_TIMEOUT_MS ?? 2000);

export function handleCost(req: Request): Response {
  const url = new URL(req.url);
  const since = url.searchParams.get("since") ?? undefined;
  const until = url.searchParams.get("until") ?? undefined;
  const agentId = url.searchParams.get("agent") ?? undefined;

  const dbPath = process.env.ANIMA_COST_DB ?? join(homedir(), ".anima", "cost.db");
  if (!existsSync(dbPath)) {
    return json({ summary: null, byModel: [], byAgent: [], byProvider: [], message: "No cost data yet" });
  }

  const db = new Database(dbPath, { readonly: true });
  try {
    // The writer keeps the database in journal_mode=delete, so a read that overlaps a commit
    // fails at once with SQLITE_BUSY unless it waits for the lock.
    db.run(`PRAGMA busy_timeout=${COST_BUSY_TIMEOUT_MS}`);
    const reporter = new CostReporter(db);
    const filter = { since, until, agentId };

    // summary and the breakdowns are the v2 report (calls counted from parents);
    // rows from before call records existed are reported apart in `legacy`.
    return json({
      summary: reporter.summary(filter),
      byModel: reporter.byModel(filter),
      byAgent: reporter.byAgent(filter),
      byProvider: reporter.byProvider(filter),
      legacy: reporter.legacy(filter),
    });
  } catch (error) {
    if (error instanceof RangeError) return json({ error: error.message }, 400);
    // Still locked after the wait: a retryable 503, not a 500.
    if ((error as { code?: string })?.code === "SQLITE_BUSY") {
      return json({ error: "cost database is busy, retry" }, 503);
    }
    throw error;
  } finally {
    db.close();
  }
}
