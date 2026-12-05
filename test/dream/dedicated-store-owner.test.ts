import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { DeepDream } from "../../src/dream/deep-dream";
import { appendBeamEntries } from "../../src/dream/light-nap";

let root: string;
let room: string;
let dedicatedPath: string;
let previousHome: string | undefined;
let today: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dream-store-owner-"));
  room = join(root, "rooms", "fixture");
  dedicatedPath = join(root, "dedicated.db");
  const legacyDir = join(root, "agents", "fixture");
  mkdirSync(room, { recursive: true });
  mkdirSync(legacyDir, { recursive: true });
  previousHome = process.env.ANIMA_HOME;
  process.env.ANIMA_HOME = root;
  const date = new Date().toISOString();
  today = date.slice(0, 10);

  const dedicated = new Database(dedicatedPath);
  try {
    dedicated.exec("CREATE TABLE memories (id INTEGER, content TEXT, tags TEXT, confidence REAL, created_at TEXT, is_active INTEGER)");
    dedicated.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)").run(1, "dedicated insight", "[]", 0.8, date, 1);
  } finally { dedicated.close(); }
  const legacy = new Database(join(legacyDir, "memory.db"));
  try {
    legacy.exec("CREATE TABLE neurons (id TEXT, content TEXT, scope TEXT, tags TEXT, confidence REAL, created_at TEXT)");
    legacy.prepare("INSERT INTO neurons VALUES (?, ?, ?, ?, ?, ?)").run("old", "legacy insight", "observation", "[]", 0.8, date);
  } finally { legacy.close(); }
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.ANIMA_HOME;
  else process.env.ANIMA_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

function configure(agentLine: string, identity = ""): void {
  writeFileSync(join(room, "config.yaml"), `${identity}memory:\n  dedicatedStore:\n${agentLine}    dbPath: ${dedicatedPath}\n`);
}

async function expectInvalidRouting(field: string): Promise<void> {
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const beams = await new DeepDream().readAgentBeams(room, [today]);
    expect(beams).toEqual([]);
    expect(warning.mock.calls.some((args) => String(args[0]).includes("unreadable dedicated store routing"))).toBe(true);
    expect(warning.mock.calls.some((args) => String(args[0]).includes(field))).toBe(true);
  } finally { warning.mockRestore(); }
}

test("dedicated dream routing refuses a different agent without legacy fallback", async () => {
  configure("    agent: another-fixture\n");
  await expectInvalidRouting("memory.dedicatedStore.agent");
});

test("dedicated dream routing refuses absent or malformed store agents", async () => {
  for (const agent of ["", "    agent: ''\n", "    agent: 42\n", "    agent: []\n"]) {
    configure(agent);
    await expectInvalidRouting("memory.dedicatedStore.agent");
  }
});

test("dedicated dream routing refuses a contradictory or malformed identity", async () => {
  for (const identity of ["identity:\n  name: another-fixture\n", "identity: invalid\n", "identity: {}\n", "identity: null\n"]) {
    configure("    agent: fixture\n", identity);
    await expectInvalidRouting("identity.name");
  }
});

test("staged beams take precedence over an invalid dedicated declaration", async () => {
  configure("    agent: another-fixture\n");
  await appendBeamEntries(room, [{ timestamp: `${today}T12:00:00.000Z`, agent: "fixture", session: "s1",
    keywords: ["insight"], source: "fixture", content: "staged insight" }]);
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const beams = await new DeepDream().readAgentBeams(room, [today]);
    expect(beams.map((beam) => beam.content)).toEqual(["staged insight"]);
    expect(warning).not.toHaveBeenCalled();
  } finally { warning.mockRestore(); }
});

test("dedicated dream routing reads a matching agent's dedicated store", async () => {
  for (const identity of ["", "identity:\n  name: fixture\n"]) {
    configure("    agent: fixture\n", identity);
    const beams = await new DeepDream().readAgentBeams(room, [today]);
    expect(beams.map((beam) => beam.content)).toEqual(["dedicated insight"]);
  }
});

test("dedicated dream routing accepts a matching room with POSIX separators", async () => {
  room = join(root, "posix", "fixture").replaceAll("\\", "/");
  mkdirSync(room, { recursive: true });
  configure("    agent: fixture\n", "identity:\n  name: fixture\n");
  const beams = await new DeepDream(posix.basename).readAgentBeams(room, [today]);
  expect(beams.map((beam) => beam.content)).toEqual(["dedicated insight"]);
});

test("dedicated dream routing accepts a matching room with Windows separators", async () => {
  // On POSIX this creates a directory containing a backslash, so the test can
  // simulate Windows basename behavior without needing a Windows filesystem.
  room = join(root, "windows\\fixture");
  mkdirSync(room, { recursive: true });
  configure("    agent: fixture\n", "identity:\n  name: fixture\n");
  const beams = await new DeepDream(win32.basename).readAgentBeams(room, [today]);
  expect(beams.map((beam) => beam.content)).toEqual(["dedicated insight"]);
});
