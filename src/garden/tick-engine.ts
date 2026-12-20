import { createGardenEvent } from "./events";
import {
  createDecisionOutcome,
  createDecisionRecord,
  createDecisionRecordFailure,
  TICK_DISPATCH_DECISION_KIND,
  type DecisionRecordPayload,
} from "./decision-record";
import type { JsonlGardenEventStore } from "./event-store";
import type { GardenEvent, GardenEventType } from "./events";
import type { GardenHub, WorkTask } from "./hub";
import { runProgrammingLoop, type CommandResult, type ProgrammingLoopResult } from "./programming-loop";

export interface ColonyBudget {
  dailyTokens: number;
  usedToday: number;
  remaining: number;
}

export interface TickReport {
  tasksDispatched: number;
  tasksCompleted: number;
  blockers: string[];
  budgetRemaining: number;
  /** Decision-audit writes that failed during this tick (the actions still ran). */
  auditFailures: number;
  /** Of `auditFailures`, those whose failure event could not be written either. */
  auditLost: number;
}

/** Per-tick tally of audit writes, kept outside the (possibly failing) store. */
interface AuditTally {
  failures: number;
  lost: number;
}

export interface TickEngineOptions {
  hub: GardenHub;
  store: JsonlGardenEventStore;
  interval: number;
  budget: { dailyTokens: number; usedToday?: number };
  runCommand: (command: string) => Promise<CommandResult>;
  costPerTask?: number;
  project?: string;
  now?: () => string;
  id?: () => string;
}

const DEFAULT_VERIFICATION = { command: "bun test" };

/** Events the existing programming loop writes to record an action's outcome. */
const OUTCOME_EVENT_TYPES = new Set<GardenEventType>([
  "VERIFY_RESULT",
  "HANDOFF_WRITTEN",
  "BLOCKER_REPORTED",
]);

export class TickEngine {
  readonly hub: GardenHub;
  readonly store: JsonlGardenEventStore;
  readonly interval: number;

