import { existsSync } from "node:fs";
import { link, lstat, mkdir, readFile, rename, unlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const BEAM_KEYWORDS = ["insight", "learned", "discovered", "realized", "pattern"];

export interface JsonlEvent {
  timestamp: string;
  type: string;
  sessionId: string;
  [key: string]: unknown;
}

export interface LightNapOptions {
  roomDir: string;
  agentName: string;
  sessionId: string;
  sessionEvents: JsonlEvent[];
}

export interface BeamEntry {
  timestamp: string;
  agent: string;
  session: string;
  keywords: string[];
  source: string;
  content: string;
  summary?: string;
  /** The session turn this beam came from. With agent and session it is the stable beam key (#1427). */
  turnId?: number;
}

/** What a nap pass did: appended beams, found nothing to write, or failed (#1427). */
export type NapResult = "wrote" | "nothing" | "failed";

/**
 * Append pre-built beam entries to `roomDir`'s staging/beams/<date>.md,
 * grouped by date, in the exact format `parseBeamEntries` below expects
 * (`## Beam — <ts>` header, `- Agent:`/`- Session:`/etc. fields). Exported
 * standalone (not just via `LightNap.run`'s keyword classifier) so a
 * caller that already knows a beam is worth recording — no keyword gate
 * needed — can write one directly. Used by pulse-anima-dispatcher.ts
 * (requirement: one beam per pulse — one beam per successful stage,
 * not gated on BEAM_KEYWORDS matching, since pulse-anima's own extraction
 * already decided the content is worth keeping).
 */
export async function appendBeamEntries(roomDir: string, beams: BeamEntry[]): Promise<void> {
  const byDate = new Map<string, BeamEntry[]>();
  for (const beam of beams) {
    const date = beam.timestamp.slice(0, 10);
    const existing = byDate.get(date) ?? [];
    existing.push(beam);
    byDate.set(date, existing);
  }
  for (const [date, dateBeams] of byDate) {
    const filePath = join(roomDir, "staging", "beams", `${date}.md`);
    await withBeamFileLock(filePath, () => withBeamFileLockFile(filePath, () => appendBeamsForDate(roomDir, date, dateBeams)));
  }
}

/**
 * Serialize the whole-file read-modify-write of one beam file inside this process (#631). Two
 * session-end handlers for the same agent can finish at the same instant; without this one of
 * them reads the file before the other appended and overwrites the other's beams.
 */
const beamFileLocks = new Map<string, Promise<unknown>>();

async function withBeamFileLock<T>(filePath: string, run: () => Promise<T>): Promise<T> {
  const previous = beamFileLocks.get(filePath) ?? Promise.resolve();
  // The queued promise is what the map holds, so the delete below can find it again.
  const queued = previous.then(run, run);
  beamFileLocks.set(filePath, queued);
  try {
    return await queued;
  } finally {
    if (beamFileLocks.get(filePath) === queued) beamFileLocks.delete(filePath);
  }
}

/**
 * How long a holder may go without a heartbeat before its lock is considered abandoned, and how
 * long a waiter tries before giving up. Exported so a test can drive the protocol with short
 * timings instead of the production windows.
 */
export interface BeamLockTiming {
  staleMs?: number;
  waitMs?: number;
  retryMs?: number;
  heartbeatMs?: number;
  /**
   * Test seam: called once a waiter has decided an existing lock is stale and its owner provably
   * dead, immediately before it tries to reclaim it. A test uses it to publish a peer's fresh lock
   * in that window and assert the reclaim leaves it alone instead of deleting it.
   */
  onStaleObserved?: (lockPath: string) => Promise<void> | void;
  /**
   * Test seam: called once a release has moved its own lock aside and confirmed the moved inode is
   * still its own, immediately before that inode is removed. A test uses it to publish a peer's
   * fresh lock at the path and assert the release removes only its own inode (#631 review).
   */
  onReleaseOwned?: (lockPath: string) => Promise<void> | void;
  /**
   * Test seam: called once a waiter has read a break marker whose owner is provably dead, immediately
   * before it clears it. A test uses it to publish a successor's live marker in that window and
   * assert the clear leaves it alone (#631 review).
   */
  onStaleMarkerObserved?: (markerPath: string) => Promise<void> | void;
}

/** A held beam-file lock: `release` is owner-checked, so it can never remove a peer's lock. */
export interface BeamFileLock {
  release: () => Promise<void>;
}

interface BeamLockOwner {
  token: string;
  pid: number;
}

const BEAM_LOCK_STALE_MS = 2 * 60 * 1000;
const BEAM_LOCK_RETRY_MS = 25;
const BEAM_LOCK_WAIT_MS = 30 * 1000;
const BEAM_LOCK_HEARTBEAT_MS = 20 * 1000;

/** The owner recorded in a lock file, or undefined for one this protocol did not write. */
function readBeamLockOwner(raw: string): BeamLockOwner | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<BeamLockOwner>;
    if (typeof parsed.token === "string" && typeof parsed.pid === "number") {
      return { token: parsed.token, pid: parsed.pid };
    }
  } catch {
    // An empty or half-written file is not a live owner of this protocol.
  }
  return undefined;
}

