import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { mkdirSync } from "node:fs";
import { animaPaths, type AnimaPaths } from "../core/paths";

/**
 * The agent's inbox of memory proposals (#666). Everything a remote session
 * or the Hindsight curation job proposes lands here and never in the
 * substrate: the agent's own reflection decides what, if anything, is
 * promoted into a neuron.
 */
export interface ProposalProvenance {
  /** "remote-session" for a consolidated batch, "hindsight-curation" for a curated page. */
  kind: "remote-session" | "hindsight-curation";
  /** The remote surface or Hindsight bank the proposal came from. */
  source: string;
  sessionId?: string;
  sequence?: number;
  pageId?: string;
  evidence?: string;
  confidence?: number;
  conflictsWith?: string;
}

export interface Proposal {
  proposalId: string;
  agentId: string;
  claim: string;
  contentHash: string;
  provenance: ProposalProvenance;
  /** Everything from a remote host stays untrusted until reflection accepts it. */
  trust: "untrusted";
  status: "pending" | "reviewed";
  /** The agent's reported judgement; null for rows reviewed before dispositions existed. */
  disposition: TerminalDisposition | null;
  createdAt: number;
}

export const TERMINAL_DISPOSITIONS = ["keep", "revise", "reject"] as const;
export type TerminalDisposition = (typeof TERMINAL_DISPOSITIONS)[number];

export function defaultProposalInboxDbPath(agentName: string, paths: AnimaPaths = animaPaths()): string {
  return join(paths.agentDir(agentName), "proposal-inbox.db");
}

export type AppendOutcome = { status: "appended"; proposalId: string } | { status: "duplicate"; proposalId: string };

/** Content hash used for dedupe: whitespace-, case-, and edge-punctuation-normalized claim text. */
export function proposalContentHash(claim: string): string {
  const normalized = claim
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/[^\p{L}\p{N}]+$/u, "")
    .trim();
  return createHash("sha256").update(normalized).digest("hex");
}

export class ProposalInbox {
  private readonly db: Database;

