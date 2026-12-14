import { test, expect, beforeEach, afterEach } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { acquireBeamFileLock, appendBeamEntries, parseBeamEntries, type BeamEntry } from "./light-nap";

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

test("appendBeamEntries does not duplicate a beam already recorded for the same session event", async () => {
  const beam = makeBeam({ session: "session-1" });
  await appendBeamEntries(dir, [beam]);
  // A second end handler summarizing the same turns must not append the same beams again.
  await appendBeamEntries(dir, [beam]);

  const parsed = parseBeamEntries(readFileSync(join(dir, "staging", "beams", "2026-09-13.md"), "utf-8"));
  expect(parsed).toHaveLength(1);
});

test("concurrent appends to one date file do not lose each other's beams", async () => {
  await Promise.all([
    appendBeamEntries(dir, [makeBeam({ timestamp: "2026-09-13T18:00:00.000Z", session: "a" })]),
    appendBeamEntries(dir, [makeBeam({ timestamp: "2026-09-13T21:00:00.000Z", session: "b" })]),
  ]);

  const parsed = parseBeamEntries(readFileSync(join(dir, "staging", "beams", "2026-09-13.md"), "utf-8"));
  expect(parsed.map((b) => b.session).sort()).toEqual(["a", "b"]);
});

test("separate processes appending to one date file do not lose each other's beams", async () => {
  // The in-process lock cannot prove this: each process has its own `beamFileLocks` map, so without
  // a cross-process lock the whole-file read-modify-write of one process overwrites the other's
  // beams (#631 review). Run the real append path in sibling processes on one date file.
  const spawn = (session: string, timestamp: string) =>
    Bun.spawn([
      process.execPath,
      join(import.meta.dir, "..", "..", "__tests__", "dream", "fixtures", "beam-appender.ts"),
      dir,
      session,
      timestamp,
    ], { stdout: "pipe", stderr: "pipe" });

  const children = [
    spawn("session-a", "2026-09-13T18:00:00.000Z"),
    spawn("session-b", "2026-09-13T21:00:00.000Z"),
    spawn("session-c", "2026-09-13T22:30:00.000Z"),
  ];
  for (const child of children) {
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
  }

  const parsed = parseBeamEntries(readFileSync(join(dir, "staging", "beams", "2026-09-13.md"), "utf-8"));
  expect(parsed.map((b) => b.session).sort()).toEqual(["session-a", "session-b", "session-c"]);
});

test("a completed append leaves no lock file behind", async () => {
  await appendBeamEntries(dir, [makeBeam()]);
  expect(existsSync(join(dir, "staging", "beams", "2026-09-13.md.lock"))).toBe(false);
});

test("a stale lock file left by a dead process is broken instead of wedging the file", async () => {
  const beamsDir = join(dir, "staging", "beams");
  mkdirSync(beamsDir, { recursive: true });
  const lockPath = join(beamsDir, "2026-09-13.md.lock");
  writeFileSync(lockPath, "");
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(lockPath, old, old);

  await appendBeamEntries(dir, [makeBeam()]);

  expect(parseBeamEntries(readFileSync(join(beamsDir, "2026-09-13.md"), "utf-8"))).toHaveLength(1);
});

test("release is owner-checked: a holder whose lock was taken over never deletes the new owner's lock", async () => {
  const lockPath = join(dir, "owner-check.lock");
  const first = await acquireBeamFileLock(lockPath);
  // Simulate a takeover: a peer rewrites the lock with its own owner token and pid.
  writeFileSync(lockPath, JSON.stringify({ token: "peer-token", pid: process.pid }));

  await first.release();

  // The original holder must not unlink a lock it no longer owns.
  expect(existsSync(lockPath)).toBe(true);
});

test("release deletes the lock it still owns", async () => {
  const lockPath = join(dir, "owned.lock");
  const lock = await acquireBeamFileLock(lockPath);
  expect(existsSync(lockPath)).toBe(true);
  await lock.release();
  expect(existsSync(lockPath)).toBe(false);
});

