import { beforeEach, describe, expect, test } from "bun:test";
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
});

describe("decision event types", () => {
  test("DECISION_RECORDED, DECISION_OUTCOME and DECISION_RECORD_FAILED are valid Garden event types", () => {
    const base = {
      timestamp: "2026-07-03T10:00:00.000Z",
      agentId: "eli",
      instanceId: "hub-eli-1",
      runtime: "hub" as const,
      project: "anima",
    };
    expect(() => validateGardenEvent({ ...base, id: "d-1", type: "DECISION_RECORDED", payload: { chosen: "task-1" } })).not.toThrow();
    expect(() => validateGardenEvent({ ...base, id: "d-2", type: "DECISION_OUTCOME", payload: { actual: "done" } })).not.toThrow();
    expect(() => validateGardenEvent({ ...base, id: "d-3", type: "DECISION_RECORD_FAILED", payload: { error: "disk full" } })).not.toThrow();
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
