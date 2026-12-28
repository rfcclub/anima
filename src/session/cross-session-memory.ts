/**
 * Cross-Session Memory — session-end summary write and session-start bootstrap.
 *
 * When a session ends (via /new or agent switch), this module:
 * 1. Fetches all non-deleted turns for the session
 * 2. Skips if zero turns
 * 3. Constructs a Compactor for the agent, calls summarize(turns)
 * 4. Writes the summary via agent.memoryStore.remember()
 *
 * Dependencies: agent-memory-contract (AgentMemoryStore), Compactor, SessionStore
 */

import type { AgentMemoryStore } from "../memory/contract";
import { newClaimToken, type SessionStore, type TurnRecord } from "../memory/session-store";
import type { Provider } from "../providers/interface";
import { Compactor } from "./compactor";
import type { SessionTurn } from "./types";
import { LightNap, type NapResult } from "../dream/light-nap";
import { frameUntrustedMemory } from "../memory/untrusted";

/**
 * Outcome of one session end (#631).
 *
 * `"complete"` means every side effect of the end landed (or is durably owned by a live peer), so
 * the caller may end the session. `"incomplete"` means the continuity summary is not written yet
 * and still belongs to someone else: the caller must leave the session open, because ending it
 * would drop a conversation whose memory was never persisted and no later rotation would revisit
 * it.
 */
export type SessionEndResult = "complete" | "incomplete";

/**
 * Build a session-end handler for an agent with cross-session memory enabled.
 *
 * Returns an async function suitable for SessionManagerOptions.onEnd. It fetches the session's
 * turns from the SessionStore and writes a summary via writeSessionSummary. When `roomDir` is
 * given, also runs LightNap over the same turns — Town/Castle chat (`SessionManager`) had no
 * beam-writing path at all until this (only Telegram's `SessionLifecycle.onClose` wrote beams), so
 * DeepDream/LucidDream never saw anything from a Town/Castle conversation. (requirement: LightNap
 * applies to Town/Castle too)
 *
 * A summary that could not be written throws (so a caller that ends the session anyway — a /new
 * ending a conversation on request — reports it), and one whose turn set is still owned by a live
 * peer returns `"incomplete"` (the owner is writing it, so ending the session now would race the
 * write instead of waiting for it). A rotation treats both as "keep the session".
 */
export function buildSessionEndHandler(
  memoryStore: AgentMemoryStore,
  provider: Provider,
  sessionStore: SessionStore,
  model?: string,
  roomDir?: string,
  summaryOptions?: WriteSessionSummaryOptions,
): (sessionId: string, agentName: string) => Promise<SessionEndResult> {
  return async (sessionId: string, agentName: string): Promise<SessionEndResult> => {
    const turns = sessionStore.getTurns(sessionId);
    if (turns.length === 0) {
      console.log(`[cross-session-memory] session ${sessionId} has no turns, skipping summary`);
      return "complete";
    }
    // The session store is the write-boundary fence: it owns the claim that keeps two processes
    // from both summarizing the same turn set, and (with the store's atomic `rememberOnce`) makes
    // the summary land once even when one of them stalls mid-write (#631). See
    // `writeSessionSummary` for how strong that guarantee is per store.
    const outcome = await writeSessionSummary(memoryStore, provider, sessionId, turns, model, sessionStore, summaryOptions);
    if (outcome === "unresolved") {
      // Another live handler owns this turn set's summary. Ending the session now would let a
      // rotation close it before that summary lands, and nothing would revisit it (#631 review).
      console.log(`[cross-session-memory] summary for session ${sessionId} is still owned elsewhere; not done`);
      return "incomplete";
    }
    // LightNap is the handler's other side effect, over the same turns. It has its own durable
    // completion state keyed on the same turn set, so it runs even when an earlier handler already
    // wrote the summary: a crash between the summary and the beams must not skip the beams forever
    // (#631 review). Two handlers on one turn set still leave one beam set, because the effect is
    // claimed at the beam write and `appendBeamEntries` dedupes by (session, timestamp, content)
    // as a second net.
    if (roomDir) {
      const beams = await lightNapOnce(
        roomDir, agentName, sessionId, turns, sessionStore,
        summaryOptions?.claimStaleMs, summaryOptions?.claimWaitMs, summaryOptions?.sleep,
      );
      if (beams === "incomplete") {
        // The beam pass is not durable yet: either a live peer still owns it or this call could not
        // append. Reporting complete here would let a rotation close the session and mark the
        // effect done, so the beams would never land (#631 review).
        console.log(`[cross-session-memory] beams for session ${sessionId} are not durable yet; not done`);
        return "incomplete";
      }
    }
    return "complete";
  };
}

