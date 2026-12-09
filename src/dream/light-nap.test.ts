import { test, expect, beforeEach, afterEach, describe } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { appendBeamEntries, parseBeamEntries, type BeamEntry } from "./light-nap";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "light-nap-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeBeam(overrides: Partial<BeamEntry> = {}): BeamEntry {
  return {
    timestamp: "2026-09-13T18:00:00.000Z",
    agent: "hana",
    session: "pulse:integrate",
    keywords: ["integrate"],
    source: "pulse-anima:integrate",
    content: "Before turn 417 the pacing lever and the harness are one instrument.",
    ...overrides,
  };
}

test("appendBeamEntries writes a beam that parseBeamEntries reads back correctly (round-trip)", async () => {
  const beam = makeBeam();
  await appendBeamEntries(dir, [beam]);

  const filePath = join(dir, "staging", "beams", "2026-09-13.md");
  const content = readFileSync(filePath, "utf-8");
  const parsed = parseBeamEntries(content);

  expect(parsed).toHaveLength(1);
  expect(parsed[0].timestamp).toBe(beam.timestamp);
  expect(parsed[0].agent).toBe("hana");
  expect(parsed[0].session).toBe("pulse:integrate");
  expect(parsed[0].keywords).toEqual(["integrate"]);
  expect(parsed[0].source).toBe("pulse-anima:integrate");
  expect(parsed[0].content).toContain("pacing lever and the harness");
});

test("appendBeamEntries appends to an existing same-date file rather than overwriting it", async () => {
  await appendBeamEntries(dir, [makeBeam({ timestamp: "2026-09-13T18:00:00.000Z", agent: "hana" })]);
  await appendBeamEntries(dir, [makeBeam({ timestamp: "2026-09-13T21:00:00.000Z", agent: "lena" })]);

  const filePath = join(dir, "staging", "beams", "2026-09-13.md");
  const parsed = parseBeamEntries(readFileSync(filePath, "utf-8"));

  expect(parsed).toHaveLength(2);
  expect(parsed.map((b) => b.agent)).toEqual(["hana", "lena"]);
});

test("appendBeamEntries groups entries with different dates into separate files", async () => {
  await appendBeamEntries(dir, [
    makeBeam({ timestamp: "2026-09-12T23:00:00.000Z", agent: "hana" }),
    makeBeam({ timestamp: "2026-09-13T01:00:00.000Z", agent: "lena" }),
  ]);

  const day1 = parseBeamEntries(readFileSync(join(dir, "staging", "beams", "2026-09-12.md"), "utf-8"));
  const day2 = parseBeamEntries(readFileSync(join(dir, "staging", "beams", "2026-09-13.md"), "utf-8"));
  expect(day1).toHaveLength(1);
  expect(day2).toHaveLength(1);
  expect(day1[0].agent).toBe("hana");
  expect(day2[0].agent).toBe("lena");
});

test("appendBeamEntries serialises concurrent writers to the same date file (no lost beam)", async () => {
  const first = makeBeam({ timestamp: "2026-09-13T18:00:00.000Z", agent: "hana" });
  const second = makeBeam({ timestamp: "2026-09-13T19:00:00.000Z", agent: "lena" });

  await Promise.all([appendBeamEntries(dir, [first]), appendBeamEntries(dir, [second])]);

  const parsed = parseBeamEntries(readFileSync(join(dir, "staging", "beams", "2026-09-13.md"), "utf-8"));
  expect(parsed.map((b) => b.agent).sort()).toEqual(["hana", "lena"]);
});

