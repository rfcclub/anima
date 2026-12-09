import type { SessionRecord, SessionStore } from "../memory/session-store";

/**
 * A talk session has a bounded life (#631). Every `anima talk` for an agent reuses one open
 * talk session, so reviews, pulse stages and mesh talks all feed it without end; the context
 * grows for weeks and every model call pays for it again. When the open session is older than
 * the age limit or has more turns than the turn limit, the next talk closes it and starts a
 * fresh one.
 */
export const DEFAULT_TALK_ROTATE_AGE_MS = 24 * 60 * 60 * 1000;

/** Turns (user + assistant) a talk session may hold before the next talk rotates it. */
export const DEFAULT_TALK_ROTATE_TURNS = 200;

export type TalkRotationReason = "age" | "turns";

export interface RotateTalkSessionOptions {
  store: SessionStore;
  agent: string;
  maxAgeMs?: number;
  maxTurns?: number;
  /** The same end handler `newSession` fires; runs before the replacement session opens. */
  onEnd?: (sessionId: string, agent: string) => Promise<void>;
  now?: () => number;
  log?: (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;
}

export interface TalkRotationResult {
  /** The session the caller should use next: the reused one or the replacement. */
  session: SessionRecord | null;
  rotated: boolean;
  reason?: TalkRotationReason;
  previousSessionId?: string;
}

/**
 * Open the agent's talk session, rotating it first when it outlived its limits. The end handler
 * runs exactly once and completes before the replacement session exists, so the cross-session
 * summary still covers the conversation it closes. A session with an open foreground turn (another
 * talk is mid-provider-call) is never rotated under it.
 */
export async function rotateTalkSession(options: RotateTalkSessionOptions): Promise<TalkRotationResult> {
  const { store, agent, onEnd, log } = options;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_TALK_ROTATE_AGE_MS;
  const maxTurns = options.maxTurns ?? DEFAULT_TALK_ROTATE_TURNS;
  const now = options.now ?? (() => Date.now());

  const latest = store.getLatestSession(agent, "talk");
  const open = latest && !latest.ended ? latest : undefined;
  if (!open) {
    const session = store.createSession(agent, "talk");
    store.ensureMainBranch(session.id);
    return { session, rotated: false };
  }

  const activity = store.sessionActivity(open.id);
  if (activity.foregroundCount > 0) return { session: open, rotated: false };

  const age = now() - Date.parse(open.started);
  const turns = store.countTurns(open.id);
  const reason: TalkRotationReason | undefined = maxAgeMs > 0 && age >= maxAgeMs
    ? "age"
    : maxTurns > 0 && turns >= maxTurns
      ? "turns"
      : undefined;
  if (!reason) return { session: open, rotated: false };

  if (onEnd) {
    try {
      await onEnd(open.id, agent);
    } catch (err) {
      // The summary failed, but the bounded context is still what the next call wants.
      log?.("error", "talk session end handler failed; rotating anyway", {
        agent, sessionId: open.id, error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (!store.endSessionIfUnchanged(open.id, activity.lastTurnId, activity.foregroundVersion)) {
    // A turn arrived while the end handler ran: keep the session instead of cutting that turn off.
    log?.("warn", "talk session changed during rotation; reusing it", { agent, sessionId: open.id, reason });
    return { session: store.getSession(open.id) ?? open, rotated: false };
  }

  const session = store.createSession(agent, "talk");
  store.ensureMainBranch(session.id);
  log?.("info", "talk session rotated", {
    agent, reason, previousSessionId: open.id, sessionId: session.id, turns, ageMs: age,
  });
  return { session, rotated: true, reason, previousSessionId: open.id };
}
