import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTINUITY_ENVELOPE_VERSION,
  assessLesson,
  type ContinuityEnvelopeV1,
} from "../../src/memory/continuity-envelope";
import { ContinuityLedger } from "../../src/memory/continuity-ledger";

const dbPath = () => join(mkdtempSync(join(tmpdir(), "continuity-ledger-")), "continuity.db");

const ALL_VISIBILITIES = ["self", "trusted", "shared"] as const;

/**
 * Reads are always made by one identity with an explicit visibility allowlist.
 * The ledger has no "read everything" mode: omitting either is a compile error.
 */
const reader = (identity = "pilot") => ({ identity, visibility: ALL_VISIBILITIES });

function envelope(overrides: Partial<ContinuityEnvelopeV1> = {}): ContinuityEnvelopeV1 {
  const base = {
    version: CONTINUITY_ENVELOPE_VERSION,
    identity: "pilot",
    actor: "operator",
    visibility: "self",
    source: { kind: "session-turn", id: "sess-1:turn-1", version: "1" },
    eventTime: "2026-07-01T10:00:00.000Z",
    ingestedAt: "2026-07-01T10:00:05.000Z",
    kind: "decision",
    epistemic: "asserted",
    origin: "native",
    parents: [],
    scope: "decision",
    content: "Deploy window is Thursday.",
    subject: "deploy-window",
  } as unknown as ContinuityEnvelopeV1;
  const merged = { ...base, ...overrides } as ContinuityEnvelopeV1;
  return {
    ...merged,
    idempotencyKey:
      overrides.idempotencyKey ??
      `ck:${merged.identity}:${merged.kind}:${merged.source.kind}:${merged.source.id}:${merged.source.version}`,
  };
}

