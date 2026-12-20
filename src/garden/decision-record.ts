import { createGardenEvent, validateDecisionPayload, type GardenEvent } from "./events";

/**
 * Pilot (#744): record the orient/decide step at one existing decision point.
 *
 * Decision point: the garden tick engine's task dispatch (`TickEngine.tick`),
 * where an idle agent picks the next claimable task. The record is additive: it
 * does not change how the choice is made. The store is the existing garden JSONL
 * event log (`JsonlGardenEventStore`), so records are durable, human readable and
 * need no viewer. The action link is the task id; the outcome link is a
 * `DECISION_OUTCOME` event that points at the ids of the existing outcome events
 * (`VERIFY_RESULT` / `HANDOFF_WRITTEN` / `BLOCKER_REPORTED`).
 *
 * Reuse note: Jev `choice` (`packages/identity-runtime/src/jev-choice.ts`) is a
 * remote TypeSafe transport for classifying a query through `api.typesafe.ai`.
 * It returns a `{ choice, confidence, probabilities }` answer but keeps no
 * record, needs an API key and network access, and applies to text classification,
 * not to an in-process queue ordering. It is therefore not reused; the smallest
 * existing typed record (`GardenEvent`, already the home of tick actions) is used
 * instead. See `docs/decision-record-pilot.md`.
 */

export const TICK_DISPATCH_DECISION_KIND = "garden-tick-dispatch";

export interface DecisionRecordPayload {
  /** Stable id of this decision record; equals the event id. */
  decisionId: string;
  decisionKind: string;
  agentId: string;
  /** The option taken. */
  chosen: string;
  /** The other options that were considered at decision time. */
  alternatives: string[];
  /** Why the chosen option was taken, in one defensible sentence. */
  rationale: string;
  /** What the decision is expected to produce. */
  expected: string;
  /** Id of the action this decision triggered (the dispatched task). */
  actionRef: string;
}

export interface DecisionOutcomePayload {
  decisionId: string;
  actionRef: string;
  expected: string;
  actual: string;
  /** Why the action path threw, when `actual` is `"error"`. */
  error?: string;
  /** Ids of the existing outcome events that justify `actual`. */
  outcomeEventIds: string[];
}

export interface DecisionRecordFailurePayload {
  decisionId: string;
  actionRef: string;
  error: string;
}

export interface CreateDecisionRecordInput {
  id: string;
  timestamp: string;
  agentId: string;
  instanceId: string;
  project: string;
  chosen: string;
  alternatives: string[];
  rationale: string;
  expected: string;
  actionRef: string;
  decisionKind?: string;
  evidence?: GardenEvent["evidence"];
}

export function createDecisionRecord(input: CreateDecisionRecordInput): GardenEvent<DecisionRecordPayload> {
  return createGardenEvent({
    id: input.id,
    type: "DECISION_RECORDED",
    timestamp: input.timestamp,
    agentId: input.agentId,
    instanceId: input.instanceId,
    runtime: "hub",
    project: input.project,
    payload: {
      decisionId: input.id,
      decisionKind: input.decisionKind ?? TICK_DISPATCH_DECISION_KIND,
      agentId: input.agentId,
      chosen: input.chosen,
      alternatives: [...input.alternatives],
      rationale: input.rationale,
      expected: input.expected,
      actionRef: input.actionRef,
    },
    evidence: input.evidence,
    confidence: "high",
  });
}

export interface CreateDecisionOutcomeInput {
  id: string;
  timestamp: string;
  agentId: string;
  instanceId: string;
  project: string;
  decisionId: string;
  actionRef: string;
  expected: string;
  actual: string;
  error?: string;
  outcomeEventIds: string[];
}

export function createDecisionOutcome(input: CreateDecisionOutcomeInput): GardenEvent<DecisionOutcomePayload> {
  return createGardenEvent({
    id: input.id,
    type: "DECISION_OUTCOME",
    timestamp: input.timestamp,
    agentId: input.agentId,
    instanceId: input.instanceId,
    runtime: "hub",
    project: input.project,
    payload: {
      decisionId: input.decisionId,
      actionRef: input.actionRef,
      expected: input.expected,
      actual: input.actual,
      ...(input.error === undefined ? {} : { error: input.error }),
      outcomeEventIds: [...input.outcomeEventIds],
    },
    confidence: "high",
  });
}

export interface CreateDecisionRecordFailureInput {
  id: string;
  timestamp: string;
  agentId: string;
  instanceId: string;
  project: string;
  decisionId: string;
  actionRef: string;
  error: string;
}