/**
 * Run LightNap for one session-end turn set, with its own durable completion state (#631). Keyed
 * on the turn set rather than on whether this invocation wrote the summary, so a handler that
 * starts after a crash between the summary write and the beams still writes the beams: the summary
 * key being `done` no longer implies the light nap happened.
 *
 * One beam set per turn set: the effect is claimed at the beam write, renewed for the length of
 * the append, and only completed once the append landed and the claim was still ours. The append
 * itself is also a cross-process read-modify-write under a beam-file lock, and dedupes by
 * (session, timestamp, content), so a takeover that races a live append does not duplicate the
 * beams or lose a peer's.
 */
async function lightNapOnce(
  roomDir: string,
  agentName: string,
  sessionId: string,
  turns: TurnRecord[],
  claimStore?: SessionStore,
  claimStaleMs = DEFAULT_SUMMARY_CLAIM_STALE_MS,
  claimWaitMs = DEFAULT_SUMMARY_CLAIM_WAIT_MS,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
): Promise<SessionEndResult> {
  if (!claimStore) {
    await lightNapFromTurns(roomDir, agentName, sessionId, turns);
    return "complete";
  }
  const lastTurnId = turns[turns.length - 1]!.id;
  const effectKey = sessionBeamsKey(sessionId, lastTurnId);
  const token = newClaimToken();
  const claim = claimWriteClaimed(claimStore, effectKey, sessionId, lastTurnId, token, claimStaleMs);
  if (claim === "done") return "complete";
  if (claim === "busy") {
    // A live handler owns the beams for this turn set. Wait for it; if it died, its claim goes
    // stale and this handler writes them instead of leaving the beams to nobody.
    const resolved = await waitForSummaryClaim(
      claimStore, effectKey, sessionId, lastTurnId, token, claimStaleMs, claimWaitMs, sleep,
    );
    if (resolved === "done") return "complete";
    if (resolved !== "claimed") {
      // The owner is still alive after the bounded wait. Its beams may or may not land; until they
      // are durable the caller must not treat the end as complete (#631 review).
      console.log(`[cross-session-memory] beams for session ${sessionId} are still being written elsewhere`);
      return "incomplete";
    }
  }
  // The beam claim is a lease like the summary's: a pass that outlives the stale window must not
  // be takeoverable mid-append, so the liveness stamp is refreshed for as long as this call works
  // (#631 review). Without it a peer would take over and append concurrently.
  let lostClaim = false;
  const renewInterval = Math.max(10, Math.floor(claimStaleMs / 3));
  const renewTimer = setInterval(() => {
    if (lostClaim) return;
    if (!claimStore.renewSummaryWrite(effectKey, token)) {
      lostClaim = true;
      clearInterval(renewTimer);
    }
  }, renewInterval);

  try {
    await napOnce({
      store: claimStore, roomDir, agentName, sessionId,
      channel: claimStore.getSession(sessionId)?.channel ?? "",
    });
    if (lostClaim || !claimStore.renewSummaryWrite(effectKey, token)) {
      // A peer took the claim over while this pass ran, so it may be appending the same beams. Not
      // durable under our ownership: report it unfinished so a rotation keeps the session and a
      // later handler settles the effect (#631 review).
      console.log(`[cross-session-memory] beam claim for session ${sessionId} was taken over; not done`);
      return "incomplete";
    }
  } catch (err) {
    // The append failed. Giving the claim back makes the beams retryable; reporting complete would
    // mark the effect done and lose them (#631 review).
    claimStore.releaseSummaryWrite(effectKey, token);
    throw err;
  } finally {
    clearInterval(renewTimer);
  }
  claimStore.completeSummaryWrite(effectKey, token);
  return "complete";
}

