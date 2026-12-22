import { SessionStore, type SessionRecord, type TurnRecord } from "../memory/session-store";
import { trackBackgroundWrite } from "./background-writes";
import { detectReboot } from "./boot-id";

export interface CompactionConfig {
  softThreshold: number;
  hardThreshold: number;
  protectedRecentTurns: number;
  summaryRatio: number;
}

const DEFAULT_COMPACTION: CompactionConfig = {
  softThreshold: 0.70,
  hardThreshold: 0.85,
  protectedRecentTurns: 6,
  summaryRatio: 0.15,
};

export interface SessionManagerOptions {
  store: SessionStore;
  compaction?: Partial<CompactionConfig>;
  maxTokens?: number;
  /**
   * Session-end hook. Its return value is ignored here: a handler that reports `"incomplete"`
   * (`SessionEndResult`) is only meaningful to a caller that decides whether to end the session —
   * the talk rotation. `/new` and an agent switch end the session regardless.
   */
  onEnd?: (sessionId: string, agent: string) => Promise<unknown>;
}

export class SessionManager {
  private readonly store: SessionStore;
  private readonly compaction: CompactionConfig;
  private readonly maxTokens: number;
  private readonly onEnd?: (sessionId: string, agent: string) => Promise<unknown>;
  private activeSessions = new Map<string, string>();
  /** End-handler writes started by this manager but not yet settled. */
  private readonly pendingEnds = new Set<Promise<void>>();

  constructor(options: SessionManagerOptions) {
    this.store = options.store;
    this.compaction = { ...DEFAULT_COMPACTION, ...options.compaction };
    this.maxTokens = options.maxTokens ?? 200_000;
    this.onEnd = options.onEnd;
    detectReboot(); // persist boot_id on startup
  }

  openSession(agent: string, channel: string): SessionRecord {
    const key = `${agent}:${channel}`;
    const existingId = this.activeSessions.get(key);
    if (existingId) {
      const session = this.store.getSession(existingId);
      if (session && !session.ended) {
        this.store.ensureMainBranch(session.id);
        return session;
      }
    }
    // Fall back to DB lookup — in-memory cache is lost across requests
    const latest = this.store.getLatestSession(agent, channel);
    if (latest && !latest.ended) {
      this.activeSessions.set(key, latest.id);
      this.store.ensureMainBranch(latest.id);
      return latest;
    }
    const session = this.store.createSession(agent, channel);
    this.store.ensureMainBranch(session.id);
    this.activeSessions.set(key, session.id);
    return session;
  }

  /** Open a session and register its foreground turn in one database transaction. */
  beginForegroundTurn(agent: string, channel: string): { session: SessionRecord; token: string } {
    const foreground = this.store.beginForegroundTurn(agent, channel);
    try {
      this.store.ensureMainBranch(foreground.session.id);
      this.activeSessions.set(`${agent}:${channel}`, foreground.session.id);
      return foreground;
    } catch (error) {
      this.store.finishForegroundTurn(foreground.token);
      throw error;
    }
  }

  newSession(agent: string, channel: string): SessionRecord {
    const key = `${agent}:${channel}`;
    const existingId = this.activeSessions.get(key);
    if (existingId) {
      // Fire onEnd hook before ending the session
      this.startEndHandler(existingId, agent);
      this.store.endSession(existingId);
      this.activeSessions.delete(key);
    } else {
      // Close whatever's latest in DB
      const latest = this.store.getLatestSession(agent, channel);
      if (latest && !latest.ended) {
        this.startEndHandler(latest.id, agent);
        this.store.endSession(latest.id);
      }
    }
    const session = this.store.createSession(agent, channel);
    this.store.ensureMainBranch(session.id);
    this.activeSessions.set(key, session.id);
    return session;
  }

  appendTurn(sessionId: string, role: "user" | "assistant", content: string): TurnRecord {
    const activeBranch = this.store.getActiveBranch(sessionId);
    const branchId = activeBranch?.id ?? null;
    const turn = this.store.appendTurn(sessionId, role, content, branchId);
    this.checkCompaction(sessionId);
    return turn;
  }