/** The marker that makes stale-lock reclamation exclusive among waiters (#631 review). */
function beamLockBreakMarkerPath(lockPath: string): string {
  return `${lockPath}.break`;
}

/**
 * Publish a break marker for `lockPath`, returning false when a peer's marker is already there.
 *
 * The candidate is fully written and then `link`ed into place, so the marker is never observed
 * half-written and at most one waiter can install it.
 */
async function publishBeamLockBreakMarker(
  markerPath: string,
  payload: string,
  token: string,
): Promise<boolean> {
  const candidate = `${markerPath}.${token}`;
  await writeFile(candidate, payload, "utf-8");
  try {
    await link(candidate, markerPath);
    return true;
  } catch {
    return false;
  } finally {
    await unlinkQuietly(candidate);
  }
}

/** Unlink a path this caller has already moved aside; a missing file is success. */
async function unlinkQuietly(path: string): Promise<void> {
  await unlink(path).catch(() => {});
}

/**
 * Rename `path` to a caller-unique aside path and return it, or undefined when the path was gone
 * before we got there.
 *
 * `rename` is atomic and moves exactly one inode: of two callers racing on the same packet, at most
 * one can move it, so this is how a lock file is taken out of play without a check-then-unlink
 * window in which a peer could publish a fresh lock for the other caller to delete (#631 review).
 */
async function renameAside(path: string, tag: string): Promise<string | undefined> {
  const aside = `${path}.${tag}.aside`;
  try {
    await rename(path, aside);
    return aside;
  } catch {
    return undefined;
  }
}

/**
 * Put a lock we moved aside but do not own back, without clobbering a lock published since.
 *
 * `link` refuses to overwrite, so an owner that appeared while the file was aside keeps its lock;
 * we retry briefly so the common case — the real owner re-reads its own file — does restore rather
 * than drop it.
 */
async function restoreAside(aside: string, path: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      await link(aside, path);
      await unlinkQuietly(aside);
      return;
    } catch {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }
  }
  await unlinkQuietly(aside);
}

/**
 * Release `path` only if it still carries `token`, atomically (#631 review).
 *
 * Read-then-unlink is a check-then-act: a peer that took the lock over between the read and the
 * unlink would have its lock deleted by the stale holder, so both would enter the critical section.
 * Instead the file is *moved* first: rename succeeds for at most one caller and touches exactly the
 * inode that was there. If the moved inode is ours the release is done; if it is a peer's we put it
 * back (see `restoreAside`) and treat ourselves as already evicted.
 */
async function releaseIfOwner(
  path: string,
  token: string,
  timing?: BeamLockTiming,
): Promise<void> {
  // Fast path: when the lock already carries a peer's token there is nothing to move, so the
  // common takeover case never touches the path at all.
  try {
    if (readBeamLockOwner(await readFile(path, "utf-8"))?.token !== token) return;
  } catch {
    return; // already released (or reclaimed) by someone else
  }
  const aside = await renameAside(path, token);
  if (!aside) return;
  let moved: string;
  try {
    moved = await readFile(aside, "utf-8");
  } catch {
    return;
  }
  if (readBeamLockOwner(moved)?.token === token) {
    // The inode is ours and nobody else can be moving it, so removing it is a release of *this*
    // lock however the path was reused in the meantime (#631 review).
    await timing?.onReleaseOwned?.(path);
    await unlinkQuietly(aside);
    return;
  }
  // We moved a peer's lock: give it back rather than delete it.
  await restoreAside(aside, path);
}

