import { test, expect, describe } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { SessionStore } from "../../src/memory/session-store";
import { resetAfterDream } from "../../src/session/reset-after-dream";
import { loadRoomConfig } from "../../src/config/types";

function makeStore() {
  return new SessionStore(join(tmpdir(), `test-reset-dream-${Date.now()}-${Math.random()}.db`));
}

const LATER = () => Date.now() + 60 * 60 * 1000;

function roomConfig(extra = ""): ReturnType<typeof loadRoomConfig> {
  return loadRoomConfig(`
identity:
  name: bruno
  label: Bruno
provider:
  type: openai
policy:
  allowedRoots: ["/tmp"]
session:
  defaultMode: plan
${extra}
boot:
  gene: /tmp/gene.md
  sessionContext:
    - /tmp/context.md
`);
}

describe("resetAfterDream", () => {
  test("the default CLI session store honors a custom ANIMA_HOME", async () => {
    const root = mkdtempSync(join(tmpdir(), "reset-home-"));
    const customHome = join(root, "custom-anima");
    const env = { ...process.env, HOME: root, ANIMA_HOME: customHome };
    delete env.ANIMA_SESSIONS_DB;
    const child = Bun.spawn([process.execPath, "-e", `
      import { SessionStore } from "./src/memory/session-store";
      const store = new SessionStore();
      store.createSession("agent", "talk");
      store.close();
    `], { cwd: process.cwd(), env, stdout: "pipe", stderr: "pipe" });
    try {
      expect(await child.exited).toBe(0);
      expect(existsSync(join(customHome, "sessions.db"))).toBe(true);
      expect(existsSync(join(root, ".anima", "sessions.db"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("one handoff covers the agent's idle sessions from both Town and CLI stores", async () => {
    const town = makeStore();
    const cli = makeStore();
    const ui = town.createSession("bruno", "ui");
    const talk = cli.createSession("bruno", "talk");
    town.appendTurn(ui.id, "user", "town context");
    cli.appendTurn(talk.id, "user", "cli context");
    const sources: Array<{ id: string; store: SessionStore }> = [];
    const ended: Array<{ id: string; store: SessionStore | undefined }> = [];

    const result = await resetAfterDream({
      store: town,
      additionalStores: [cli],
      agents: ["bruno"],
      readConfig: async () => roomConfig(),
      now: LATER,
      handoff: async (_agent, _session, batch) => {
        sources.push(...(batch?.sources ?? []).map(({ session, store }) => ({ id: session.id, store })));
        return true;
      },
      onEnd: async (id, _agent, store) => { ended.push({ id, store }); },
    });

    expect(sources).toHaveLength(2);
    expect(sources).toContainEqual({ id: ui.id, store: town });
    expect(sources).toContainEqual({ id: talk.id, store: cli });
    expect(ended).toContainEqual({ id: ui.id, store: town });
    expect(ended).toContainEqual({ id: talk.id, store: cli });
    expect(result.reset.map((entry) => entry.agent)).toEqual(["bruno", "bruno"]);
    expect(town.getSession(ui.id)?.ended).toBeTruthy();
    expect(cli.getSession(talk.id)?.ended).toBeTruthy();
    town.close();
    cli.close();
  });

  test("two handles for the same database reset a session only once", async () => {
    const path = join(tmpdir(), `test-reset-shared-db-${Date.now()}-${Math.random()}.db`);
    const town = new SessionStore(path);
    const cli = new SessionStore(path);
    const session = town.createSession("bruno", "ui");
    town.appendTurn(session.id, "user", "hello");
    let ends = 0;
    const result = await resetAfterDream({
      store: town,
      additionalStores: [cli],
      agents: ["bruno"],
      readConfig: async () => roomConfig(),
      now: LATER,
      onEnd: async () => { ends += 1; },
    });
    expect(result.reset.map((entry) => entry.agent)).toEqual(["bruno"]);
    expect(ends).toBe(1);
    town.close();
    cli.close();
  });

  test("defaults: the reset is on and the idle threshold is 30 minutes", async () => {
    const store = makeStore();
    const session = store.createSession("bruno", "ui");
    store.appendTurn(session.id, "user", "hello");

    const result = await resetAfterDream({
      store,
      agents: ["bruno"],
      readConfig: async () => roomConfig(),
      now: LATER,
      onEnd: async () => {},
    });

    expect(result.reset.map((entry) => entry.agent)).toEqual(["bruno"]);
    expect(store.getSession(session.id)?.ended).toBeTruthy();
  });

  test("an agent that opts out is left alone", async () => {
    const store = makeStore();
    const session = store.createSession("bruno", "ui");
    store.appendTurn(session.id, "user", "hello");

    const result = await resetAfterDream({
      store,
      agents: ["bruno"],
      readConfig: async () => roomConfig("  resetAfterDream: false"),
      now: LATER,
      onEnd: async () => {},
    });

    expect(result.reset).toEqual([]);
    expect(store.getSession(session.id)?.ended).toBeFalsy();
  });

  test("the configured idle threshold decides whether a session is cut", async () => {
    const store = makeStore();
    const idle = store.createSession("bruno", "ui");
    const recent = store.createSession("eli", "ui");
    store.appendTurn(idle.id, "user", "hello");
    store.appendTurn(recent.id, "user", "hello");

    // Only one minute of slack: an idleMs of a day leaves both alone.
    const result = await resetAfterDream({
      store,
      agents: ["bruno", "eli"],
      readConfig: async (agent) =>
        roomConfig(agent === "bruno" ? "  resetIdleMs: 86400000" : "  resetIdleMs: 1000"),
      now: () => Date.now() + 60 * 60 * 1000,
      onEnd: async () => {},
    });

    expect(result.reset.map((entry) => entry.agent)).toEqual(["eli"]);
    expect(store.getSession(idle.id)?.ended).toBeFalsy();
    expect(store.getSession(recent.id)?.ended).toBeTruthy();
  });

  test("an unreadable config fails that agent only", async () => {
    const store = makeStore();
    const session = store.createSession("eli", "ui");
    store.appendTurn(session.id, "user", "hello");

    const result = await resetAfterDream({
      store,
      agents: ["bruno", "eli"],
      readConfig: async (agent) => {
        if (agent === "bruno") throw new Error("bad yaml");
        return roomConfig();
      },
      now: LATER,
      onEnd: async () => {},
    });

    expect(result.failed).toEqual([{ agent: "bruno", error: "bad yaml" }]);
    expect(result.reset.map((entry) => entry.agent)).toEqual(["eli"]);
  });

  test("shared ambient session skips when any participating agent opts out", async () => {
    const store = makeStore();
    const shared = store.createSharedConversation({
      kind: "ambient",
      placeId: "plaza",
      visibility: "colony",
      readerIds: ["bruno", "eli"],
    });
    store.appendSharedUtterance({
      conversationId: shared.sessionId,
      speakerId: "bruno",
      role: "assistant",
      content: "shared talk",
      utteranceKey: "utt-dream-opt",
      requestId: "req-dream-opt",
      source: "ui",
    });
    const brunoUi = store.createSession("bruno", "ui");
    store.appendTurn(brunoUi.id, "user", "private talk");

    const result = await resetAfterDream({
      store,
      agents: ["bruno", "eli"],
      readConfig: async (agent) => roomConfig(agent === "eli" ? "  resetAfterDream: false" : ""),
      now: LATER,
      onEnd: async () => {},
    });

    expect(result.reset).toEqual([{ agent: "bruno", sessionId: brunoUi.id }]);
    expect(result.skipped).toContainEqual({ agent: "bruno", sessionId: shared.sessionId });
    expect(store.getSession(brunoUi.id)?.ended).toBeTruthy();
    expect(store.getSession(shared.sessionId)?.ended).toBeNull();
    expect(store.getSharedConversation(shared.sessionId)?.closedAt).toBeNull();
    store.close();
  });

  test("shared ambient session respects the longest participant resetIdleMs", async () => {
    const store = makeStore();
    const shared = store.createSharedConversation({
      kind: "ambient",
      placeId: "plaza",
      visibility: "colony",
      readerIds: ["bruno", "eli"],
    });
    store.appendSharedUtterance({
      conversationId: shared.sessionId,
      speakerId: "bruno",
      role: "assistant",
      content: "shared talk",
      utteranceKey: "utt-dream-max",
      requestId: "req-dream-max",
      source: "ui",
    });
    const brunoUi = store.createSession("bruno", "ui");
    store.appendTurn(brunoUi.id, "user", "private talk");

    const result = await resetAfterDream({
      store,
      agents: ["bruno", "eli"],
      readConfig: async (agent) =>
        roomConfig(agent === "bruno" ? "  resetIdleMs: 1000" : "  resetIdleMs: 86400000"),
      now: LATER,
      onEnd: async () => {},
    });

    expect(result.reset).toEqual([{ agent: "bruno", sessionId: brunoUi.id }]);
    expect(result.skipped).toContainEqual({ agent: "bruno", sessionId: shared.sessionId });
    expect(store.getSession(brunoUi.id)?.ended).toBeTruthy();
    expect(store.getSharedConversation(shared.sessionId)?.closedAt).toBeNull();
    store.close();
  });
});
