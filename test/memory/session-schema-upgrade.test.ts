import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionStore } from "../../src/memory/session-store";

test("a version 1 database from before the later additions gets them and stays version 1", () => {
  const dir = mkdtempSync(join(tmpdir(), "anima-session-upgrade-"));
  try {
    const path = join(dir, "sessions.db");
    new SessionStore(path).close();
    const before = new Database(path);
    before.run("DROP TABLE session_context_breakdowns");
    before.run("DROP TABLE session_nap_marks");
    before.run("ALTER TABLE turns DROP COLUMN deleted_at");
    before.run("INSERT INTO sessions (id, agent, channel, started) VALUES ('s', 'a', 'talk', '2026-01-01')");
    before.run("INSERT INTO turns (session_id, role, content, ts, deleted) VALUES ('s', 'user', 'gone', '2026-01-01', 1)");
    before.run("INSERT INTO turns (session_id, role, content, ts, deleted) VALUES ('s', 'user', 'kept', '2026-01-01', 0)");
    before.close();

    new SessionStore(path).close();

    const after = new Database(path, { readonly: true });
    expect(after.query("SELECT name FROM sqlite_master WHERE name = 'session_context_breakdowns'").all()).toHaveLength(1);
    expect(after.query("SELECT name FROM sqlite_master WHERE name = 'session_nap_marks'").all()).toHaveLength(1);
    const turns = after.query("SELECT content, deleted_at FROM turns ORDER BY id").all() as Array<{ content: string; deleted_at: string | null }>;
    expect(turns[0]!.deleted_at).not.toBeNull();
    expect(turns[1]!.deleted_at).toBeNull();
    // Older binaries refuse a higher user_version, and these additions are safe for them.
    expect((after.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(1);
    after.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
