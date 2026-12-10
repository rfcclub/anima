import type { SessionStore } from "../memory/session-store";
import type { SessionEndResult } from "./cross-session-memory";

export interface CloseOpenSessionsOptions {
  store: SessionStore;
  agents: string[];
  channel: string;
  /**
   * The same end handler the talk path fires. Its result decides whether the session may be ended:
   * `"incomplete"` or a throw keeps it open so its continuity summary can still land (#631 review).
   */
  onEnd?: (sessionId: string, agent: string) => Promise<SessionEndResult | void>;
}

export interface CloseOpenSessionsResult {
  closed: string[];
  /** Sessions left open because their end handler was unfinished or failed. */
  keptOpen: string[];
  /** True when no onEnd was given: sessions end without a summary or beam. */
  endHandlerMissing: boolean;
  failed: Array<{ agent: string; error: string }>;
}

/**
 * Ends each agent's latest open session on `channel`. One agent failing does not stop the rest.
 *
 * The end handler runs *before* its session ends, and its outcome is honoured: a summary that is
 * still owned by a live peer (`"incomplete"`) or a summary write that threw leaves the session open
 * rather than dropping a conversation whose continuity memory never landed (#631 review). Ending it
 * anyway — the old fire-and-forget `SessionManager.closeSession` — discarded exactly that signal.
 * Handlers run one at a time: each can call a model, and a first run may close a dozen at once.
 */
export async function closeOpenSessions(options: CloseOpenSessionsOptions): Promise<CloseOpenSessionsResult> {
  const { store, agents, channel, onEnd } = options;
  const result: CloseOpenSessionsResult = { closed: [], keptOpen: [], failed: [], endHandlerMissing: !onEnd };
  for (const agent of agents) {
    try {
      const session = store.getLatestSession(agent, channel);
      if (!session || session.ended) continue;
      if (onEnd) {
        let outcome: SessionEndResult | void;
        try {
          outcome = await onEnd(session.id, agent);
        } catch (err) {
          result.keptOpen.push(agent);
          result.failed.push({ agent, error: err instanceof Error ? err.message : String(err) });
          continue;
        }
        if (outcome === "incomplete") {
          result.keptOpen.push(agent);
          continue;
        }
      }
      store.endSession(session.id);
      result.closed.push(agent);
    } catch (err) {
      result.failed.push({ agent, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}

/** The store that holds `sessionId`. Town/Castle sessions live in a different sessions.db than gateway sessions. */
export function resolveSessionStore(sessionId: string, candidates: SessionStore[]): SessionStore | undefined {
  return candidates.find((store) => store.getSession(sessionId) !== null);
}
