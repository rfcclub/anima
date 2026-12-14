import { newClaimToken, type SessionRecord, type SessionStore } from "../memory/session-store";
import type { SessionEndResult } from "./cross-session-memory";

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
  /**
   * The same end handler `newSession` fires; runs while this caller holds the rotation claim, so
   * two talk processes never run it concurrently on one session. A handler that reports
   * `"incomplete"` (its summary is still owned by a live peer) or throws keeps the session open:
   * closing it would drop a conversation whose continuity memory never landed.
   *
   * A turn admitted while the handler runs keeps the session open and gives the claim back, so the
   * *next* rotation runs the handler again over the extended turn set (#631 review). That is
   * deliberate — the late turn still needs summarizing — and it is not a duplicate summary: the
   * summary and beam effects are keyed on (session, last turn), so the handler re-summarizes the
   * extended conversation and leaves the earlier turn set's entries alone. A generic handler that
   * has its own per-session side effect should key it the same way if it needs the same property.
   */
  onEnd?: (sessionId: string, agent: string) => Promise<SessionEndResult | void>;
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

/**
 * End the agent's open talk sessions that no talk will ever use again (#631): the ones another
 * process claimed for rotation and then abandoned, and the ones left behind unclaimed when a
 * rotation gave its claim back after a failed or unfinished end handler.
 *
 * Only the latest talk session is ever reused, so any other open talk session is stranded: nothing
 * will extend it and no later rotation looks at it, so its conversation would never be summarized.
 * The claim is a lease — a rotator that dies mid-summary stops renewing it, and one that fails
 * releases it — so a stranded session is either claimed past its stale window or not claimed at
 * all. Either way this pass claims it, runs the same end handler and ends it. A live claim on the
 * latest session is left to its owner.
 */
async function sweepStrandedTalkSessions(options: {
  store: SessionStore;
  agent: string;
  onEnd?: (sessionId: string, agent: string) => Promise<SessionEndResult | void>;
  claimStaleMs: number;
  log?: RotateTalkSessionOptions["log"];
}): Promise<void> {
  const { store, agent, onEnd, claimStaleMs, log } = options;
  const staleBefore = new Date(Date.now() - claimStaleMs).toISOString();
  // `getOpenSessions` is newest first, so the first talk session is the one the rotation reuses.
  const openTalks = store.getOpenSessions(agent).filter((session) => session.channel === "talk");
  const latestTalkId = openTalks[0]?.id;
  for (const session of openTalks) {
    const claim = store.sessionRotationState(session.id);
    if (claim && claim.at && claim.at > staleBefore) continue; // a live rotator owns it
    // The latest talk session is rotated by age/turns, not swept, unless it was abandoned mid-end.
    if (!claim && session.id === latestTalkId) continue;
    const activity = store.sessionActivity(session.id);
    const token = newClaimToken();
    if (!store.claimSessionRotation(session.id, activity.lastTurnId, activity.foregroundVersion, token, staleBefore)) {
      continue; // changed or taken over since the snapshot
    }
    try {
      if (onEnd) {
        let outcome: SessionEndResult | undefined;
        await withClaimRenewal(store, session.id, token, claimStaleMs, async () => {
          outcome = (await onEnd(session.id, agent)) as SessionEndResult | undefined;
        }, (lost) => {
          log?.("warn", "talk session rotation claim was taken over", { agent, sessionId: lost });
        });
        if (outcome === "incomplete") {
          // The summary still belongs to a live owner. Give the claim back rather than ending a
          // session whose continuity memory was never written (#631 review).
          store.releaseSessionRotation(session.id, token);
          log?.("warn", "talk session summary still unfinished; keeping it open", {
            agent, sessionId: session.id,
          });
          continue;
        }
      }
    } catch (err) {
      // The summary failed. Ending the session now would drop its continuity memory for good, so
      // give the claim back and leave it open: the next talk's sweep retries the end, even if a
      // stopped-waiting talk already opened a successor for this one (#631 review).
      store.releaseSessionRotation(session.id, token);
      log?.("error", "talk session end handler failed; keeping the session open", {
        agent, sessionId: session.id, error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (!store.endClaimedSession(session.id, token, activity.lastTurnId, activity.foregroundVersion)) {
      store.releaseSessionRotation(session.id, token);
      log?.("warn", "talk session changed while sweeping a stranded session", { agent, sessionId: session.id });
      continue;
    }
    // No successor is opened here: the sweep only closes sessions no talk will reuse again, and the
    // call that triggered it goes on to open or reuse the agent's current talk session.
    log?.("info", "talk session ended after being stranded", {
      agent, reason: claim ? "stale-claim" : "unclaimed", sessionId: session.id,
    });
  }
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

  // A rotator that died mid-summary, or one that gave its claim back after a failed/incomplete end
  // handler, can leave behind a session that is no longer the latest (a talk that stopped waiting
  // opened a successor). No later rotation revisits it, so it would stay open forever and lose its
  // summary and beams (review finding, #631). Sweep those first, before anything else touches the
  // agent's talk sessions.
  await sweepStrandedTalkSessions({ store, agent, onEnd, claimStaleMs, log });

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

  const token = newClaimToken();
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
      let outcome: SessionEndResult | undefined;
      let incomplete = false;
      let handlerError: unknown = undefined;
      try {
        await withClaimRenewal(store, open.id, token, claimStaleMs, async () => {
          outcome = (await onEnd(open.id, agent)) as SessionEndResult | undefined;
        }, (lost) => {
          // The handler kept running after the claim was taken over. Its summary write is fenced
          // at the write boundary (`claimSummaryWrite`), so the loss cannot duplicate the summary;
          // it only means this rotation no longer ends the session (endClaimedSession fails).
          log?.("warn", "talk session rotation claim was taken over", { agent, sessionId: lost });
        });
        if (outcome === "incomplete") {
          // The summary still belongs to a live owner. Give the claim back rather than ending a
          // session whose continuity memory was never written (#631 review).
          incomplete = true;
        }
      } catch (err) {
        incomplete = true;
        handlerError = err;
      }
      if (incomplete) {
        store.releaseSessionRotation(open.id, token);
        if (outcome === "incomplete") {
          log?.("warn", "talk session summary still unfinished; reusing the session", {
            agent, sessionId: open.id, reason,
          });
        } else {
          log?.("error", "talk session end handler failed; keeping the session open", {
            agent, sessionId: open.id, error: handlerError instanceof Error ? handlerError.message : String(handlerError),
          });
        }
        return { session: store.getSession(open.id) ?? open, rotated: false };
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
