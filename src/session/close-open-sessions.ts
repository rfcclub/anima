import type { SessionStore } from "../memory/session-store";
import { SessionManager } from "./manager";

export interface CloseOpenSessionsOptions {
  store: SessionStore;
  agents: string[];
  channel: string;
  onEnd?: (sessionId: string, agent: string) => Promise<void>;
  /** Give up waiting for the end handlers after this long (default 10s). */
  drainTimeoutMs?: number;
}

export interface CloseOpenSessionsResult {
  closed: string[];
  /** True when no onEnd was given: sessions end without a summary or beam. */
  endHandlerMissing: boolean;
  failed: Array<{ agent: string; error: string }>;
  /**
   * Settles when every end handler started here has finished, or with `false`
   * once the drain deadline passed with writes still in flight. `closeSession`
   * returns as soon as the session is marked ended, so a caller that is about
   * to exit must await this or the summary and the beam write are lost — and
   * must report `false` as unsettled persistence, not as success.
   */
  drained: Promise<boolean>;
}

/** Ends each agent's latest open session on `channel`. One agent failing does not stop the rest. */
export function closeOpenSessions(options: CloseOpenSessionsOptions): CloseOpenSessionsResult {
  const { store, agents, channel, onEnd } = options;
  // Each end handler can call a model, and a first run may close a dozen at once: run them one after another.
  let chain: Promise<void> = Promise.resolve();
  const serialEnd = onEnd
    ? (sessionId: string, agent: string): Promise<void> => {
        const next = chain.then(() => onEnd(sessionId, agent));
        chain = next.catch(() => {});
        return next;
      }
    : undefined;
  const manager = new SessionManager({ store, onEnd: serialEnd });
  const result: CloseOpenSessionsResult = {
    closed: [],
    failed: [],
    endHandlerMissing: !onEnd,
    // Assigned after the loop: only then is every handler scheduled.
    drained: Promise.resolve(true),
  };
  for (const agent of agents) {
    try {
      const session = store.getLatestSession(agent, channel);
      if (!session || session.ended) continue;
      manager.closeSession(agent, channel);
      result.closed.push(agent);
    } catch (err) {
      result.failed.push({ agent, error: err instanceof Error ? err.message : String(err) });
    }
  }
  result.drained = manager.drain(options.drainTimeoutMs);
  return result;
}

/** The store that holds `sessionId`. Town/Castle sessions live in a different sessions.db than gateway sessions. */
export function resolveSessionStore(sessionId: string, candidates: SessionStore[]): SessionStore | undefined {
  return candidates.find((store) => store.getSession(sessionId) !== null);
}
