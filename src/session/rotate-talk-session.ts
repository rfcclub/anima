import { randomUUID } from "node:crypto";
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

/**
 * How long a caller waits for another process's in-flight rotation before giving up and reusing
 * whatever session is open. The summarizer's provider call is the long part; this only needs to
 * cover a rotation that is already under way.
 */
export const DEFAULT_ROTATION_WAIT_MS = 30_000;

/** A claim older than this is presumed dead (the rotating process crashed mid-summary). */
export const DEFAULT_ROTATION_CLAIM_STALE_MS = 10 * 60 * 1000;

export interface RotateTalkSessionOptions {
  store: SessionStore;
  agent: string;
  maxAgeMs?: number;
  maxTurns?: number;
  /** The same end handler `newSession` fires; runs once, while the rotation is claimed. */
  onEnd?: (sessionId: string, agent: string) => Promise<void>;
  now?: () => number;
  /** How long to wait for another caller's rotation of the same session. Default 30s. */
  waitForPendingRotationMs?: number;
  /** A claim held longer than this is taken over. Default 10 minutes. */
  claimStaleMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;
}

export interface TalkRotationResult {
  /** The session the caller should use next: the reused one or the replacement. */
  session: SessionRecord | null;
  rotated: boolean;
  reason?: TalkRotationReason;
  previousSessionId?: string;
}

/** One bounded observation of the agent's open talk session. */
interface TalkSessionSnapshot {
  session: SessionRecord;
  lastTurnId: number;
  foregroundVersion: number;
}

function openTalkSession(store: SessionStore, agent: string): TalkSessionSnapshot | undefined {
  const latest = store.getLatestSession(agent, "talk");
  if (!latest || latest.ended) return undefined;
  const activity = store.sessionActivity(latest.id);
  return { session: latest, lastTurnId: activity.lastTurnId, foregroundVersion: activity.foregroundVersion };
}

function createTalkSession(store: SessionStore, agent: string): SessionRecord {
  const session = store.createSession(agent, "talk");
  store.ensureMainBranch(session.id);
  return session;
}

/**
 * Open the agent's talk session, rotating it first when it outlived its limits.
 *
 * The rotation is *claimed* before the end handler runs, so two talk processes that both see the
 * same over-limit session cannot both summarize it: the loser waits for the winner's replacement
 * and uses that. The claim is fenced on the same turn/foreground snapshot as the end, so a turn
 * admitted between the snapshot and the claim keeps the session open and no summary is written.
 * The end handler completes before the replacement session exists, so the cross-session summary
 * still covers the conversation it closes.
 */
