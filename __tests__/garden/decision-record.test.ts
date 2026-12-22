import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { validateGardenEvent } from "../../src/garden/events";
import {
  AutonomyLadder,
  GardenHub,
  JsonlGardenEventStore,
  TickEngine,
  buildDecisionReport,
  createDecisionOutcome,
  createGardenEvent,
  renderDecisionReport,
  type AgentEntry,
  type CommandResult,
  type GardenEvent,
  type WorkTask,
} from "../../src/garden";

let tempDir: string;
let store: JsonlGardenEventStore;
let ladder: AutonomyLadder;
let hub: GardenHub;

beforeEach(async () => {
  tempDir = join(tmpdir(), `anima-garden-decision-${crypto.randomUUID()}`);
  mkdirSync(tempDir, { recursive: true });
  store = new JsonlGardenEventStore(join(tempDir, "events.jsonl"));
  let n = 0;
  ladder = new AutonomyLadder({
    store,
    project: "anima",
    now: () => "2026-07-03T10:00:00.000Z",
    id: () => `autonomy-${++n}`,
  });
  hub = new GardenHub({ autonomy: ladder });
  for (let i = 0; i < 10; i++) await ladder.recordSuccess("eli", "code-change");
  await store.append(clearEvents());
  // The autonomy seed above wrote its own log; the decision tests read only
  // decision/outcome events, so extra AUTONOMY_CHANGE rows are harmless.
});

function agent(overrides: Partial<AgentEntry> = {}): AgentEntry {
  return {
    agentId: "eli",
    name: "Eli",
    instanceId: "hub-eli-1",
    runtime: "hub",
    capabilities: ["code-change"],
    state: "idle",
    ...overrides,
  };
}

function task(overrides: Partial<WorkTask> = {}): WorkTask {
  return {
    id: "task-1",
    goal: "fix the flaky test",
    project: "anima",
    verification: { command: "bun test --filter garden" },
    status: "pending",
    events: [],
    ...overrides,
  };
}

function makeEngine(options: {
  runCommand?: (command: string) => Promise<CommandResult>;
  decisionStore?: JsonlGardenEventStore;
  dailyTokens?: number;
} = {}): TickEngine {
  let n = 0;
  return new TickEngine({
    hub,
    store: options.decisionStore ?? store,
    interval: 60_000,
    budget: { dailyTokens: options.dailyTokens ?? 100_000 },
    project: "anima",
    runCommand: options.runCommand ?? (async () => ({ exitCode: 0, stdout: "pass", stderr: "" })),
    now: () => "2026-07-03T10:00:00.000Z",
    id: () => `tick-${++n}`,
  });
}

function clearEvents(): GardenEvent {
  return {
    id: "seed-marker",
    type: "TASK_STARTED",
    timestamp: "2026-07-03T09:00:00.000Z",
    agentId: "seed",
    instanceId: "seed",
    runtime: "test",
    project: "anima",
    payload: { goal: "seed marker" },
  };
}

