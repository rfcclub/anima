import { existsSync } from "node:fs";
import { link, lstat, mkdir, readFile, unlink, utimes, writeFile } from "node:fs/promises";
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
}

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
    // lock and mistake it for a dead owner.
    const candidate = `${lockPath}.${token}`;
    await writeFile(candidate, payload, "utf-8");
    try {
      await link(candidate, lockPath);
      break;
    } catch (err) {
      await unlink(candidate).catch(() => {});
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    // Someone holds the lock. Reclaim it only if its owner is gone, not merely slow.
    try {
      const [raw, stat] = await Promise.all([readFile(lockPath, "utf-8"), lstat(lockPath)]);
      const current = readBeamLockOwner(raw);
      const stale = Date.now() - stat.mtimeMs > staleMs;
      const abandoned = current ? !isProcessAlive(current.pid) : stale;
      if (stale && abandoned) {
        await unlink(lockPath).catch(() => {});
        continue;
      }
    } catch {
      continue; // released between the failed link and the inspection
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
      // Owner-checked: a peer that took over a lock we had lost is never deleted by our release.
      try {
        const raw = await readFile(lockPath, "utf-8");
        if (readBeamLockOwner(raw)?.token !== token) return;
      } catch {
        return;
      }
      await unlink(lockPath).catch(() => {});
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

  const seen = new Set(parseBeamEntries(existing).map(beamIdentity));
  const fresh = beams.filter((beam) => {
    const identity = beamIdentity(beam);
    if (seen.has(identity)) return false;
    seen.add(identity);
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
    lines.push(`- Summary: ${beam.summary ?? beam.content.replace(/\n/g, " ").slice(0, 150)}`);
    lines.push(`- Content: ${beam.content.replace(/\n/g, " ")}`);
    lines.push("");
  }

  await writeFile(filePath, existing + lines.join("\n"), "utf-8");
}

export class LightNap {
  /**
   * Run the light nap — classify session events for beams and store them.
   * Never throws. Failures are logged and swallowed.
   */
  async run(options: LightNapOptions): Promise<void> {
    try {
      await this.runChecked(options);
    } catch (err) {
      console.error(
        JSON.stringify({
          level: "error",
          ts: new Date().toISOString(),
          msg: "light nap failed",
          error: String(err),
        }),
      );
    }
  }

  /**
   * Run the light nap and let a failed beam append throw (#631 review). A caller that tracks the
   * beam pass as a durable effect must not record it as done when the write failed: the throw is
   * what keeps the claim uncompleted so a later handler retries it. `run` remains the forgiving
   * form used by the fire-and-forget lifecycle path.
   */
  async runChecked(options: LightNapOptions): Promise<void> {
    const { roomDir, agentName, sessionId, sessionEvents } = options;
    const beams = this.classifyEvents(sessionEvents, agentName, sessionId);
    if (beams.length === 0) return;
    await appendBeamEntries(roomDir, beams);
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
