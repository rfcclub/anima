import type { SharedConversationRecord } from "../conversation/types";
import { newClaimToken, type SessionRecord, type SessionStore } from "../memory/session-store";
import type { HandoffTurn } from "./handoff-turn";
import type { SessionEndResult } from "./cross-session-memory";
import { DEFAULT_ROTATION_CLAIM_STALE_MS } from "./rotate-talk-session";

/** Default idle threshold: a session whose newest turn is older than this is reset after the nightly dream. */
export const DEFAULT_RESET_IDLE_MS = 30 * 60 * 1000;

/** Conversational channels eligible for idle reset after nightly consolidation. */
export function isResettableChannel(channel: string): boolean {
  return channel === "talk" || channel === "ui" || channel.startsWith("ambient:");
}

export interface ResetIdleSessionsOptions {
  store: SessionStore;
  /** Additional session databases, such as the CLI store when it differs from Town. */
  additionalStores?: SessionStore[];
  agents: string[];
  /** Sessions whose newest turn is older than this are reset. Default DEFAULT_RESET_IDLE_MS. */
  idleMs?: number;
  /** Optional per-agent idle thresholds overriding `idleMs` (used for shared ambient max threshold). */
  idleMsByAgent?: ReadonlyMap<string, number>;
  /** The nightly opt-out per agent (`session.resetAfterDream: false`). */
  shouldReset?: (agent: string) => boolean;
  /** Runs before the session ends so the agent can write its handoff; its failure never blocks the reset. */
  handoff?: HandoffTurn;
  /**
   * The same end handler `newSession` fires: writes the session summary into memory. It reports
   * `"incomplete"` when its summary/beam work is still owned by a live peer and throws when a
   * write failed; either way the session is kept open so the continuity effects can be retried.
   */
  onEnd?: (sessionId: string, agent: string, store?: SessionStore) => Promise<SessionEndResult | void>;
  /** A rotation claim whose liveness stamp is older than this belongs to a dead rotator. Default 10 minutes. */
  claimStaleMs?: number;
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

interface PrivateCandidate {
  session: SessionRecord;
  store: SessionStore;
  lastTurnId: number;
  foregroundVersion: number;
}

interface SharedAmbientCandidate {
  session: SessionRecord;
  conversation: SharedConversationRecord;
  store: SessionStore;
  participants: string[];
  lastTurnId: number;
  foregroundVersion: number;
}

/**
 * After the nightly consolidation, end each agent's open conversational sessions (private and shared `ambient:*`)
 * that have been idle for at least `idleMs`, through the same path as `newSession`: a handoff turn first (so the
 * agent leaves a note), then the `onEnd` hook (so the summary reaches memory), then the end. A conversation with a
 * recent turn or active request is never cut.
 */
export async function resetIdleSessions(options: ResetIdleSessionsOptions): Promise<ResetIdleSessionsResult> {
  const { store, agents, handoff, onEnd } = options;
  const idleMs = options.idleMs ?? DEFAULT_RESET_IDLE_MS;
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? (() => {});
  const claimStaleMs = options.claimStaleMs ?? DEFAULT_ROTATION_CLAIM_STALE_MS;
  // Claim freshness is wall-clock liveness, not the session's age clock, so it uses Date.now().
  const claimStaleBefore = new Date(Date.now() - claimStaleMs).toISOString();
  const result: ResetIdleSessionsResult = { reset: [], skipped: [], failed: [], handoffMissing: [] };
  const stores: SessionStore[] = [];
  for (const candidate of [store, ...(options.additionalStores ?? [])]) {
    if (!stores.some((existing) => existing.isSameDatabase(candidate))) stores.push(candidate);
  }

  // Phase 1: collect eligible private sessions per agent.
  const privateEligibleByAgent = new Map<string, PrivateCandidate[]>();
  for (const agent of agents) {
    if (options.shouldReset && !options.shouldReset(agent)) continue;
    const agentIdleMs = options.idleMsByAgent?.get(agent) ?? idleMs;
    const eligible: PrivateCandidate[] = [];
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
          // conversation gets exactly one end summary. A claim that has gone stale belongs to a
          // rotator that died mid-summary; leaving it alone would keep the session open forever and
          // lose its summary, so this pass takes it over (the write fence keeps it to one summary).
          const rotation = currentStore.sessionRotationState(session.id);
          if (rotation) {
            const claimedAt = rotation.at ? Date.parse(rotation.at) : 0;
            if (claimedAt > Date.parse(claimStaleBefore)) {
              result.skipped.push({ agent, sessionId: session.id });
              continue;
            }
            log("warn", "taking over an orphaned rotation claim", { agent, sessionId: session.id, claimedAt: rotation.at });
          }
          if (activity.foregroundCount > 0 || activity.activeSharedCount > 0) {
            const oldest = activity.oldestForegroundStartedAt;
            if (oldest && now() - Date.parse(oldest) >= agentIdleMs) {
              log("warn", "stale foreground turn marker keeps session open", { agent, sessionId: session.id, startedAt: oldest });
            }
            result.skipped.push({ agent, sessionId: session.id });
            continue;
          }
          if (now() - Date.parse(activity.lastVisibleTs ?? session.started) < agentIdleMs) {
            result.skipped.push({ agent, sessionId: session.id });
            continue;
          }
          eligible.push({ session, store: currentStore, lastTurnId: activity.lastTurnId, foregroundVersion: activity.foregroundVersion });
        } catch (err) {
          result.failed.push({ agent, error: errorMessage(err) });
        }
      }
    }
    if (eligible.length > 0) privateEligibleByAgent.set(agent, eligible);
  }

  // Phase 2: collect eligible shared (@shared) ambient:* sessions once per unique session id.
  const sharedEligible: SharedAmbientCandidate[] = [];
  const seenSharedSessionIds = new Set<string>();
  for (const currentStore of stores) {
    let sharedSessions: Array<{ session: SessionRecord; conversation: SharedConversationRecord }>;
    try {
      sharedSessions = currentStore.getOpenSharedAmbientSessions();
    } catch (err) {
      result.failed.push({ agent: "@shared", error: errorMessage(err) });
      continue;
    }
    for (const { session, conversation } of sharedSessions) {
      if (seenSharedSessionIds.has(session.id)) continue;
      seenSharedSessionIds.add(session.id);
      const participants = agents.filter((agent) => conversation.readerIds.includes(agent));
      if (participants.length === 0) continue;
      const primaryAgent = participants[0]!;
      if (options.shouldReset && participants.some((participant) => !options.shouldReset!(participant))) {
        result.skipped.push({ agent: primaryAgent, sessionId: session.id });
        continue;
      }
      const threshold = Math.max(...participants.map((participant) => options.idleMsByAgent?.get(participant) ?? idleMs));
      try {
        const activity = currentStore.sessionActivity(session.id);
        if (activity.foregroundCount > 0 || activity.activeSharedCount > 0) {
          const oldest = activity.oldestForegroundStartedAt;
          if (oldest && now() - Date.parse(oldest) >= threshold) {
            log("warn", "stale foreground turn marker keeps session open", { agent: primaryAgent, sessionId: session.id, startedAt: oldest });
          }
          result.skipped.push({ agent: primaryAgent, sessionId: session.id });
          continue;
        }
        if (now() - Date.parse(activity.lastVisibleTs ?? session.started) < threshold) {
          result.skipped.push({ agent: primaryAgent, sessionId: session.id });
          continue;
        }
        sharedEligible.push({
          session,
          conversation,
          store: currentStore,
          participants,
          lastTurnId: activity.lastTurnId,
          foregroundVersion: activity.foregroundVersion,
        });
      } catch (err) {
        result.failed.push({ agent: primaryAgent, error: errorMessage(err) });
      }
    }
  }

  // Phase 3: run one batched handoff per participating agent across its eligible private + shared sessions.
  if (handoff) {
    for (const agent of agents) {
      const privateEntries = privateEligibleByAgent.get(agent) ?? [];
      const sharedEntries = sharedEligible.filter((entry) => entry.participants.includes(agent));
      const combined = [...privateEntries, ...sharedEntries];
      if (combined.length === 0) continue;
      try {
        const sources = combined.map((entry) => ({ session: entry.session, store: entry.store }));
        if ((await handoff(agent, combined[0]!.session, { sessions: combined.map((entry) => entry.session), sources })) === false) {
          result.handoffMissing.push(agent);
          log("warn", "handoff turn wrote nothing; ending the sessions anyway", { agent });
        }
      } catch (err) {
        result.handoffMissing.push(agent);
        log("warn", "handoff turn failed; ending the sessions anyway", { agent, error: errorMessage(err) });
      }
    }
  }

  // Phase 4: finalize private sessions.
  for (const [agent, eligible] of privateEligibleByAgent) {
    for (const { session, store: currentStore, lastTurnId, foregroundVersion } of eligible) {
      try {
        const activity = currentStore.sessionActivity(session.id);
        if (
          currentStore.getSession(session.id)?.ended ||
          activity.lastTurnId !== lastTurnId ||
          activity.foregroundVersion !== foregroundVersion ||
          activity.foregroundCount > 0 ||
          activity.activeSharedCount > 0
        ) {
          result.skipped.push({ agent, sessionId: session.id });
          continue;
        }
        // Take over an orphaned rotation claim before summarizing, so this pass — not the dead
        // rotator — owns the end and the claim is released by the end itself.
        const rotation = currentStore.sessionRotationState(session.id);
        let claimToken: string | undefined;
        if (rotation) {
          const claimedAt = rotation.at ? Date.parse(rotation.at) : 0;
          claimToken = newClaimToken();
          if (claimedAt > Date.parse(claimStaleBefore)
            || !currentStore.claimSessionRotation(session.id, lastTurnId, foregroundVersion, claimToken, claimStaleBefore)) {
            result.skipped.push({ agent, sessionId: session.id });
            continue;
          }
        }
        if (onEnd) {
          // The end handler reports `"incomplete"` while its summary/beam work is owned by a live
          // peer, and throws when a write fails. Either way its continuity effects are not durable
          // yet, so ending the session now would drop the conversation for good: keep it open and
          // give the claim back, exactly as the rotation path does (#631 review). The next pass
          // retries the end.
          let outcome: SessionEndResult | undefined;
          try {
            outcome = (await onEnd(session.id, agent, currentStore)) as SessionEndResult | undefined;
          } catch (err) {
            if (claimToken) currentStore.releaseSessionRotation(session.id, claimToken);
            log("error", "session end handler failed; keeping the session open", {
              agent, sessionId: session.id, error: errorMessage(err),
            });
            result.failed.push({ agent, error: errorMessage(err) });
            continue;
          }
          if (outcome === "incomplete") {
            if (claimToken) currentStore.releaseSessionRotation(session.id, claimToken);
            log("warn", "session summary still unfinished; keeping the session open", { agent, sessionId: session.id });
            result.skipped.push({ agent, sessionId: session.id });
            continue;
          }
        }
        const ended = claimToken
          ? currentStore.endClaimedSession(session.id, claimToken, lastTurnId, foregroundVersion)
          : currentStore.endSessionIfUnchanged(session.id, lastTurnId, foregroundVersion);
        if (!ended) {
          if (claimToken) currentStore.releaseSessionRotation(session.id, claimToken);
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

  // Phase 5: finalize shared ambient sessions atomically (sessions.ended + shared_conversations.closed_at).
  for (const { session, store: currentStore, participants, lastTurnId, foregroundVersion } of sharedEligible) {
    const primaryAgent = participants[0]!;
    try {
      const activity = currentStore.sessionActivity(session.id);
      if (
        currentStore.getSession(session.id)?.ended ||
        currentStore.getSharedConversation(session.id)?.closedAt ||
        activity.lastTurnId !== lastTurnId ||
        activity.foregroundVersion !== foregroundVersion ||
        activity.foregroundCount > 0 ||
        activity.activeSharedCount > 0
      ) {
        result.skipped.push({ agent: primaryAgent, sessionId: session.id });
        continue;
      }
      if (onEnd) {
        // Same contract as the private path above: `"incomplete"` means a live peer still owns a
        // participant's summary/beam work and a throw means a write failed. Either way the
        // continuity effects are not durable yet, so closing the shared conversation now would
        // drop that participant's summary for good. Keep it open and let the next pass retry
        // (#631 review).
        let effectsPending = false;
        for (const participant of participants) {
          let outcome: SessionEndResult | undefined;
          try {
            outcome = (await onEnd(session.id, participant, currentStore)) as SessionEndResult | undefined;
          } catch (err) {
            effectsPending = true;
            log("error", "session end handler failed; keeping the shared session open", {
              agent: participant,
              sessionId: session.id,
              error: errorMessage(err),
            });
            result.failed.push({ agent: participant, error: errorMessage(err) });
            continue;
          }
          if (outcome === "incomplete") {
            effectsPending = true;
            log("warn", "session summary still unfinished; keeping the shared session open", {
              agent: participant,
              sessionId: session.id,
            });
          }
        }
        if (effectsPending) {
          result.skipped.push({ agent: primaryAgent, sessionId: session.id });
          continue;
        }
      }
      if (!currentStore.closeSharedConversationIfUnchanged(session.id, lastTurnId, foregroundVersion)) {
        result.skipped.push({ agent: primaryAgent, sessionId: session.id });
        continue;
      }
      result.reset.push({ agent: primaryAgent, sessionId: session.id });
      log("info", "idle session reset after consolidation", {
        agent: primaryAgent,
        participants,
        sessionId: session.id,
        channel: session.channel,
      });
    } catch (err) {
      result.failed.push({ agent: primaryAgent, error: errorMessage(err) });
    }
  }

  return result;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
