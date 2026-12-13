import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLoopMode } from "../../src/agents/loop";
import type { LoadedAgent } from "../../src/agents/loader";
import type { Provider, ProviderRequest, ProviderResponse } from "../../src/providers/interface";
import { SessionStore } from "../../src/memory/session-store";
import { NullMemoryAdapter } from "../../src/memory/null-adapter";
import { SessionManager } from "../../src/session/manager";
import { resetIdleSessions } from "../../src/session/reset-idle-sessions";
import { AgentSession } from "../../src/agents/session";
import { JsonlStore } from "../../src/memory/jsonl-store";
import { createSessionHandoffTurn } from "../../src/session/handoff-runner";
import { estimateTokens } from "../../src/utils/tokens";

test("results count distinct session outcomes even when they share an agent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "review-reset-result-"));
  const store = new SessionStore(join(dir, "sessions.db"));
  try {
    const foreground = store.beginForegroundTurn("example", "talk");
    const idle = store.createSession("example", "ui");
    store.appendTurn(idle.id, "user", "previous context");
    const result = await resetIdleSessions({ store, agents: ["example"], now: () => Date.now() + 3600000 });
    expect(result.skipped).toEqual([{ agent: "example", sessionId: foreground.session.id }]);
    expect(result.reset).toEqual([{ agent: "example", sessionId: idle.id }]);
    expect(store.getSession(foreground.session.id)?.ended).toBeNull();
    expect(store.getSession(idle.id)?.ended).not.toBeNull();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a running loop conversation stays open during reset of an old talk session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "review-reset-loop-"));
  const store = new SessionStore(join(dir, "sessions.db"));
  const manager = new SessionManager({ store, maxTokens: 200000 });
  const agent = {
    name: "example", label: "Example", roomDir: dir, geneContent: "Core.", soulContent: "Soul.",
    soulPath: join(dir, "soul.md"), sessionContextFiles: [], additionalContent: [], memoryAdapter: new NullMemoryAdapter(),
    config: { provider: { type: "claude", model: "test", modeMap: {} }, policy: { allowedRoots: [], readOnlyRoots: [], allowedTools: [] }, session: { defaultMode: "auto", compactThreshold: 60000 }, memory: undefined },
  } as unknown as LoadedAgent;
  let notifyStarted!: (id: string) => void;
  let finishProvider!: () => void;
  const started = new Promise<string>((resolve) => { notifyStarted = resolve; });
  const provider: Provider = {
    name: "claude",
    query(request: ProviderRequest): Promise<ProviderResponse> {
      notifyStarted(request.sessionId!);
      return new Promise((resolve) => { finishProvider = () => resolve({ message: { role: "assistant", content: '<DONE reason="ok" />' } }); });
    },
  };
  let pending: ReturnType<typeof runLoopMode> | undefined;
  try {
    const talk = manager.openSession(agent.name, "talk");
    pending = runLoopMode(agent, "goal", provider, manager, store, { maxIterations: 1 });
    const loopId = await started;
    expect(store.getSession(loopId)?.channel).toBe("loop");
    const result = await resetIdleSessions({ store, agents: [agent.name], now: () => Date.now() + 3600000 });
    expect(result.reset).toEqual([{ agent: agent.name, sessionId: talk.id }]);
    expect(store.getSession(talk.id)?.ended).not.toBeNull();
    expect(store.getSession(loopId)?.ended).toBeNull();
    finishProvider();
    expect((await pending).exitReason).toBe("done");
    expect(store.getSession(loopId)?.ended).toBeNull();
  } finally {
    finishProvider?.();
    await pending?.catch(() => {});
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("long multilingual histories from both sessions reach the handoff provider under the internal estimator", async () => {
  const root = mkdtempSync(join(tmpdir(), "review-handoff-budget-"));
  const room = join(root, "rooms", "example");
  mkdirSync(join(room, "staging"), { recursive: true });
  const store = new SessionStore(join(root, "sessions.db"));
  const events = new JsonlStore(root);
  const talk = store.createSession("example", "talk");
  const ui = store.createSession("example", "ui");
  store.appendTurn(talk.id, "user", "\u6f22".repeat(40000) + "TALK-END");
  store.appendTurn(ui.id, "user", "\u00fc".repeat(40000) + "UI-END");
  const requests: ProviderRequest[] = [];
  const provider: Provider = {
    name: "claude",
    async query(request: ProviderRequest): Promise<ProviderResponse> {
      requests.push(request);
      writeFileSync(join(room, "HANDOFF.md"), "handoff");
      return { message: { role: "assistant", content: "ok" } };
    },
  };
  const agent = {
    name: "example", label: "Example", roomDir: room, soulPath: "SOUL.md", geneContent: "Core.", soulContent: "Soul.",
    sessionContextFiles: [], additionalContent: [], memoryAdapter: new NullMemoryAdapter(),
    config: { identity: { name: "example", label: "Example" }, provider: { type: "claude" }, policy: { allowedRoots: [room], readOnlyRoots: [], allowedTools: [] }, session: { defaultMode: "plan", autoModeOptIn: false, compactThreshold: 0 }, boot: { gene: "SOUL.md", soul: "SOUL.md", sessionContext: [] } },
  } as unknown as LoadedAgent;
  try {
    const turn = createSessionHandoffTurn({
      sessionStore: store, roomsDir: root, resolveProvider: async () => provider,
      loadAgent: async () => agent, createSession: () => new AgentSession({ store: events, provider }),
    });
    expect(await turn(agent.name, talk, { sessions: [talk, ui] })).toBe(true);
    expect(requests).toHaveLength(1);
    const prior = requests[0]!.messages.slice(0, -1).map((m) => String(m.content));
    expect(prior).toHaveLength(2);
    expect(prior[0]).toContain("TALK-END");
    expect(prior[1]).toContain("UI-END");
    expect(prior[0]!.length).toBeLessThanOrEqual(30000);
    expect(prior[1]!.length).toBeLessThanOrEqual(30000);
    expect(prior.reduce((sum, text) => sum + estimateTokens(text), 0)).toBeLessThan(30000);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});