/**
 * Adapt SessionManager's TurnRecord[] (SQLite turns) into LightNap's
 * JsonlEvent[] shape and run it — the only bridge between the Town/Castle
 * turn store and the beam-writing pipeline DeepDream/LucidDream read from.
 */
export async function lightNapFromTurns(
  roomDir: string,
  agentName: string,
  sessionId: string,
  turns: TurnRecord[],
): Promise<NapResult> {
  const lightNap = new LightNap();
  // {@link LightNap.run} swallows append failures; that is fine for the fire-and-forget
  // lifecycle path, but a session-end handler must learn that its beams did not land so it can
  // report the summary unfinished and a rotation keeps the session (#631 review).
  return lightNap.runChecked({
    roomDir,
    agentName,
    sessionId,
    sessionEvents: turns.map((t) => ({
      timestamp: t.ts,
      type: `turn_${t.role}`,
      sessionId,
      body: t.content,
      turnId: t.id,
    })),
  });
}

/** The session a nap pass covers: the marker is kept per agent, session and channel (#1427). */
export interface NapSession {
  store: SessionStore;
  roomDir: string;
  agentName: string;
  sessionId: string;
  channel: string;
}

const napLocks = new Map<string, Promise<unknown>>();

/**
 * The one way a session is napped (#1427): the noon flush, the session-end handler and the session close all call
 * it. Under a per-session lock it reads the marker, classifies only the turns after it, appends their beams, and then
 * replaces the marker in one write. A failed append leaves the marker alone and throws, so a later pass retries the
 * same turns; a crash between the append and the marker write repeats the append, and the stable beam key (agent,
 * session, turn id) keeps it from duplicating a beam. A pass with nothing newer, or no keyword match, writes nothing.
 */
export async function napOnce(session: NapSession): Promise<Exclude<NapResult, "failed">> {
  const lockKey = `${session.agentName}\u0000${session.sessionId}\u0000${session.channel}`;
  const previous = napLocks.get(lockKey) ?? Promise.resolve();
  const queued = previous.then(() => napPass(session), () => napPass(session));
  napLocks.set(lockKey, queued);
  try {
    return await queued;
  } finally {
    if (napLocks.get(lockKey) === queued) napLocks.delete(lockKey);
  }
}

async function napPass(session: NapSession): Promise<Exclude<NapResult, "failed">> {
  const { store, roomDir, agentName, sessionId, channel } = session;
  const marker = store.getNapMarker(agentName, sessionId, channel);
  const turns = store.getTurns(sessionId).filter((t) => t.id > marker);
  if (turns.length === 0) return "nothing";
  const lastTurnId = turns[turns.length - 1]!.id;
  let result: NapResult;
  try {
    result = await lightNapFromTurns(roomDir, agentName, sessionId, turns);
  } catch (err) {
    store.recordNapPass(agentName, sessionId, channel, lastTurnId, "failed");
    throw err;
  }
  store.recordNapPass(agentName, sessionId, channel, lastTurnId, result);
  return result as Exclude<NapResult, "failed">;
}

/** A write claim older than this is presumed dead (the summarizing process crashed). */
export const DEFAULT_SUMMARY_CLAIM_STALE_MS = 10 * 60 * 1000;

/**
 * How long a handler that found the write claimed waits for its owner's outcome (#631). Waiting —
 * rather than returning — is what makes the summary exactly-once instead of at-most-once: if the
 * owner dies before it writes, its claim goes stale and this waiter takes it over.
 */
export const DEFAULT_SUMMARY_CLAIM_WAIT_MS = 60 * 1000;

