import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contextWindowFor } from "../../src/providers/context-windows";
import { TokenLedger } from "../../src/cost/ledger";
import { setDefaultLedger } from "../../src/cost/logger";
import { SessionManager } from "../../src/session/manager";
import { getSessionStore } from "../../src/ui/services/session-store";
import { handleSession } from "../../src/ui/features/town/api/session";

let dir: string;
let ledger: TokenLedger;
const prevState = Bun.env.ANIMA_UI_STATE_DIR;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "town-context-"));
  Bun.env.ANIMA_UI_STATE_DIR = dir;
  ledger = new TokenLedger(new Database(":memory:"));
  setDefaultLedger(ledger);
});

afterEach(() => {
  setDefaultLedger(null);
  if (prevState === undefined) delete Bun.env.ANIMA_UI_STATE_DIR; else Bun.env.ANIMA_UI_STATE_DIR = prevState;
  rmSync(dir, { recursive: true, force: true });
});

function call(sessionId: string, callId: string, startedAt: string, input: number | null, read: number | null, write: number | null, model = "claude-test") {
  ledger.recordCall({
    callId, agentId: "a", sessionId, backend: "claude", startedAt, latencyMs: 1, status: "ok", coverage: "complete",
    details: [{ model, inputTokens: input, outputTokens: 1, cacheReadTokens: read, cacheWriteTokens: write }],
  });
}

async function sessionJson(agent: string) {
  return (await handleSession(agent)).json() as Promise<any>;
}

test("with nothing recorded, the context is unavailable, not zero", async () => {
  const body = await sessionJson("fixture");
  expect(body.context.sections).toBeNull();
  expect(body.context.sectionTotalEstimated).toBeNull();
  expect(body.context.receivedTokens).toBeNull();
  expect(body.context.percent).toBeNull();
  expect("estimatedTokens" in body).toBe(false);
});

test("returns the recorded sections with their sum, not turns * 150", async () => {
  const store = getSessionStore();
  const session = new SessionManager({ store }).openSession("fixture", "ui");
  store.recordContextBreakdown(session.id, [{ name: "System prompt", tokens: 1000 }, { name: "History", tokens: 234 }], "claude-test");
  store.close();
  const body = await sessionJson("fixture");
  expect(body.context.sections).toEqual([{ name: "System prompt", tokens: 1000 }, { name: "History", tokens: 234 }]);
  expect(body.context.sectionTotalEstimated).toBe(1234);
  expect(body.context.recordedAt).toBeString();
  // survives a fresh store handle (server restart)
  expect((await sessionJson("fixture")).context.sectionTotalEstimated).toBe(1234);
});

test("received tokens sum input, cache read and cache write of the latest call, with a percent for a known model", async () => {
  const store = getSessionStore();
  const session = new SessionManager({ store }).openSession("fixture", "ui");
  store.close();
  call(session.id, "c1", "2026-01-01T00:00:00.000Z", 5, 1000, 0);
  call(session.id, "c2", "2026-01-01T00:00:05.000Z", 100, 19_000, 900);
  const body = await sessionJson("fixture");
  expect(body.context.receivedTokens).toBe(20_000);
  expect(body.context.maxTokens).toBe(200_000);
  expect(body.context.percent).toBe(10);
});

test("an unknown model shows received tokens without a percentage; unreported input is unavailable", async () => {
  const store = getSessionStore();
  const session = new SessionManager({ store }).openSession("fixture", "ui");
  store.close();
  call(session.id, "c1", "2026-01-01T00:00:00.000Z", 50, 0, 0, "mystery-model");
  let body = await sessionJson("fixture");
  expect(body.context.receivedTokens).toBe(50);
  expect(body.context.maxTokens).toBeNull();
  expect(body.context.percent).toBeNull();
  call(session.id, "c2", "2026-01-01T00:00:09.000Z", null, null, null);
  body = await sessionJson("fixture");
  expect(body.context.receivedTokens).toBeNull();
});

test("context window lookup uses the longest matching prefix and knows nothing about unknown models", () => {
  expect(contextWindowFor("claude-sonnet-x")).toBe(200_000);
  expect(contextWindowFor("unknown")).toBeNull();
  expect(contextWindowFor(null)).toBeNull();
});