export function createDecisionRecordFailure(
  input: CreateDecisionRecordFailureInput,
): GardenEvent<DecisionRecordFailurePayload> {
  return createGardenEvent({
    id: input.id,
    type: "DECISION_RECORD_FAILED",
    timestamp: input.timestamp,
    agentId: input.agentId,
    instanceId: input.instanceId,
    runtime: "hub",
    project: input.project,
    payload: {
      decisionId: input.decisionId,
      actionRef: input.actionRef,
      error: input.error,
    },
    confidence: "high",
  });
}

export interface DecisionReportRow {
  decisionId: string;
  decisionKind: string;
  agentId: string;
  chosen: string;
  alternatives: string[];
  rationale: string;
  expected: string;
  actionRef: string;
  project: string;
  actual: string | null;
  /** Why the action path threw, when `actual` is `"error"`. */
  outcomeError: string | null;
  matchesExpectation: boolean | null;
  outcomeEventIds: string[];
  /** True when more than one outcome row claims this decision. */
  duplicateOutcome: boolean;
}

/** A row in the log that could not be used as audit evidence, with the reason. */
export interface DecisionReportIssue {
  kind: "invalid-record" | "invalid-outcome" | "unlinked-outcome" | "duplicate-outcome";
  decisionId: string;
  detail: string;
}

export interface DecisionReport {
  rows: DecisionReportRow[];
  issues: DecisionReportIssue[];
  totals: {
    decisions: number;
    withOutcome: number;
    matched: number;
    mismatched: number;
    /** Decisions whose action has no usable outcome row yet. */
    pending: number;
    /** Audit rows rejected at the read boundary (incomplete or malformed). */
    invalid: number;
    /** `DECISION_RECORD_FAILED` rows: the audit write itself was lost. */
    recordFailures: number;
    duplicateOutcomes: number;
    /** Mean JSONL bytes a decision costs (record plus outcome link). */
    bytesPerDecision: number;
  };
}

/**
 * Reads the pilot window off the existing event log and pairs decisions with
 * outcomes. A malformed or incomplete audit row is reported as an issue rather
 * than thrown, so one bad decision-audit line cannot hide the rest of the
 * window. Only decision-audit lines that parse as JSON get this treatment; any
 * other malformed line (or a truncated one) still makes the store read throw.
 */
