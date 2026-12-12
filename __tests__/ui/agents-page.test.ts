/**
 * Tests for issue #33 (`UI 2/3: /agents list and /agents/:id page`):
 * - Overview: mode, models per task mode, presence, last tick, today's spend vs budget, stop/resume
 * - Config: validated config.yaml form rejecting invalid input with field errors + diff preview before save
 * - Timeline: paginated ObservationStore entries
 * - Hooks (`useAgents`, `useAgentStatus`) and page renders (`/agents`, `/agents/:id`)
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { ObservationStore, TickRunner, type AgentConfig } from "../../src/continuity/reflection-engine";
import { agentControlsPath, isAgentStopped } from "../../src/continuity/agent-controls";
import type { Provider, ProviderResponse } from "../../src/providers/interface";
import { TokenLedger } from "../../src/cost/ledger";
import { handleUIRequest } from "../../src/ui/app/router";
import { useAgents, useAgentStatus } from "../../src/ui/features/agents/hooks/useAgents";
import { computeLineDiff } from "../../src/ui/features/agents/lib/diff";
import type { AgentDetail, AgentOverview, TimelineResponse } from "../../src/ui/features/agents/lib/types";
import { AgentDetailPage } from "../../src/ui/features/agents/pages/AgentDetailPage";
import { AgentsListPage } from "../../src/ui/features/agents/pages/AgentsListPage";
import type { UIServerDeps } from "../../src/ui/types";

const BASE_CONFIG_YAML = `identity:
  name: finn
  label: Finn
  description: Test agent
provider:
  type: claude
  model: claude-sonnet-4-6
  modeMap:
    chatting:
      - claude-sonnet-4-6@claude
    programming:
      - claude-opus-4-6@claude
policy:
  allowedRoots:
    - /tmp
session:
  defaultMode: plan
  autoModeOptIn: false
  compactThreshold: 0.8
boot:
  gene: identity/gene.md
  sessionContext:
    - path: identity/gene.md
budget:
  dailyUsd: 5
  warnAt: 0.8
  onExceed: request
  timeZone: America/New_York
`;

let rootDir: string;
let roomsDir: string;
let stateDir: string;
let deps: UIServerDeps;
let prevCostDb: string | undefined;

function req(path: string, init?: RequestInit): Request {
  return new Request(`http://localhost:3000${path}`, {
    ...init,
    headers: { host: "localhost:3000", ...(init?.headers ?? {}) },
  });
}

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), "ui-agents-33-"));
  roomsDir = join(rootDir, "rooms");
  stateDir = join(rootDir, "state");
  mkdirSync(join(roomsDir, "finn", "identity"), { recursive: true });
  mkdirSync(join(roomsDir, "_shared"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  writeFileSync(join(roomsDir, "finn", "config.yaml"), BASE_CONFIG_YAML, "utf-8");
  writeFileSync(join(roomsDir, "finn", "identity", "gene.md"), "# Finn\n", "utf-8");

  // Seed presence in _shared/memory.db
  const memDb = new Database(join(roomsDir, "_shared", "memory.db"));
  memDb.run(`
    CREATE TABLE IF NOT EXISTS presence (
      agent_id TEXT PRIMARY KEY,
      place_id TEXT NOT NULL,
      since INTEGER NOT NULL,
      mood TEXT,
      activity TEXT
    )
  `);
  memDb.run(
    "INSERT INTO presence (agent_id, place_id, since, mood, activity) VALUES (?, ?, ?, ?, ?)",
    ["finn", "library", 1700000000000, "focused", "reading"],
  );
  memDb.close();

  // Seed ObservationStore in _shared/reflection.db with 5 entries
  const obs = new ObservationStore(roomsDir);
  for (let i = 1; i <= 5; i++) {
    obs.record({
      tickId: `tick-${i}`,
      agentId: "finn",
      ts: 1700000000000 + i * 60_000,
      inboxCount: i % 2,
      knocked: i === 5,
      knockIntent: i === 5 ? "share note" : null,
      urgencyScore: 20 + i * 10,
      threshold: 50,
      decisionType: i === 5 ? "encounter" : i === 4 ? "dream" : "reflect",
      decisionPayload: JSON.stringify({ step: i }),
      observation: `Observation entry #${i}`,
    });
  }

  // Seed today's spend in stateDir/cost.db
  const costDbPath = join(stateDir, "cost.db");
  prevCostDb = process.env.ANIMA_COST_DB;
  process.env.ANIMA_COST_DB = costDbPath;
  const costDb = new Database(costDbPath);
  const ledger = new TokenLedger(costDb);
  ledger.recordCall({
    callId: "call-finn-1",
    agentId: "finn",
    sessionId: "sess-1",
    backend: "claude",
    startedAt: new Date().toISOString(),
    latencyMs: 120,
    status: "ok",
    coverage: "complete",
    details: [
      {
        model: "claude-sonnet-4-6",
        inputTokens: 100_000,
        outputTokens: 10_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    ],
  });
  costDb.close();

  deps = { roomsDir, stateDir };
});

afterEach(() => {
  if (prevCostDb === undefined) delete process.env.ANIMA_COST_DB;
  else process.env.ANIMA_COST_DB = prevCostDb;
  rmSync(rootDir, { recursive: true, force: true });
});

describe("agents API (#33)", () => {
  test("GET /api/agents and GET /api/agents/:id return mode, modeMap, presence, lastTickAt, spend vs budget, and stop/resume works", async () => {
    const listRes = await handleUIRequest(req("/api/agents"), deps);
    expect(listRes.status).toBe(200);
    const listData = (await listRes.json()) as { agents: AgentOverview[] };
    expect(listData.agents).toHaveLength(1);

    const finn = listData.agents[0]!;
    expect(finn.id).toBe("finn");
    expect(finn.mode).toBe("plan");
    expect(finn.provider).toBe("claude");
    expect(finn.model).toBe("claude-sonnet-4-6");
    expect(finn.modeMap).toEqual({
      chatting: ["claude-sonnet-4-6@claude"],
      programming: ["claude-opus-4-6@claude"],
    });
    expect(finn.presence).toMatchObject({ placeId: "library", mood: "focused", activity: "reading" });
    expect(finn.lastTickAt).toBe(1700000000000 + 5 * 60_000);
    expect(finn.stopped).toBe(false);
    expect(finn.dailyBudgetUsd).toBe(5);
    expect(finn.spendTodayUsd).toBeGreaterThan(0);

    // Stop agent -> persisted
    const stopRes = await handleUIRequest(req("/api/agents/finn/stop", { method: "POST" }), deps);
    expect(stopRes.status).toBe(200);
    expect(await stopRes.json()).toEqual({ ok: true, id: "finn", stopped: true });

    const detailAfterStop = (await (await handleUIRequest(req("/api/agents/finn"), deps)).json()) as { agent: AgentDetail };
    expect(detailAfterStop.agent.stopped).toBe(true);
    expect(detailAfterStop.agent.configYaml).toContain("claude-sonnet-4-6");

    // Resume agent -> persisted
    const resumeRes = await handleUIRequest(req("/api/agents/finn/resume", { method: "POST" }), deps);
    expect(resumeRes.status).toBe(200);
    expect(await resumeRes.json()).toEqual({ ok: true, id: "finn", stopped: false });

    const detailAfterResume = (await (await handleUIRequest(req("/api/agents/finn"), deps)).json()) as { agent: AgentDetail };
    expect(detailAfterResume.agent.stopped).toBe(false);

    // Guards on @shared, invalid id, missing agent
    expect((await handleUIRequest(req("/api/agents/@shared"), deps)).status).toBe(403);
    expect((await handleUIRequest(req("/api/agents/bad!id"), deps)).status).toBe(400);
    expect((await handleUIRequest(req("/api/agents/missing"), deps)).status).toBe(404);
  });

  test("POST /api/agents/:id/config rejects invalid input with field errors, previews diff without writing, and saves atomically", async () => {
    // Invalid YAML / missing required field
    const invalidYaml = BASE_CONFIG_YAML.replace("dailyUsd: 5", "dailyUsd: -10");
    const badRes = await handleUIRequest(
      req("/api/agents/finn/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rawYaml: invalidYaml, preview: true }),
      }),
      deps,
    );
    expect(badRes.status).toBe(400);
    const badBody = (await badRes.json()) as { valid: boolean; errors: Array<{ field: string; message: string }> };
    expect(badBody.valid).toBe(false);
    expect(badBody.errors.length).toBeGreaterThan(0);
    expect(badBody.errors[0]!.field).toContain("budget.dailyUsd");

    // Preview valid edit -> returns diff without modifying file on disk
    const updatedYaml = BASE_CONFIG_YAML.replace("defaultMode: plan", "defaultMode: edit");
    const previewRes = await handleUIRequest(
      req("/api/agents/finn/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rawYaml: updatedYaml, preview: true }),
      }),
      deps,
    );
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as {
      valid: boolean;
      saved: boolean;
      diff: Array<{ kind: string; text: string }>;
    };
    expect(previewBody.valid).toBe(true);
    expect(previewBody.saved).toBe(false);
    expect(previewBody.diff.some((d) => d.kind === "remove" && d.text.includes("defaultMode: plan"))).toBe(true);
    expect(previewBody.diff.some((d) => d.kind === "add" && d.text.includes("defaultMode: edit"))).toBe(true);
    expect(readFileSync(join(roomsDir, "finn", "config.yaml"), "utf-8")).toContain("defaultMode: plan");

    // Save valid edit -> writes atomically to disk
    const saveRes = await handleUIRequest(
      req("/api/agents/finn/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rawYaml: updatedYaml, preview: false }),
      }),
      deps,
    );
    expect(saveRes.status).toBe(200);
    expect(readFileSync(join(roomsDir, "finn", "config.yaml"), "utf-8")).toContain("defaultMode: edit");
  });

  test("GET /api/agents/:id/timeline paginates ObservationStore entries newest-first", async () => {
    const p1Res = await handleUIRequest(req("/api/agents/finn/timeline?page=1&limit=2"), deps);
    expect(p1Res.status).toBe(200);
    const p1 = (await p1Res.json()) as TimelineResponse;
    expect(p1.total).toBe(5);
    expect(p1.totalPages).toBe(3);
    expect(p1.page).toBe(1);
    expect(p1.entries.map((e) => e.tickId)).toEqual(["tick-5", "tick-4"]);
    expect(p1.entries[0]!.knocked).toBe(true);
    expect(p1.entries[0]!.decisionType).toBe("encounter");

    const p2 = (await (await handleUIRequest(req("/api/agents/finn/timeline?page=2&limit=2"), deps)).json()) as TimelineResponse;
    expect(p2.entries.map((e) => e.tickId)).toEqual(["tick-3", "tick-2"]);

    const p3 = (await (await handleUIRequest(req("/api/agents/finn/timeline?page=3&limit=2"), deps)).json()) as TimelineResponse;
    expect(p3.entries.map((e) => e.tickId)).toEqual(["tick-1"]);
  });

  test("serializes concurrent stop/resume toggles across agents and rejects corrupt agent-controls.json fail-closed", async () => {
    mkdirSync(join(roomsDir, "aria", "identity"), { recursive: true });
    writeFileSync(
      join(roomsDir, "aria", "config.yaml"),
      BASE_CONFIG_YAML.replace("name: finn", "name: aria").replace("label: Finn", "label: Aria"),
      "utf-8",
    );
    writeFileSync(join(roomsDir, "aria", "identity", "gene.md"), "# Aria\n", "utf-8");

    const [r1, r2] = await Promise.all([
      handleUIRequest(req("/api/agents/finn/stop", { method: "POST" }), deps),
      handleUIRequest(req("/api/agents/aria/stop", { method: "POST" }), deps),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    const list = (await (await handleUIRequest(req("/api/agents"), deps)).json()) as { agents: AgentOverview[] };
    const byId = new Map(list.agents.map((a) => [a.id, a]));
    expect(byId.get("finn")?.stopped).toBe(true);
    expect(byId.get("aria")?.stopped).toBe(true);

    // Corrupt controls file must error on read/write without overwriting disk and fail closed at runtime.
    const corrupt = "{truncated-json";
    writeFileSync(agentControlsPath(roomsDir), corrupt, "utf-8");

    const badToggle = await handleUIRequest(req("/api/agents/finn/resume", { method: "POST" }), deps);
    expect(badToggle.status).toBe(500);
    expect(readFileSync(agentControlsPath(roomsDir), "utf-8")).toBe(corrupt);

    const badList = await handleUIRequest(req("/api/agents"), deps);
    expect(badList.status).toBe(500);

    expect(isAgentStopped("finn", roomsDir)).toBe(true);
  });

  test("TickRunner skips autonomous ticks when agent is stopped and resumes after resume", async () => {
    const obsStore = new ObservationStore(roomsDir);
    let providerCalls = 0;
    const fakeProvider: Provider = {
      name: "fake-reflection",
      async query(): Promise<ProviderResponse> {
        providerCalls += 1;
        return { message: { role: "assistant", content: "REST: quiet check-in" } };
      },
    };
    const stubConfig: AgentConfig = {
      name: "finn",
      reflectionIntervalHours: 4,
      urgencyThreshold: 1,
    };
    const runner = new TickRunner("finn", stubConfig, {} as never, roomsDir, obsStore, {
      provider: fakeProvider,
    });
    const runTick = () => (runner as unknown as { tick(source: "time" | "knock"): Promise<void> }).tick("knock");

    // Stop finn via API -> tick is skipped before provider/observation
    expect((await handleUIRequest(req("/api/agents/finn/stop", { method: "POST" }), deps)).status).toBe(200);
    const beforeCount = obsStore.getRecent("finn", 50).length;
    await runTick();
    expect(providerCalls).toBe(0);
    expect(obsStore.getRecent("finn", 50).length).toBe(beforeCount);

    // Resume finn via API -> tick runs and records a new observation
    expect((await handleUIRequest(req("/api/agents/finn/resume", { method: "POST" }), deps)).status).toBe(200);
    await runTick();
    expect(obsStore.getRecent("finn", 50).length).toBeGreaterThan(beforeCount);
  });
});

describe("agents UI pages & hooks (#33)", () => {
  test("exports useAgents and useAgentStatus hooks", () => {
    expect(typeof useAgents).toBe("function");
    expect(typeof useAgentStatus).toBe("function");
  });

  test("renders /agents list and /agents/:id Overview, Config (errors + diff), and Timeline tabs", () => {
    const sampleAgent: AgentDetail = {
      id: "finn",
      name: "finn",
      label: "Finn",
      provider: "claude",
      model: "claude-sonnet-4-6",
      mode: "plan",
      modeMap: {
        chatting: ["claude-sonnet-4-6@claude"],
        programming: ["claude-opus-4-6@claude"],
      },
      presence: { placeId: "library", since: 1700000000000, mood: "focused", activity: "reading" },
      lastTickAt: 1700000300000,
      reflectionState: "encounter",
      stopped: false,
      spendTodayUsd: 0.45,
      dailyBudgetUsd: 5,
      budgetTimeZone: "America/New_York",
      configYaml: BASE_CONFIG_YAML,
      session: { defaultMode: "plan", autoModeOptIn: false, compactThreshold: 0.8 },
    };

    const listHtml = renderToStaticMarkup(
      createElement(MemoryRouter, null, createElement(AgentsListPage, { agents: [sampleAgent] })),
    );
    expect(listHtml).toContain('data-testid="agents-list-page"');
    expect(listHtml).toContain("/agents/finn");
    expect(listHtml).toContain("library (reading)");
    expect(listHtml).toContain("$0.4500 / $5.00");

    const overviewHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(AgentDetailPage, { agentId: "finn", initialAgent: sampleAgent, initialTab: "overview" }),
      ),
    );
    expect(overviewHtml).toContain('data-testid="agent-overview-tab"');
    expect(overviewHtml).toContain("Stop agent");
    expect(overviewHtml).toContain("claude-opus-4-6@claude");
    expect(overviewHtml).toContain("$0.4500 / $5.00");

    const diff = computeLineDiff(BASE_CONFIG_YAML, BASE_CONFIG_YAML.replace("defaultMode: plan", "defaultMode: edit"));
    const configHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(AgentDetailPage, {
          agentId: "finn",
          initialAgent: sampleAgent,
          initialTab: "config",
          initialValidationErrors: [{ field: "budget.dailyUsd", message: "invalid field: budget.dailyUsd" }],
          initialDiff: diff,
        }),
      ),
    );
    expect(configHtml).toContain('data-testid="config-errors"');
    expect(configHtml).toContain("budget.dailyUsd");
    expect(configHtml).toContain('data-testid="config-diff"');
    expect(configHtml).toContain("defaultMode: edit");

    const sampleTimeline: TimelineResponse = {
      entries: [
        {
          tickId: "tick-5",
          agentId: "finn",
          ts: 1700000300000,
          inboxCount: 1,
          knocked: true,
          knockIntent: "share note",
          urgencyScore: 70,
          threshold: 50,
          decisionType: "encounter",
          decisionPayload: null,
          observation: "Observation entry #5",
        },
      ],
      page: 1,
      limit: 2,
      total: 5,
      totalPages: 3,
    };
    const timelineHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(AgentDetailPage, {
          agentId: "finn",
          initialAgent: sampleAgent,
          initialTimeline: sampleTimeline,
          initialTab: "timeline",
        }),
      ),
    );
    expect(timelineHtml).toContain('data-testid="agent-timeline-tab"');
    expect(timelineHtml).toContain("Observation entry #5");
    expect(timelineHtml).toContain("Page 1 of 3 (5 entries)");
  });
});
