import { test, expect, describe, afterEach } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoadedAgent } from "../../src/agents/loader";
import { HANDOFF_PROMPT, handoffArchiveDir, readHandoff } from "../../src/session/handoff";
import { createHandoffTurn } from "../../src/session/handoff-turn";

const rooms: string[] = [];
afterEach(() => {
  for (const room of rooms.splice(0)) rmSync(room, { recursive: true, force: true });
});

function makeRoom() {
  const room = mkdtempSync(join(tmpdir(), "handoff-turn-"));
  rooms.push(room);
  return room;
}

function fakeAgent(roomDir: string): LoadedAgent {
  return { name: "bruno", label: "Bruno", roomDir } as LoadedAgent;
}

const session = { id: "session-1" } as Parameters<ReturnType<typeof createHandoffTurn>>[1];

describe("the handoff turn before a reset", () => {
  test("runs one turn with the handoff prompt and archives the version it replaces", async () => {
    const room = makeRoom();
    writeFileSync(join(room, "HANDOFF.md"), "yesterday's note");
    const prompts: string[] = [];

    const turn = createHandoffTurn({
      loadAgent: async () => fakeAgent(room),
      runTurn: async (_agent, sessionId, message) => {
        prompts.push(message);
        expect(sessionId).toBe("session-1");
        writeFileSync(join(room, "HANDOFF.md"), "tonight's note");
      },
      now: () => new Date("2026-01-02T00:00:00Z"),
    });

    expect(await turn("bruno", session)).toBe(true);
    expect(prompts).toEqual([HANDOFF_PROMPT]);
    expect(await readHandoff(room)).toBe("tonight's note");
    const copies = readdirSync(handoffArchiveDir(room));
    expect(copies.length).toBe(1);
    expect(copies[0]).toContain("2026-01-02");
    expect(readFileSync(join(handoffArchiveDir(room), copies[0]!), "utf8")).toBe("yesterday's note");
  });

  test("the old note is saved before the turn and survives a turn that fails after writing", async () => {
    const room = makeRoom();
    writeFileSync(join(room, "HANDOFF.md"), "original note");
    let savedBeforeWrite = false;
    const turn = createHandoffTurn({
      loadAgent: async () => fakeAgent(room),
      runTurn: async () => {
        const dir = handoffArchiveDir(room);
        savedBeforeWrite = existsSync(dir) && readdirSync(dir).some((file) => readFileSync(join(dir, file), "utf8") === "original note");
        writeFileSync(join(room, "HANDOFF.md"), "partially written note");
        throw new Error("turn failed");
      },
      now: () => new Date("2026-01-02T00:00:00Z"),
    });
    await expect(turn("bruno", session)).rejects.toThrow("turn failed");
    expect(savedBeforeWrite).toBe(true);
    const dir = handoffArchiveDir(room);
    expect(readdirSync(dir).map((file) => readFileSync(join(dir, file), "utf8"))).toContain("original note");
  });

  test("does not start a handoff turn when an existing note cannot be read", async () => {
    const room = makeRoom();
    const path = join(room, "HANDOFF.md");
    writeFileSync(path, "preserve this note");
    chmodSync(path, 0o000);
    let called = false;
    const turn = createHandoffTurn({
      loadAgent: async () => fakeAgent(room),
      runTurn: async () => { called = true; chmodSync(path, 0o600); writeFileSync(path, "replacement"); },
    });
    try {
      await expect(turn("bruno", session)).rejects.toThrow();
      expect(called).toBe(false);
    } finally {
      chmodSync(path, 0o600);
    }
    expect(readFileSync(path, "utf8")).toBe("preserve this note");
  });

  test("snapshots the exact bytes even if an existing note is not valid UTF-8", async () => {
    const room = makeRoom();
    const original = Buffer.from([0x6f, 0x6c, 0x64, 0xff, 0x0a]);
    writeFileSync(join(room, "HANDOFF.md"), original);
    const turn = createHandoffTurn({
      loadAgent: async () => fakeAgent(room),
      runTurn: async () => { writeFileSync(join(room, "HANDOFF.md"), "new note"); },
    });
    await turn("bruno", session);
    const dir = handoffArchiveDir(room);
    expect(readFileSync(join(dir, readdirSync(dir)[0]!))).toEqual(original);
  });

  test("reports nothing written when the agent leaves no handoff", async () => {
    const room = makeRoom();
    const turn = createHandoffTurn({
      loadAgent: async () => fakeAgent(room),
      runTurn: async () => {},
    });
    expect(await turn("bruno", session)).toBe(false);
    expect(await readHandoff(room)).toBeUndefined();
  });

  test("an unchanged handoff is not archived again", async () => {
    const room = makeRoom();
    writeFileSync(join(room, "HANDOFF.md"), "the same note");
    const turn = createHandoffTurn({
      loadAgent: async () => fakeAgent(room),
      runTurn: async () => {},
      now: () => new Date("2026-01-02T00:00:00Z"),
    });
    expect(await turn("bruno", session)).toBe(true);
    const archive = handoffArchiveDir(room);
    expect(existsSync(archive) ? readdirSync(archive).length : 0).toBe(0);
  });
});
