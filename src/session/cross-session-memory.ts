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

import { randomUUID } from "node:crypto";
import type { AgentMemoryStore } from "../memory/contract";
import type { SessionStore, TurnRecord } from "../memory/session-store";
import type { Provider } from "../providers/interface";
import { Compactor } from "./compactor";
import type { SessionTurn } from "./types";
import { LightNap } from "../dream/light-nap";

/**
 * Build a session-end handler for an agent with cross-session memory enabled.
 *
 * Returns an async function suitable for SessionManagerOptions.onEnd.
 * Fetches the session's turns from the SessionStore and writes a summary
 * via writeSessionSummary. When `roomDir` is given, also runs LightNap over
 * the same turns — Town/Castle chat (`SessionManager`) had no beam-writing
 * path at all until this (only Telegram's `SessionLifecycle.onClose` wrote
 * beams), so DeepDream/LucidDream never saw anything from a Town/Castle
 * conversation. (requirement: LightNap applies to Town/Castle too)
 */
export function buildSessionEndHandler(
  memoryStore: AgentMemoryStore,
  provider: Provider,
  sessionStore: SessionStore,
  model?: string,
  roomDir?: string,
): (sessionId: string, agentName: string) => Promise<void> {
  return async (sessionId: string, agentName: string): Promise<void> => {
    try {
      const turns = sessionStore.getTurns(sessionId);
      if (turns.length === 0) {
        console.log(`[cross-session-memory] session ${sessionId} has no turns, skipping summary`);
        return;
      }
      // The session store is the write-boundary fence: it owns the claim that makes the summary
      // land exactly once even when two processes summarize the same turn set (#631).
      const wrote = await writeSessionSummary(memoryStore, provider, sessionId, turns, model, sessionStore);
      // LightNap is the handler's other side effect, over the same turns. Gate it on this handler
      // actually owning the write: a second handler for an already-summarized turn set (a
      // stale-claim takeover, or the same session ended twice) must not append the beams again
      // (#631). `appendBeamEntries` also dedupes by (session, timestamp, content) as a second net,
      // since the beam files are shared across sessions.
      if (roomDir && wrote) {
        await lightNapFromTurns(roomDir, agentName, sessionId, turns);
      }
    } catch (err) {
      console.error(`[cross-session-memory] handler failed for ${agentName}:`, err);
    }
  };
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
): Promise<void> {
  const lightNap = new LightNap();
  await lightNap.run({
    roomDir,
    agentName,
    sessionId,
    sessionEvents: turns.map((t) => ({
      timestamp: t.ts,
      type: `turn_${t.role}`,
      sessionId,
      body: t.content,
    })),
  });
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
 * Generate a continuity summary from session turns and persist it, returning whether this call
 * wrote it.
 *
 * At most one durable summary per (session, covered turns) (#631). Rotation claims the session
 * before it summarizes, but that claim is only a lease: a rotator paused past the stale window
 * loses it while its end handler keeps running. So the *write* is fenced too, in the session
 * database both handlers share: `claimStore.claimSummaryWrite` decides who may summarize the turn
 * set, and a handler whose claim was taken over while its provider call ran skips its write
 * instead of duplicating the summary. Without a claim store the handler falls back to the memory
 * store's tag lookup, which is best-effort.
 *
 * A handler that finds the write claimed by a live peer waits for that peer's outcome instead of
 * dropping the summary: if the peer dies before writing, its claim goes stale, this caller takes
 * it over, and the summary is not lost.
 */
export async function writeSessionSummary(
  memoryStore: AgentMemoryStore,
  provider: Provider,
  sessionId: string,
  turns: TurnRecord[],
  model?: string,
  claimStore?: SessionStore,
  options: WriteSessionSummaryOptions = {},
): Promise<boolean> {
  if (turns.length === 0) return false;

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
    claimToken = randomUUID();
    const claim = claimWriteClaimed(claimStore, idempotencyKey, sessionId, lastTurnId, claimToken, claimStaleMs);
    if (claim === "done") {
      console.log(`[cross-session-memory] summary already written for session ${sessionId}`);
      return false;
    }
    if (claim === "busy") {
      // A live handler owns this exact turn set. Wait for it rather than returning: at-most-once
      // would lose the summary for good if that owner died before it wrote (#631).
      const resolved = await waitForSummaryClaim(
        claimStore, idempotencyKey, sessionId, lastTurnId, claimToken, claimStaleMs, claimWaitMs, sleep,
      );
      if (resolved === "done") {
        console.log(`[cross-session-memory] summary already written elsewhere for session ${sessionId}`);
        return false;
      }
      if (resolved !== "claimed") {
        console.log(`[cross-session-memory] summary for session ${sessionId} is still being written elsewhere`);
        return false;
      }
    }
  } else if (await memoryStore.findByTag?.(idempotencyKey)) {
    console.log(`[cross-session-memory] summary already written for session ${sessionId}`);
    return false;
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

  // The write claim is a lease too: a provider call slower than the stale window must not let a
  // second handler take the claim and pay for the same summary again, so it is renewed while
  // summarizing, exactly like the rotation lease.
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

  let summary;
  try {
    summary = await compactor.summarize(sessionTurns);
  } catch (err) {
    if (renewTimer) clearInterval(renewTimer);
    if (claimStore && claimToken) claimStore.releaseSummaryWrite(idempotencyKey, claimToken);
    throw err;
  } finally {
    if (renewTimer) clearInterval(renewTimer);
  }
  if (!summary) {
    if (claimStore && claimToken) claimStore.releaseSummaryWrite(idempotencyKey, claimToken);
    return false;
  }

  if (claimStore && claimToken && !claimStore.renewSummaryWrite(idempotencyKey, claimToken)) {
    // The claim went stale and another handler took it over while this one was summarizing. The
    // new owner writes the summary; writing it here too would duplicate it.
    console.log(`[cross-session-memory] summary claim for session ${sessionId} was taken over; skipping write`);
    return false;
  }

  const dateRange = summary.dateRange;
  try {
    await memoryStore.remember({
      content: summary.summary,
      scope: "observation",
      tags: ["session-summary", `session-${sessionId}`, idempotencyKey],
      confidence: 0.8,
      source: "cross-session-memory",
      metadata: {
        turnCount: summary.turnCount,
        sessionId,
        dateRange,
      },
    });
  } catch (err) {
    // The turn set was not summarized after all: give the claim back so a retry can persist it.
    if (claimStore && claimToken) claimStore.releaseSummaryWrite(idempotencyKey, claimToken);
    throw err;
  }
  if (claimStore && claimToken) claimStore.completeSummaryWrite(idempotencyKey, claimToken);

  console.log(`[cross-session-memory] summary written for session ${sessionId} (${summary.turnCount} turns)`);
  return true;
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
 * Format bootstrap content for system prompt injection.
 */
export function formatBootstrapContent(entries: string): string {
  if (!entries || entries.trim().length === 0) return "";
  return `## Bootstrap Memory\n\n${entries.trim()}`;
}