  constructor(dbPath: string, private readonly now: () => number = Date.now) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath, { create: true });
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS proposal_inbox (
        proposal_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        claim TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        provenance_json TEXT NOT NULL,
        trust TEXT NOT NULL DEFAULT 'untrusted',
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        UNIQUE (agent_id, content_hash)
      )
    `);
    const columns = this.db.query("PRAGMA table_info(proposal_inbox)").all() as { name: string }[];
    if (!columns.some((column) => column.name === "disposition")) {
      this.db.run("ALTER TABLE proposal_inbox ADD COLUMN disposition TEXT");
    }
    this.db.run(`
      CREATE TABLE IF NOT EXISTS remote_consolidate_batches (
        agent_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        episode_id TEXT NOT NULL,
        proposal_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (agent_id, session_id, sequence)
      )
    `);
  }

  /** One proposal per distinct claim per agent; a repeat is reported, never rewritten. */
  append(agentId: string, claim: string, provenance: ProposalProvenance): AppendOutcome {
    const contentHash = proposalContentHash(claim);
    const existing = this.db.query(
      "SELECT proposal_id FROM proposal_inbox WHERE agent_id = ? AND content_hash = ?",
    ).get(agentId, contentHash) as { proposal_id: string } | null;
    if (existing) return { status: "duplicate", proposalId: existing.proposal_id };
    const proposalId = randomUUID();
    this.db.run(
      "INSERT INTO proposal_inbox (proposal_id, agent_id, claim, content_hash, provenance_json, trust, status, created_at) " +
        "VALUES (?, ?, ?, ?, ?, 'untrusted', 'pending', ?)",
      [proposalId, agentId, claim.trim(), contentHash, JSON.stringify(provenance), this.now()],
    );
    return { status: "appended", proposalId };
  }

  list(agentId: string, status: "pending" | "all" = "pending"): Proposal[] {
    const rows = this.db.query(
      status === "all"
        ? "SELECT * FROM proposal_inbox WHERE agent_id = ? ORDER BY created_at ASC, proposal_id ASC"
        : "SELECT * FROM proposal_inbox WHERE agent_id = ? AND status = 'pending' ORDER BY created_at ASC, proposal_id ASC",
    ).all(agentId) as ProposalRow[];
    return rows.map(rowToProposal);
  }

  /** Claims already present as neurons are backed by their content hash; used to skip restating what is known. */
  hasContentHash(agentId: string, contentHash: string): boolean {
    return Boolean(this.db.query(
      "SELECT 1 FROM proposal_inbox WHERE agent_id = ? AND content_hash = ?",
    ).get(agentId, contentHash));
  }

  getRemoteBatch(agentId: string, sessionId: string, sequence: number): { episodeId: string } | undefined {
    const row = this.db.query(
      "SELECT episode_id FROM remote_consolidate_batches WHERE agent_id = ? AND session_id = ? AND sequence = ?",
    ).get(agentId, sessionId, sequence) as { episode_id: string } | null;
    return row ? { episodeId: row.episode_id } : undefined;
  }

  countRemoteBatchesSince(agentId: string, sinceMs: number): number {
    const row = this.db.query(
      "SELECT COUNT(*) AS count FROM remote_consolidate_batches WHERE agent_id = ? AND created_at >= ?",
    ).get(agentId, sinceMs) as { count: number };
    return row.count;
  }

  countRemoteProposalsSince(agentId: string, sinceMs: number): number {
    const row = this.db.query(
      "SELECT COALESCE(SUM(proposal_count), 0) AS count FROM remote_consolidate_batches WHERE agent_id = ? AND created_at >= ?",
    ).get(agentId, sinceMs) as { count: number };
    return row.count;
  }

  recordRemoteBatch(
    agentId: string,
    sessionId: string,
    sequence: number,
    episodeId: string,
    proposalCount: number,
  ): void {
    this.db.run(
      "INSERT OR IGNORE INTO remote_consolidate_batches (agent_id, session_id, sequence, episode_id, proposal_count, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?)",
      [agentId, sessionId, sequence, episodeId, proposalCount, this.now()],
    );
  }

  markReviewed(agentId: string, proposalIds: readonly string[]): number {
    let updated = 0;
    for (const id of proposalIds) {
      const res = this.db.run(
        "UPDATE proposal_inbox SET status = 'reviewed' WHERE agent_id = ? AND proposal_id = ? AND status = 'pending'",
        [agentId, id],
      );
      updated += res.changes;
    }
    return updated;
  }

  /**
   * Retire pending rows with the agent's reported terminal disposition, in one
   * transaction. Unknown, already reviewed or non-terminal entries change nothing,
   * so a replay is a no-op. This records a judgement, not an edit or an approval.
   */
  recordDispositions(agentId: string, dispositions: ReadonlyMap<string, TerminalDisposition>): number {
    let updated = 0;
    this.db.transaction(() => {
      for (const [id, disposition] of dispositions) {
        if (!(TERMINAL_DISPOSITIONS as readonly string[]).includes(disposition)) continue;
        updated += this.db.run(
          "UPDATE proposal_inbox SET status = 'reviewed', disposition = ? WHERE agent_id = ? AND proposal_id = ? AND status = 'pending'",
          [disposition, agentId, id],
        ).changes;
      }
    })();
    return updated;
  }

  close(): void { this.db.close(); }
}

interface ProposalRow {
  proposal_id: string;
  agent_id: string;
  claim: string;
  content_hash: string;
  provenance_json: string;
  trust: string;
  status: string;
  disposition?: string | null;
  created_at: number;
}

function rowToProposal(row: ProposalRow): Proposal {
  return {
    proposalId: row.proposal_id,
    agentId: row.agent_id,
    claim: row.claim,
    contentHash: row.content_hash,
    provenance: JSON.parse(row.provenance_json) as ProposalProvenance,
    trust: "untrusted",
    status: row.status === "reviewed" ? "reviewed" : "pending",
    disposition: (TERMINAL_DISPOSITIONS as readonly string[]).includes(row.disposition ?? "")
      ? (row.disposition as TerminalDisposition)
      : null,
    createdAt: row.created_at,
  };
}