export async function rotateTalkSession(options: RotateTalkSessionOptions): Promise<TalkRotationResult> {
  const { store, agent, onEnd, log } = options;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_TALK_ROTATE_AGE_MS;
  const maxTurns = options.maxTurns ?? DEFAULT_TALK_ROTATE_TURNS;
  const now = options.now ?? (() => Date.now());
  const waitMs = options.waitForPendingRotationMs ?? DEFAULT_ROTATION_WAIT_MS;
  const claimStaleMs = options.claimStaleMs ?? DEFAULT_ROTATION_CLAIM_STALE_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const found = openTalkSession(store, agent);
  if (!found) return { session: createTalkSession(store, agent), rotated: false };
  const { session: open, lastTurnId, foregroundVersion } = found;

  if (store.sessionActivity(open.id).foregroundCount > 0) {
    // Another talk is mid-provider-call on this session; never rotate it out from under that turn.
    return { session: open, rotated: false };
  }

  const age = now() - Date.parse(open.started);
  const turns = store.countTurns(open.id);
  // Rotation happens only when the session is strictly older / holds strictly more turns than the
  // limit, so a session exactly at the boundary is still reused (#631).
  const reason: TalkRotationReason | undefined = maxAgeMs > 0 && age > maxAgeMs
    ? "age"
    : maxTurns > 0 && turns > maxTurns
      ? "turns"
      : undefined;
  if (!reason) return { session: open, rotated: false };

  const token = randomUUID();
  // Claim freshness is wall-clock liveness, not the session's age clock, so it uses Date.now().
  const staleBefore = new Date(Date.now() - claimStaleMs).toISOString();
  if (!store.claimSessionRotation(open.id, lastTurnId, foregroundVersion, token, staleBefore)) {
    const waited = await waitForRotation(store, agent, open.id, waitMs, sleep);
    if (waited) {
      log?.("info", "talk session rotated by another caller", {
        agent, reason, previousSessionId: open.id, sessionId: waited.id,
      });
      return { session: waited, rotated: false, reason, previousSessionId: open.id };
    }
    log?.("warn", "talk session changed during rotation; reusing it", { agent, sessionId: open.id, reason });
    return { session: store.getSession(open.id) ?? open, rotated: false };
  }

  try {
    // The claim holds, and a claimed session can no longer be extended: `beginForegroundTurn`
    // opens a fresh session for any turn admitted now (see session-store). So the turn set the
    // handler summarizes is the one the claim was fenced on, and it cannot grow while it runs.
    if (onEnd) {
      try {
        await withClaimRenewal(store, open.id, token, claimStaleMs, () => onEnd(open.id, agent), (lost) => {
          // The handler kept running after the claim was taken over. Its summary write is fenced
          // at the write boundary (`claimSummaryWrite`), so the loss cannot duplicate the summary;
          // it only means this rotation no longer ends the session (endClaimedSession fails).
          log?.("warn", "talk session rotation claim was taken over", { agent, sessionId: lost });
        });
      } catch (err) {
        // The summary failed, but the bounded context is still what the next call wants.
        log?.("error", "talk session end handler failed; rotating anyway", {
          agent, sessionId: open.id, error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (!store.endClaimedSession(open.id, token, lastTurnId, foregroundVersion)) {
      // Nothing should be able to extend a claimed session; if that changed anyway, keep the
      // conversation open rather than cut a turn off. The summary is keyed by session id, so a
      // later rotation resumes from it instead of summarizing the same conversation twice (#631).
      store.releaseSessionRotation(open.id, token);
      log?.("warn", "talk session changed during rotation; reusing it", { agent, sessionId: open.id, reason });
      return { session: store.getSession(open.id) ?? open, rotated: false };
    }
  } catch (err) {
    store.releaseSessionRotation(open.id, token);
    throw err;
  }

  // A talk that gave up waiting may already have opened the successor; adopting it keeps its turn
  // on the session later talks use instead of stranding it on a duplicate.
  const session = store.openTalkSuccessor(agent, open.id);
  log?.("info", "talk session rotated", {
    agent, reason, previousSessionId: open.id, sessionId: session.id, turns, ageMs: age,
  });
  return { session, rotated: true, reason, previousSessionId: open.id };
}

/**
 * Run the end handler while keeping the rotation claim fresh (#631). The handler can outlive the
 * stale window (a slow summary provider); a live handler must not have its claim taken over.
 * `onClaimLost` reports a takeover so the caller stops pretending it still owns the rotation. A
 * dead rotator stops renewing and its claim still goes stale.
 */
async function withClaimRenewal(
  store: SessionStore,
  sessionId: string,
  token: string,
  claimStaleMs: number,
  run: () => Promise<void>,
  onClaimLost?: (sessionId: string) => void,
): Promise<void> {
  // Renew well inside the stale window so a hiccup does not hand the claim away mid-summary.
  const interval = Math.max(10, Math.floor(claimStaleMs / 3));
  let lost = false;
  const timer = setInterval(() => {
    if (lost) return;
    // A refused renewal means another rotator took the claim over: stop renewing a lease we no
    // longer own and report it, instead of continuing as if nothing happened. The summary write
    // itself is fenced (`claimSummaryWrite`), so the loss cannot duplicate it.
    if (!store.renewSessionRotation(sessionId, token)) {
      lost = true;
      clearInterval(timer);
      onClaimLost?.(sessionId);
    }
  }, interval);
  try {
    await run();
  } finally {
    clearInterval(timer);
  }
}

/**
 * Another caller claimed the rotation. Wait for its replacement session (or for the session to be
 * given back and this caller to take over) instead of summarizing the same conversation twice.
 */
async function waitForRotation(
  store: SessionStore,
  agent: string,
  sessionId: string,
  waitMs: number,
  sleep: (ms: number) => Promise<void>,
): Promise<SessionRecord | null> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(25);
    // A successor can appear before the winner ends the old session (a talk that stopped waiting
    // opened one): adopt it rather than waiting out the whole claim.
    const successor = store.getLatestSession(agent, "talk");
    if (successor && !successor.ended && successor.id !== sessionId) return successor;
    const current = store.getSession(sessionId);
    if (!current) return null;
    if (current.ended) {
      // The winner ends the old session just before it creates the replacement, so an ended session
      // with no successor yet is "still rotating", not "nothing to reuse".
      const latest = store.getLatestSession(agent, "talk");
      if (latest && !latest.ended && latest.id !== sessionId) return latest;
      continue;
    }
    if (store.sessionRotationClaim(sessionId) === null) return null;
  }
  return null;
}