test("a lock held by a live process is not reclaimed by a waiter even after the stale window", async () => {
  const lockPath = join(dir, "live-holder.lock");
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "..", "..", "__tests__", "dream", "fixtures", "beam-lock-holder.ts"), lockPath, "30000"], {
    stdout: "pipe", stderr: "pipe",
  });
  try {
    // Wait for the child to report it holds the lock.
    const reader = child.stdout.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("held");

    // Age the lock file past the stale window. A pid-blind waiter would break it; this one must
    // not, because the recorded owner process is still alive (#631 review).
    const old = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(lockPath, old, old);

    await expect(
      acquireBeamFileLock(lockPath, { staleMs: 1000, waitMs: 300, retryMs: 20 }),
    ).rejects.toThrow(/timed out waiting for beam file lock/);
  } finally {
    child.kill();
    await child.exited;
  }
});

test("a lock left by a dead process is reclaimed, so a crash cannot wedge the file", async () => {
  const lockPath = join(dir, "dead-holder.lock");
  // A pid that is not running (a very high pid is not in use on the test host).
  writeFileSync(lockPath, JSON.stringify({ token: "dead", pid: 2 ** 22 }));
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(lockPath, old, old);

  const lock = await acquireBeamFileLock(lockPath, { staleMs: 1000, waitMs: 2000, retryMs: 20 });
  expect(existsSync(lockPath)).toBe(true);
  await lock.release();
  expect(existsSync(lockPath)).toBe(false);
});

test("a reclaim never deletes a peer's fresh lock published after the stale inspection", async () => {
  const lockPath = join(dir, "reclaim-window.lock");
  writeFileSync(lockPath, JSON.stringify({ token: "dead", pid: 2 ** 22 }));
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(lockPath, old, old);

  // A peer publishes a live lock in the window between our stale inspection and our reclaim, which
  // is exactly the interleaving two waiters used to lose mutual exclusion on (#631 review). The
  // waiter must leave the peer's lock alone and keep waiting rather than unlink it and enter the
  // critical section alongside the peer.
  let seamRan = false;
  await expect(
    acquireBeamFileLock(lockPath, {
      staleMs: 1000,
      waitMs: 300,
      retryMs: 5,
      onStaleObserved: (path) => {
        if (seamRan) return;
        seamRan = true;
        writeFileSync(path, JSON.stringify({ token: "peer-live", pid: process.pid }));
      },
    }),
  ).rejects.toThrow(/timed out waiting for beam file lock/);
  expect(seamRan).toBe(true);

  // The peer's lock is still there, untouched: its holder keeps exclusion.
  expect(JSON.parse(readFileSync(lockPath, "utf-8")).token).toBe("peer-live");
});

test("release never deletes a lock a peer published at the path it was removing", async () => {
  const lockPath = join(dir, "release-window.lock");
  let seamRan = false;
  const first = await acquireBeamFileLock(lockPath, {
    onReleaseOwned: (path) => {
      if (seamRan) return;
      seamRan = true;
      // The takeover lands in the window a read-then-unlink release could not close: the path now
      // carries a peer's live lock while we are about to remove what we think is ours (#631 review).
      writeFileSync(path, JSON.stringify({ token: "peer-live", pid: process.pid }));
    },
  });

  await first.release();
  expect(seamRan).toBe(true);

  // Moving our own inode aside and removing *that* leaves the peer's lock in place.
  expect(existsSync(lockPath)).toBe(true);
  expect(JSON.parse(readFileSync(lockPath, "utf-8")).token).toBe("peer-live");
});

test("two waiters reclaiming one dead-owner lock never hold it at the same time", async () => {
  const lockPath = join(dir, "contended.lock");
  // One stale lock whose recorded owner is provably dead, and two waiters that both see it.
  writeFileSync(lockPath, JSON.stringify({ token: "dead", pid: 2 ** 22 }));
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(lockPath, old, old);

  let inside = 0;
  let maxInside = 0;
  const holders: string[] = [];
  const waiter = async (name: string) => {
    const lock = await acquireBeamFileLock(lockPath, { staleMs: 1000, waitMs: 5000, retryMs: 5 });
    inside += 1;
    maxInside = Math.max(maxInside, inside);
    holders.push(name);
    // Hold long enough for a second holder to overlap if exclusion were broken.
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    inside -= 1;
    await lock.release();
  };

  await Promise.all([waiter("a"), waiter("b")]);

  // Both got the lock, one after the other — never at the same time (#631 review).
  expect(holders.sort()).toEqual(["a", "b"]);
  expect(maxInside).toBe(1);
  expect(existsSync(lockPath)).toBe(false);
});