/** Whether `pid` still names a running process on this host. EPERM means it exists but is not ours. */
function isProcessAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Acquire a beam file's exclusive lock across processes (#631).
 *
 * The holder writes owner metadata (a random token and its pid) into the lock file and refreshes
 * the file's mtime while it works. A waiter only ever breaks a lock whose owner is *provably gone*:
 * the file must be older than `staleMs` **and** its recorded pid must no longer be running. A live
 * process paused past the stale window keeps its pid, so its lock is never taken over — a fixed
 * mtime age alone would let a stalled holder be evicted and then have it delete the new owner's
 * lock on resume (#631 review). Release is owner-checked: it unlinks the lock only while the token
 * in the file is still ours.
 */
export async function acquireBeamFileLock(
  lockPath: string,
  timing: BeamLockTiming = {},
): Promise<BeamFileLock> {
  const staleMs = timing.staleMs ?? BEAM_LOCK_STALE_MS;
  const waitMs = timing.waitMs ?? BEAM_LOCK_WAIT_MS;
  const retryMs = timing.retryMs ?? BEAM_LOCK_RETRY_MS;
  const heartbeatMs = timing.heartbeatMs ?? BEAM_LOCK_HEARTBEAT_MS;
  // The token only needs to be unique among holders of this one lock file, not unpredictable, so
  // it is minted here without a new crypto call site (#631 review, crypto inventory).
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const owner: BeamLockOwner = { token, pid: process.pid };
  const payload = JSON.stringify(owner);

  await mkdir(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + waitMs;
  while (true) {
    // `link` publishes a fully written candidate atomically: a waiter can never read a half-written
    // lock and mistake it for a dead owner. The candidate *name* is removed again in every case —
    // once linked, the inode lives on at `lockPath`, so keeping the name would leak one hard link
    // per acquisition (#631 review).
    const candidate = `${lockPath}.${token}`;
    await writeFile(candidate, payload, "utf-8");
    let acquired = false;
    try {
      await link(candidate, lockPath);
      acquired = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    } finally {
      await unlinkQuietly(candidate);
    }
    if (acquired) break;
    // Someone holds the lock. Reclaim it only if its owner is provably gone, not merely slow, and
    // reclaim *that* lock instance rather than whatever is at the path by the time we act: the
    // takeover moves the file aside and checks the token it moved, so a peer's fresh lock published
    // in the meantime is put back instead of being unlinked out from under it (#631 review).
    let staleToken: string | undefined;
    try {
      const [raw, stat] = await Promise.all([readFile(lockPath, "utf-8"), lstat(lockPath)]);
      const current = readBeamLockOwner(raw);
      const stale = Date.now() - stat.mtimeMs > staleMs;
      const abandoned = current ? !isProcessAlive(current.pid) : stale;
      if (stale && abandoned) staleToken = current?.token ?? "";
    } catch {
      continue; // released between the failed link and the inspection
    }
    if (staleToken !== undefined) {
      // Break the lock under a marker, so reclamation is itself exclusive. Two waiters that both
      // saw the same stale lock would otherwise be able to interleave: one unlinks it and publishes
      // its own lock, and the other's unconditional unlink then removes *that* live lock, putting
      // both inside the critical section (#631 review). Only the marker holder may touch the lock,
      // and it re-reads the lock inside the section: a new holder can only publish while the path
      // is absent, and the path is still occupied by the stale lock, so what the marker holder
      // unlinks is exactly the abandoned instance it inspected.
      await timing.onStaleObserved?.(lockPath);
      const markerPath = beamLockBreakMarkerPath(lockPath);
      if (await publishBeamLockBreakMarker(markerPath, payload, token)) {
        try {
          const raw = await readFile(lockPath, "utf-8").catch(() => "");
          if ((readBeamLockOwner(raw)?.token ?? "") === staleToken) await unlinkQuietly(lockPath);
        } finally {
          await unlinkQuietly(markerPath);
        }
        continue;
      }
      // Another waiter is breaking it. If that waiter died in the section its marker is stale: its
      // pid can no longer touch the lock, so the marker may be cleared and the next round retries.
      // Clearing is owner-checked and atomic, like a release: a read-then-unlink here could delete a
      // successor's fresh marker when this waiter is delayed after reading the dead one, handing
      // reclamation to two waiters at once (#631 review).
      const markerOwner = readBeamLockOwner(await readFile(markerPath, "utf-8").catch(() => ""));
      if (markerOwner && !isProcessAlive(markerOwner.pid)) {
        await timing.onStaleMarkerObserved?.(markerPath);
        await releaseIfOwner(markerPath, markerOwner.token);
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for beam file lock: ${lockPath}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, retryMs));
  }

  // Keep the lock fresh while we work, so a waiter sees a live holder rather than a stale file.
  const heartbeat = setInterval(() => {
    void readFile(lockPath, "utf-8")
      .then((raw) => {
        if (readBeamLockOwner(raw)?.token !== token) return; // no longer ours: stop touching it
        const now = new Date();
        return utimes(lockPath, now, now);
      })
      .catch(() => {});
  }, heartbeatMs);
  heartbeat.unref?.();

  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      // Owner-checked *and* atomic (#631 review): the file is moved aside first and the moved
      // inode is checked, so a takeover between the ownership read and the removal cannot have its
      // lock deleted by this stale holder — it is put back instead.
      await releaseIfOwner(lockPath, token, timing);
    },
  };
}