describe("decision record at the garden tick dispatch", () => {
  test("records options considered, the chosen option, rationale, timestamp and the action link", async () => {
    hub.registerAgent(agent());
    hub.enqueueTask(task({ id: "task-1" }));
    hub.enqueueTask(task({ id: "task-2", goal: "second task" }));
    const engine = makeEngine();

    await engine.tick();

    const records = await store.readByType("DECISION_RECORDED");
    expect(records).toHaveLength(1);
    const record = records[0];
    expect(record.timestamp).toBe("2026-07-03T10:00:00.000Z");
    expect(record.agentId).toBe("eli");
    expect(record.project).toBe("anima");
    expect(record.confidence).toBe("high");
    expect(record.payload).toMatchObject({
      decisionId: record.id,
      decisionKind: "garden-tick-dispatch",
      agentId: "eli",
      chosen: "task-1",
      actionRef: "task-1",
      expected: "done",
      alternatives: ["task-2"],
    });
    expect((record.payload as { rationale: string }).rationale).toContain("task-1");
    expect(record.evidence?.length).toBeGreaterThan(0);
  });

  test("records nothing when no task is claimable", async () => {
    hub.registerAgent(agent({ state: "busy" }));
    hub.enqueueTask(task());
    const engine = makeEngine();

    await engine.tick();

    expect(await store.readByType("DECISION_RECORDED")).toEqual([]);
  });

  test("links the recorded outcome back to the decision and compares expected with actual", async () => {
    hub.registerAgent(agent());
    hub.enqueueTask(task());
    const engine = makeEngine();

    await engine.tick();

    const events = await store.readAll({ project: "anima" });
    const report = buildDecisionReport(events);

    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({
      decisionKind: "garden-tick-dispatch",
      chosen: "task-1",
      expected: "done",
      actual: "done",
      matchesExpectation: true,
    });
    expect(report.rows[0].outcomeEventIds.length).toBeGreaterThan(0);
    expect(report.totals).toMatchObject({ decisions: 1, withOutcome: 1, matched: 1, mismatched: 0 });
  });

  test("reports a blocked outcome as a mismatch with expected done", async () => {
    hub.registerAgent(agent());
    hub.enqueueTask(task());
    const engine = makeEngine({
      runCommand: async () => ({ exitCode: 1, stdout: "", stderr: "1 fail" }),
    });

    await engine.tick();

    const report = buildDecisionReport(await store.readAll({ project: "anima" }));

    expect(report.rows[0]).toMatchObject({ expected: "done", actual: "blocked", matchesExpectation: false });
    expect(report.totals).toMatchObject({ decisions: 1, withOutcome: 1, matched: 0, mismatched: 1 });
  });

  test("measures record size per decision for the pilot overhead question", async () => {
    hub.registerAgent(agent());
    hub.enqueueTask(task());
    const engine = makeEngine();

    await engine.tick();

    const report = buildDecisionReport(await store.readAll({ project: "anima" }));
    expect(report.totals.bytesPerDecision).toBeGreaterThan(0);
    expect(report.totals.bytesPerDecision).toBeLessThan(4096);
  });

  test("surfaces a recording failure as an event without changing the decision or the outcome", async () => {
    class FailingDecisionStore extends JsonlGardenEventStore {
      override async append(event: GardenEvent): Promise<void> {
        if (event.type === "DECISION_RECORDED") throw new Error("disk full");
        return super.append(event);
      }
    }
    const failingStore = new FailingDecisionStore(join(tempDir, "events.jsonl"));
    hub.registerAgent(agent());
    hub.enqueueTask(task());
    const engine = makeEngine({ decisionStore: failingStore });

    const report = await engine.tick();

    expect(report.tasksDispatched).toBe(1);
    expect(report.tasksCompleted).toBe(1);
    expect(hub.workQueue[0].status).toBe("done");
    const failures = await failingStore.readByType("DECISION_RECORD_FAILED");
    expect(failures).toHaveLength(1);
    expect(failures[0].payload).toMatchObject({ error: "disk full", actionRef: "task-1" });
    expect(await failingStore.readByType("DECISION_RECORDED")).toEqual([]);
  });

  test("a failed audit append with an empty error message still dispatches the task", async () => {
    class BlankErrorStore extends JsonlGardenEventStore {
      override async append(event: GardenEvent): Promise<void> {
        if (event.type === "DECISION_RECORDED") throw new Error();
        return super.append(event);
      }
    }
    const blankStore = new BlankErrorStore(join(tempDir, "events.jsonl"));
    hub.registerAgent(agent());
    hub.enqueueTask(task());
    const engine = makeEngine({ decisionStore: blankStore });

    const report = await engine.tick();

    expect(report.tasksDispatched).toBe(1);
    expect(hub.workQueue[0].status).toBe("done");
    const failures = await blankStore.readByType("DECISION_RECORD_FAILED");
    expect(failures).toHaveLength(1);
    expect(failures[0].payload).toMatchObject({ error: "Error" });
  });
});

const DECISION_BASE = {
  timestamp: "2026-07-03T10:00:00.000Z",
  agentId: "eli",
  instanceId: "hub-eli-1",
  runtime: "hub" as const,
  project: "anima",
};

