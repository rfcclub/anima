import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkStore } from "../../src/work/store";
import { handleRequest } from "../../src/server";

const root = mkdtempSync(join(tmpdir(), "agents-endpoint-"));
const rooms = join(root, "rooms");
const workDb = join(root, "work.db");
const previous = { rooms: Bun.env.ANIMA_ROOMS_DIR, work: Bun.env.ANIMA_WORK_DB, token: Bun.env.ANIMA_API_TOKEN };

function room(name: string, label: string, opts: { mount?: boolean; sessionAt?: Date } = {}): void {
  const dir = join(rooms, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.yaml"), JSON.stringify({
    identity: { name, label, identityAnchor: "test" },
    provider: { type: "fixture", model: "fixture-model" },
    policy: { allowedRoots: [root], allowedTools: [] },
    memory: { store: "jsonl" },
    session: { defaultMode: "plan", compactThreshold: 50 },
    boot: { gene: "AGENTS.md", soul: "SOUL.md", sessionContext: ["MEMORY.md"] },
  }));
  if (opts.mount !== false) mkdirSync(join(dir, "mount"), { recursive: true });
  if (opts.sessionAt) {
    mkdirSync(join(dir, "sessions"), { recursive: true });
    const file = join(dir, "sessions", "s1.jsonl");
    writeFileSync(file, "{}\n");
    const { utimesSync } = require("node:fs") as typeof import("node:fs");
    utimesSync(file, opts.sessionAt, opts.sessionAt);
  }
}

function seedWork(workId: string, author: string, state: string, updatedAt: string, issue: number): void {
  const db = new Database(workDb);
  db.run(
    `INSERT INTO works (work_id, repo, issue, approved_digest, author, provider, model, state, branch, root, caps_json, created_at, updated_at)
     VALUES (?, 'o/r', ?, 'abcdef123456', ?, 'p', 'm', ?, 'b', '/tmp/x', '{}', ?, ?)`,
    [workId, issue, author, state, updatedAt, updatedAt],
  );
  db.close();
}

const SESSION_AT = new Date("2026-12-01T10:00:00.000Z");

beforeAll(() => {
  delete Bun.env.ANIMA_API_TOKEN;
  Bun.env.ANIMA_ROOMS_DIR = rooms;
  Bun.env.ANIMA_WORK_DB = workDb;
  WorkStore.open(workDb).close();
  room("alpha", "Alpha", { sessionAt: SESSION_AT });
  room("beta", "Beta");
  room("gamma", "Gamma");
  room("delta", "Delta", { mount: false });
  room("epsilon", "Epsilon");
  seedWork("w-alpha-old", "alpha", "accepted", "2026-11-01T00:00:00.000Z", 1);
  seedWork("w-alpha", "alpha", "running", "2026-12-01T09:00:00.000Z", 2);
  seedWork("w-beta", "beta", "in-review", "2026-12-01T09:00:00.000Z", 3);
  seedWork("w-epsilon", "epsilon", "accepted", "2026-12-01T09:00:00.000Z", 4);
});

afterAll(() => {
  for (const [key, value] of [["ANIMA_ROOMS_DIR", previous.rooms], ["ANIMA_WORK_DB", previous.work], ["ANIMA_API_TOKEN", previous.token]] as const) {
    if (value === undefined) delete Bun.env[key];
    else Bun.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

const local = (path: string, method = "GET") =>
  new Request(`http://127.0.0.1:3700${path}`, { method, headers: { host: "127.0.0.1:3700" } });

async function agents(): Promise<Array<Record<string, unknown>>> {
  const res = await handleRequest(local("/agents"));
  expect(res.status).toBe(200);
  const body = await res.json() as { agents: Array<Record<string, unknown>> };
  expect(Object.keys(body)).toEqual(["agents"]);
  return body.agents;
}

const byId = (list: Array<Record<string, unknown>>, id: string) => list.find((a) => a.id === id)!;

test("GET /agents returns one record per room in the dashboard shape", async () => {
  const list = await agents();
  expect(list.map((a) => a.id).sort()).toEqual(["alpha", "beta", "delta", "epsilon", "gamma"]);
  expect(byId(list, "alpha")).toEqual({
    id: "alpha",
    name: "Alpha",
    harness: "anima",
    state: "working",
    online: true,
    last_seen: SESSION_AT.toISOString(),
    order_id: "w-alpha",
  });
});

test("an unfinished order that is not executing maps to waiting", async () => {
  const beta = byId(await agents(), "beta");
  expect(beta.state).toBe("waiting");
  expect(beta.order_id).toBe("w-beta");
  expect(beta.online).toBe(true);
});

test("an agent with no sessions and no order omits state, last_seen and order_id", async () => {
  const gamma = byId(await agents(), "gamma");
  expect(gamma).toEqual({ id: "gamma", name: "Gamma", harness: "anima", online: true });
});

test("an accepted order is not a current order", async () => {
  const epsilon = byId(await agents(), "epsilon");
  expect("state" in epsilon).toBe(false);
  expect("order_id" in epsilon).toBe(false);
});

test("an agent whose mount is missing is offline", async () => {
  const delta = byId(await agents(), "delta");
  expect(delta.state).toBe("offline");
  expect(delta.online).toBe(false);
});

test("without a work database the endpoint still answers and creates nothing", async () => {
  const missing = join(root, "absent", "work.db");
  Bun.env.ANIMA_WORK_DB = missing;
  try {
    const list = await agents();
    expect(byId(list, "alpha").state).toBeUndefined();
    expect(existsSync(join(root, "absent"))).toBe(false);
  } finally {
    Bun.env.ANIMA_WORK_DB = workDb;
  }
});

test("GET /agents does not write to the work database", async () => {
  const before = statSync(workDb).mtimeMs;
  await agents();
  expect(statSync(workDb).mtimeMs).toBe(before);
  expect(existsSync(`${workDb}-wal`) && statSync(`${workDb}-wal`).size > 0 ? "wal-written" : "clean").toBe("clean");
});

test("only GET is answered", async () => {
  const res = await handleRequest(local("/agents", "POST"));
  expect(res.status).not.toBe(200);
});

test("/status keeps its shape", async () => {
  const res = await handleRequest(local("/status"));
  const body = await res.json() as { agents: Array<Record<string, unknown>> };
  expect(Object.keys(body)).toEqual(["agents"]);
  expect(Object.keys(body.agents[0]!).sort()).toEqual(["label", "lastSession", "mount", "name", "provider"]);
});
