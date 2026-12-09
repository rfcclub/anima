import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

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
    await appendBeamsForDate(roomDir, date, dateBeams);
  }
}

const LOCK_RETRY_MS = 10;
const LOCK_TIMEOUT_MS = 5_000;

/**
 * Tokens of beam locks this process currently holds. A marker naming our own
 * PID is ours and live only when its token is in here; anything else with our
 * PID is a lock inherited from a dead process whose PID the OS reused.
 */
const liveBeamLockTokens = new Set<string>();

/**
 * Run `fn` while holding `<filePath>.lock`.
 *
 * The beam file is read, extended and replaced, so two sessions closing at the
 * same moment must not interleave: the second writer's read would miss the
 * first writer's beam and the rewrite would drop it.
 *
 * The lock is a file created exclusively (`wx`) holding the owner PID and a
 * per-acquisition token. Only a demonstrably dead owner is reclaimed — never
 * one that is merely old, because elapsed time does not prove that a live
 * writer has stopped, and reclaiming a stalled-but-live holder would let it and
 * its successor both write. A live or unverified holder is waited on and then
 * the write is abandoned with no mutation of the beam file.
 *
 * The token matters because a PID alone is ambiguous: the OS may hand a dead
 * holder's PID to this very process, and then `pid === process.pid` names a
 * lock no one here owns. A marker is ours, live, only when its token is in
 * `liveBeamLockTokens`.
 */
async function withBeamFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = `${filePath}.lock`;
  const token = crypto.randomUUID();
  // The PID proves liveness for another process; the token proves it for this
  // one. An age field would invite reclaiming a merely slow holder, which lets
  // two writers hold the lock at once.
  const marker = JSON.stringify({ pid: process.pid, token });
  const deadline = performance.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        // `fs.writeSync` takes bytes, not a string: passing the marker string
        // throws under Node, which would leave an empty — permanently
        // unreclaimable — lock file behind.
        writeSync(fd, Buffer.from(marker, "utf-8"));
      } catch (error) {
        // Never leave a lock we failed to stamp: an unparseable marker is
        // treated as an operator recovery case, so it would block every later
        // writer.
        closeSync(fd);
        try { unlinkSync(lockPath); } catch { /* already gone */ }
        throw error;
      }
      closeSync(fd);
      liveBeamLockTokens.add(token);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (reclaimDeadBeamLock(lockPath)) continue;
      if (performance.now() >= deadline) {
        throw new Error(`beam file is locked by another writer: ${lockPath}`);
      }
      // Sleep before retrying: an unreadable or live marker must not spin.
      await Bun.sleep(LOCK_RETRY_MS);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      if (readFileSync(lockPath, "utf-8") === marker) unlinkSync(lockPath);
    } catch {
      // Another writer reclaimed it; never unlink a lock we do not own.
    }
    liveBeamLockTokens.delete(token);
  }
}

/**
 * Reclaim `lockPath` only when its recorded owner is gone.
 *
 * Every other state — a live PID, an unparseable marker, an unreadable file
 * (`EACCES`), a marker that changed under us — is left alone; the caller times
 * out instead. Returning `false` is always safe, returning `true` wrongly would
 * create a second live holder.
 *
 * A marker naming our own PID is not automatically live: the OS may have
 * reused a dead holder's PID for us. Only a token this process registered as
 * live keeps such a marker; one without a live token is a lock inherited from
 * that dead holder and is reclaimed, otherwise it would block every later
 * write for the life of the machine.
 */
function reclaimDeadBeamLock(lockPath: string): boolean {
  let raw: string;
  try {
    raw = readFileSync(lockPath, "utf-8");
  } catch (error) {
    // Released between our attempt and the read: retry immediately.
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  let owner: { pid?: unknown; token?: unknown };
  try {
    owner = JSON.parse(raw) as { pid?: unknown; token?: unknown };
  } catch {
    return false; // unparseable marker: an operator recovery case
  }
  const pid = owner.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) {
    // Ours only while the token proves it: a bare PID could be a reused one.
    if (typeof owner.token === "string" && liveBeamLockTokens.has(owner.token)) return false;
  } else if (isProcessAlive(pid)) {
    return false;
  }
  try {
    // Re-read immediately before unlinking: a release/reacquire must never be
    // mistaken for the dead owner inspected above.
    if (readFileSync(lockPath, "utf-8") !== raw) return false;
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function appendBeamsForDate(
  roomDir: string,
  date: string,
  beams: BeamEntry[],
): Promise<void> {
  const beamsDir = join(roomDir, "staging", "beams");
  await mkdir(beamsDir, { recursive: true });

  const filePath = join(beamsDir, `${date}.md`);
  await withBeamFileLock(filePath, () => writeBeamsForDate(filePath, date, beams));
}

async function writeBeamsForDate(
  filePath: string,
  date: string,
  beams: BeamEntry[],
): Promise<void> {
  let existing = "";
  if (existsSync(filePath)) {
    existing = await readFile(filePath, "utf-8");
  }

  const lines: string[] = [];
  if (existing.length === 0) {
    lines.push(`# Beams — ${date}`);
    lines.push("");
  }

  for (const beam of beams) {
    lines.push(`## Beam — ${beam.timestamp}`);
    lines.push(`- Agent: ${beam.agent}`);
    lines.push(`- Session: ${beam.session}`);
    lines.push(`- Keywords: ${beam.keywords.join(", ")}`);
    lines.push(`- Source: ${beam.source}`);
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
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

export class LightNap {
  /**
   * Run the light nap — classify session events for beams and store them.
   * Never throws. Failures are logged and swallowed.
   */
  async run(options: LightNapOptions): Promise<void> {
    try {
      const { roomDir, agentName, sessionId, sessionEvents } = options;
      const beams = this.classifyEvents(sessionEvents, agentName, sessionId);
      if (beams.length === 0) return;
      await appendBeamEntries(roomDir, beams);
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