  private dailyTokens: number;
  private usedToday: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: TickEngineOptions) {
    this.hub = options.hub;
    this.store = options.store;
    this.interval = options.interval;
    this.dailyTokens = options.budget.dailyTokens;
    this.usedToday = options.budget.usedToday ?? 0;
  }

  get budget(): ColonyBudget {
    return {
      dailyTokens: this.dailyTokens,
      usedToday: this.usedToday,
      remaining: Math.max(0, this.dailyTokens - this.usedToday),
    };
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.interval);
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<TickReport> {
    const report: TickReport = {
      tasksDispatched: 0,
      tasksCompleted: 0,
      blockers: [],
      budgetRemaining: this.budget.remaining,
      auditFailures: 0,
      auditLost: 0,
    };
    const audit: AuditTally = { failures: 0, lost: 0 };
    const costPerTask = this.options.costPerTask ?? 0;

    for (const agent of this.hub.listAgents()) {
      if (agent.state !== "idle") continue;
      if (this.budget.remaining <= 0) break;

      const options = this.hub.claimableTasks(agent.agentId);
      const task = this.hub.claimTask(agent.agentId);
      if (!task) continue;

      // Claim, execution transition and budget charge stay adjacent: no await
      // between them, so an overlapping tick cannot claim against a budget that
      // has not been charged yet.
      task.status = "executing";
      report.tasksDispatched += 1;
      this.usedToday += costPerTask;

      const decision = await this.recordDecision(audit, agent.agentId, agent.instanceId, task, options);

      let result: ProgrammingLoopResult;
      try {
        result = await this.dispatch(agent.agentId, agent.instanceId, task);
        if (result.status === "DONE") {
          report.tasksCompleted += 1;
          await this.hub.reportResult(task.id, { status: "done", events: result.events });
        } else {
          if (result.blocker) report.blockers.push(result.blocker);
          await this.hub.reportResult(task.id, {
            status: "blocked",
            events: result.events,
            blocker: result.blocker,
          });
        }
      } catch (error) {
        // The action path threw before the decision could be linked to a
        // result. Record what happened so the decision does not stay
        // `pending` (indistinguishable from an in-flight decision), then let
        // the error leave `tick()` as before.
        await this.recordErrorOutcome(audit, agent.agentId, agent.instanceId, task, decision, error);
        // The report fields are not returned on this path, so surface a lost
        // write here rather than letting the throw swallow it.
        this.warnAuditLoss(audit);
        throw error;
      }
      await this.recordOutcome(audit, agent.agentId, agent.instanceId, task, decision, result);
    }

    report.auditFailures = audit.failures;
    report.auditLost = audit.lost;
    this.warnAuditLoss(audit);
    report.budgetRemaining = this.budget.remaining;
    await this.emitTickAction(report);
    return report;
  }

  private async dispatch(agentId: string, instanceId: string, task: WorkTask): Promise<ProgrammingLoopResult> {
    return runProgrammingLoop({
      goal: task.goal,
      agentId,
      instanceId,
      project: task.project,
      runtime: "hub",
      store: this.store,
      verification: task.verification ?? DEFAULT_VERIFICATION,
      runCommand: this.options.runCommand,
      now: this.options.now,
      id: this.options.id,
    });
  }

  /** Records the dispatch choice before the action runs. A recording failure is
   * surfaced as an event and never changes the decision or the action's outcome. */
  private async recordDecision(
    audit: AuditTally,
    agentId: string,
    instanceId: string,
    task: WorkTask,
    options: WorkTask[],
  ): Promise<DecisionRecordPayload | null> {
    const now = this.options.now ?? (() => new Date().toISOString());
    const nextId = this.options.id ?? (() => crypto.randomUUID());
    const decisionId = nextId();
    const alternatives = options
      .filter((candidate) => candidate.id !== task.id)
      .map((candidate) => candidate.id);
    const payload: DecisionRecordPayload = {
      decisionId,
      decisionKind: TICK_DISPATCH_DECISION_KIND,
      agentId,
      chosen: task.id,
      alternatives,
      rationale: [
        `agent ${agentId} is idle and ${task.id} is the first queued task it may claim`,
        ` (action class ${task.actionClass ?? "code-change"} allowed at its autonomy level)`,
        alternatives.length > 0
          ? `; ${alternatives.length} other claimable task(s) deferred: ${alternatives.join(", ")}`
          : "; no other task was claimable",
      ].join(""),
      expected: "done",
      actionRef: task.id,
    };
    const written = await this.appendAudit(audit, () => createDecisionRecord({
      id: decisionId,
      timestamp: now(),
      agentId,
      instanceId,
      project: task.project,
      chosen: payload.chosen,
      alternatives: payload.alternatives,
      rationale: payload.rationale,
      expected: payload.expected,
      actionRef: payload.actionRef,
      decisionKind: payload.decisionKind,
      evidence: [
        { kind: "observation", ref: `hub:claimable:${agentId}`, summary: `claimable=${options.length}` },
        { kind: "observation", ref: `hub:task:${task.id}`, summary: `status=${task.status}` },
      ],
    }), {
      agentId,
      instanceId,
      project: task.project,
      decisionId,
      actionRef: task.id,
    });
    return written ? payload : null;
  }

  /** Links the outcome recorded by the existing event path back to the decision. */
  private async recordOutcome(
    audit: AuditTally,
    agentId: string,
    instanceId: string,
    task: WorkTask,
    decision: DecisionRecordPayload | null,
    result: { status: "DONE" | "BLOCKED"; events: GardenEvent[] },
  ): Promise<void> {
    if (!decision) return;
    const now = this.options.now ?? (() => new Date().toISOString());
    const nextId = this.options.id ?? (() => crypto.randomUUID());
    const actual = result.status === "DONE" ? "done" : "blocked";
    const outcomeEventIds = result.events
      .filter((event) => OUTCOME_EVENT_TYPES.has(event.type))
      .map((event) => event.id);
    await this.appendAudit(audit, () => createDecisionOutcome({
      id: nextId(),
      timestamp: now(),
      agentId,
      instanceId,
      project: task.project,
      decisionId: decision.decisionId,
      actionRef: decision.actionRef,
      expected: decision.expected,
      actual,
      outcomeEventIds,
    }), {
      agentId,
      instanceId,
      project: task.project,
      decisionId: decision.decisionId,
      actionRef: decision.actionRef,
    });
  }

  /** Records that the action path threw, so a decision with a written record
   * never reads as `pending` forever. The error text is the evidence; the
   * original exception still leaves `tick()` from the caller. */
  private async recordErrorOutcome(
    audit: AuditTally,
    agentId: string,
    instanceId: string,
    task: WorkTask,
    decision: DecisionRecordPayload | null,
    error: unknown,
  ): Promise<void> {
    if (!decision) return;
    const now = this.options.now ?? (() => new Date().toISOString());
    const nextId = this.options.id ?? (() => crypto.randomUUID());
    await this.appendAudit(audit, () => createDecisionOutcome({
      id: nextId(),
      timestamp: now(),
      agentId,
      instanceId,
      project: task.project,
      decisionId: decision.decisionId,
      actionRef: decision.actionRef,
      expected: decision.expected,
      actual: "error",
      error: errorText(error),
      outcomeEventIds: [],
    }), {
      agentId,
      instanceId,
      project: task.project,
      decisionId: decision.decisionId,
      actionRef: decision.actionRef,
    });
  }

  /** Writes one audit event and, on failure, surfaces it as
   * `DECISION_RECORD_FAILED` (or counts the loss when the sink is dead).
   * Returns false when the audit event itself could not be written. */
  private async appendAudit(
    audit: AuditTally,
    build: () => GardenEvent,
    failure: {
      agentId: string;
      instanceId: string;
      project: string;
      decisionId: string;
      actionRef: string;
    },
  ): Promise<boolean> {
    try {
      // Built inside the try: validation errors are audit failures, not tick failures.
      await this.store.append(build());
      return true;
    } catch (error) {
      audit.failures += 1;
      const now = this.options.now ?? (() => new Date().toISOString());
      const nextId = this.options.id ?? (() => crypto.randomUUID());
      let surfaced = false;
      try {
        surfaced = await this.surface(createDecisionRecordFailure({
          id: nextId(),
          timestamp: now(),
          ...failure,
          error: errorText(error),
        }));
      } catch {
        surfaced = false;
      }
      if (!surfaced) audit.lost += 1;
      return false;
    }
  }

  /** When the audit sink itself is unavailable, the loss is reported outside it. */
  private warnAuditLoss(audit: AuditTally): void {
    if (audit.lost === 0) return;
    console.warn(
      `[garden] decision audit write lost for ${audit.lost} record(s); the tick's actions were unaffected`,
    );
  }

  /** Best-effort failure event: a second failure must not break the tick.
   * Returns false when the event could not be written, so the caller can
   * report the loss outside the failed sink. */
  private async surface(event: GardenEvent): Promise<boolean> {
    try {
      await this.store.append(event);
      return true;
    } catch {
      // The record could not be written at all; the decision and action still stand.
      return false;
    }
  }

  private async emitTickAction(report: TickReport): Promise<void> {
    const now = this.options.now ?? (() => new Date().toISOString());
    const nextId = this.options.id ?? (() => crypto.randomUUID());
    await this.store.append(createGardenEvent({
      id: nextId(),
      type: "TICK_ACTION",
      timestamp: now(),
      agentId: "garden-hub",
      instanceId: "garden-hub",
      runtime: "hub",
      project: this.options.project ?? "garden",
      payload: { ...report, blockers: [...report.blockers] },
      confidence: "high",
    }));
  }
}

/** Audit events reject blank strings, so a blank error message gets a placeholder. */
function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message || error.name : String(error);
  return text.trim() ? text : "unknown error";
}
