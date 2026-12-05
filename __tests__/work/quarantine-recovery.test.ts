import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWorkConfig, type WorkCaps } from "../../src/work/config";
import { WorkStore, type SessionRecord, type WorkRecord } from "../../src/work/store";
import type { TreeRead } from "../../src/work/stops";

const HEAD = "a".repeat(40);
const WORK = "wabc1234ef0";
let root: string;
let store: WorkStore;
/** The work's own root: the store derives it from its root base, the repo and the work id. */
let workRoot: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "work-quarantine-"));
  store = WorkStore.open(join(root, "work.db"), { rootBase: root });
});
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

/** A blocked work whose last stop recorded `status`, with real files under `<root>/tree/`. */
function blocked(status: string, files: Record<string, string> = {}): WorkRecord {
  const work = store.createWork({
    repo: "test/repo", issue: 7, approvedDigest: "a".repeat(12), workId: WORK,
    config: loadWorkConfig({ caps: { maxSessions: 1 } }),
  }).work;
  workRoot = work.root;
  mkdirSync(join(work.root, "tree"), { recursive: true });
  for (const [path, body] of Object.entries(files)) {
    const full = join(work.root, "tree", path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  }
  const reserved = store.reserveSession(work.workId, { jobId: "job", claimId: "claim" });
  if (!reserved.ok) throw new Error("reservation failed");
  const session: SessionRecord = reserved.session;
  store.closeSession(session.sessionId, { iterations: 3, execMs: 1000, stopCause: "max_reached" });
  store.recordStop({
    sessionId: session.sessionId, workId: work.workId, adapter: "loop", stopCause: "max_reached",
    cessation: "proven", cessationCheck: null, head: HEAD, status, evidence: "unavailable",
    trusted: true, interrupted: false,
  });
  store.setState(work.workId, "blocked", "sessions exhausted");
  return store.getWork(WORK)!;
}

/** `rev-parse` answers the checkpoint head; `--others` lists whatever the caller passes as untracked. */
function treeRead(untracked: () => string = () => ""): TreeRead {
  return (_path, args) => {
    if (args[0] === "rev-parse") return `${HEAD}\n`;
    if (args[0] === "ls-files" && args.includes("--others")) return untracked();
    return "";
  };
}

async function recover(
  quarantine: string[], caps: Partial<WorkCaps> = { maxSessions: 4 }, read: TreeRead = treeRead(),
): Promise<WorkRecord> {
  const { recoverWork } = await import("../../src/work/recover");
  return recoverWork({ store, read }, { workId: WORK, caps, base: HEAD, quarantine });
}

const sha = (body: string) => createHash("sha256").update(body).digest("hex");

describe("quarantining an untracked checkpoint", () => {
  test("naming every non-generated untracked path moves it out and records path, size and hash", async () => {
    blocked("?? probe.ts\n", { "probe.ts": "four lines\n" });
    const out = await recover(["probe.ts"]);

    expect(out.state).toBe("checkpointed");
    expect(existsSync(join(workRoot, "tree", "probe.ts"))).toBe(false);
    const event = store.listEvents(WORK).find((e) => e.kind === "operator-recovery")!;
    const detail = event.detail as { quarantine: Array<{ path: string; size: number; sha256: string }> };
    expect(detail.quarantine).toEqual([{ path: "probe.ts", size: 11, sha256: sha("four lines\n") }]);
    // The directory is named by the recovery event's own sequence, so a later reader can find it.
    expect(existsSync(join(workRoot, "quarantine", String(event.seq), "probe.ts"))).toBe(true);
    expect(readFileSync(join(workRoot, "quarantine", String(event.seq), "probe.ts"), "utf8")).toBe("four lines\n");
  });

  test("a named directory covers every recorded path under it and keeps the layout", async () => {
    blocked("?? .scratch/a.ts\n?? .scratch/deep/b.ts\n", { ".scratch/a.ts": "a", ".scratch/deep/b.ts": "bb" });
    const out = await recover([".scratch"]);

    expect(out.state).toBe("checkpointed");
    const event = store.listEvents(WORK).find((e) => e.kind === "operator-recovery")!;
    const { quarantine } = event.detail as { quarantine: Array<{ path: string; size: number; sha256: string }> };
    expect(quarantine.map((f) => f.path)).toEqual([".scratch/a.ts", ".scratch/deep/b.ts"]);
    expect(readFileSync(join(workRoot, "quarantine", String(event.seq), ".scratch", "deep", "b.ts"), "utf8")).toBe("bb");
  });

  test("an unnamed untracked path is refused by name and nothing is moved", async () => {
    blocked("?? probe.ts\n?? kept.ts\n", { "probe.ts": "x", "kept.ts": "y" });
    await expect(recover(["probe.ts"])).rejects.toThrow(/not named for quarantine: kept\.ts/);

    expect(existsSync(join(workRoot, "tree", "probe.ts"))).toBe(true);
    expect(existsSync(join(workRoot, "tree", "kept.ts"))).toBe(true);
    expect(existsSync(join(workRoot, "quarantine"))).toBe(false);
    expect(store.getWork(WORK)!.state).toBe("blocked");
  });

  test("a named path that the recorded status does not hold is refused by name", async () => {
    blocked("?? probe.ts\n", { "probe.ts": "x", "other.ts": "y" });
    await expect(recover(["probe.ts", "other.ts"])).rejects.toThrow(/not in the recorded checkpoint status: other\.ts/);

    expect(existsSync(join(workRoot, "tree", "probe.ts"))).toBe(true);
    expect(store.getWork(WORK)!.state).toBe("blocked");
  });

  test("a tracked change is still refused, whatever is named", async () => {
    blocked(" M src/a.ts\n?? probe.ts\n", { "probe.ts": "x" });
    await expect(recover(["probe.ts"])).rejects.toThrow(/dirty checkpoint contents cannot be verified/);

    expect(existsSync(join(workRoot, "tree", "probe.ts"))).toBe(true);
    expect(store.getWork(WORK)!.state).toBe("blocked");
  });

  test.each([
    ["a symlink", () => symlinkSync("/etc/hosts", join(workRoot, "tree", "probe.ts")), /symlink/],
    ["a path that escapes the tree", () => {}, /not a plain repository-relative path/],
  ])("%s is refused", async (_label, prepare, reason) => {
    blocked("?? probe.ts\n");
    prepare();
    const named = _label === "a path that escapes the tree" ? ["../outside.ts"] : ["probe.ts"];
    await expect(recover(named)).rejects.toThrow(reason);

    expect(store.getWork(WORK)!.state).toBe("blocked");
    expect(existsSync(join(workRoot, "quarantine"))).toBe(false);
  });

  test("a later check that refuses puts every moved file back with its original hash", async () => {
    blocked("?? probe.ts\n", { "probe.ts": "four lines\n" });
    // The tree only starts looking dirty once a file has been moved out, i.e. after the move succeeded.
    const read: TreeRead = (at, args) => {
      if (args[0] === "rev-parse") return `${HEAD}\n`;
      if (args[0] === "ls-files" && args.includes("--others")) {
        const moved = existsSync(join(workRoot, "quarantine")) && !existsSync(join(workRoot, "tree", "probe.ts"));
        return moved ? "stray.ts\0" : "";
      }
      return "";
    };

    await expect(recover(["probe.ts"], { maxSessions: 4 }, read)).rejects.toThrow(/recovery refused/);

    expect(readFileSync(join(workRoot, "tree", "probe.ts"), "utf8")).toBe("four lines\n");
    expect(sha(readFileSync(join(workRoot, "tree", "probe.ts"), "utf8"))).toBe(sha("four lines\n"));
    expect(store.getWork(WORK)!.state).toBe("blocked");
    expect(store.listEvents(WORK).some((e) => e.kind === "operator-recovery")).toBe(false);
  });

  test("a clean checkpoint recovers exactly as before, with an empty quarantine", async () => {
    blocked("");
    const out = await recover([]);

    expect(out.state).toBe("checkpointed");
    const event = store.listEvents(WORK).find((e) => e.kind === "operator-recovery")!;
    expect((event.detail as { quarantine: unknown }).quarantine).toEqual([]);
  });

  test("a clean checkpoint refuses a named path, because the status holds none", async () => {
    blocked("", { "probe.ts": "x" });
    await expect(recover(["probe.ts"])).rejects.toThrow(/not in the recorded checkpoint status: probe\.ts/);
  });
});

describe("--quarantine parsing", () => {
  test("repeatable, and refused when duplicated or left without a value", async () => {
    const { parseRecoveryArgs } = await import("../../src/work/recover");
    expect(parseRecoveryArgs(["recover", WORK, "--base", HEAD, "--quarantine", "a.ts", "--quarantine=b/c.ts"]).quarantine)
      .toEqual(["a.ts", "b/c.ts"]);
    expect(() => parseRecoveryArgs(["recover", WORK, "--base", HEAD, "--quarantine", "a.ts", "--quarantine", "a.ts"]))
      .toThrow(/duplicate --quarantine a\.ts/);
    expect(() => parseRecoveryArgs(["recover", WORK, "--base", HEAD, "--quarantine"])).toThrow(/--quarantine requires/);
    expect(parseRecoveryArgs(["recover", WORK, "--base", HEAD]).quarantine).toEqual([]);
  });
});

// --- review follow-ups on #745 -------------------------------------------------

describe("review follow-ups (PR #745)", () => {
  test("a non-generated ignored ('!!') entry can be named and is then treated as clean (samus)", async () => {
    blocked("!! local-notes.txt\n", { "local-notes.txt": "kept\n" });
    const out = await recover(["local-notes.txt"]);

    expect(out.state).toBe("checkpointed");
    expect(existsSync(join(workRoot, "tree", "local-notes.txt"))).toBe(false);
    const event = store.listEvents(WORK).find((e) => e.kind === "operator-recovery")!;
    const { quarantine } = event.detail as { quarantine: Array<{ path: string }> };
    expect(quarantine.map((f) => f.path)).toEqual(["local-notes.txt"]);
    expect(readFileSync(join(workRoot, "quarantine", String(event.seq), "local-notes.txt"), "utf8")).toBe("kept\n");
  });

  test("a C-quoted untracked path (space, quote, non-ASCII) can be named by its real path (carin)", async () => {
    const name = "my notes \u00e9\u1ea1ng.txt";
    blocked(`?? "${name.replace(/([\\"])/g, "\\$1")}"\n`, { [name]: "body\n" });
    const out = await recover([name]);

    expect(out.state).toBe("checkpointed");
    expect(existsSync(join(workRoot, "tree", name))).toBe(false);
    const event = store.listEvents(WORK).find((e) => e.kind === "operator-recovery")!;
    const { quarantine } = event.detail as { quarantine: Array<{ path: string }> };
    expect(quarantine.map((f) => f.path)).toEqual([name]);
    expect(readFileSync(join(workRoot, "quarantine", String(event.seq), name), "utf8")).toBe("body\n");
  });

  test("a rollback after a successful quarantine puts the moved files back (lumina)", async () => {
    blocked("?? probe.ts\n", { "probe.ts": "four lines\n" });
    const { Database } = await import("bun:sqlite");
    const db = new Database(join(root, "work.db"));
    db.run("CREATE TRIGGER refuse_recovery BEFORE INSERT ON work_events WHEN NEW.kind = 'operator-recovery' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END");
    try {
      await expect(recover(["probe.ts"])).rejects.toThrow(/audit unavailable/);
    } finally {
      db.run("DROP TRIGGER refuse_recovery");
      db.close();
    }
    // SQLite rolled the work back; the moved file is back at its original path with its original bytes, and the
    // quarantine directory holds nothing a later retry would overwrite.
    expect(readFileSync(join(workRoot, "tree", "probe.ts"), "utf8")).toBe("four lines\n");
    expect(existsSync(join(workRoot, "quarantine"))).toBe(false);
    expect(store.getWork(WORK)!.state).toBe("blocked");
    // A retry with the same event sequence is safe: the tree is byte-identical to before.
    const out = await recover(["probe.ts"]);
    expect(out.state).toBe("checkpointed");
    const event = store.listEvents(WORK).find((e) => e.kind === "operator-recovery")!;
    expect(readFileSync(join(workRoot, "quarantine", String(event.seq), "probe.ts"), "utf8")).toBe("four lines\n");
  });
});
