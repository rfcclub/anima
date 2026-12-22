import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMemoryEntry } from "../memory/contract";
import { ProposalInbox } from "../memory/proposal-inbox.ts";
import { ConsolidateRejectedError } from "./contract/remote-continuity";
import { createAgentContinuityService } from "./agent-continuity-service";
import { remoteBatchTag, remoteConsolidate } from "./remote-consolidation";

/** A minimal canonical store that remembers entries and answers findByTag. */
function memoryStore() {
  const entries: Array<AgentMemoryEntry> = [];
  const store = {
    entries,
    async remember(entry: Omit<AgentMemoryEntry, "id" | "createdAt">): Promise<AgentMemoryEntry> {
      const written = { ...entry, id: `entry-${entries.length + 1}`, createdAt: "2026-11-27T00:00:00.000Z" };
      entries.push(written);
      return written;
    },
    async findByTag(tag: string): Promise<AgentMemoryEntry | undefined> {
      return entries.find((entry) => entry.tags.includes(tag));
    },
  };
  return store;
}

function subject() {
  const store = memoryStore();
  const inbox = new ProposalInbox(":memory:", () => 1_000);
  const consolidate = remoteConsolidate({ agentId: "eli", store, inbox });
  return { store, inbox, consolidate };
}

const batch = (overrides: Partial<Parameters<ReturnType<typeof subject>["consolidate"]>[0]["batch"]> = {}) => ({
  sessionId: "session-1",
  sequence: 0,
  summary: "Refactored the ingestion path and fixed a flaky test.",
  candidates: [{ claim: "the ingestion path is now streaming", evidence: "one test went green", confidence: 0.7 }],
  ...overrides,
});