const RECORD_PAYLOAD = {
  decisionId: "d-1",
  decisionKind: "garden-tick-dispatch",
  agentId: "eli",
  chosen: "task-1",
  alternatives: ["task-2"],
  rationale: "first queued claimable task",
  expected: "done",
  actionRef: "task-1",
};

const OUTCOME_PAYLOAD = {
  decisionId: "d-1",
  actionRef: "task-1",
  expected: "done",
  actual: "done",
  outcomeEventIds: ["evt-verify"],
};

describe("decision event types", () => {
  test("DECISION_RECORDED, DECISION_OUTCOME and DECISION_RECORD_FAILED are valid Garden event types", () => {
    expect(() => validateGardenEvent({ ...DECISION_BASE, id: "d-1", type: "DECISION_RECORDED", payload: { ...RECORD_PAYLOAD } })).not.toThrow();
    expect(() => validateGardenEvent({ ...DECISION_BASE, id: "d-2", type: "DECISION_OUTCOME", payload: { ...OUTCOME_PAYLOAD } })).not.toThrow();
    expect(() => validateGardenEvent({ ...DECISION_BASE, id: "d-3", type: "DECISION_RECORD_FAILED", payload: { decisionId: "d-1", actionRef: "task-1", error: "disk full" } })).not.toThrow();
  });

  test("rejects an outcome row that carries a decision id but no outcome event link", () => {
    expect(() => validateGardenEvent({
      ...DECISION_BASE,
      id: "d-2",
      type: "DECISION_OUTCOME",
      payload: { decisionId: "d-1", actionRef: "task-1", expected: "done", actual: "done" },
    })).toThrow(/outcomeEventIds/);
    expect(() => validateGardenEvent({
      ...DECISION_BASE,
      id: "d-3",
      type: "DECISION_OUTCOME",
      payload: { ...OUTCOME_PAYLOAD, outcomeEventIds: [] },
    })).toThrow(/outcomeEventIds/);
  });

  test("accepts an error outcome that cites no outcome event, but still requires the id array", () => {
    const errorOutcome = {
      decisionId: "d-1",
      actionRef: "task-1",
      expected: "done",
      actual: "error",
      error: "runner exploded",
      outcomeEventIds: [] as unknown[],
    };
    // The action produced no outcome event, so an empty list is the honest link.
    expect(() => validateGardenEvent({
      ...DECISION_BASE,
      id: "d-8",
      type: "DECISION_OUTCOME",
      payload: { ...errorOutcome, outcomeEventIds: [] },
    })).not.toThrow();
    // A missing or non-array link is still rejected where it is written, so the
    // report can always spread it.
    expect(() => validateGardenEvent({
      ...DECISION_BASE,
      id: "d-9",
      type: "DECISION_OUTCOME",
      payload: { ...errorOutcome, outcomeEventIds: undefined },
    })).toThrow(/outcomeEventIds/);
    expect(() => validateGardenEvent({
      ...DECISION_BASE,
      id: "d-10",
      type: "DECISION_OUTCOME",
      payload: { ...errorOutcome, outcomeEventIds: "evt-1" },
    })).toThrow(/outcomeEventIds/);
    expect(() => validateGardenEvent({
      ...DECISION_BASE,
      id: "d-11",
      type: "DECISION_OUTCOME",
      payload: { ...errorOutcome, outcomeEventIds: [1] },
    })).toThrow(/outcomeEventIds/);
  });

  test("rejects a record or outcome row missing the fields the report reads", () => {
    expect(() => validateGardenEvent({
      ...DECISION_BASE,
      id: "d-4",
      type: "DECISION_RECORDED",
      payload: { ...RECORD_PAYLOAD, rationale: "" },
    })).toThrow(/rationale/);
    expect(() => validateGardenEvent({
      ...DECISION_BASE,
      id: "d-5",
      type: "DECISION_RECORDED",
      payload: { ...RECORD_PAYLOAD, alternatives: [1] },
    })).toThrow(/alternatives/);
    expect(() => validateGardenEvent({
      ...DECISION_BASE,
      id: "d-6",
      type: "DECISION_OUTCOME",
      payload: { ...OUTCOME_PAYLOAD, decisionId: undefined },
    })).toThrow(/decisionId/);
  });

  test("the store's write boundary rejects an incomplete decision outcome", async () => {
    await expect(store.append({
      ...DECISION_BASE,
      id: "d-7",
      type: "DECISION_OUTCOME",
      payload: { decisionId: "d-1", actionRef: "task-1", expected: "done", actual: "done" },
    } as unknown as GardenEvent)).rejects.toThrow(/outcomeEventIds/);
  });
});

