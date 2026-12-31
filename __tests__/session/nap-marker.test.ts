import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../src/memory/session-store";
import { lightNapFromTurns, napOnce } from "../../src/session/cross-session-memory";

let dir: string;
let roomDir: string;
let store: SessionStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-nap-marker-"));
  roomDir = join(dir, "room");
  store = new SessionStore(join(dir, "sessions.db"));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const beamsText = (room = roomDir): string => {
  try {
    const beamsDir = join(room, "staging", "beams");
    return readdirSync(beamsDir).map((f) => readFileSync(join(beamsDir, f), "utf-8")).join("\n");
  } catch {
    return "";
  }
};
const beamCount = (room = roomDir): number => (beamsText(room).match(/^## Beam/gm) ?? []).length;

const nap = (sessionId: string, agent = "finn", channel = "ui", room = roomDir) =>
  napOnce({ store, roomDir: room, agentName: agent, sessionId, channel });

describe("napOnce marker (#1427)", () => {
  test("a second pass writes no new beams for turns already napped", async () => {
    const s = store.createSession("finn", "ui");
    store.appendTurn(s.id, "user", "I learned a pattern today");
    expect(await nap(s.id)).toBe("wrote");
    expect(await nap(s.id)).toBe("nothing");
    expect(beamCount()).toBe(1);
    store.appendTurn(s.id, "assistant", "I realized it too");
    expect(await nap(s.id)).toBe("wrote");
    expect(beamCount()).toBe(2);
  });

  test("a pass with no keyword match still advances the marker", async () => {
    const s = store.createSession("finn", "ui");
    const turn = store.appendTurn(s.id, "user", "hello there");
    expect(await nap(s.id)).toBe("nothing");
    expect(store.getNapMarker("finn", s.id, "ui")).toBe(turn.id);
    expect(beamCount()).toBe(0);
  });

  test("a failed beam write leaves the marker alone and a later pass retries the same turns", async () => {
    const s = store.createSession("finn", "ui");
    store.appendTurn(s.id, "user", "I discovered a bug");
    writeFileSync(join(dir, "blocked"), "not a directory");
    await expect(nap(s.id, "finn", "ui", join(dir, "blocked"))).rejects.toBeDefined();
    expect(store.getNapMarker("finn", s.id, "ui")).toBe(0);
    expect(await nap(s.id)).toBe("wrote");
    expect(beamCount()).toBe(1);
    expect(store.getNapMarker("finn", s.id, "ui")).toBeGreaterThan(0);
  });

  test("a crash after the append and before the marker write repeats with no duplicate and no loss", async () => {
    const s = store.createSession("finn", "ui");
    store.appendTurn(s.id, "user", "I learned one thing");
    store.appendTurn(s.id, "user", "plain chatter");
    store.appendTurn(s.id, "user", "I realized another");
    // The append lands, then the process dies before the marker write.
    await lightNapFromTurns(roomDir, "finn", s.id, store.getTurns(s.id));
    expect(store.getNapMarker("finn", s.id, "ui")).toBe(0);
    expect(await nap(s.id)).toBe("wrote");
    expect(beamCount()).toBe(2);
    expect(beamsText()).toContain("I learned one thing");
    expect(beamsText()).toContain("I realized another");
  });

  test("a noon flush and a session end at the same time neither skip nor duplicate turns", async () => {
    const s = store.createSession("finn", "ui");
    for (let i = 0; i < 4; i += 1) store.appendTurn(s.id, "user", `insight number ${i}`);
    const results = await Promise.all([nap(s.id), nap(s.id), nap(s.id)]);
    expect(results.filter((r) => r === "wrote")).toHaveLength(1);
    expect(beamCount()).toBe(4);
  });

  test("a marker for one session never moves another", async () => {
    const a = store.createSession("finn", "ui");
    const b = store.createSession("finn", "ui");
    const c = store.createSession("cleo", "ui");
    store.appendTurn(a.id, "user", "insight in a");
    store.appendTurn(b.id, "user", "insight in b");
    store.appendTurn(c.id, "user", "insight in c");
    await nap(a.id);
    expect(store.getNapMarker("finn", b.id, "ui")).toBe(0);
    expect(store.getNapMarker("cleo", c.id, "ui")).toBe(0);
    expect(store.getNapMarker("finn", a.id, "other")).toBe(0);
    await nap(b.id);
    expect(beamCount()).toBe(2);
  });

  test("the marker never moves backward", () => {
    const s = store.createSession("finn", "ui");
    expect(store.recordNapPass("finn", s.id, "ui", 9, "wrote")).toBe(9);
    expect(store.recordNapPass("finn", s.id, "ui", 4, "nothing")).toBe(9);
    expect(store.recordNapPass("finn", s.id, "ui", 20, "failed")).toBe(9);
  });
});

describe("nap marker laws (gdp-wired)", () => {
  const check = (file: string) => {
    const run = Bun.spawnSync([join("node_modules", ".bin", "gdp-wired"), "check", "--no-propose", file], {
      cwd: join(import.meta.dir, "..", ".."),
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
  };

  test("the real advance function proves all four laws", () => {
    const res = check("src/session/nap-marker.ts");
    expect(res.out).toContain("4 of 4 stated laws proven");
    expect(res.code).toBe(0);
  }, 60_000);

  test("negative control: an advance that moves on failure or backward is refused", () => {
    const res = check("test/fixtures/gdp/nap-marker-broken.ts");
    expect(res.out).toContain("broken");
    expect(res.code).toBe(1);
  }, 60_000);
});