describe("beam file lock ownership", () => {
  test("a live holder is waited on and then times out without touching the file", async () => {
    const filePath = join(dir, "staging", "beams", "2026-09-13.md");
    mkdirSync(join(dir, "staging", "beams"), { recursive: true });
    writeFileSync(filePath, "# Beams — 2026-09-13\n\nuntouched\n");

    // Held by another *live* process: definitely running, however long the
    // write takes. (Our own PID would now be ambiguous — see the reused-PID
    // test below — so liveness has to come from a different process.)
    const holder = Bun.spawn(["sleep", "30"]);
    try {
      writeFileSync(`${filePath}.lock`, JSON.stringify({ pid: holder.pid, at: Date.now() - 3_600_000 }));

      await expect(appendBeamEntries(dir, [makeBeam()])).rejects.toThrow(/locked/);
      expect(readFileSync(filePath, "utf-8")).toBe("# Beams — 2026-09-13\n\nuntouched\n");
    } finally {
      holder.kill();
    }
  }, 10_000);

  test("a holder whose process is gone is reclaimed and the beam is written", async () => {
    const filePath = join(dir, "staging", "beams", "2026-09-13.md");
    mkdirSync(join(dir, "staging", "beams"), { recursive: true });
    writeFileSync(filePath, "# Beams — 2026-09-13\n\n");

    const deadPid = deadProcessId();
    writeFileSync(`${filePath}.lock`, JSON.stringify({ pid: deadPid, at: Date.now() }));

    await appendBeamEntries(dir, [makeBeam()]);

    const parsed = parseBeamEntries(readFileSync(filePath, "utf-8"));
    expect(parsed).toHaveLength(1);
    expect(existsSync(`${filePath}.lock`)).toBe(false);
  }, 10_000);

  test("a stale lock stamped with our own reused PID is reclaimed", async () => {
    const filePath = join(dir, "staging", "beams", "2026-09-13.md");
    mkdirSync(join(dir, "staging", "beams"), { recursive: true });
    writeFileSync(filePath, "# Beams — 2026-09-13\n\n");

    // A previous process held the lock, died without releasing it, and the OS
    // handed its PID to us. The marker names a live PID (ours) that no longer
    // owns this lock, so it must be reclaimed instead of blocking every later
    // writer until the operator deletes the file.
    writeFileSync(
      `${filePath}.lock`,
      JSON.stringify({ pid: process.pid, token: "stale-acquisition", at: Date.now() - 3_600_000 }),
    );

    await appendBeamEntries(dir, [makeBeam()]);

    const parsed = parseBeamEntries(readFileSync(filePath, "utf-8"));
    expect(parsed).toHaveLength(1);
    expect(existsSync(`${filePath}.lock`)).toBe(false);
  }, 10_000);

  test("an unreadable marker is not reclaimed and the wait is bounded", async () => {
    const filePath = join(dir, "staging", "beams", "2026-09-13.md");
    mkdirSync(join(dir, "staging", "beams"), { recursive: true });
    writeFileSync(filePath, "# Beams — 2026-09-13\n\n");
    const lockPath = `${filePath}.lock`;
    writeFileSync(lockPath, JSON.stringify({ pid: 1, at: Date.now() - 3_600_000 }));
    chmodSync(lockPath, 0o000);

    try {
      const started = performance.now();
      await expect(appendBeamEntries(dir, [makeBeam()])).rejects.toThrow(/locked/);
      // Bounded by the lock deadline, not a busy spin.
      expect(performance.now() - started).toBeLessThan(8_000);
      expect(readFileSync(filePath, "utf-8")).toBe("# Beams — 2026-09-13\n\n");
    } finally {
      chmodSync(lockPath, 0o600);
    }
  }, 20_000);

  test("a failed publish leaves the previous file intact", async () => {
    const beamsDir = join(dir, "staging", "beams");
    mkdirSync(beamsDir, { recursive: true });
    const filePath = join(beamsDir, "2026-09-13.md");
    writeFileSync(filePath, "# Beams — 2026-09-13\n\n## Beam — old\n- Agent: hana\n\n");

    // Make the directory refuse new entries: the temporary file cannot be
    // created, so the publish must abort before the visible file changes.
    chmodSync(beamsDir, 0o500);
    try {
      await expect(appendBeamEntries(dir, [makeBeam()])).rejects.toThrow();
    } finally {
      chmodSync(beamsDir, 0o700);
    }
    expect(readFileSync(filePath, "utf-8")).toBe("# Beams — 2026-09-13\n\n## Beam — old\n- Agent: hana\n\n");
  }, 10_000);
});

/** A PID that is certainly not running: spawn and reap one. */
function deadProcessId(): number {
  const child = Bun.spawnSync(["true"]);
  return child.pid;
}