async function withBeamFileLockFile<T>(filePath: string, run: () => Promise<T>): Promise<T> {
  const lock = await acquireBeamFileLock(`${filePath}.lock`);
  try {
    return await run();
  } finally {
    await lock.release();
  }
}

/**
 * A beam already present in the file, identified by the session event it came from: the same
 * (session, timestamp, content) triple means the same turn was classified twice — for instance a
 * second session-end handler that summarized the same turn set after a stale-claim takeover — not
 * two distinct beams that happen to look alike (#631).
 */
function beamIdentity(beam: BeamEntry): string {
  return `${beam.session}\u0000${beam.timestamp}\u0000${beam.content}`;
}

/** The stable key of a beam written from a known turn: agent, session and turn id (#1427). */
function beamTurnKey(beam: BeamEntry): string | undefined {
  if (beam.turnId === undefined) return undefined;
  return `${beam.agent}\u0000${beam.session}\u0000${beam.turnId}`;
}

async function appendBeamsForDate(
  roomDir: string,
  date: string,
  beams: BeamEntry[],
): Promise<void> {
  const beamsDir = join(roomDir, "staging", "beams");
  await mkdir(beamsDir, { recursive: true });

  const filePath = join(beamsDir, `${date}.md`);

  let existing = "";
  if (existsSync(filePath)) {
    existing = await readFile(filePath, "utf-8");
  }

  // A beam is a repeat when either its turn key or its older (session, timestamp, content) identity is
  // on file: beams written before turn keys existed carry only the second.
  const seen = new Set<string>();
  for (const entry of parseBeamEntries(existing)) {
    seen.add(beamIdentity(entry));
    const key = beamTurnKey(entry);
    if (key) seen.add(key);
  }
  const fresh = beams.filter((beam) => {
    const identity = beamIdentity(beam);
    const key = beamTurnKey(beam);
    if (seen.has(identity) || (key !== undefined && seen.has(key))) return false;
    seen.add(identity);
    if (key) seen.add(key);
    return true;
  });
  if (fresh.length === 0) return;

  const lines: string[] = [];
  if (existing.length === 0) {
    lines.push(`# Beams — ${date}`);
    lines.push("");
  }

  for (const beam of fresh) {
    lines.push(`## Beam — ${beam.timestamp}`);
    lines.push(`- Agent: ${beam.agent}`);
    lines.push(`- Session: ${beam.session}`);
    lines.push(`- Keywords: ${beam.keywords.join(", ")}`);
    lines.push(`- Source: ${beam.source}`);
    if (beam.turnId !== undefined) lines.push(`- Turn: ${beam.turnId}`);
    lines.push(`- Summary: ${beam.summary ?? beam.content.replace(/\n/g, " ").slice(0, 150)}`);
    lines.push(`- Content: ${beam.content.replace(/\n/g, " ")}`);
    lines.push("");
  }

  // Publish by atomic replacement: an interrupted write must never truncate
  // the beams already on disk. The temporary file lives beside the target so
  // the rename stays on one filesystem.
  const tempPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(tempPath, existing + lines.join("\n"), "utf-8");
    await rename(tempPath, filePath);
  } catch (error) {
    await unlinkQuietly(tempPath);
    throw error;
  }
}