describe("continuity ledger", () => {
  test("commits the canonical record and its outbound delivery work atomically", () => {
    const ledger = new ContinuityLedger(dbPath());
    const result = ledger.commit(envelope());
    expect(result.created).toBe(true);
    expect(result.record.recordKey).toBe(result.record.idempotencyKey);
    expect(ledger.dueDeliveries()).toHaveLength(1);
    ledger.close();
  });

  test("two concurrent retries of one event yield one canonical record and one work item", () => {
    const ledger = new ContinuityLedger(dbPath());
    const first = ledger.commit(envelope());
    const retry = ledger.commit(envelope());
    expect(first.created).toBe(true);
    expect(retry.created).toBe(false);
    expect(retry.record.recordKey).toBe(first.record.recordKey);
    expect(ledger.records(reader())).toHaveLength(1);
    expect(ledger.dueDeliveries()).toHaveLength(1);
    ledger.close();
  });

  test("delivery records the backend id and version, and retrying an unknown outcome reconciles by stable id", () => {
    const ledger = new ContinuityLedger(dbPath());
    const { record } = ledger.commit(envelope());
    const [work] = ledger.dueDeliveries();
    ledger.deliverUnknown(work!.outboxId, "timeout");
    // The same stable document id is retried, and the backend answers with its own id.
    const retried = ledger.dueDeliveries();
    expect(retried.map((w) => w.documentId)).toEqual([record.idempotencyKey]);
    ledger.delivered(retried[0]!.outboxId, { backendId: "hs-doc-9", version: "3" });
    expect(ledger.delivery(record.idempotencyKey, reader())).toMatchObject({
      status: "delivered",
      backendId: "hs-doc-9",
      version: "3",
    });
    expect(ledger.dueDeliveries()).toHaveLength(0);
    ledger.close();
  });

  test("an unknown outbox id is rejected instead of silently affecting no rows", () => {
    const ledger = new ContinuityLedger(dbPath());
    ledger.commit(envelope());
    expect(() => ledger.deliverUnknown("dp:does-not-exist", "timeout")).toThrow(/unknown delivery/);
    expect(() => ledger.delivered("dp:does-not-exist", { backendId: "hs-1" })).toThrow(/unknown delivery/);
    // The real work item is untouched and still pending.
    expect(ledger.dueDeliveries()).toHaveLength(1);
    ledger.close();
  });

  test("imported Hindsight records are not re-exported, so there is no echo loop", () => {
    const ledger = new ContinuityLedger(dbPath());
    const imported = ledger.commit(
      envelope({
        origin: "hindsight-import",
        source: { kind: "hindsight:import", id: "hs-abc", version: "1" },
        parents: ["hs-abc"],
      }),
    );
    expect(imported.record.origin).toBe("hindsight-import");
    expect(imported.delivery).toBeUndefined();
    expect(ledger.dueDeliveries()).toHaveLength(0);
    ledger.close();
  });

  test("a late-arriving old fact does not supersede a newer decision, and the conflict stays visible", () => {
    const ledger = new ContinuityLedger(dbPath());
    ledger.commit(envelope({ content: "Deploy window is Thursday.", eventTime: "2026-07-05T10:00:00.000Z" }));
    ledger.commit(
      envelope({
        content: "Deploy window is Friday.",
        source: { kind: "session-turn", id: "sess-1:turn-4", version: "1" },
        eventTime: "2026-07-02T10:00:00.000Z",
        ingestedAt: "2026-07-06T10:00:00.000Z",
      }),
    );

    const current = ledger.currentForSubject("deploy-window", reader());
    expect(current.map((r) => r.content)).toEqual(["Deploy window is Thursday."]);
    const conflict = ledger.conflicts("deploy-window", reader());
    expect(conflict).toHaveLength(1);
    expect(conflict[0]!.unresolved).toBe(true);
    expect(conflict[0]!.recordKeys).toHaveLength(2);
    ledger.close();
  });

  test("explicit supersession hides stale advice but keeps it for an authorized historical query", () => {
    const ledger = new ContinuityLedger(dbPath());
    const old = ledger.commit(envelope({ content: "Use the staging bucket." }));
    const newer = ledger.commit(
      envelope({
        content: "Use the production bucket.",
        source: { kind: "session-turn", id: "sess-1:turn-2", version: "1" },
        eventTime: "2026-07-02T10:00:00.000Z",
        ingestedAt: "2026-07-02T10:00:05.000Z",
      }),
    );
    ledger.supersede(old.record.recordKey, newer.record.recordKey, "operator replaced the decision");

    expect(ledger.currentForSubject("deploy-window", reader()).map((r) => r.content)).toEqual(["Use the production bucket."]);
    expect(ledger.history("deploy-window", reader()).map((r) => r.content)).toEqual([
      "Use the staging bucket.",
      "Use the production bucket.",
    ]);
    ledger.close();
  });

  test("expired guidance leaves current context but stays historically queryable", () => {
    const ledger = new ContinuityLedger(dbPath());
    ledger.commit(
      envelope({
        content: "Freeze deploys during the audit.",
        expiresAt: "2026-07-03T00:00:00.000Z",
      }),
    );
    expect(ledger.currentForSubject("deploy-window", { ...reader(), at: "2026-07-09T00:00:00.000Z" })).toHaveLength(0);
    expect(ledger.history("deploy-window", reader())).toHaveLength(1);
    ledger.close();
  });

  test("another identity's records never appear in a subject read", () => {
    const ledger = new ContinuityLedger(dbPath());
    ledger.commit(envelope({ content: "Pilot's deploy window is Thursday." }));
    ledger.commit(
      envelope({
        identity: "other-agent",
        source: { kind: "session-turn", id: "sess-2:turn-1", version: "1" },
        content: "Other agent's deploy window is Monday.",
      }),
    );

    const pilotView = ledger.currentForSubject("deploy-window", reader("pilot"));
    expect(pilotView.map((r) => r.content)).toEqual(["Pilot's deploy window is Thursday."]);
    expect(ledger.history("deploy-window", reader("pilot")).map((r) => r.identity)).toEqual(["pilot"]);
    expect(
      ledger.conflicts("deploy-window", reader("pilot")).flatMap((c) => c.recordKeys).length,
    ).toBe(0);
    ledger.close();
  });

  test("an empty visibility allowlist returns nothing instead of every row", () => {
    const ledger = new ContinuityLedger(dbPath());
    ledger.commit(envelope({ content: "Pilot's deploy window is Thursday." }));
    expect(ledger.currentForSubject("deploy-window", { identity: "pilot", visibility: [] })).toHaveLength(0);
    expect(ledger.history("deploy-window", { identity: "pilot", visibility: [] })).toHaveLength(0);
    expect(ledger.conflicts("deploy-window", { identity: "pilot", visibility: [] })).toHaveLength(0);
    ledger.close();
  });

  test("a self-only record never appears in a read allowlisted for a wider visibility", () => {
    const ledger = new ContinuityLedger(dbPath());
    ledger.commit(
      envelope({ content: "The operator is leaving the project.", visibility: "self", scope: "private" }),
    );
    expect(ledger.currentForSubject("deploy-window", { identity: "pilot", visibility: ["trusted"] })).toHaveLength(0);
    expect(ledger.currentForSubject("deploy-window", { identity: "pilot", visibility: ["self"] })).toHaveLength(1);
    ledger.close();
  });

  test("records() is scoped too: no identity or visibility allowlist widens to every row", () => {
    const ledger = new ContinuityLedger(dbPath());
    ledger.commit(envelope({ content: "Pilot's deploy window is Thursday." }));
    ledger.commit(
      envelope({
        identity: "other-agent",
        source: { kind: "session-turn", id: "sess-2:turn-1", version: "1" },
        content: "Other agent's deploy window is Monday.",
      }),
    );
    ledger.commit(
      envelope({
        content: "The operator is leaving the project.",
        visibility: "self",
        source: { kind: "session-turn", id: "sess-1:turn-3", version: "1" },
      }),
    );
    ledger.commit(
      envelope({
        content: "The colony retro is on Tuesday.",
        visibility: "shared",
        source: { kind: "session-turn", id: "sess-1:turn-4", version: "1" },
      }),
    );

    // Identity scoping: another identity's row never appears, even at a
    // visibility this caller has been granted.
    expect(ledger.records(reader("pilot")).map((r) => r.identity)).toEqual(["pilot", "pilot", "pilot"]);
    expect(ledger.records(reader("pilot")).map((r) => r.content)).toEqual([
      "Pilot's deploy window is Thursday.",
      "The operator is leaving the project.",
      "The colony retro is on Tuesday.",
    ]);
    // An empty allowlist is no access, not every visibility.
    expect(ledger.records({ identity: "pilot", visibility: [] })).toHaveLength(0);
    // Visibility scoping: only the granted visibility is returned, never the
    // `self` rows a `trusted`-only read has no claim on.
    expect(ledger.records({ identity: "pilot", visibility: ["trusted"] })).toHaveLength(0);
    expect(
      ledger.records({ identity: "pilot", visibility: ["shared"] }).map((r) => r.content),
    ).toEqual(["The colony retro is on Tuesday."]);
    ledger.close();
  });

  test("an unacknowledged canonical event survives a crash and is replayed exactly once", () => {
    const path = dbPath();
    const ledger = new ContinuityLedger(path);
    const { record } = ledger.commit(envelope());
    ledger.close();

    const reopened = new ContinuityLedger(path);
    expect(reopened.records(reader()).map((r) => r.recordKey)).toEqual([record.recordKey]);
    expect(reopened.dueDeliveries()).toHaveLength(1);
    const replay = reopened.commit(envelope());
    expect(replay.created).toBe(false);
    expect(reopened.records(reader())).toHaveLength(1);
    reopened.close();
  });
});

