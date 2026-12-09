import type { SessionRecord, SessionStore } from "../memory/session-store";
import type { HandoffTurn } from "./handoff-turn";

/** Default idle threshold: a session whose newest turn is older than this is reset after the nightly dream. */
export const DEFAULT_RESET_IDLE_MS = 30 * 60 * 1000;

/** Private conversation channels whose foreground admission is fenced against reset. */
export function isResettableChannel(channel: string): boolean {
  return channel === "talk" || channel === "ui";
}

export interface ResetIdleSessionsOptions {
  store: SessionStore;
  /** Additional session databases, such as the CLI store when it differs from Town. */
  additionalStores?: SessionStore[];
  agents: string[];
  /** Sessions whose newest turn is older than this are reset. Default DEFAULT_RESET_IDLE_MS. */
  idleMs?: number;
  /** The nightly opt-out per agent (`session.resetAfterDream: false`). */
  shouldReset?: (agent: string) => boolean;
  /** Runs before the session ends so the agent can write its handoff; its failure never blocks the reset. */
  handoff?: HandoffTurn;
  /** The same end handler `newSession` fires: writes the session summary into memory. */
  onEnd?: (sessionId: string, agent: string, store?: SessionStore) => Promise<void>;
  now?: () => number;
  log?: (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;
}

export interface SessionResetOutcome {
  agent: string;
  sessionId: string;
}

export interface ResetIdleSessionsResult {
  /** One record per session ended. */
  reset: SessionResetOutcome[];
  /** One record per session left open because it is active or changed. */
  skipped: SessionResetOutcome[];
  /** Per-agent failures; the other agents are still reset. */
  failed: Array<{ agent: string; error: string }>;
  /** Agents whose handoff turn failed or wrote nothing; the session was still ended. */
  handoffMissing: string[];
}

/** The newest activity of a session: its last turn, or the session start when it has no turns. */
export function lastActivityMs(store: SessionStore, session: SessionRecord): number {
  const activity = store.sessionActivity(session.id);
  return Date.parse(activity.lastVisibleTs ?? session.started);
}

/**
 * After the nightly consolidation, end each agent's open conversational sessions that have been idle for at
 * least `idleMs`, through the same path as `newSession`: a handoff turn first (so the agent leaves a note), then
 * the `onEnd` hook (so the summary reaches memory), then the end. A conversation with a recent turn is never cut.
 */
export async function resetIdleSessions(options: ResetIdleSessionsOptions): Promise<ResetIdleSessionsResult> {
  const { store, agents, handoff, onEnd } = options;
  const idleMs = options.idleMs ?? DEFAULT_RESET_IDLE_MS;
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? (() => {});
  const result: ResetIdleSessionsResult = { reset: [], skipped: [], failed: [], handoffMissing: [] };
  const stores: SessionStore[] = [];
  for (const candidate of [store, ...(options.additionalStores ?? [])]) {
    if (!stores.some((existing) => existing.isSameDatabase(candidate))) stores.push(candidate);
  }

  for (const agent of agents) {
    if (options.shouldReset && !options.shouldReset(agent)) continue;
    const eligible: Array<{ session: SessionRecord; store: SessionStore; lastTurnId: number; foregroundVersion: number }> = [];
    for (const currentStore of stores) {
      let sessions: SessionRecord[];
      try {
        sessions = currentStore.getOpenSessions(agent).filter((session) => isResettableChannel(session.channel));
      } catch (err) {
        result.failed.push({ agent, error: errorMessage(err) });
        continue;
      }
      for (const session of sessions) {
        try {
          const activity = currentStore.sessionActivity(session.id);
          // A rotation is summarizing this session right now (#631): leave it to the rotator so the
          // conversation gets exactly one end summary.
          if (currentStore.sessionRotationClaim(session.id) !== null) {
            result.skipped.push({ agent, sessionId: session.id });
            continue;
          }
          if (activity.foregroundCount > 0) {
            const oldest = activity.oldestForegroundStartedAt;
            if (oldest && now() - Date.parse(oldest) >= idleMs) {
              log("warn", "stale foreground turn marker keeps session open", { agent, sessionId: session.id, startedAt: oldest });
            }
            result.skipped.push({ agent, sessionId: session.id });
            continue;
          }
          if (now() - Date.parse(activity.lastVisibleTs ?? session.started) < idleMs) {
            result.skipped.push({ agent, sessionId: session.id });
            continue;
          }
          eligible.push({ session, store: currentStore, lastTurnId: activity.lastTurnId, foregroundVersion: activity.foregroundVersion });
        } catch (err) {
          result.failed.push({ agent, error: errorMessage(err) });
        }
      }
    }
    if (handoff && eligible.length > 0) {
      try {
        if ((await handoff(agent, eligible[0]!.session, { sessions: eligible.map((entry) => entry.session), sources: eligible })) === false) {
          result.handoffMissing.push(agent);
          log("warn", "handoff turn wrote nothing; ending the sessions anyway", { agent });
        }
      } catch (err) {
        result.handoffMissing.push(agent);
        log("warn", "handoff turn failed; ending the sessions anyway", { agent, error: errorMessage(err) });
      }
    }
    for (const { session, store: currentStore, lastTurnId, foregroundVersion } of eligible) {
      try {
        const activity = currentStore.sessionActivity(session.id);
        if (currentStore.getSession(session.id)?.ended || activity.lastTurnId !== lastTurnId || activity.foregroundVersion !== foregroundVersion || activity.foregroundCount > 0) {
          result.skipped.push({ agent, sessionId: session.id });
          continue;
        }
        if (onEnd) {
          try {
            await onEnd(session.id, agent, currentStore);
          } catch (err) {
            // The summary failed, but the stale context is still dropped.
            log("error", "session end handler failed; ending the session anyway", { agent, sessionId: session.id, error: errorMessage(err) });
          }
        }
        if (!currentStore.endSessionIfUnchanged(session.id, lastTurnId, foregroundVersion)) {
          result.skipped.push({ agent, sessionId: session.id });
          continue;
        }
        result.reset.push({ agent, sessionId: session.id });
        log("info", "idle session reset after consolidation", { agent, sessionId: session.id, channel: session.channel });
      } catch (err) {
        result.failed.push({ agent, error: errorMessage(err) });
      }
    }
  }
  return result;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