describe("remote session-end consolidation", () => {
  test("the summary becomes one untrusted episode that records the remote surface", async () => {
    const { store, consolidate } = subject();

    const result = await consolidate({ grantId: "g", stateHash: "s", idempotencyKey: "session-1:0", batch: batch() }, { surfaceId: "codex" });

    expect(result).toEqual({ episodeId: "entry-1", proposals: 1, duplicates: 0 });
    expect(store.entries).toHaveLength(1);
    expect(store.entries[0]).toMatchObject({
      scope: "episode",
      source: "remote:codex",
      tags: [remoteBatchTag("session-1", 0), "remote-session", "untrusted"],
      metadata: { remote_surface: "codex", remote_session_id: "session-1", remote_sequence: 0, untrusted: true },
    });
  });

  test("candidate learnings land in the inbox, never in the substrate", async () => {
    const { store, inbox, consolidate } = subject();

    await consolidate({ grantId: "g", stateHash: "s", idempotencyKey: "k", batch: batch() }, { surfaceId: "codex" });

    // Only the summary reached the store; the claim did not.
    expect(store.entries.map((entry) => entry.content)).not.toContain("the ingestion path is now streaming");
    const [proposal] = inbox.list("eli");
    expect(proposal).toMatchObject({
      claim: "the ingestion path is now streaming",
      trust: "untrusted",
      provenance: {
        kind: "remote-session",
        source: "codex",
        sessionId: "session-1",
        sequence: 0,
        evidence: "one test went green",
        confidence: 0.7,
      },
    });
    inbox.close();
  });

  test("a batch replayed by a retry is stored once, not twice", async () => {
    const { store, inbox, consolidate } = subject();
    const request = { grantId: "g", stateHash: "s", idempotencyKey: "session-1:0", batch: batch() };

    await consolidate(request, { surfaceId: "codex" });
    const replay = await consolidate(request, { surfaceId: "codex" });

    expect(store.entries).toHaveLength(1);
    expect(replay).toEqual({ episodeId: "entry-1", proposals: 0, duplicates: 1 });
    expect(inbox.list("eli")).toHaveLength(1);
    inbox.close();
  });

  test("enforces per-day batch and proposal caps before writing anything, and resets at UTC midnight", async () => {
    let clock = Date.UTC(2026, 11, 20, 12, 0, 0);
    const store = memoryStore();
    const inbox = new ProposalInbox(":memory:", () => clock);
    const consolidate = remoteConsolidate({
      agentId: "eli",
      store,
      inbox,
      now: () => clock,
      limits: { maxBatchesPerDay: 2, maxProposalsPerDay: 3 },
    });

    await consolidate(
      { grantId: "g", stateHash: "s", idempotencyKey: "k-1", batch: batch({ sessionId: "s-1", sequence: 0 }) },
      { surfaceId: "codex" },
    );
    await consolidate(
      {
        grantId: "g",
        stateHash: "s",
        idempotencyKey: "k-2",
        batch: batch({
          sessionId: "s-2",
          sequence: 0,
          candidates: [{ claim: "second claim", evidence: "ok", confidence: 0.8 }],
        }),
      },
      { surfaceId: "codex" },
    );

    // Replaying an earlier batch succeeds and does not hit the daily cap.
    const replay = await consolidate(
      { grantId: "g", stateHash: "s", idempotencyKey: "k-1", batch: batch({ sessionId: "s-1", sequence: 0 }) },
      { surfaceId: "codex" },
    );
    expect(replay).toEqual({ episodeId: "entry-1", proposals: 0, duplicates: 1 });

    // Third distinct session on the same UTC day is rejected before touching store or inbox.
    await expect(
      consolidate(
        {
          grantId: "g",
          stateHash: "s",
          idempotencyKey: "k-3",
          batch: batch({ sessionId: "s-3", sequence: 0, candidates: [] }),
        },
        { surfaceId: "codex" },
      ),
    ).rejects.toBeInstanceOf(ConsolidateRejectedError);
    expect(store.entries).toHaveLength(2);
    expect(inbox.list("eli")).toHaveLength(2);

    // Advance past UTC midnight: quota resets, and per-day proposal cap rejects oversized batch before writing episode.
    clock = Date.UTC(2026, 11, 21, 0, 0, 1);
    await consolidate(
      {
        grantId: "g",
        stateHash: "s",
        idempotencyKey: "k-4",
        batch: batch({
          sessionId: "s-4",
          sequence: 0,
          candidates: [
            { claim: "day2-1", evidence: "e1", confidence: 0.7 },
            { claim: "day2-2", evidence: "e2", confidence: 0.7 },
          ],
        }),
      },
      { surfaceId: "codex" },
    );
    await expect(
      consolidate(
        {
          grantId: "g",
          stateHash: "s",
          idempotencyKey: "k-5",
          batch: batch({
            sessionId: "s-5",
            sequence: 0,
            candidates: [
              { claim: "day2-3", evidence: "e3", confidence: 0.7 },
              { claim: "day2-4", evidence: "e4", confidence: 0.7 },
            ],
          }),
        },
        { surfaceId: "codex" },
      ),
    ).rejects.toThrow("daily proposal limit");
    // Episode was NOT written when proposal cap rejected the batch.
    expect(store.entries).toHaveLength(3);

    // Duplicate claims do not drain the remaining daily proposal quota (only 2 used so far on day 2, cap is 3).
    const dupBatch = await consolidate(
      {
        grantId: "g",
        stateHash: "s",
        idempotencyKey: "k-dup",
        batch: batch({
          sessionId: "s-dup",
          sequence: 0,
          candidates: [
            { claim: "day2-1", evidence: "e1", confidence: 0.7 },
            { claim: "day2-2", evidence: "e2", confidence: 0.7 },
          ],
        }),
      },
      { surfaceId: "codex" },
    );
    expect(dupBatch).toMatchObject({ proposals: 0, duplicates: 2 });
    inbox.close();
  });

  test("concurrent invocations for the same batch serialize and write only one episode", async () => {
    const store = memoryStore();
    const inbox = new ProposalInbox(":memory:", () => 1_000);
    const consolidate = remoteConsolidate({ agentId: "eli", store, inbox });
    const req = { grantId: "g", stateHash: "s", idempotencyKey: "conc:0", batch: batch({ sessionId: "conc", sequence: 0 }) };

    const [first, second] = await Promise.all([
      consolidate(req, { surfaceId: "codex" }),
      consolidate(req, { surfaceId: "codex" }),
    ]);

    expect(store.entries).toHaveLength(1);
    expect(first.episodeId).toBe(second.episodeId);
    expect(first.proposals + second.proposals).toBe(1);
    inbox.close();
  });

  test("createAgentContinuityService wires consolidate and ProposalInbox in production", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "anima-consolidate-prod-"));
    const prevAnimaHome = process.env.ANIMA_HOME;
    process.env.ANIMA_HOME = tempDir;
    try {
      const roomsDir = join(tempDir, "rooms");
      const roomDir = join(roomsDir, "abel");
      mkdirSync(join(roomDir, "staging"), { recursive: true });
      writeFileSync(join(roomDir, "SOUL.md"), "You are abel.");
      writeFileSync(join(roomDir, "AGENTS.md"), "Agent context.");
      writeFileSync(join(roomDir, "substrate.map.yaml"), JSON.stringify({
        version: 1,
        agent_id: "abel",
        substrate_type: "test",
        root: roomDir,
        scopes: {
          identity_core: {
            description: "Identity",
            required: true,
            sources: [{ type: "paths", paths: ["SOUL.md"], trust: "high", weight: 1 }],
          },
        },
      }));
      writeFileSync(join(roomDir, "config.yaml"), [
        "identity:",
        "  name: abel",
        "  label: Abel",
        "provider:",
        "  type: claude",
        "policy:",
        "  allowedRoots:",
        `    - ${join(roomDir, "staging")}`,
        "  enforce: warn",
        "session:",
        "  defaultMode: plan",
        "boot:",
        "  gene: SOUL.md",
        "  soul: SOUL.md",
        "  sessionContext:",
        "    - path: AGENTS.md",
        "memory:",
        "  backend: entity-store",
      ].join("\n"));

      const continuityDbPath = join(tempDir, "continuity.db");
      const proposalInboxDbPath = join(tempDir, "proposal-inbox.db");
      const inbox = new ProposalInbox(proposalInboxDbPath);
      const service = await createAgentContinuityService({
        agentId: "abel",
        roomsDir,
        projectRoot: tempDir,
        continuityDbPath,
        proposalInbox: inbox,
      });

      const compiled = await service.compile({
        identity: "abel",
        surfaceId: "codex-remote",
        message: "Wrap up session",
      });
      const res = await service.consolidate({
        grantId: compiled.grant.grantId,
        stateHash: compiled.grant.stateHash,
        idempotencyKey: "remote-1:0",
        batch: {
          sessionId: "remote-1",
          sequence: 0,
          summary: "Implemented and verified nightly consolidation.",
          candidates: [{ claim: "remote sessions land in inbox first", evidence: "test log", confidence: 0.85 }],
        },
      });
      expect(res.episodeId).toBeTruthy();
      expect(res.proposals).toBe(1);
      expect(inbox.list("abel")).toMatchObject([
        {
          claim: "remote sessions land in inbox first",
          trust: "untrusted",
          provenance: { kind: "remote-session", source: "codex-remote", sessionId: "remote-1", sequence: 0 },
        },
      ]);
      inbox.close();
    } finally {
      if (prevAnimaHome === undefined) delete process.env.ANIMA_HOME;
      else process.env.ANIMA_HOME = prevAnimaHome;
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 15_000);
});