  getTurns(sessionId: string): TurnRecord[] {
    return this.store.getTurns(sessionId);
  }

  getActiveBranchTurns(sessionId: string): TurnRecord[] {
    const branch = this.store.getActiveBranch(sessionId);
    if (branch) {
      return this.store.getTurnsForBranch(branch.id);
    }
    return this.store.getTurns(sessionId);
  }

  closeSession(agent: string, channel: string): void {
    const key = `${agent}:${channel}`;
    // The in-memory map is empty on a manager that did not open the session
    // (a cron builds a fresh one each run), so fall back to the store.
    const latest = this.activeSessions.has(key) ? null : this.store.getLatestSession(agent, channel);
    const sessionId = this.activeSessions.get(key) ?? (latest && !latest.ended ? latest.id : undefined);
    if (sessionId) {
      // Fire onEnd hook before ending the session
      this.startEndHandler(sessionId, agent);
      this.store.endSession(sessionId);
      this.activeSessions.delete(key);
    }
  }

  /**
   * Start the session-end write and track it. Ending the session must not wait
   * on a model call, but the write must not be lost to a restart either:
   * `drain()` awaits every handler this manager started.
   */
  private startEndHandler(sessionId: string, agent: string): void {
    if (!this.onEnd) return;
    // Registered process-wide as well: most call sites build a manager per
    // request, so only the process tracker outlives the handler.
    const pending: Promise<void> = trackBackgroundWrite(
      this.onEnd(sessionId, agent)
        .catch((err) => {
          console.error("[session-manager] onEnd hook failed:", err);
        })
        // The handler's result is not ours to use, and `pendingEnds` holds
        // `Promise<void>`: normalise the chain so the tracked element type matches.
        .then(() => undefined)
        .finally(() => this.pendingEnds.delete(pending)),
    );
    this.pendingEnds.add(pending);
  }

  /**
   * Await every session-end write this manager started. Call before process
   * exit.
   *
   * Bounded: an `onEnd` handler that stalls (a hung provider call) must not
   * hang shutdown or the send-agents-home cron forever. Settles with `false`
   * when the deadline passed with writes still pending, so the caller can log
   * an unsettled persistence distinctly from a clean drain.
   */
  async drain(timeoutMs = 10_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.pendingEnds.size > 0) {
      const settled = await Promise.race([
        // allSettled, not all: a tracked write whose own error boundary failed
        // must not make drain() throw instead of reporting an unsettled drain.
        Promise.allSettled([...this.pendingEnds]).then(() => true),
        Bun.sleep(Math.max(0, deadline - Date.now())).then(() => false),
      ]);
      if (!settled) return false;
    }
    return true;
  }

  resetSession(sessionId: string): void {
    this.store.deleteAllTurns(sessionId);
  }

  checkCompaction(sessionId: string): { needed: boolean; level?: "soft" | "hard" } {
    const turns = this.store.getTurns(sessionId);
    // The stored summary stays in every prompt, so it counts with the live turns.
    let total = this.store.getSummary(sessionId)?.summary.length ?? 0;
    for (const t of turns) total += t.content.length;
    const tokens = Math.ceil(total / 4);
    const ratio = tokens / this.maxTokens;
    if (ratio >= this.compaction.hardThreshold) return { needed: true, level: "hard" };
    if (ratio >= this.compaction.softThreshold) return { needed: true, level: "soft" };
    return { needed: false };
  }

  async compact(sessionId: string, _level: "soft" | "hard" = "soft"): Promise<{ deleted: number }> {
    const activeBranch = this.store.getActiveBranch(sessionId);
    if (activeBranch) {
      const deleted = this.store.softDeleteTurnsOnBranch(activeBranch.id, this.compaction.protectedRecentTurns);
      return { deleted };
    }
    // Fallback for sessions without branches (legacy)
    const protected_ = this.store.getProtectedTurns(sessionId, this.compaction.protectedRecentTurns);
    if (protected_.length === 0) return { deleted: 0 };
    const cutoffId = protected_[0].id;
    const deleted = this.store.softDeleteTurns(sessionId, cutoffId);
    return { deleted };
  }
}