export interface WriteSessionSummaryOptions {
  /** A claim held longer than this is taken over. Default 10 minutes. */
  claimStaleMs?: number;
  /** How long to wait for another live handler's claim to resolve. Default 1 minute. */
  claimWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * What {@link writeSessionSummary} did with the turn set (#631):
 *
 * - `"wrote"`: this call persisted the summary.
 * - `"already"`: the turn set was already summarized (or holds nothing to summarize).
 * - `"unresolved"`: a live peer still owns the write after the bounded wait, or this call lost the
 *   claim while it ran. Nothing was persisted *by this call*, and the caller must not treat the
 *   turn set as summarized: ending the session now could drop the conversation's memory.
 */
export type SummaryWriteOutcome = "wrote" | "already" | "unresolved";

/**
 * Generate a continuity summary from session turns and persist it.
 *
 * At most one durable summary per (session, covered turns) (#631). Rotation claims the session
 * before it summarizes, but that claim is only a lease: a rotator paused past the stale window
 * loses it while its end handler keeps running. So the *write* is fenced too, in the session
 * database both handlers share: `claimStore.claimSummaryWrite` decides who may summarize the turn
 * set, the claim is renewed for as long as this call works — through the provider call *and* the
 * memory write, so a slow `remember` cannot be taken over mid-write — and a handler whose claim was
 * taken over renews false and reports `"unresolved"` instead of pretending it wrote. Without a
 * claim store the handler falls back to the memory store's tag lookup, which is best-effort.
 *
 * The guarantee of "exactly one entry" depends on what the destination store offers:
 *
 * - `rememberOnce` (AnimaEntityStore, DedicatedEpisodicStore): the tag lookup and the insert run in
 *   one transaction, so the entry lands once no matter where a loser's `remember` interleaves. This
 *   is the atomic fence the claim lease cannot give: a handler that stalls inside its `remember`
 *   past the stale window can be taken over, and this is what keeps its late write from duplicating.
 * - `findByTag` + `remember` only: a check-then-write. The claim lease makes a duplicate unlikely
 *   (a stalled writer reports `"unresolved"` rather than completing), but a write that both stalls
 *   and resumes can still land twice. Accepted, because the alternative is refusing to summarize.
 * - Neither (e.g. `GraphMemoryAdapter`, whose write is a fire-and-forget inbox file): no dedupe at
 *   the destination at all. The claim lease is the only fence, and a takeover that races an
 *   in-flight write can duplicate the entry. Accepted; documented rather than claimed otherwise.
 *
 * A handler that finds the write claimed by a live peer waits for that peer's outcome instead of
 * dropping the summary: if the peer dies before writing, its claim goes stale, this caller takes
 * it over, and the summary is not lost. If the peer is still working when the wait runs out the
 * result is `"unresolved"`, not a silent success — the caller keeps the session open so the
 * summary can still land.
 */
export async function writeSessionSummary(
  memoryStore: AgentMemoryStore,
  provider: Provider,
  sessionId: string,
  turns: TurnRecord[],
  model?: string,
  claimStore?: SessionStore,
  options: WriteSessionSummaryOptions = {},
): Promise<SummaryWriteOutcome> {
  if (turns.length === 0) return "already";

  const claimStaleMs = options.claimStaleMs ?? DEFAULT_SUMMARY_CLAIM_STALE_MS;
  const claimWaitMs = options.claimWaitMs ?? DEFAULT_SUMMARY_CLAIM_WAIT_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const lastTurnId = turns[turns.length - 1]!.id;
  // The key covers the last turn id, not just the session: a turn that lands after a summary was
  // written — for instance one admitted while an over-limit session was being summarized, which
  // aborts the rotation and leaves the session open — changes the key, so the next rotation
  // summarizes the extended conversation instead of skipping it and losing the late turn.
  const idempotencyKey = sessionSummaryKey(sessionId, lastTurnId);

  let claimToken: string | undefined;
  if (claimStore) {
    claimToken = newClaimToken();
    const claim = claimWriteClaimed(claimStore, idempotencyKey, sessionId, lastTurnId, claimToken, claimStaleMs);
    if (claim === "done") {
      console.log(`[cross-session-memory] summary already written for session ${sessionId}`);
      return "already";
    }
    if (claim === "busy") {
      // A live handler owns this exact turn set. Wait for it rather than returning: at-most-once
      // would lose the summary for good if that owner died before it wrote (#631).
      const resolved = await waitForSummaryClaim(
        claimStore, idempotencyKey, sessionId, lastTurnId, claimToken, claimStaleMs, claimWaitMs, sleep,
      );
      if (resolved === "done") {
        console.log(`[cross-session-memory] summary already written elsewhere for session ${sessionId}`);
        return "already";
      }
      if (resolved !== "claimed") {
        // The owner is alive and still working. Report it as unfinished so a rotation keeps the
        // session: returning `"already"` here would close a session whose summary never landed.
        console.log(`[cross-session-memory] summary for session ${sessionId} is still being written elsewhere`);
        return "unresolved";
      }
    }
  } else if (await memoryStore.findByTag?.(idempotencyKey)) {
    console.log(`[cross-session-memory] summary already written for session ${sessionId}`);
    return "already";
  }

  const sessionTurns: SessionTurn[] = turns.map((t) => ({
    timestamp: t.ts,
    type: "turn" as const,
    sessionId,
    role: t.role,
    content: t.content,
  }));

  const compactor = new Compactor({
    provider,
    sessionId,
    model,
  });

  // The write claim is a lease too: work slower than the stale window — the provider call *or* the
  // memory write — must not let a second handler take the claim and pay for the same summary
  // again, so the heartbeat stays on until the write has landed (#631 review).
  let lostClaim = false;
  const renewInterval = Math.max(10, Math.floor(claimStaleMs / 3));
  const renewTimer = claimStore && claimToken
    ? setInterval(() => {
      if (lostClaim) return;
      if (!claimStore.renewSummaryWrite(idempotencyKey, claimToken!)) {
        lostClaim = true;
        clearInterval(renewTimer);
      }
    }, renewInterval)
    : undefined;

  const releaseClaim = () => {
    if (claimStore && claimToken) claimStore.releaseSummaryWrite(idempotencyKey, claimToken);
  };

  try {
    const summary = await compactor.summarize(sessionTurns);
    if (!summary) {
      releaseClaim();
      return "already";
    }

    if (claimStore && claimToken && (lostClaim || !claimStore.renewSummaryWrite(idempotencyKey, claimToken))) {
      // The claim went stale and another handler took it over while this one was summarizing. The
      // new owner writes the summary; writing it here too would duplicate it.
      console.log(`[cross-session-memory] summary claim for session ${sessionId} was taken over; skipping write`);
      return "unresolved";
    }

    const entry = {
      content: summary.summary,
      scope: "observation" as const,
      tags: ["session-summary", `session-${sessionId}`, idempotencyKey],
      confidence: 0.8,
      source: "cross-session-memory",
      metadata: {
        turnCount: summary.turnCount,
        sessionId,
        dateRange: summary.dateRange,
      },
    };

    // The destination write is atomic when the store supports it (#631 review): `findByTag` +
    // `remember` is a check-then-write, so a handler paused inside `remember` past the stale window
    // could be taken over, the new owner look up the (still absent) tag, and both persist. A store
    // that offers `rememberOnce` does the lookup and the insert in one transaction instead.
    let wrote = true;
    if (memoryStore.rememberOnce) {
      const result = await memoryStore.rememberOnce(idempotencyKey, entry);
      if (result.refused) {
        // The store declined the content, so nothing was persisted. Completing the claim here would
        // mark the turn set summarized and no later rotation would retry it: the conversation's
        // continuity would be gone for good (#631 review). Hand the claim back and report the
        // summary as unresolved, so the caller keeps the session open for a retry.
        console.error(`[cross-session-memory] store refused the summary for session ${sessionId}; leaving it unsummarized`);
        releaseClaim();
        return "unresolved";
      }
      wrote = result.wrote;
      if (!wrote) console.log(`[cross-session-memory] summary already present for session ${sessionId}`);
    } else {
      // Best-effort fallback for stores with neither method: the claim lease is all the fencing
      // there is, and a takeover can still duplicate the entry.
      if (await memoryStore.findByTag?.(idempotencyKey)) {
        console.log(`[cross-session-memory] summary already present for session ${sessionId}`);
        if (claimStore && claimToken) claimStore.completeSummaryWrite(idempotencyKey, claimToken);
        return "already";
      }
      await memoryStore.remember(entry);
    }

    // The claim is re-checked after the write. A handler paused past the stale window may have been
    // taken over, in which case the new owner is summarizing the same turn set; the atomic write
    // above keeps that from duplicating the entry, but this call no longer owns the effect and must
    // not mark it done.
    if (claimStore && claimToken && (lostClaim || !claimStore.renewSummaryWrite(idempotencyKey, claimToken))) {
      console.log(`[cross-session-memory] summary claim for session ${sessionId} was taken over during the write`);
      return "unresolved";
    }
    if (claimStore && claimToken) claimStore.completeSummaryWrite(idempotencyKey, claimToken);

    console.log(`[cross-session-memory] summary ${wrote ? "written" : "already present"} for session ${sessionId} (${summary.turnCount} turns)`);
    return wrote ? "wrote" : "already";
  } catch (err) {
    // The turn set was not summarized after all: give the claim back so a retry can persist it,
    // and let the failure reach the caller so it does not end the session without continuity.
    releaseClaim();
    throw err;
  } finally {
    if (renewTimer) clearInterval(renewTimer);
  }
}

/** Claim the write of one turn set's summary, treating a claim older than `claimStaleMs` as dead. */
function claimWriteClaimed(
  claimStore: SessionStore,
  summaryKey: string,
  sessionId: string,
  lastTurnId: number,
  token: string,
  claimStaleMs: number,
): "claimed" | "done" | "busy" {
  // Claim freshness is wall-clock liveness, not the session's age clock, so it uses Date.now().
  const staleBefore = new Date(Date.now() - claimStaleMs).toISOString();
  return claimStore.claimSummaryWrite(summaryKey, sessionId, lastTurnId, token, staleBefore);
}

/**
 * Wait for a live peer's write claim to resolve (#631): `"done"` when it wrote the summary,
 * `"claimed"` when it died or gave the claim back and this caller now owns it, `"busy"` when the
 * bounded wait ran out and the peer is presumably still working.
 */
async function waitForSummaryClaim(
  claimStore: SessionStore,
  summaryKey: string,
  sessionId: string,
  lastTurnId: number,
  token: string,
  claimStaleMs: number,
  claimWaitMs: number,
  sleep: (ms: number) => Promise<void>,
): Promise<"claimed" | "done" | "busy"> {
  const deadline = Date.now() + claimWaitMs;
  const pollMs = Math.min(250, Math.max(10, Math.floor(claimStaleMs / 3)));
  while (Date.now() < deadline) {
    await sleep(pollMs);
    const claim = claimWriteClaimed(claimStore, summaryKey, sessionId, lastTurnId, token, claimStaleMs);
    if (claim !== "busy") return claim;
  }
  return "busy";
}

/**
 * The idempotency key of a cross-session summary covering a session's turns through `lastTurnId`
 * (#631). Retries of the same turn set reuse it; a turn that lands later yields a new key.
 */
export function sessionSummaryKey(sessionId: string, lastTurnId: number): string {
  return `session-summary-key:${sessionId}:${lastTurnId}`;
}

/**
 * The key of the LightNap beam pass over the same turn set (#631). A separate key from the summary:
 * the beams have their own completion state so a crash between the two side effects does not skip
 * the beams forever.
 */
export function sessionBeamsKey(sessionId: string, lastTurnId: number): string {
  return `session-beams-key:${sessionId}:${lastTurnId}`;
}

/**
 * Format bootstrap content for system prompt injection.
 */
export function formatBootstrapContent(entries: string): string {
  if (!entries || entries.trim().length === 0) return "";
  // Bootstrap entries are memory text (agent-authored or summarized): fence them
  // so replaying them cannot act as a system-role instruction.
  return `## Bootstrap Memory\n\n${frameUntrustedMemory(entries.trim())}`;
}
