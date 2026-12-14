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
  /** Give up waiting for the remaining end handlers after this long (default 10s). */
  drainTimeoutMs?: number;
}

export interface CloseOpenSessionsResult {
  closed: string[];
  /** Sessions left open because their end handler was unfinished or failed. */
  keptOpen: string[];
  /** True when no onEnd was given: sessions end without a summary or beam. */
  endHandlerMissing: boolean;
  failed: Array<{ agent: string; error: string }>;
  /**
   * True when every end handler started here ran to completion within the drain
   * deadline. False means at least one handler was still in flight when the
   * deadline passed: its summary or beam write may be lost, so a caller must
   * report that as unsettled persistence rather than as success. The affected
   * agents are in `keptOpen`.
   */
  drained: boolean;
}

/** A sentinel that wins the race when an end handler outlives the drain deadline. */
const DRAIN_TIMEOUT = Symbol("drain-timeout");

/**
 * Ends each agent's latest open session on `channel`. One agent failing does not stop the rest.
 *
 * The end handler runs *before* its session ends, and its outcome is honoured: a summary that is
 * still owned by a live peer (`"incomplete"`) or a summary write that threw leaves the session open
 * rather than dropping a conversation whose continuity memory never landed (#631 review). Ending it
 * anyway — the old fire-and-forget `SessionManager.closeSession` — discarded exactly that signal.
 *
 * The end is also fenced on the pre-summary activity snapshot: the handler can call a model for
 * minutes, and a turn admitted (or an in-flight foreground turn completing) meanwhile belongs to
 * the conversation the summary just closed over. Ending the session then would drop that turn, so
 * `endSessionIfUnchanged` decides and the agent is reported `keptOpen` instead (#631 review).
 *
 * Handlers run one at a time: each can call a model, and a first run may close a dozen at once.
 * The whole pass is bounded by `drainTimeoutMs`: a hung handler must not hold the caller (a shutdown
 * path or a daily timer) forever, so the remaining agents are left `keptOpen` and the result reports
 * `drained: false`.
 */
export async function closeOpenSessions(options: CloseOpenSessionsOptions): Promise<CloseOpenSessionsResult> {
  const { store, agents, channel, onEnd } = options;
  const deadline = Date.now() + (options.drainTimeoutMs ?? 10_000);
  const result: CloseOpenSessionsResult = {
    closed: [],
    keptOpen: [],
    failed: [],
    endHandlerMissing: !onEnd,
    drained: true,
  };
  for (const agent of agents) {
    try {
      const session = store.getLatestSession(agent, channel);
      if (!session || session.ended) continue;
      // Snapshot before the handler runs: everything it changes must be visible to the end fence.
      const activity = store.sessionActivity(session.id);
      if (activity.foregroundCount > 0) {
        // A turn is already in flight; its provider call would land on a session ended under it.
        result.keptOpen.push(agent);
        continue;
      }
      if (onEnd) {
        // Widened to `symbol`, not `typeof DRAIN_TIMEOUT`: the raced value is a
        // plain symbol, which is not assignable to a unique-symbol type.
        let outcome: SessionEndResult | void | symbol;
        try {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            result.keptOpen.push(agent);
            result.drained = false;
            continue;
          }
          // The handler promise keeps running after the race is lost, so its rejection needs an
          // owner: an unhandled rejection from a timed-out handler would take down the process.
          const handler = onEnd(session.id, agent);
          handler.catch(() => {});
          outcome = await Promise.race([
            handler,
            Bun.sleep(remaining).then(() => DRAIN_TIMEOUT as typeof DRAIN_TIMEOUT),
          ]);
        } catch (err) {
          result.keptOpen.push(agent);
          result.failed.push({ agent, error: err instanceof Error ? err.message : String(err) });
          continue;
        }
        if (outcome === DRAIN_TIMEOUT) {
          // Unsettled persistence: the session stays open so a later pass can retry it.
          result.keptOpen.push(agent);
          result.drained = false;
          continue;
        }
        if (outcome === "incomplete") {
          result.keptOpen.push(agent);
          continue;
        }
      }
      if (!store.endSessionIfUnchanged(session.id, activity.lastTurnId, activity.foregroundVersion)) {
        result.keptOpen.push(agent);
        continue;
      }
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