export class LightNap {
  /**
   * Run the light nap — classify session events for beams and store them.
   * Never throws. Failures are logged and swallowed.
   */
  async run(options: LightNapOptions): Promise<NapResult> {
    try {
      return await this.runChecked(options);
    } catch (err) {
      console.error(
        JSON.stringify({
          level: "error",
          ts: new Date().toISOString(),
          msg: "light nap failed",
          error: String(err),
        }),
      );
      return "failed";
    }
  }

  /**
   * Run the light nap and let a failed beam append throw (#631 review). A caller that tracks the
   * beam pass as a durable effect must not record it as done when the write failed: the throw is
   * what keeps the claim uncompleted so a later handler retries it. `run` remains the forgiving
   * form used by the fire-and-forget lifecycle path.
   */
  async runChecked(options: LightNapOptions): Promise<NapResult> {
    const { roomDir, agentName, sessionId, sessionEvents } = options;
    const beams = this.classifyEvents(sessionEvents, agentName, sessionId);
    if (beams.length === 0) return "nothing";
    await appendBeamEntries(roomDir, beams);
    return "wrote";
  }

  private classifyEvents(
    events: JsonlEvent[],
    agentName: string,
    sessionId: string,
  ): BeamEntry[] {
    const beams: BeamEntry[] = [];
    for (const event of events) {
      const body = event.body;
      if (typeof body !== "string") continue;

      const matchedKeywords = BEAM_KEYWORDS.filter((kw) =>
        body.toLowerCase().includes(kw.toLowerCase()),
      );
      if (matchedKeywords.length === 0) continue;

      beams.push({
        timestamp: event.timestamp,
        agent: agentName,
        session: sessionId,
        keywords: matchedKeywords,
        source: event.type,
        content: body,
        summary: body.replace(/\n/g, " ").slice(0, 150),
        ...(typeof event.turnId === "number" ? { turnId: event.turnId } : {}),
      });
    }
    return beams;
  }
}

/**
 * Parse beam entries from a beam markdown file.
 */
export function parseBeamEntries(content: string): BeamEntry[] {
  const entries: BeamEntry[] = [];
  const lines = content.split("\n");

  let current: Partial<BeamEntry> | null = null;

  for (const line of lines) {
    const beamMatch = line.match(/^## Beam — (.+)$/);
    if (beamMatch) {
      if (current && current.timestamp) {
        entries.push(current as BeamEntry);
      }
      current = { timestamp: beamMatch[1].trim(), keywords: [] };
      continue;
    }

    if (!current) continue;

    const agentMatch = line.match(/^- Agent: (.+)$/);
    if (agentMatch) {
      current.agent = agentMatch[1].trim();
      continue;
    }

    const sessionMatch = line.match(/^- Session: (.+)$/);
    if (sessionMatch) {
      current.session = sessionMatch[1].trim();
      continue;
    }

    const kwMatch = line.match(/^- Keywords: (.+)$/);
    if (kwMatch) {
      current.keywords = kwMatch[1].split(",").map((k) => k.trim());
      continue;
    }

    const turnMatch = line.match(/^- Turn: (\d+)$/);
    if (turnMatch) {
      current.turnId = Number(turnMatch[1]);
      continue;
    }

    const sourceMatch = line.match(/^- Source: (.+)$/);
    if (sourceMatch) {
      current.source = sourceMatch[1].trim();
      continue;
    }

    const summaryMatch = line.match(/^- Summary: (.+)$/);
    if (summaryMatch) {
      current.summary = summaryMatch[1].trim();
      continue;
    }

    const contentMatch = line.match(/^- Content: (.+)$/);
    if (contentMatch) {
      current.content = contentMatch[1].trim();
      continue;
    }
  }

  if (current && current.timestamp) {
    entries.push(current as BeamEntry);
  }

  return entries;
}
