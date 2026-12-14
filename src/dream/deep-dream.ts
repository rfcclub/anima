import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, stat as statFile, writeFile } from "node:fs/promises";
import { basename, join, dirname } from "node:path";
import { homedir } from "node:os";
import { Database } from "bun:sqlite";
import yaml from "js-yaml";
import { expandHomePath } from "../memory/dedicated-episodic-store";
import { parseBeamEntries, type BeamEntry } from "./light-nap";

const BEAM_KEYWORDS = ["insight", "learned", "discovered", "realized", "pattern", "decision", "observation"];

export interface DreamState {
  /** ISO timestamp when this dream run started. */
  startedAt: string;
  /** Agents that have been fully processed. */
  completedAgents: string[];
  /** The current agent being processed (empty if all done). */
  currentAgent: string;
  /** Whether cross-agent links have been written. */
  crossLinksWritten: boolean;
}

export interface CrossAgentLink {
  fromAgent: string;
  toAgent: string;
  sharedKeywords: string[];
  fromContent: string;
  toContent: string;
}

/**
 * Deep Dream — daily cron that iterates all agents, reads beams from the last
 * 24 hours, cross-references beams between agents, and writes a consolidated
 * dream report to staging/dreams/YYYY-MM-DD.md.
 *
 * Crash recovery via `.dream-state.json` in the rooms staging dir.
 * Cross-agent links are written LAST, after all per-agent processing.
 */
/**
 * The second read the stability check makes. Injectable so a test can decide exactly what the "after" state is,
 * instead of racing a real write against the first read (rfcclub/anima#761 review, lumina).
 */
export interface StabilityProbe {
  (configPath: string): Promise<{ text: string; mtimeMs: number }>;
}

/** Read the file as it is now; the default probe. */
const probeNow: StabilityProbe = async (configPath) => {
  const mtimeMs = (await statFile(configPath)).mtimeMs;
  return { text: await readFile(configPath, "utf-8"), mtimeMs };
};

export class DeepDream {
  /** Use the host's path rules; injectable to exercise both native path styles. */
  constructor(
    private readonly roomBasename: typeof basename = basename,
    /** The stability re-read; injected by tests that must control the "after" state deterministically. */
    private readonly probe: StabilityProbe = probeNow,
  ) {}

  /**
   * Run the deep dream for all agents under `roomsDir`.
   * Never throws. Failures are logged and swallowed per agent.
   */
  async run(roomsDir: string): Promise<void> {
    try {
      const stagingDir = join(roomsDir, "staging");
      await mkdir(stagingDir, { recursive: true });
      const statePath = join(stagingDir, ".dream-state.json");

      let state = await this.loadState(statePath);
      const now = new Date();
      const today = now.toISOString().slice(0, 10);
      const yesterday = new Date(now.getTime() - 86400000).toISOString().slice(0, 10);
      const dates = [...new Set([yesterday, today])]; // deduplicate if same day

      // Discover agents
      const agents = await this.listAgents(roomsDir);

      if (!state) {
        state = {
          startedAt: now.toISOString(),
          completedAgents: [],
          currentAgent: agents[0] || "",
          crossLinksWritten: false,
        };
      }

      // Phase 1: Process each agent transactionally
      const completedSet = new Set(state.completedAgents);
      for (const agent of agents) {
        if (completedSet.has(agent)) continue;
        state.currentAgent = agent;
        await this.saveState(statePath, state);

        try {
          await this.processAgent(roomsDir, agent, dates);
          state.completedAgents.push(agent);
          await this.saveState(statePath, state);
        } catch (err) {
          console.error(
            JSON.stringify({
              level: "error",
              ts: new Date().toISOString(),
              msg: "deep dream failed for agent",
              agent,
              error: String(err),
            }),
          );
          break; // stop processing — resume from this agent next cron run
        }
      }

      // Phase 2: Cross-reference beams and write dream report (written LAST)
      if (!state.crossLinksWritten && state.completedAgents.length > 0) {
        try {
          const allBeams = new Map<string, BeamEntry[]>();
          for (const agent of state.completedAgents) {
            const beams = await this.readAgentBeams(join(roomsDir, agent), dates);
            if (beams.length > 0) {
              allBeams.set(agent, beams);
            }
          }

          const links = this.crossReferenceBeams(allBeams);
          const dreamsDir = join(roomsDir, "staging", "dreams");
          await mkdir(dreamsDir, { recursive: true });
          const dreamPath = join(dreamsDir, `${today}.md`);
          await this.writeDreamReport(dreamPath, today, allBeams, links);

          state.crossLinksWritten = true;
          await this.saveState(statePath, state);
        } catch (err) {
          console.error(
            JSON.stringify({
              level: "error",
              ts: new Date().toISOString(),
              msg: "deep dream cross-linking failed",
              error: String(err),
            }),
          );
        }
      }

      // Mark as fully completed
      if (state.crossLinksWritten) {
        try {
          await writeFile(
            statePath,
            JSON.stringify(
              { completed: true, completedAt: new Date().toISOString() },
              null,
              2,
            ),
            "utf-8",
          );
        } catch {
          // cleanup failures are non-fatal
        }
      }
    } catch (err) {
      console.error(
        JSON.stringify({
          level: "error",
          ts: new Date().toISOString(),
          msg: "deep dream run failed",
          error: String(err),
        }),
      );
    }
  }