describe("continuity ledger supersession audit", () => {
  test("the supersession audit row carries no subject, so it never surfaces as current advice", () => {
    const ledger = new ContinuityLedger(dbPath());
    const old = ledger.commit(envelope({ content: "Use the staging bucket." }));
    const newer = ledger.commit(
      envelope({
        content: "Use the production bucket.",
        source: { kind: "session-turn", id: "sess-1:turn-2", version: "1" },
        eventTime: "2026-07-02T10:00:00.000Z",
      }),
    );
    ledger.supersede(old.record.recordKey, newer.record.recordKey, "operator replaced the decision");

    const audit = ledger.recordByKey(`${newer.record.recordKey}:supersedes:${old.record.recordKey}`, reader());
    expect(audit?.subject).toBeUndefined();
    expect(audit?.parents).toEqual([old.record.recordKey, newer.record.recordKey]);
    expect(ledger.currentForSubject("deploy-window", reader()).map((r) => r.content)).toEqual(["Use the production bucket."]);
    ledger.close();
  });

  test("a supersession is decided by its own write: a planted audit row is not an applied decision", () => {
    const ledger = new ContinuityLedger(dbPath());
    const old = ledger.commit(envelope({ content: "Use the staging bucket." }));
    const newer = ledger.commit(
      envelope({
        content: "Use the production bucket.",
        source: { kind: "session-turn", id: "sess-1:turn-2", version: "1" },
        eventTime: "2026-07-02T10:00:00.000Z",
      }),
    );

    // A caller can mint a record at the audit key through the ordinary commit
    // path. Seeing *something* there is not proof that a supersession ran; only
    // the old record pointing at its successor is.
    const auditKey = `${newer.record.recordKey}:supersedes:${old.record.recordKey}`;
    const planted = ledger.commit(
      envelope({
        content: "Not an audit row.",
        source: { kind: "session-turn", id: "sess-1:planted", version: "1" },
        eventTime: "2026-07-03T10:00:00.000Z",
        idempotencyKey: auditKey,
      }),
    );
    expect(planted.record.recordKey).toBe(auditKey);

    expect(() =>
      ledger.supersede(old.record.recordKey, newer.record.recordKey, "operator replaced the decision"),
    ).toThrow(/already occupied/);
    // The refusal left the record state alone rather than silently "succeeding".
    expect(ledger.recordByKey(old.record.recordKey, reader())?.supersededBy).toBeUndefined();
    ledger.close();
  });

  test("a second connection replaying an applied supersession is a no-op on two connections", () => {
    const path = dbPath();
    const first = new ContinuityLedger(path);
    const old = first.commit(envelope({ content: "Use the staging bucket." }));
    const newer = first.commit(
      envelope({
        content: "Use the production bucket.",
        source: { kind: "session-turn", id: "sess-1:turn-2", version: "1" },
        eventTime: "2026-07-02T10:00:00.000Z",
      }),
    );
    first.supersede(old.record.recordKey, newer.record.recordKey, "operator replaced the decision");

    const second = new ContinuityLedger(path);
    expect(() =>
      second.supersede(old.record.recordKey, newer.record.recordKey, "operator replaced the decision"),
    ).not.toThrow();

    const audits = second
      .records(reader())
      .filter((r) => r.recordKey === `${newer.record.recordKey}:supersedes:${old.record.recordKey}`);
    expect(audits).toHaveLength(1);
    expect(second.recordByKey(old.record.recordKey, reader())?.supersededBy).toBe(newer.record.recordKey);
    second.close();
    first.close();
  });

  test("a supersession cannot be re-pointed: the second decision is refused and state and audit agree", () => {
    const ledger = new ContinuityLedger(dbPath());
    const old = ledger.commit(envelope({ content: "Use the staging bucket." }));
    const first = ledger.commit(
      envelope({
        content: "Use the production bucket.",
        source: { kind: "session-turn", id: "sess-1:turn-2", version: "1" },
        eventTime: "2026-07-02T10:00:00.000Z",
      }),
    );
    const second = ledger.commit(
      envelope({
        content: "Use the archive bucket.",
        source: { kind: "session-turn", id: "sess-1:turn-3", version: "1" },
        eventTime: "2026-07-03T10:00:00.000Z",
      }),
    );
    ledger.supersede(old.record.recordKey, first.record.recordKey, "first replacement");
    expect(() =>
      ledger.supersede(old.record.recordKey, second.record.recordKey, "second replacement"),
    ).toThrow(/already superseded/);

    expect(ledger.recordByKey(old.record.recordKey, reader())?.supersededBy).toBe(first.record.recordKey);
    const audits = ledger
      .records(reader())
      .filter((r) => r.recordKey.endsWith(`:supersedes:${old.record.recordKey}`));
    expect(audits.map((r) => r.parents)).toEqual([[old.record.recordKey, first.record.recordKey]]);
    ledger.close();
  });

  test("a record cannot supersede itself, another identity's record, or a different subject", () => {
    const ledger = new ContinuityLedger(dbPath());
    const mine = ledger.commit(envelope({ content: "Use the staging bucket." }));
    const theirs = ledger.commit(
      envelope({
        content: "Other agent's bucket is Tuesday.",
        identity: "other-agent",
        source: { kind: "session-turn", id: "sess-2:turn-1", version: "1" },
      }),
    );
    const otherSubject = ledger.commit(
      envelope({
        content: "The retro is on Tuesday.",
        subject: "colony-retro",
        source: { kind: "session-turn", id: "sess-1:turn-9", version: "1" },
      }),
    );

    expect(() => ledger.supersede(mine.record.recordKey, mine.record.recordKey, "self")).toThrow(/itself/);
    expect(() =>
      ledger.supersede(mine.record.recordKey, theirs.record.recordKey, "cross-identity"),
    ).toThrow(/another identity/);
    expect(() =>
      ledger.supersede(mine.record.recordKey, otherSubject.record.recordKey, "cross-subject"),
    ).toThrow(/across subjects/);

    // None of the refusals touched live state: the subject still has its record.
    expect(ledger.currentForSubject("deploy-window", reader())).toHaveLength(1);
    expect(ledger.recordByKey(mine.record.recordKey, reader())?.supersededBy).toBeUndefined();
    expect(ledger.recordByKey(theirs.record.recordKey, reader())?.supersededBy).toBeUndefined();
    ledger.close();
  });

  test("replaying the same supersession after restart is a no-op, not a primary-key crash", () => {
    const path = dbPath();
    const first = new ContinuityLedger(path);
    const old = first.commit(envelope({ content: "Use the staging bucket." }));
    const newer = first.commit(
      envelope({
        content: "Use the production bucket.",
        source: { kind: "session-turn", id: "sess-1:turn-2", version: "1" },
        eventTime: "2026-07-02T10:00:00.000Z",
      }),
    );
    first.supersede(old.record.recordKey, newer.record.recordKey, "operator replaced the decision");
    first.close();

    const reopened = new ContinuityLedger(path);
    expect(() =>
      reopened.supersede(old.record.recordKey, newer.record.recordKey, "operator replaced the decision"),
    ).not.toThrow();
    expect(reopened.history("deploy-window", reader()).map((r) => r.content)).toEqual([
      "Use the staging bucket.",
      "Use the production bucket.",
    ]);
    reopened.close();
  });
});

