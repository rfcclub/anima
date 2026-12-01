import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  HindsightRouteError,
  resolveHindsightRoute,
  resolveRoomsDir,
} from "../../scripts/hindsight-route";

let testDir: string;
let roomsDir: string;

const ROOM_CONFIG = (agent: string, dbPath: string) =>
  `identity:\n  name: ${agent}\n  label: ${agent}\nprovider:\n  type: claude\npolicy:\n  allowedRoots:\n    - /tmp\nsession:\n  defaultMode: plan\n  autoModeOptIn: false\n  compactThreshold: 60000\nboot:\n  gene: PREFACE.md\n  sessionContext:\n    - RECENT.md\nmemory:\n  crossSessionBootstrap: true\n  dedicatedStore:\n    agent: ${agent}\n    dbPath: ${dbPath}\n`;

function writeRoomConfig(agent: string, body: string): string {
  const dir = join(roomsDir, agent);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "config.yaml");
  writeFileSync(path, body);
  return path;
}

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), "hindsight-route-"));
  roomsDir = join(testDir, "rooms");
});

afterEach(() => {
  if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
});

describe("resolveRoomsDir", () => {
  test("uses ANIMA_ROOMS_DIR like the server, else the server's ./rooms default", () => {
    expect(resolveRoomsDir({ ANIMA_ROOMS_DIR: "/custom/rooms" }, "/work")).toBe(
      "/custom/rooms",
    );
    expect(resolveRoomsDir({}, "/work")).toBe("/work/rooms");
  });
});

describe("resolveHindsightRoute", () => {
  test("a custom room root routes the agent to its dedicated backend", () => {
    const dedicatedDb = join(testDir, "episodic", "agent.db");
    writeRoomConfig("fixture-agent", ROOM_CONFIG("fixture-agent", dedicatedDb));

    const route = resolveHindsightRoute({
      agent: "fixture-agent",
      env: { ANIMA_ROOMS_DIR: roomsDir },
      cwd: testDir,
    });

    expect(route.dedicated).toBe(true);
    expect(route.dbPath).toBe(dedicatedDb);
    expect(route.agentName).toBe("fixture-agent");
    // Routing never touches the legacy per-agent store.
    expect(route.dbPath).not.toContain(join(".anima", "agents"));
  });

  test("a missing explicit --config is an error, not an un-routed fallback", () => {
    const missing = join(testDir, "nope", "config.yaml");

    expect(() =>
      resolveHindsightRoute({
        agent: "fixture-agent",
        configPath: missing,
        env: { ANIMA_ROOMS_DIR: roomsDir },
        cwd: testDir,
      }),
    ).toThrow(HindsightRouteError);
  });

  test("an unreadable room config does not downgrade a routed agent", () => {
    writeRoomConfig("fixture-agent", "memory:\n  dedicatedStore: [unclosed\n");

    expect(() =>
      resolveHindsightRoute({
        agent: "fixture-agent",
        env: { ANIMA_ROOMS_DIR: roomsDir },
        cwd: testDir,
      }),
    ).toThrow(HindsightRouteError);
  });

  test("a config routing the agent to another owner is refused", () => {
    writeRoomConfig("fixture-agent", ROOM_CONFIG("someone-else", join(testDir, "x.db")));

    expect(() =>
      resolveHindsightRoute({
        agent: "fixture-agent",
        env: { ANIMA_ROOMS_DIR: roomsDir },
        cwd: testDir,
      }),
    ).toThrow(/dedicated store for/);
  });

  test("a config routing the agent to another owner is refused even with --db", () => {
    // `--db` overrides the destination but not the row owner: agentName still
    // comes from the config, so the mismatch must stop the sync.
    writeRoomConfig("fixture-agent", ROOM_CONFIG("someone-else", join(testDir, "x.db")));

    expect(() =>
      resolveHindsightRoute({
        agent: "fixture-agent",
        dbPath: join(testDir, "explicit.db"),
        env: { ANIMA_ROOMS_DIR: roomsDir },
        cwd: testDir,
      }),
    ).toThrow(/dedicated store for/);
  });

  test("only an agent with no dedicated backend keeps the legacy store", () => {
    const route = resolveHindsightRoute({
      agent: "cleo",
      env: { ANIMA_ROOMS_DIR: roomsDir },
      cwd: testDir,
    });

    expect(route.dedicated).toBe(false);
    expect(route.dbPath).toBe(join(homedir(), ".anima", "agents", "cleo", "memory.db"));
  });
});

describe("hindsight-neuron-sync CLI", () => {
  /** Run the CLI under a throwaway HOME with a custom room root. */
  function runCli(agent: string, home: string, extraArgs: string[] = []) {
    // Point Hindsight at a closed port: the sync fails fast, but routing has
    // already decided (and opened) the destination by then.
    mkdirSync(join(home, ".hindsight"), { recursive: true });
    writeFileSync(
      join(home, ".hindsight", "coding-agent.json"),
      JSON.stringify({ apiUrl: "http://127.0.0.1:1" }),
    );
    return Bun.spawnSync([
      process.execPath,
      join(import.meta.dir, "..", "..", "scripts", "hindsight-neuron-sync.ts"),
      "--bank",
      "fixture-bank",
      "--agent",
      agent,
      ...extraArgs,
    ], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        TMPDIR: process.env.TMPDIR ?? tmpdir(),
        ANIMA_ROOMS_DIR: join(home, "rooms"),
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30000,
    });
  }

  test("a routed agent's sync never re-creates the retired memory.db", () => {
    const home = join(testDir, "home");
    const homeRooms = join(home, "rooms");
    const dedicatedDb = join(home, "episodic", "fixture-agent.db");
    mkdirSync(join(homeRooms, "fixture-agent"), { recursive: true });
    writeFileSync(
      join(homeRooms, "fixture-agent", "config.yaml"),
      ROOM_CONFIG("fixture-agent", dedicatedDb),
    );

    runCli("fixture-agent", home);

    // Routing opened the dedicated backend; the legacy store was never touched.
    expect(existsSync(dedicatedDb)).toBe(true);
    expect(existsSync(join(home, ".anima", "agents", "fixture-agent", "memory.db"))).toBe(
      false,
    );
  });

  test("a missing explicit --config fails instead of creating memory.db", () => {
    const home = join(testDir, "home-missing");
    const result = runCli("fixture-agent", home, [
      "--config",
      join(home, "nope", "config.yaml"),
    ]);

    expect(result.exitCode).toBe(2);
    expect(new TextDecoder().decode(result.stderr)).toContain("config not found");
    expect(existsSync(join(home, ".anima", "agents", "fixture-agent", "memory.db"))).toBe(
      false,
    );
  });
});