  /**
   * Per-agent processing. Currently a no-op since beams are already stored
   * by light nap. Exists as a hook for future per-agent consolidation.
   */
  private async processAgent(
    roomsDir: string,
    agent: string,
    _dates: string[],
  ): Promise<void> {
    // Beams already stored by light-nap. Deep dream reads them in phase 2.
    // If we need per-agent consolidation or summarization, it goes here.
  }

  /**
   * Read beam entries for an agent across the given dates.
   * Falls back to the agent's memory store when no beams exist — its configured
   * dedicated backend when it has one, otherwise the per-agent memory.db.
   */
  async readAgentBeams(agentDir: string, dates: string[]): Promise<BeamEntry[]> {
    const allBeams: BeamEntry[] = [];

    // Phase 1: Try beam files (original path)
    for (const date of dates) {
      const beamPath = join(agentDir, "staging", "beams", `${date}.md`);
      if (!existsSync(beamPath)) continue;
      try {
        const content = await readFile(beamPath, "utf-8");
        const entries = parseBeamEntries(content);
        allBeams.push(...entries);
      } catch {
        // skip unreadable beam files
      }
    }

    if (allBeams.length > 0) return allBeams;

    // Phase 2: Fallback — read recent memories from the agent's store
    const agentName = this.roomBasename(agentDir);
    const routing = await readDedicatedStoreRouting(agentDir, agentName, this.probe);
    if (routing.kind === "dedicated") {
      return this.readDedicatedMemoriesAsBeams(routing.dbPath, agentName, dates);
    }
    if (routing.kind === "invalid") {
      // The room config exists but its routing cannot be trusted. Reading the
      // legacy per-agent memory.db here would resurrect a retired store.
      console.warn(
        `[deep-dream] skipping ${agentName}: unreadable dedicated store routing (${routing.reason})`,
      );
      return [];
    }
    // No dedicated backend configured: the agent's memory is its memory.db.
    return this.readNeuronsAsBeams(agentName, dates);
  }

