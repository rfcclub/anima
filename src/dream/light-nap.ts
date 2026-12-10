import { existsSync } from "node:fs";
import { lstat, mkdir, open, readFile, unlink, writeFile } from "node:fs/promises";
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

/**
 * Serialize one beam file's read-modify-write, in this process and across processes (#631).
 *
 * The in-process chain is not enough: `anima talk`, the pulse and the server can each end a
 * session for the same agent at once, and two processes appending to one date file would drop one
 * side's beams. So the whole append also holds an exclusive lock file next to the beam file; a
 * holder that dies leaves the lock behind, and a lock older than {@link BEAM_LOCK_STALE_MS} is
 * broken so a crash cannot wedge the file forever.
 */
const BEAM_LOCK_STALE_MS = 2 * 60 * 1000;
const BEAM_LOCK_RETRY_MS = 25;
const BEAM_LOCK_WAIT_MS = 30 * 1000;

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

async function withBeamFileLockFile<T>(filePath: string, run: () => Promise<T>): Promise<T> {
  await mkdir(dirname(filePath), { recursive: true });
  const lockPath = `${filePath}.lock`;
  const deadline = Date.now() + BEAM_LOCK_WAIT_MS;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  while (!handle) {
    try {
      handle = await open(lockPath, "wx");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // A lock older than the stale window belongs to a process that died mid-append.
      try {
        const stat = await lstat(lockPath);
        if (Date.now() - stat.mtimeMs > BEAM_LOCK_STALE_MS) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {
        continue; // released between the failed create and the stat
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for beam file lock: ${lockPath}`);
      }
      await new Promise<void>((resolve) => setTimeout(resolve, BEAM_LOCK_RETRY_MS));
    }
  }
  try {
    return await run();
  } finally {
    await handle.close().catch(() => {});
    await unlink(lockPath).catch(() => {});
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
