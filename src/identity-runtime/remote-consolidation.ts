import { dirname, join } from "node:path";
import type { AgentMemoryStore } from "../memory/contract";
import { ProposalInbox, defaultProposalInboxDbPath, proposalContentHash } from "../memory/proposal-inbox.ts";
import {
  ConsolidateRejectedError,
  REMOTE_CONSOLIDATE_LIMITS,
  type RemoteConsolidateRequest,
  type RemoteConsolidateResult,
} from "./contract/remote-continuity.ts";

/** Tag carrying the durable identity of one remote batch (session id plus sequence). */
export function remoteBatchTag(sessionId: string, sequence: number): string {
  return `remote-session:${sessionId}:${sequence}`;
}

export interface RemoteConsolidationLimits {
  maxBatchesPerDay?: number;
  maxProposalsPerDay?: number;
}

export interface RemoteConsolidationOptions {
  agentId: string;
  /** The agent's own canonical store. Only the summary is ever written through it. */
  store: Pick<AgentMemoryStore, "remember" | "findByTag">;
  /** The agent's inbox of proposals (#666). Candidate learnings go here and nowhere else. */
  inbox: Pick<ProposalInbox, "append"> & Partial<Pick<
    ProposalInbox,
    "hasContentHash" | "getRemoteBatch" | "countRemoteBatchesSince" | "countRemoteProposalsSince" | "recordRemoteBatch"
  >>;
  now?: () => number;
  limits?: RemoteConsolidationLimits;
}

/** Resolve the agent's ProposalInbox for a continuity service composition root. */
export function proposalInboxForContinuity(
  agentName: string,
  options?: { proposalInbox?: ProposalInbox; proposalInboxDbPath?: string; continuityDbPath?: string },
): ProposalInbox {
  if (options?.proposalInbox) return options.proposalInbox;
  if (options?.proposalInboxDbPath) return new ProposalInbox(options.proposalInboxDbPath);
  if (options?.continuityDbPath) {
    return new ProposalInbox(
      options.continuityDbPath === ":memory:" ? ":memory:" : join(dirname(options.continuityDbPath), "proposal-inbox.db"),
    );
  }
  return new ProposalInbox(defaultProposalInboxDbPath(agentName));
}

function utcDayStartMs(timestampMs: number): number {
  const date = new Date(timestampMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

/**
 * Applies one remote session-end batch: the agent's own summary becomes an
 * episode entry, and every candidate learning becomes an untrusted inbox
 * proposal. Nothing a remote host sends reaches the substrate: the agent's
 * own reflection decides what, if anything, is promoted from the inbox.
 *
 * A batch is identified by its session id plus sequence, so a retry (even
 * after an unknown-outcome failure) never writes a second episode.
 * Enforces per-UTC-day caps before any store or inbox write so a valid lease
 * cannot flood episodes or proposals indefinitely.
 */
export function remoteConsolidate(
  options: RemoteConsolidationOptions,
): (request: RemoteConsolidateRequest, context: { surfaceId: string }) => Promise<RemoteConsolidateResult> {
  const now = options.now ?? Date.now;
  const maxBatchesPerDay = options.limits?.maxBatchesPerDay ?? REMOTE_CONSOLIDATE_LIMITS.maxBatchesPerDay;
  const maxProposalsPerDay = options.limits?.maxProposalsPerDay ?? REMOTE_CONSOLIDATE_LIMITS.maxProposalsPerDay;
  // Fallback daily ledger when a test injects a minimal `{ append }` mock without SQLite counters.
  const fallbackLedger: Array<{ key: string; episodeId: string; proposalCount: number; at: number }> = [];
  // Serialize concurrent requests (per agent or per batch) so check-then-write caps and dedupe never race.
  let queue: Promise<void> = Promise.resolve();

  const applyOne = async ({ batch }: RemoteConsolidateRequest, { surfaceId }: { surfaceId: string }): Promise<RemoteConsolidateResult> => {
    const tag = remoteBatchTag(batch.sessionId, batch.sequence);
    const candidates = batch.candidates ?? [];
    const priorBatch = options.inbox.getRemoteBatch?.(options.agentId, batch.sessionId, batch.sequence)
      ?? fallbackLedger.find((entry) => entry.key === tag);
    if (priorBatch) {
      return { episodeId: priorBatch.episodeId, proposals: 0, duplicates: candidates.length };
    }

    const existing = await options.store.findByTag?.(tag);
    const dayStart = utcDayStartMs(now());
    const batchesToday = options.inbox.countRemoteBatchesSince
      ? options.inbox.countRemoteBatchesSince(options.agentId, dayStart)
      : fallbackLedger.filter((entry) => entry.at >= dayStart).length;
    if (!existing && batchesToday >= maxBatchesPerDay) {
      throw new ConsolidateRejectedError("remote consolidate daily batch limit exceeded");
    }

    // Only net-new distinct claims count toward maxProposalsPerDay: duplicates/replays never drain quota.
    const seenHashes = new Set<string>();
    let netNewCount = 0;
    for (const candidate of candidates) {
      const h = proposalContentHash(candidate.claim);
      if (seenHashes.has(h)) continue;
      seenHashes.add(h);
      if (!options.inbox.hasContentHash?.(options.agentId, h)) {
        netNewCount++;
      }
    }
    const proposalsToday = options.inbox.countRemoteProposalsSince
      ? options.inbox.countRemoteProposalsSince(options.agentId, dayStart)
      : fallbackLedger.filter((entry) => entry.at >= dayStart).reduce((sum, entry) => sum + entry.proposalCount, 0);
    if (netNewCount > 0 && proposalsToday + netNewCount > maxProposalsPerDay) {
      throw new ConsolidateRejectedError("remote consolidate daily proposal limit exceeded");
    }

    const episode = existing ?? await options.store.remember({
      scope: "episode",
      content: batch.summary,
      tags: [tag, "remote-session", "untrusted"],
      confidence: 0.5,
      source: `remote:${surfaceId}`,
      metadata: {
        remote_surface: surfaceId,
        remote_session_id: batch.sessionId,
        remote_sequence: batch.sequence,
        untrusted: true,
      },
    });

    let proposals = 0;
    let duplicates = 0;
    for (const candidate of candidates) {
      const outcome = options.inbox.append(options.agentId, candidate.claim, {
        kind: "remote-session",
        source: surfaceId,
        sessionId: batch.sessionId,
        sequence: batch.sequence,
        evidence: candidate.evidence,
        confidence: candidate.confidence,
      });
      if (outcome.status === "appended") proposals++;
      else duplicates++;
    }
    if (options.inbox.recordRemoteBatch) {
      options.inbox.recordRemoteBatch(options.agentId, batch.sessionId, batch.sequence, episode.id, proposals);
    } else {
      fallbackLedger.push({ key: tag, episodeId: episode.id, proposalCount: proposals, at: now() });
    }
    return { episodeId: episode.id, proposals, duplicates };
  };

  return (request, context) => {
    const run = queue.then(() => applyOne(request, context));
    queue = run.then(() => undefined, () => undefined);
    return run;
  };
}
