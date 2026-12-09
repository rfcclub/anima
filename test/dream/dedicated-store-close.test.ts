import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeepDream } from "../../src/dream/deep-dream";

for (const valid of [false, true]) {
  test(`dedicated dream read closes its database when the query ${valid ? "succeeds" : "fails"}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "dedicated-dream-close-"));
    const room = join(root, "rooms", "fixture");
    const dedicatedPath = join(root, "dedicated.db");
    const legacyDir = join(root, "agents", "fixture");
    const previousHome = process.env.ANIMA_HOME;
    mkdirSync(room, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });
    process.env.ANIMA_HOME = root;
    writeFileSync(join(room, "config.yaml"), `memory:\n  dedicatedStore:\n    agent: fixture\n    dbPath: ${dedicatedPath}\n`);
    const date = new Date().toISOString();
    const dedicated = new Database(dedicatedPath);
    try {
      if (valid) {
        dedicated.exec("CREATE TABLE memories (id INTEGER, content TEXT, tags TEXT, confidence REAL, created_at TEXT, is_active INTEGER)");
        dedicated.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)").run(1, "dedicated insight", "[]", 0.8, date, 1);
      } else {
        dedicated.exec("CREATE TABLE unrelated (id INTEGER)");
      }
    } finally {
      dedicated.close();
    }
    const legacy = new Database(join(legacyDir, "memory.db"));
    try {
      legacy.exec("CREATE TABLE neurons (id TEXT, content TEXT, scope TEXT, tags TEXT, confidence REAL, created_at TEXT)");
      legacy.prepare("INSERT INTO neurons VALUES (?, ?, ?, ?, ?, ?)").run("old", "legacy insight", "observation", "[]", 0.8, date);
    } finally {
      legacy.close();
    }
    const close = spyOn(Database.prototype, "close");
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const beams = await new DeepDream().readAgentBeams(room, [date.slice(0, 10)]);
      if (valid) {
        expect(beams.map((beam) => beam.content)).toEqual(["dedicated insight"]);
        expect(warning).toHaveBeenCalledTimes(0);
      } else {
        expect(beams).toEqual([]);
        expect(warning.mock.calls.some((args) => String(args[0]).includes("no such table: memories"))).toBe(true);
      }
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      close.mockRestore();
      warning.mockRestore();
      if (previousHome === undefined) delete process.env.ANIMA_HOME;
      else process.env.ANIMA_HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  });
}
