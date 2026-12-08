import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoadedAgent } from "../../src/agents/loader";
import type { AgentSession, RunAgentSessionOptions } from "../../src/agents/session";
import { SessionStore } from "../../src/memory/session-store";
import type { Provider } from "../../src/providers/interface";
import { createSessionHandoffTurn } from "../../src/session/handoff-runner";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("the single handoff turn receives the recent history of every idle session", async () => {
  const root = mkdtempSync(join(tmpdir(), "handoff-batch-"));
  dirs.push(root);
  const store = new SessionStore(join(root, "sessions.db"));
  const talk = store.createSession("bruno", "talk");
  const ui = store.createSession("bruno", "ui");
  store.appendTurn(talk.id, "user", "talk context");
  store.appendTurn(ui.id, "user", "ui context");
  let options: RunAgentSessionOptions | undefined;
  const turn = createSessionHandoffTurn({
    sessionStore: store,
    roomsDir: root,
    resolveProvider: async () => ({} as Provider),
    loadAgent: async () => ({ name: "bruno", roomDir: root } as LoadedAgent),
    createSession: () => ({
      run: async (input: RunAgentSessionOptions) => {
        options = input;
        writeFileSync(join(root, "HANDOFF.md"), "merged handoff");
        return {} as Awaited<ReturnType<AgentSession["run"]>>;
      },
    }),
  });

  expect(await turn("bruno", talk, { sessions: [talk, ui] })).toBe(true);
  const history = JSON.stringify(options?.priorMessages);
  expect(history).toContain("talk context");
  expect(history).toContain("ui context");
  store.close();
});

test("a batch reads each session from its own store", async () => {
  const root = mkdtempSync(join(tmpdir(), "handoff-two-stores-"));
  dirs.push(root);
  const town = new SessionStore(join(root, "town.db"));
  const cli = new SessionStore(join(root, "cli.db"));
  const ui = town.createSession("bruno", "ui");
  const talk = cli.createSession("bruno", "talk");
  town.appendTurn(ui.id, "user", "context from town");
  cli.appendTurn(talk.id, "user", "context from cli");
  let options: RunAgentSessionOptions | undefined;
  const turn = createSessionHandoffTurn({
    sessionStore: town,
    roomsDir: root,
    resolveProvider: async () => ({} as Provider),
    loadAgent: async () => ({ name: "bruno", roomDir: root } as LoadedAgent),
    createSession: () => ({
      run: async (input: RunAgentSessionOptions) => {
        options = input;
        writeFileSync(join(root, "HANDOFF.md"), "merged handoff");
        return {} as Awaited<ReturnType<AgentSession["run"]>>;
      },
    }),
  });
  await turn("bruno", ui, { sessions: [ui, talk], sources: [{ session: ui, store: town }, { session: talk, store: cli }] });
  const history = JSON.stringify(options?.priorMessages);
  expect(history).toContain("context from town");
  expect(history).toContain("context from cli");
  town.close();
  cli.close();
});