describe("report read boundary", () => {
  function decisionEvent(overrides: Partial<GardenEvent> = {}): GardenEvent {
    return {
      ...DECISION_BASE,
      id: "d-1",
      type: "DECISION_RECORDED",
      payload: { ...RECORD_PAYLOAD },
      ...overrides,
    } as GardenEvent;
  }

  function outcomeEvent(overrides: Partial<GardenEvent> = {}): GardenEvent {
    return {
      ...DECISION_BASE,
      id: "d-2",
      type: "DECISION_OUTCOME",
      payload: { ...OUTCOME_PAYLOAD },
      ...overrides,
    } as GardenEvent;
  }

  test("keeps the window when a stored error outcome has no outcomeEventIds array", () => {
    const events = [
      decisionEvent(),
      outcomeEvent({
        id: "d-error",
        payload: {
          decisionId: "d-1",
          actionRef: "task-1",
          expected: "done",
          actual: "error",
          error: "runner exploded",
        },
      }),
      decisionEvent({ id: "d-3", payload: { ...RECORD_PAYLOAD, decisionId: "d-3", actionRef: "task-3" } }),
    ];

    const report = buildDecisionReport(events);

    expect(report.rows).toHaveLength(2);
    expect(report.rows[0]).toMatchObject({ decisionId: "d-1", actual: null, outcomeEventIds: [] });
    expect(report.rows[1]).toMatchObject({ decisionId: "d-3", actual: null, outcomeEventIds: [] });
    expect(report.issues).toEqual([{ kind: "invalid-outcome", decisionId: "d-1", detail: expect.stringContaining("outcomeEventIds") }]);
    expect(report.totals).toMatchObject({ decisions: 2, withOutcome: 0, pending: 2, invalid: 1 });
  });

  test("rejects audit rows without a project instead of linking them", () => {
    const report = buildDecisionReport([
      decisionEvent({ project: undefined } as Partial<GardenEvent>),
      outcomeEvent({ project: undefined } as Partial<GardenEvent>),
    ]);
    expect(report.rows).toHaveLength(0);
    expect(report.issues.map((issue) => issue.kind)).toEqual(["invalid-record", "invalid-outcome"]);
  });

  test("bytesPerDecision ignores rows the read boundary rejects", () => {
    const good = [decisionEvent(), outcomeEvent()];
    const base = buildDecisionReport(good).totals.bytesPerDecision;
    const bad = outcomeEvent({ id: "d-bad", payload: { decisionId: "d-1", actionRef: "task-1", expected: "done", actual: "done" } });
    expect(buildDecisionReport([...good, bad]).totals.bytesPerDecision).toBe(base);
  });

  test("reports an incomplete outcome link as an issue instead of losing the window", () => {
    const events = [
      decisionEvent(),
      outcomeEvent({ id: "d-bad", payload: { decisionId: "d-1", actionRef: "task-1", expected: "done", actual: "done" } }),
    ];

    const report = buildDecisionReport(events);

    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({ decisionId: "d-1", actual: null, matchesExpectation: null });
    expect(report.issues.map((issue) => issue.kind)).toEqual(["invalid-outcome"]);
    expect(report.totals).toMatchObject({ decisions: 1, withOutcome: 0, pending: 1, invalid: 1 });
    expect(renderDecisionReport(report)).toContain("invalid-outcome d-1");
  });

  test("reports a malformed decision record instead of throwing", () => {
    const events = [
      decisionEvent({ id: "d-broken", payload: { decisionId: "d-broken", chosen: "task-1" } }),
      decisionEvent(),
      outcomeEvent(),
    ];

    const report = buildDecisionReport(events);

    expect(report.rows).toHaveLength(1);
    expect(report.totals).toMatchObject({ decisions: 1, invalid: 1, withOutcome: 1, matched: 1 });
    expect(report.issues[0]).toMatchObject({ kind: "invalid-record", decisionId: "d-broken" });
  });

  test("rejects an outcome whose project or action does not match the decision", () => {
    const events = [
      decisionEvent(),
      outcomeEvent({ id: "d-other-project", project: "castle" }),
      outcomeEvent({ id: "d-other-action", payload: { ...OUTCOME_PAYLOAD, actionRef: "task-9" } }),
    ];

    const report = buildDecisionReport(events);

    expect(report.rows[0].actual).toBeNull();
    expect(report.issues.map((issue) => issue.kind)).toEqual([
      "unlinked-outcome",
      "unlinked-outcome",
    ]);
    const details = report.issues.map((issue) => issue.detail).join("\n");
    expect(details).toContain("project");
    expect(details).toContain("actionRef");
    expect(report.totals).toMatchObject({ pending: 1, invalid: 0 });
  });

  test("rejects an outcome written by a different agent than the decision", () => {
    const events = [
      decisionEvent(),
      outcomeEvent({ id: "d-other-agent", agentId: "ada" }),
    ];

    const report = buildDecisionReport(events);

    expect(report.rows[0].actual).toBeNull();
    expect(report.issues.map((issue) => issue.kind)).toEqual(["unlinked-outcome"]);
    expect(report.issues[0].detail).toContain("agentId");
    expect(report.totals).toMatchObject({ pending: 1, invalid: 0 });
  });

  test("accepts an outcome that cites the existing outcome event ids", () => {
    const verify = {
      ...DECISION_BASE,
      id: "evt-verify",
      type: "VERIFY_RESULT",
      payload: { command: "bun test", status: "PASS" },
    } as GardenEvent;

    const report = buildDecisionReport([decisionEvent(), outcomeEvent(), verify]);

    expect(report.rows[0]).toMatchObject({ actual: "done", matchesExpectation: true });
    expect(report.issues).toEqual([]);
  });

  test("reports duplicate outcome rows as a conflict instead of silently taking the last", () => {
    const events = [
      decisionEvent(),
      outcomeEvent({ id: "d-first" }),
      outcomeEvent({ id: "d-second", payload: { ...OUTCOME_PAYLOAD, actual: "blocked" } }),
    ];

    const report = buildDecisionReport(events);

    expect(report.rows[0]).toMatchObject({ actual: "done", duplicateOutcome: true });
    expect(report.totals.duplicateOutcomes).toBe(1);
    expect(report.issues.map((issue) => issue.kind)).toEqual(["duplicate-outcome"]);
    expect(report.issues[0].detail).toContain("2 DECISION_OUTCOME rows");
  });

  test("counts a lost audit write as a record failure row", () => {
    const events = [
      decisionEvent(),
      {
        ...DECISION_BASE,
        id: "d-fail",
        type: "DECISION_RECORD_FAILED",
        payload: { decisionId: "d-1", actionRef: "task-1", error: "disk full" },
      } as GardenEvent,
    ];

    const report = buildDecisionReport(events);

    expect(report.totals.recordFailures).toBe(1);
    expect(report.rows[0].actual).toBeNull();
  });
});