test("a break marker left behind by a dead waiter does not wedge reclamation", async () => {
  const lockPath = join(dir, "dead-breaker.lock");
  writeFileSync(lockPath, JSON.stringify({ token: "dead", pid: 2 ** 22 }));
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(lockPath, old, old);
  // A waiter died inside the break section, leaving its marker behind. Reclamation is fenced on the
  // marker, so the marker must itself be reclaimable or no waiter could ever break the lock again
  // (#631 review).
  writeFileSync(`${lockPath}.break`, JSON.stringify({ token: "dead-breaker", pid: 2 ** 22 }));

  const lock = await acquireBeamFileLock(lockPath, { staleMs: 1000, waitMs: 3000, retryMs: 10 });
  await lock.release();

  expect(existsSync(lockPath)).toBe(false);
  expect(existsSync(`${lockPath}.break`)).toBe(false);
});

test("breaking a stale lock leaves no break marker behind", async () => {
  const lockPath = join(dir, "marker-cleanup.lock");
  writeFileSync(lockPath, JSON.stringify({ token: "dead", pid: 2 ** 22 }));
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(lockPath, old, old);

  const lock = await acquireBeamFileLock(lockPath, { staleMs: 1000, waitMs: 3000, retryMs: 10 });
  expect(existsSync(`${lockPath}.break`)).toBe(false);
  await lock.release();
});

test("acquiring the lock leaves no candidate hard link behind", async () => {
  const lockPath = join(dir, "no-leak.lock");
  const lock = await acquireBeamFileLock(lockPath);
  // Only the lock itself may exist: the candidate name it was linked from must be gone, otherwise
  // every acquisition leaks an inode-bearing path next to the lock (#631 review).
  expect(readdirSync(dir)).toEqual(["no-leak.lock"]);
  await lock.release();
  expect(readdirSync(dir)).toEqual([]);
});

test("clearing a dead waiter's marker never deletes a successor's live marker", async () => {
  const lockPath = join(dir, "marker-race.lock");
  writeFileSync(lockPath, JSON.stringify({ token: "dead", pid: 2 ** 22 }));
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(lockPath, old, old);
  // A waiter died in the break section; its marker is reclaimable. A different waiter reads that
  // dead marker, and by the time it acts a successor has published its own live marker. Clearing
  // must be owner-checked *and* atomic, or the successor's marker is deleted and two waiters end up
  // reclaiming the lock at once (#631 review).
  writeFileSync(`${lockPath}.break`, JSON.stringify({ token: "dead-breaker", pid: 2 ** 22 }));
  let seamRan = false;

  await expect(
    acquireBeamFileLock(lockPath, {
      staleMs: 1000,
      waitMs: 300,
      retryMs: 5,
      onStaleMarkerObserved: (markerPath) => {
        if (seamRan) return;
        seamRan = true;
        writeFileSync(markerPath, JSON.stringify({ token: "successor-live", pid: process.pid }));
      },
    }),
  ).rejects.toThrow(/timed out waiting for beam file lock/);
  expect(seamRan).toBe(true);

  // The successor's live marker survives: it still fences reclamation for its owner.
  expect(JSON.parse(readFileSync(`${lockPath}.break`, "utf-8")).token).toBe("successor-live");
});

test("a failed publish leaves the previous file intact", async () => {
  const beamsDir = join(dir, "staging", "beams");
  mkdirSync(beamsDir, { recursive: true });
  const filePath = join(beamsDir, "2026-09-13.md");
  writeFileSync(filePath, "# Beams — 2026-09-13\n\n## Beam — old\n- Agent: hana\n\n");

  // Make the directory refuse new entries: the temporary file cannot be
  // created, so the publish must abort before the visible file changes. An
  // in-place rewrite would have truncated the beams already on disk.
  chmodSync(beamsDir, 0o500);
  try {
    await expect(appendBeamEntries(dir, [makeBeam()])).rejects.toThrow();
  } finally {
    chmodSync(beamsDir, 0o700);
  }
  expect(readFileSync(filePath, "utf-8")).toBe("# Beams — 2026-09-13\n\n## Beam — old\n- Agent: hana\n\n");
}, 20_000);

test("a completed append leaves no temporary publish file behind", async () => {
  await appendBeamEntries(dir, [makeBeam()]);
  const leftovers = readdirSync(join(dir, "staging", "beams")).filter((name) => name.endsWith(".tmp"));
  expect(leftovers).toEqual([]);
});