export function buildDecisionReport(events: GardenEvent[]): DecisionReport {
  const issues: DecisionReportIssue[] = [];
  const records: GardenEvent<DecisionRecordPayload>[] = [];
  for (const event of events) {
    if (event.type !== "DECISION_RECORDED") continue;
    try {
      validateEnvelope(event);
      validateDecisionPayload("DECISION_RECORDED", event.payload);
      records.push(event as GardenEvent<DecisionRecordPayload>);
    } catch (error) {
      issues.push({
        kind: "invalid-record",
        decisionId: decisionIdOf(event),
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const recordByDecisionId = new Map(records.map((event) => [event.payload.decisionId, event]));
  const outcomes = new Map<string, GardenEvent<DecisionOutcomePayload>[]>();
  for (const event of events) {
    if (event.type !== "DECISION_OUTCOME") continue;
    try {
      validateEnvelope(event);
      validateDecisionPayload("DECISION_OUTCOME", event.payload);
    } catch (error) {
      issues.push({
        kind: "invalid-outcome",
        decisionId: decisionIdOf(event),
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const outcomeEvent = event as GardenEvent<DecisionOutcomePayload>;
    const payload = outcomeEvent.payload;
    const record = recordByDecisionId.get(payload.decisionId);
    if (!record) {
      issues.push({
        kind: "unlinked-outcome",
        decisionId: payload.decisionId,
        detail: `no DECISION_RECORDED row for ${payload.decisionId}`,
      });
      continue;
    }
    const linkProblem = checkOutcomeLink(outcomeEvent, payload, record);
    if (linkProblem) {
      issues.push({ kind: "unlinked-outcome", decisionId: payload.decisionId, detail: linkProblem });
      continue;
    }
    const bucket = outcomes.get(payload.decisionId) ?? [];
    bucket.push(outcomeEvent);
    outcomes.set(payload.decisionId, bucket);
  }

  const rows: DecisionReportRow[] = records.map((event) => {
    const payload = event.payload;
    const bucket = outcomes.get(payload.decisionId) ?? [];
    const outcome = bucket[0];
    const duplicateOutcome = bucket.length > 1;
    if (duplicateOutcome) {
      issues.push({
        kind: "duplicate-outcome",
        decisionId: payload.decisionId,
        detail: `${bucket.length} DECISION_OUTCOME rows claim ${payload.decisionId}; using ${outcome.id}`,
      });
    }
    const actual = outcome ? outcome.payload.actual : null;
    return {
      decisionId: payload.decisionId,
      decisionKind: payload.decisionKind,
      agentId: payload.agentId,
      chosen: payload.chosen,
      alternatives: [...(payload.alternatives ?? [])],
      rationale: payload.rationale,
      expected: payload.expected,
      actionRef: payload.actionRef,
      project: event.project,
      actual,
      outcomeError: outcome?.payload.error ?? null,
      matchesExpectation: actual === null ? null : actual === payload.expected,
      // Tolerant read: a legacy or bypassed row without the array must not
      // throw away the rest of the window (validation normally reports it above).
      outcomeEventIds: Array.isArray(outcome?.payload.outcomeEventIds)
        ? [...outcome.payload.outcomeEventIds]
        : [],
      duplicateOutcome,
    };
  });

  const withOutcome = rows.filter((row) => row.actual !== null).length;
  const matched = rows.filter((row) => row.matchesExpectation === true).length;
  // Cost per accepted decision: its record row plus the outcome row used for it.
  // Rejected rows are not counted.
  const encoder = new TextEncoder();
  const lineBytes = (event: GardenEvent) => encoder.encode(JSON.stringify(event) + "\n").length;
  let bytes = 0;
  for (const event of records) {
    bytes += lineBytes(event);
    const used = outcomes.get(event.payload.decisionId)?.[0];
    if (used) bytes += lineBytes(used);
  }
  const denominator = rows.length;

  return {
    rows,
    issues,
    totals: {
      decisions: rows.length,
      withOutcome,
      matched,
      mismatched: withOutcome - matched,
      pending: rows.length - withOutcome,
      invalid: issues.filter((issue) => issue.kind === "invalid-record" || issue.kind === "invalid-outcome").length,
      recordFailures: events.filter((event) => event.type === "DECISION_RECORD_FAILED").length,
      duplicateOutcomes: rows.filter((row) => row.duplicateOutcome).length,
      bytesPerDecision: denominator === 0 ? 0 : Math.round(bytes / denominator),
    },
  };
}

function decisionIdOf(event: GardenEvent): string {
  const payload = event.payload as { decisionId?: unknown } | null;
  if (payload && typeof payload === "object" && typeof payload.decisionId === "string") {
    return payload.decisionId;
  }
  return event.id;
}

/** Audit rows carried through the tolerant read may lack envelope fields. */
function validateEnvelope(event: GardenEvent): void {
  for (const field of ["id", "project", "agentId"] as const) {
    const value = (event as unknown as Record<string, unknown>)[field];
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`audit row has no ${field}`);
    }
  }
}

function checkOutcomeLink(
  outcome: GardenEvent<DecisionOutcomePayload>,
  payload: DecisionOutcomePayload,
  record: GardenEvent<DecisionRecordPayload>,
): string | null {
  if (outcome.project !== record.project) {
    return `outcome project ${outcome.project} does not match decision project ${record.project}`;
  }
  if (payload.actionRef !== record.payload.actionRef) {
    return `outcome actionRef ${payload.actionRef} does not match decision actionRef ${record.payload.actionRef}`;
  }
  if (outcome.agentId !== record.payload.agentId) {
    return `outcome agentId ${outcome.agentId} does not match decision agentId ${record.payload.agentId}`;
  }
  return null;
}

/** Renders the pilot report as plain text for an operator reading existing tools. */
export function renderDecisionReport(report: DecisionReport): string {
  const lines = [
    `decisions=${report.totals.decisions} withOutcome=${report.totals.withOutcome} ` +
      `matched=${report.totals.matched} mismatched=${report.totals.mismatched} ` +
      `pending=${report.totals.pending} invalid=${report.totals.invalid} ` +
      `recordFailures=${report.totals.recordFailures} duplicateOutcomes=${report.totals.duplicateOutcomes} ` +
      `bytesPerDecision=${report.totals.bytesPerDecision}`,
  ];
  for (const row of report.rows) {
    lines.push(
      `${row.decisionId} ${row.decisionKind} chosen=${row.chosen} expected=${row.expected} ` +
        `actual=${row.actual ?? "no-outcome-recorded"} match=${row.matchesExpectation === null ? "unknown" : String(row.matchesExpectation)}` +
        `${row.outcomeError ? ` error=${row.outcomeError}` : ""}` +
        `${row.duplicateOutcome ? " duplicate-outcome" : ""}`,
    );
    lines.push(`  rationale: ${row.rationale}`);
  }
  for (const issue of report.issues) {
    lines.push(`issue ${issue.kind} ${issue.decisionId}: ${issue.detail}`);
  }
  return lines.join("\n");
}