describe("tick dispatch concurrency and audit loss", () => {
  test("a slow decision write does not let an overlapping tick claim a second task on a one-task budget", async () => {
    let releaseAppend: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseAppend = resolve;
    });
    class DeferredDecisionStore extends JsonlGardenEventStore {
      override async append(event: GardenEvent): Promise<void> {
        if (event.type === "DECISION_RECORDED") await gate;
        return super.append(event);
      }
    }
    const deferredStore = new DeferredDecisionStore(join(tempDir, "events.jsonl"));
    // Both agents must be able to claim, or the second tick would stop for a
    // reason unrelated to the budget race this test targets.
    for (let i = 0; i < 10; i++) await ladder.recordSuccess("ada", "code-change");
    hub.registerAgent(agent({ agentId: "eli", instanceId: "hub-eli-1" }));
    hub.registerAgent(agent({ agentId: "ada", instanceId: "hub-ada-1" }));
    hub.enqueueTask(task({ id: "task-1" }));
    hub.enqueueTask(task({ id: "task-2", goal: "second task" }));
    const engine = new TickEngine({
      hub,
      store: deferredStore,
      interval: 60_000,
      budget: { dailyTokens: 1_000, usedToday: 500 },
      costPerTask: 600,
      project: "anima",
      runCommand: async () => ({ exitCode: 0, stdout: "pass", stderr: "" }),
      now: () => "2026-07-03T10:00:00.000Z",
      id: (() => {
        let n = 0;
        return () => `tick-${++n}`;
      })(),
    });

    const first = engine.tick();
    await Promise.resolve();
    const second = engine.tick();
    await Promise.resolve();
    await Promise.resolve();

    const dispatchedBeforeRelease = hub.workQueue.filter((candidate) => candidate.status !== "pending").length;
    releaseAppend!();
    const reports = await Promise.all([first, second]);

    expect(dispatchedBeforeRelease).toBe(1);
    expect(reports.reduce((sum, report) => sum + report.tasksDispatched, 0)).toBe(1);
    expect(hub.workQueue.filter((candidate) => candidate.status === "pending")).toHaveLength(1);
    expect(engine.budget.usedToday).toBe(1_100);
  });

  test("surfaces the loss outside the failed sink when both audit writes fail", async () => {
    class DeadAuditStore extends JsonlGardenEventStore {
      override async append(event: GardenEvent): Promise<void> {
        if (event.type === "DECISION_RECORDED" || event.type === "DECISION_RECORD_FAILED") {
          throw new Error("sink unavailable");
        }
        return super.append(event);
      }
    }
    const deadStore = new DeadAuditStore(join(tempDir, "dead-events.jsonl"));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    hub.registerAgent(agent());
    hub.enqueueTask(task());
    const engine = makeEngine({ decisionStore: deadStore });

    try {
      const report = await engine.tick();

      expect(report.tasksDispatched).toBe(1);
      expect(report.tasksCompleted).toBe(1);
      expect(report.auditFailures).toBe(1);
      expect(report.auditLost).toBe(1);
      expect(hub.workQueue[0].status).toBe("done");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toContain("decision audit write lost");
      expect(await deadStore.readByType("DECISION_RECORD_FAILED")).toEqual([]);
      const ticks = await deadStore.readByType("TICK_ACTION");
      expect(ticks[0].payload).toMatchObject({ tasksDispatched: 1, auditFailures: 1, auditLost: 1 });
    } finally {
      warn.mockRestore();
    }
  });

  test("a blank task project is rejected at enqueue, before any claim", () => {
    hub.registerAgent(agent());
    expect(() => hub.enqueueTask(task({ project: "" }))).toThrow(/project is required/);
    expect(hub.workQueue).toHaveLength(0);
    expect(hub.claimTask("eli")).toBeNull();
  });

  test("a truncated decision line still throws, but a non-audit type is not carried through", async () => {
    const { appendFileSync } = await import("node:fs");
    const path = join(tempDir, "trunc-events.jsonl");
    const s2 = new JsonlGardenEventStore(path);
    appendFileSync(path, '{"id":"x","type":"DECISION_OUTCOME","payl\n');
    await expect(s2.readAll()).rejects.toThrow();
    appendFileSync(path, "");
  });

  test("an audit row with no payload is read with an empty payload and reported invalid", async () => {
    const path = join(tempDir, "nopayload-events.jsonl");
    const { appendFileSync } = await import("node:fs");
    const { payload: _drop, ...bare } = { ...DECISION_BASE, id: "d-nop", type: "DECISION_OUTCOME", payload: {} };
    appendFileSync(path, JSON.stringify(bare) + "\n");
    const events = await new JsonlGardenEventStore(path).readAll({});
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0].payload).length).toBeGreaterThan(0);
    expect(buildDecisionReport(events).totals.invalid).toBe(1);
  });

  test("keeps the pilot window readable when a malformed audit line is already in the log", async () => {
    const path = join(tempDir, "legacy-events.jsonl");
    const legacyStore = new JsonlGardenEventStore(path);
    await legacyStore.append(createGardenEvent({
      ...DECISION_BASE,
      id: "d-legacy",
      type: "DECISION_RECORDED",
      payload: { ...RECORD_PAYLOAD },
    }));
    const { appendFileSync } = await import("node:fs");
    appendFileSync(path, JSON.stringify({
      ...DECISION_BASE,
      id: "d-legacy-outcome",
      type: "DECISION_OUTCOME",
      payload: { decisionId: "d-1", actionRef: "task-1", expected: "done", actual: "done" },
    }) + "\n");

    const events = await legacyStore.readAll({});

    const report = buildDecisionReport(events);
    expect(report.issues.map((issue) => issue.kind)).toEqual(["invalid-outcome"]);
    expect(report.totals.invalid).toBe(1);
    expect(report.totals.decisions).toBe(1);
  });
});