describe("continuity ledger idempotency collisions", () => {
  test("a changed source version is a new record; a reuse of one key with different content is kept, not lost", () => {
    const ledger = new ContinuityLedger(dbPath());
    const first = ledger.commit(
      envelope({ content: "Freeze starts 2026-07-01.", kind: "feedback", source: { kind: "review", id: "r-1", version: "1" } }),
    );
    const newerVersion = ledger.commit(
      envelope({
        content: "Freeze starts 2026-07-02.",
        kind: "feedback",
        source: { kind: "review", id: "r-1", version: "2" },
      }),
    );
    expect(newerVersion.created).toBe(true);
    expect(newerVersion.record.recordKey).not.toBe(first.record.recordKey);

    // Same derived key, different content: a caller bug must not silently drop the
    // new observation, and it must not crash the commit either.
    const conflicting = ledger.commit(
      envelope({ content: "Freeze starts 2026-07-03.", kind: "feedback", source: { kind: "review", id: "r-1", version: "1" } }),
    );
    expect(conflicting.created).toBe(true);
    expect(conflicting.record.recordKey).not.toBe(first.record.recordKey);
    expect(conflicting.record.content).toBe("Freeze starts 2026-07-03.");
    expect(ledger.records(reader())).toHaveLength(3);
    // The original stays intact and still owns its key.
    expect(ledger.recordByKey(first.record.recordKey, reader())?.content).toBe("Freeze starts 2026-07-01.");
    // Each canonical record gets its own stable backend document id, so the second
    // event is not delivered as an update of the first.
    const documents = ledger.dueDeliveries().map((w) => w.documentId);
    expect(documents).toHaveLength(3);
    expect(new Set(documents).size).toBe(3);
    ledger.close();
  });
});