  /**
   * Read recent memories from the agent's dedicated backend and convert them to
   * beam entries. A routed agent never has its per-agent memory.db read.
   */
  private readDedicatedMemoriesAsBeams(
    dbPath: string,
    agentName: string,
    dates: string[],
  ): BeamEntry[] {
    if (!existsSync(dbPath)) return [];

    try {
      const db = new Database(dbPath, { readonly: true });
      try {
        const startDate = dates[0] + "T00:00:00.000Z";
        const endDate = (dates[dates.length - 1] ?? dates[0]) + "T23:59:59.999Z";

        // A forgotten (inactive) memory is not part of the agent's memory: the
        // dream must read exactly what recall reads.
        const rows = db.prepare(
          `SELECT id, content, tags, confidence, created_at FROM memories
           WHERE created_at >= ? AND created_at <= ? AND is_active = 1
           ORDER BY created_at DESC LIMIT 50`
        ).all(startDate, endDate) as Array<{
          id: number; content: string;
          tags: string | null; confidence: number; created_at: string;
        }>;

        return rows.map((row) => this.memoryRowToBeam(
          row.created_at,
          agentName,
          "dedicated-store",
          String(row.id),
          row.content,
          row.tags,
        ));
      } finally {
        db.close();
      }
    } catch (err) {
      // The dedicated backend is the only store for a routed agent, so a read
      // failure is reported instead of being papered over with another store.
      console.warn(
        `[deep-dream] dedicated store read failed for ${agentName} (${dbPath}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return [];
    }
  }

  /** Shared beam mapping for both fallback stores. */
  private memoryRowToBeam(
    timestamp: string,
    agentName: string,
    session: string,
    source: string,
    content: string,
    tags: string | null,
  ): BeamEntry {
    const contentLower = content.toLowerCase();
    const keywords = BEAM_KEYWORDS.filter((kw) => contentLower.includes(kw));
    let parsedTags: string[] = [];
    try { parsedTags = JSON.parse(tags ?? "[]"); } catch {}
    return {
      timestamp,
      agent: agentName,
      session,
      keywords: keywords.length > 0 ? keywords : parsedTags.slice(0, 3),
      source,
      content: content.slice(0, 500),
    };
  }

  /**
   * Read recent neurons from an agent's memory.db and convert to beam entries.
   * This is the fallback when LightNap beams don't exist.
   */
  private readNeuronsAsBeams(agentName: string, dates: string[]): BeamEntry[] {
    const homeBase = process.env.ANIMA_HOME ?? join(homedir(), ".anima");
    const dbPath = join(homeBase, "agents", agentName, "memory.db");
    if (!existsSync(dbPath)) return [];

    try {
      const db = new Database(dbPath, { readonly: true });
      const startDate = dates[0] + "T00:00:00.000Z";
      const endDate = (dates[dates.length - 1] ?? dates[0]) + "T23:59:59.999Z";

      const rows = db.prepare(
        `SELECT id, content, scope, tags, confidence, created_at FROM neurons
         WHERE created_at >= ? AND created_at <= ?
         ORDER BY created_at DESC LIMIT 50`
      ).all(startDate, endDate) as Array<{
        id: string; content: string; scope: string;
        tags: string; confidence: number; created_at: string;
      }>;

      db.close();

      return rows.map((row) =>
        this.memoryRowToBeam(
          row.created_at,
          agentName,
          "memory-db",
          row.id,
          row.content,
          row.tags,
        ),
      );
    } catch {
      return [];
    }
  }

  /**
   * Cross-reference beams between all agent pairs.
   * Returns links where two beams share one or more keywords.
   */
  private crossReferenceBeams(
    allBeams: Map<string, BeamEntry[]>,
  ): CrossAgentLink[] {
    const agents = [...allBeams.keys()];
    const links: CrossAgentLink[] = [];
    const MAX_LINKS_PER_PAIR = 3;

    for (let i = 0; i < agents.length; i++) {
      for (let j = i + 1; j < agents.length; j++) {
        const aBeams = allBeams.get(agents[i])!;
        const bBeams = allBeams.get(agents[j])!;
        let pairLinks = 0;

        for (const aBeam of aBeams) {
          if (pairLinks >= MAX_LINKS_PER_PAIR) break;
          for (const bBeam of bBeams) {
            if (pairLinks >= MAX_LINKS_PER_PAIR) break;
            const shared = aBeam.keywords.filter((kw) =>
              bBeam.keywords.includes(kw),
            );
            if (shared.length > 0) {
              links.push({
                fromAgent: agents[i],
                toAgent: agents[j],
                sharedKeywords: shared,
                fromContent: aBeam.content,
                toContent: bBeam.content,
              });
              pairLinks++;
            }
          }
        }
      }
    }

    return links;
  }

  /**
   * Write the consolidated dream report markdown file.
   */
  private async writeDreamReport(
    dreamPath: string,
    date: string,
    allBeams: Map<string, BeamEntry[]>,
    links: CrossAgentLink[],
  ): Promise<void> {
    const lines: string[] = [];
    lines.push(`# Dream — ${date}`);
    lines.push("");

    // Per-agent beam summary
    for (const [agent, beams] of allBeams) {
      lines.push(`## ${agent}`);
      for (const beam of beams) {
        lines.push(
          `- [${beam.timestamp}] ${beam.content} (${beam.keywords.join(", ")})`,
        );
      }
      lines.push("");
    }

    // Cross-agent links
    if (links.length > 0) {
      lines.push("## Cross-Agent Links");
      lines.push("");
      for (const link of links) {
        lines.push(`### ${link.fromAgent} ↔ ${link.toAgent}`);
        lines.push(`- Shared keywords: ${link.sharedKeywords.join(", ")}`);
        lines.push(`- From "${link.fromAgent}": ${link.fromContent}`);
        lines.push(`- From "${link.toAgent}": ${link.toContent}`);
        lines.push("");
      }
    }

    await mkdir(dirname(dreamPath), { recursive: true });
    await writeFile(dreamPath, lines.join("\n"), "utf-8");
  }

  /**
   * Load dream state from the JSON file. Returns null if no state file
   * exists, the file is corrupt, or the previous run completed.
   */
  private async loadState(statePath: string): Promise<DreamState | null> {
    try {
      if (!existsSync(statePath)) return null;
      const content = await readFile(statePath, "utf-8");
      const parsed = JSON.parse(content);
      // Previous run completed — start fresh
      if (parsed.completed) return null;
      // Validate required fields
      if (
        typeof parsed.startedAt !== "string" ||
        !Array.isArray(parsed.completedAgents) ||
        typeof parsed.crossLinksWritten !== "boolean"
      ) {
        return null;
      }
      return parsed as DreamState;
    } catch {
      return null; // corrupt or unreadable — start fresh
    }
  }

  /**
   * Save dream state to the JSON file.
   */
  private async saveState(
    statePath: string,
    state: DreamState,
  ): Promise<void> {
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(statePath, JSON.stringify(state, null, 2), "utf-8");
  }

  /**
   * List agent directories that contain a config.yaml file.
   */
  private async listAgents(roomsDir: string): Promise<string[]> {
    let entries: string[];
    try {
      entries = await readdir(roomsDir);
    } catch {
      return [];
    }

    const agents: string[] = [];
    for (const name of entries) {
      if (name.startsWith(".") || name.startsWith("_")) continue;
      const configPath = join(roomsDir, name, "config.yaml");
      if (existsSync(configPath)) {
        agents.push(name);
      }
    }
    return agents.sort();
  }
}

/** How an agent's room config routes its episodic memory. */
type DedicatedStoreRouting =
  /** No room config, or a config that declares no dedicated backend. */
  | { kind: "none" }
  /** The agent is routed to this dedicated backend. */
  | { kind: "dedicated"; dbPath: string }
  /** A room config exists but its routing cannot be read: never fall back. */
  | { kind: "invalid"; reason: string };

/**
 * Read the agent's room config.yaml and resolve its dedicated episodic backend.
 *
 * A routed agent must never be read from a per-agent memory.db, so a config
 * that declares `memory.dedicatedStore` but cannot be parsed or lacks a usable
 * `dbPath` reports `invalid` instead of quietly meaning "not routed".
 */
/** A plain YAML mapping: not null, and not a sequence or scalar that merely has typeof "object". */
function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether `text` is what the file holds right now. A second read that disagrees means the first one landed inside a
 * write, so the caller must fail closed instead of acting on a document half on disk (rfcclub/anima#746 review).
 */
async function stableRead(
  configPath: string,
  text: string,
  mtimeMs: number,
  probe: StabilityProbe,
): Promise<boolean> {
  try {
    const again = await probe(configPath);
    // Both the bytes and the modification time must agree. Comparing bytes alone would accept a file that was
    // rewritten and then restored to its old text between the two reads, which is exactly the mid-write case the
    // check exists for (rfcclub/anima#761 review, aura).
    return again.text === text && again.mtimeMs === mtimeMs;
  } catch {
    // Gone or unreadable: not a stable empty document, whatever it was when first read.
    return false;
  }
}

async function readDedicatedStoreRouting(
  agentDir: string,
  agentName: string,
  probe: StabilityProbe,
): Promise<DedicatedStoreRouting> {
  const configPath = join(agentDir, "config.yaml");
  if (!existsSync(configPath)) return { kind: "none" };

  let text: string;
  let mtimeMs: number;
  let parsed: unknown;
  try {
    mtimeMs = (await statFile(configPath)).mtimeMs;
    text = await readFile(configPath, "utf-8");
    // Explicit core schema: local room configs are plain YAML data, and the
    // default loader must never be able to construct arbitrary objects.
    parsed = yaml.load(text, {
      schema: yaml.CORE_SCHEMA,
    });
  } catch (err) {
    return {
      kind: "invalid",
      reason: `cannot parse ${configPath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
  // An empty file or one holding only comments loads as null, and a bare `memory:` key loads its block as null.
  // Neither names a store, so both are "no dedicated store" (rfcclub/anima#746) — but the town UI rewrites this same
  // file in place, so an empty read can also be a document caught mid-write. `stableEmpty` tells those apart and fails
  // closed on the second: taking the legacy branch then could read a pre-retirement store that is still on disk.
  if (parsed === null || parsed === undefined) {
    if (!(await stableRead(configPath, text, mtimeMs, probe))) {
      return { kind: "invalid", reason: `${configPath} changed while it was read (a write in progress)` };
    }
    return { kind: "none" };
  }
  if (!isMapping(parsed)) {
    return { kind: "invalid", reason: `${configPath} is not a YAML mapping` };
  }
  const memory = (parsed as Record<string, unknown>)["memory"];
  if (memory === null) {
    // A bare `memory:` key is a truncated document just as easily as a deliberate one: same stability check.
    if (!(await stableRead(configPath, text, mtimeMs, probe))) {
      return { kind: "invalid", reason: `${configPath} changed while it was read (a write in progress)` };
    }
    return { kind: "none" };
  }
  if (memory === undefined) return { kind: "none" };
  if (!isMapping(memory)) {
    return { kind: "invalid", reason: `${configPath} has a non-object memory block` };
  }
  const dedicated = (memory as Record<string, unknown>)["dedicatedStore"];
  if (dedicated === undefined) return { kind: "none" };
  if (!isMapping(dedicated)) {
    return { kind: "invalid", reason: `${configPath} has a non-object memory.dedicatedStore` };
  }
  const owner = (dedicated as Record<string, unknown>)["agent"];
  if (typeof owner !== "string" || owner.length === 0 || owner !== agentName) {
    return { kind: "invalid", reason: `${configPath} has a mismatched memory.dedicatedStore.agent` };
  }
  const identity = (parsed as Record<string, unknown>)["identity"];
  if (identity !== undefined && (typeof identity !== "object" || identity === null ||
    (identity as Record<string, unknown>)["name"] !== owner)) {
    return { kind: "invalid", reason: `${configPath} has a mismatched identity.name` };
  }
  const dbPath = (dedicated as Record<string, unknown>)["dbPath"];
  if (typeof dbPath !== "string" || dbPath.length === 0) {
    return { kind: "invalid", reason: `${configPath} declares memory.dedicatedStore without a dbPath` };
  }
  return { kind: "dedicated", dbPath: expandHomePath(dbPath) };
}