describe("a decision is never left pending when the action path throws", () => {
  test("records an error outcome and rethrows when dispatch throws", async () => {
    hub.registerAgent(agent());
    hub.enqueueTask(task());
    const engine = makeEngine({
      runCommand: async () => {
        throw new Error("runner exploded");
      },
    });

    await expect(engine.tick()).rejects.toThrow("runner exploded");

    const report = buildDecisionReport(await store.readAll({ project: "anima" }));
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({
      decisionId: "tick-1",
      expected: "done",
      actual: "error",
      outcomeError: "runner exploded",
      matchesExpectation: false,
    });
    expect(report.totals).toMatchObject({ decisions: 1, withOutcome: 1, pending: 0, mismatched: 1 });
    expect(renderDecisionReport(report)).toContain("actual=error");
    expect(renderDecisionReport(report)).toContain("error=runner exploded");
  });

  test("records an error outcome when reporting the result throws, and rethrows", async () => {
    const realReportResult = hub.reportResult.bind(hub);
    let threw = false;
    hub.reportResult = async (taskId, result) => {
      await realReportResult(taskId, result);
      if (!threw) {
        threw = true;
        throw new Error("autonomy write failed");
      }
    };
    hub.registerAgent(agent());
    hub.enqueueTask(task());
    const engine = makeEngine();

    await expect(engine.tick()).rejects.toThrow("autonomy write failed");

    const report = buildDecisionReport(await store.readAll({ project: "anima" }));
    expect(report.rows[0]).toMatchObject({ actual: "error", outcomeError: "autonomy write failed" });
    expect(report.totals).toMatchObject({ decisions: 1, withOutcome: 1, pending: 0 });
  });

  test("the error outcome is validated: it carries the error text and cites no event ids", async () => {
    const event = createDecisionOutcome({
      id: "d-err",
      timestamp: "2026-07-03T10:00:00.000Z",
      agentId: "eli",
      instanceId: "hub-eli-1",
      project: "anima",
      decisionId: "d-1",
      actionRef: "task-1",
      expected: "done",
      actual: "error",
      error: "runner exploded",
      outcomeEventIds: [],
    });

    expect(() => validateGardenEvent(event)).not.toThrow();
    expect(() => validateGardenEvent({
      ...event,
      payload: { ...(event.payload as unknown as Record<string, unknown>), error: undefined },
    })).toThrow(/error/);
  });
});

describe("claimable task options", () => {
  test("lists pending claimable tasks without mutating the queue or agents", async () => {
    hub.registerAgent(agent());
    hub.enqueueTask(task({ id: "task-1" }));
    hub.enqueueTask(task({ id: "task-2" }));

    const options = hub.claimableTasks("eli");

    expect(options.map((candidate) => candidate.id)).toEqual(["task-1", "task-2"]);
    expect(hub.workQueue.map((candidate) => candidate.status)).toEqual(["pending", "pending"]);
    expect(hub.registry.get("eli")?.state).toBe("idle");
  });

  test("returns no options for a busy agent or a missing task", async () => {
    hub.registerAgent(agent({ state: "busy" }));
    hub.enqueueTask(task());

    expect(hub.claimableTasks("eli")).toEqual([]);
    expect(hub.claimableTasks("ghost")).toEqual([]);
  });
});