describe("continuity ledger review regressions", () => {
  test("the supersession audit row is bookkeeping, never verified evidence for a lesson", () => {
    const ledger = new ContinuityLedger(dbPath());
    const reflection = ledger.commit(
      envelope({
        kind: "reflection",
        epistemic: "derived",
        content: "Thursday deploys feel right.",
        source: { kind: "dream-lucid", id: "episode-1", version: "1" },
      }),
    );
    const claim = ledger.commit(
      envelope({
        kind: "claim",
        source: { kind: "session-turn", id: "sess-1:claim", version: "1" },
        content: "Thursday deploys are safest.",
        eventTime: "2026-07-02T10:00:00.000Z",
      }),
    );
    const before = assessLesson(ledger.records(reader()));
    expect(before.status).toBe("provisional");
    expect(before.independentSources).toBe(1);

    ledger.supersede(reflection.record.recordKey, claim.record.recordKey, "claim replaced the reflection");
    const after = assessLesson(ledger.records(reader()));
    // Re-pointing a record is not a verified outcome: no `verified_outcome` row
    // exists anywhere in the table, so the lesson must stay provisional.
    expect(after.status).toBe("provisional");
    expect(after.independentSources).toBe(1);

    const audit = ledger.recordByKey(
      `${claim.record.recordKey}:supersedes:${reflection.record.recordKey}`,
      reader(),
    );
    expect(audit?.kind).toBe("supersession");
    expect(audit?.epistemic).toBe("derived");
    ledger.close();
  });

  test("recordByKey() and delivery() are scoped reads, not read-everything modes", () => {
    const ledger = new ContinuityLedger(dbPath());
    const secret = ledger.commit(
      envelope({
        identity: "other-agent",
        visibility: "self",
        content: "Other agent secret.",
        source: { kind: "session-turn", id: "sess-9:turn-1", version: "1" },
      }),
    );

    expect(ledger.recordByKey(secret.record.recordKey, reader("pilot"))).toBeUndefined();
    expect(ledger.delivery(secret.record.recordKey, reader("pilot"))).toBeUndefined();
    // The owner still reads its own record and delivery state.
    expect(ledger.recordByKey(secret.record.recordKey, reader("other-agent"))?.content).toBe("Other agent secret.");
    expect(ledger.delivery(secret.record.recordKey, reader("other-agent"))?.status).toBe("pending");
    // An empty allowlist is no access at all.
    expect(ledger.recordByKey(secret.record.recordKey, { identity: "other-agent", visibility: [] })).toBeUndefined();
    ledger.close();
  });

  test("origin comes from the envelope, so source-kind prefixes decide neither direction", () => {
    const ledger = new ContinuityLedger(dbPath());
    // A native reflection whose source name merely *looks* imported.
    const native = ledger.commit(
      envelope({
        kind: "reflection",
        epistemic: "derived",
        origin: "native",
        source: { kind: "hindsight-reflect", id: "reflect-1", version: "1" },
      }),
    );
    expect(native.record.origin).toBe("native");
    expect(native.delivery?.status).toBe("pending");
    expect(ledger.dueDeliveries().map((w) => w.recordKey)).toEqual([native.record.recordKey]);

    // A true import whose source name does not look imported.
    const imported = ledger.commit(
      envelope({
        origin: "hindsight-import",
        source: { kind: "bank-import", id: "bank-7", version: "1" },
      }),
    );
    expect(imported.record.origin).toBe("hindsight-import");
    expect(imported.delivery).toBeUndefined();
    expect(ledger.dueDeliveries().map((w) => w.recordKey)).not.toContain(imported.record.recordKey);
    ledger.close();
  });

  test("a shared record is readable by another identity whose allowlist grants shared, and self rows stay private", () => {
    const ledger = new ContinuityLedger(dbPath());
    ledger.commit(
      envelope({
        content: "The colony retro is on Tuesday.",
        visibility: "shared",
        source: { kind: "session-turn", id: "sess-1:turn-4", version: "1" },
      }),
    );
    ledger.commit(
      envelope({
        content: "Pilot's private note.",
        visibility: "self",
        source: { kind: "session-turn", id: "sess-1:turn-5", version: "1" },
      }),
    );

    const other = ledger.records({ identity: "other-agent", visibility: ["shared"] });
    expect(other.map((r) => r.content)).toEqual(["The colony retro is on Tuesday."]);
    // A shared read never opens self or trusted rows.
    expect(ledger.records({ identity: "other-agent", visibility: ["self", "trusted"] })).toEqual([]);
    ledger.close();
  });

  test("a superseded shared row does not leak the successor's key to a shared reader when the successor is self-only", () => {
    const ledger = new ContinuityLedger(dbPath());
    const shared = ledger.commit(
      envelope({
        content: "Shared deploy window.",
        visibility: "shared",
        source: { kind: "session-turn", id: "sess-1:turn-8", version: "1" },
      }),
    );
    const secret = ledger.commit(
      envelope({
        content: "Secret deploy window.",
        visibility: "self",
        source: { kind: "session-turn", id: "sess-1:turn-9", version: "1" },
        eventTime: "2026-07-02T10:00:00.000Z",
      }),
    );
    ledger.supersede(shared.record.recordKey, secret.record.recordKey, "replaced");

    // A shared reader still sees the old row, because it is a shared row of
    // current context, but it must not see the self-only successor's key.
    const sharedRead = ledger.records({ identity: "other-agent", visibility: ["shared"] });
    expect(sharedRead.map((r) => r.content)).toEqual(["Shared deploy window."]);
    expect(sharedRead[0]!.supersededBy).toBeUndefined();

    // Reading the same row by key must apply the same rule as the bulk read:
    // the successor's key is not readable, so the pointer is not published.
    const sharedByKey = ledger.recordByKey(shared.record.recordKey, { identity: "other-agent", visibility: ["shared"] });
    expect(sharedByKey?.content).toBe("Shared deploy window.");
    expect(sharedByKey?.supersededBy).toBeUndefined();

    // The owner can still see the supersededBy pointer.
    expect(ledger.recordByKey(shared.record.recordKey, reader())?.supersededBy).toBe(secret.record.recordKey);
    ledger.close();
  });

  test("the audit row inherits the narrower visibility, so a self key is never published as shared", () => {
    const ledger = new ContinuityLedger(dbPath());
    const sharedOld = ledger.commit(
      envelope({
        content: "Shared deploy window.",
        visibility: "shared",
        source: { kind: "session-turn", id: "sess-1:turn-6", version: "1" },
      }),
    );
    const secretNew = ledger.commit(
      envelope({
        content: "Secret deploy replacement.",
        visibility: "self",
        source: { kind: "session-turn", id: "sess-1:turn-7", version: "1" },
        eventTime: "2026-07-02T10:00:00.000Z",
      }),
    );
    ledger.supersede(sharedOld.record.recordKey, secretNew.record.recordKey, "replaced");

    const shared = ledger.records({ identity: "other-agent", visibility: ["shared"] });
    // Neither the audit row nor the private successor leaks to a shared reader.
    expect(shared.map((r) => r.recordKey)).toEqual([sharedOld.record.recordKey]);
    const audit = ledger.recordByKey(
      `${secretNew.record.recordKey}:supersedes:${sharedOld.record.recordKey}`,
      reader(),
    );
    expect(audit?.visibility).toBe("self");
    ledger.close();
  });
});
