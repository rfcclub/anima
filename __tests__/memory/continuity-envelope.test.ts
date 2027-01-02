import { describe, expect, test } from "bun:test";
import {
  CONTINUITY_ENVELOPE_VERSION,
  ContinuityEnvelopeError,
  assessLesson,
  coalesceExactDuplicates,
  collidedRecordKey,
  contentFingerprint,
  deriveIdempotencyKey,
  independentEvidence,
  parseContinuityEnvelope,
  recordSignature,
  type ContinuityEnvelopeV1,
} from "../../src/memory/continuity-envelope";

function envelope(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    version: CONTINUITY_ENVELOPE_VERSION,
    identity: "pilot",
    actor: "operator",
    visibility: "self",
    source: { kind: "session-turn", id: "sess-1:turn-7", version: "1" },
    sessionId: "sess-1",
    runId: "run-1",
    eventTime: "2026-07-01T10:00:00.000Z",
    ingestedAt: "2026-07-01T10:00:05.000Z",
    kind: "correction",
    epistemic: "asserted",
    parents: [],
    scope: "decision",
    content: "Deploy window moved to Thursday; Friday is frozen.",
    ...overrides,
  };
}

describe("continuity envelope", () => {
  test("parses a complete v1 envelope and keeps actor, scope and provenance", () => {
    const parsed = parseContinuityEnvelope(
      envelope({ parents: ["hindsight:abc"], subject: "deploy-window", expiresAt: "2026-12-31T00:00:00.000Z" }),
    );
    expect(parsed.version).toBe(1);
    expect(parsed.actor).toBe("operator");
    expect(parsed.scope).toBe("decision");
    expect(parsed.parents).toEqual(["hindsight:abc"]);
    expect(parsed.subject).toBe("deploy-window");
    expect(parsed.idempotencyKey).toBe(
      deriveIdempotencyKey({ kind: "correction", source: { kind: "session-turn", id: "sess-1:turn-7", version: "1" }, identity: "pilot" }),
    );
  });

  test("rejects an unknown envelope version instead of guessing", () => {
    expect(() => parseContinuityEnvelope(envelope({ version: 2 }))).toThrow(ContinuityEnvelopeError);
  });

  test("rejects a record with no speaker/actor or an unparsable event time", () => {
    expect(() => parseContinuityEnvelope(envelope({ actor: "  " }))).toThrow(ContinuityEnvelopeError);
    expect(() => parseContinuityEnvelope(envelope({ eventTime: "yesterday" }))).toThrow(ContinuityEnvelopeError);
    expect(() => parseContinuityEnvelope(envelope({ visibility: "colony" }))).toThrow(ContinuityEnvelopeError);
  });

  test("accepts non-English content without any English trigger keyword", () => {
    const parsed = parseContinuityEnvelope(
      envelope({ content: "¿Hola?", actor: "operator", kind: "correction" }),
    );
    expect(parsed.content).toBe("¿Hola?");
  });

  test("idempotency key is stable across retries and changes with the source version", () => {
    const base = { kind: "observation" as const, identity: "pilot" };
    const a = deriveIdempotencyKey({ ...base, source: { kind: "tool-event", id: "evt-9", version: "1" } });
    const retry = deriveIdempotencyKey({ ...base, source: { kind: "tool-event", id: "evt-9", version: "1" } });
    const updated = deriveIdempotencyKey({ ...base, source: { kind: "tool-event", id: "evt-9", version: "2" } });
    expect(a).toBe(retry);
    expect(updated).not.toBe(a);
  });

  test("content fingerprint keeps changed numbers, dates and negation distinct", () => {
    const fp = contentFingerprint;
    expect(fp("budget is 10 tokens")).not.toBe(fp("budget is 12 tokens"));
    expect(fp("freeze starts 2026-07-01")).not.toBe(fp("freeze starts 2026-07-02"));
    expect(fp("do not deploy on Friday")).not.toBe(fp("do deploy on Friday"));
    expect(fp("review   the\tplan")).toBe(fp("review the plan"));
  });

  test("exact duplicates coalesce, but a changed event time or content stays a distinct event", () => {
    const first = parseContinuityEnvelope(envelope({ kind: "observation", source: { kind: "tool-event", id: "e1", version: "1" } }));
    const sameEvent = parseContinuityEnvelope(envelope({ kind: "observation", source: { kind: "tool-event", id: "e1", version: "1" } }));
    const changedDate = parseContinuityEnvelope(
      envelope({ kind: "observation", eventTime: "2026-07-02T10:00:00.000Z", source: { kind: "tool-event", id: "e2", version: "1" } }),
    );
    const changedText = parseContinuityEnvelope(
      envelope({ kind: "observation", content: "Deploy window moved to Friday; Thursday is frozen.", source: { kind: "tool-event", id: "e3", version: "1" } }),
    );

    const coalesced = coalesceExactDuplicates([first, sameEvent, changedDate, changedText]);
    expect(coalesced).toHaveLength(3);
    expect(coalesced[0]!.recordKey).toBe(first.idempotencyKey);
  });

  test("a misleading reflection repeated many times is one source, not corroboration", () => {
    const reflections = Array.from({ length: 6 }, (_, i) =>
      parseContinuityEnvelope(
        envelope({
          kind: "reflection",
          epistemic: "derived",
          source: { kind: "dream-lucid", id: "episode-42", version: String(i + 1) },
          content: "The operator always wants Friday deploys.",
        }),
      ),
    );
    const roots = independentEvidence(reflections);
    expect(roots).toHaveLength(0);

    const assessment = assessLesson(reflections);
    expect(assessment.status).toBe("provisional");
    expect(assessment.independentSources).toBe(0);
    expect(assessment.requiresValidation).toBe(true);
  });

  test("a reflection of one verified outcome is not independent corroboration of it", () => {
    const outcome = parseContinuityEnvelope(
      envelope({
        kind: "verified_outcome",
        epistemic: "verified",
        source: { kind: "task-run", id: "run-8", version: "1" },
        content: "Deploying on Thursday succeeded.",
      }),
    );
    // A reflection whose only parent is that outcome's canonical record key.
    const reflection = parseContinuityEnvelope(
      envelope({
        kind: "reflection",
        epistemic: "derived",
        source: { kind: "dream-deep", id: "episode-9", version: "1" },
        parents: [outcome.idempotencyKey],
        content: "Thursday deploys work.",
        eventTime: "2026-07-02T10:00:00.000Z",
      }),
    );

    // One real source, so no corroboration: the parent key resolves to the
    // outcome's root instead of counting as a second independent source.
    expect(independentEvidence([outcome, reflection])).toEqual(["task-run:run-8"]);
    const assessment = assessLesson([outcome, reflection]);
    expect(assessment.independentSources).toBe(1);
    expect(assessment.status).toBe("provisional");

    // A genuinely independent, unrelated verified source still corroborates.
    const secondOutcome = parseContinuityEnvelope(
      envelope({
        kind: "verified_outcome",
        epistemic: "verified",
        source: { kind: "task-run", id: "run-11", version: "1" },
        content: "A second Thursday deploy also succeeded.",
        eventTime: "2026-07-03T10:00:00.000Z",
      }),
    );
    expect(assessLesson([outcome, reflection, secondOutcome]).status).toBe("supported");
  });

  test("a derived chain resolves to its roots without looping or inflating them", () => {
    const outcome = parseContinuityEnvelope(
      envelope({
        kind: "verified_outcome",
        epistemic: "verified",
        source: { kind: "task-run", id: "run-8", version: "1" },
      }),
    );
    const first = parseContinuityEnvelope(
      envelope({
        kind: "reflection",
        epistemic: "derived",
        source: { kind: "dream-lucid", id: "episode-1", version: "1" },
        parents: [outcome.idempotencyKey],
      }),
    );
    const second = parseContinuityEnvelope(
      envelope({
        kind: "reflection",
        epistemic: "derived",
        source: { kind: "dream-lucid", id: "episode-2", version: "1" },
        parents: [first.idempotencyKey],
      }),
    );
    // A parent that no supplied record resolves to is not evidence either.
    const orphan = parseContinuityEnvelope(
      envelope({
        kind: "reflection",
        epistemic: "derived",
        source: { kind: "dream-lucid", id: "episode-3", version: "1" },
        parents: ["ck:does-not-exist"],
      }),
    );

    // The outcome itself is supplied, so its key resolves to its root; the
    // unresolvable parent in `orphan` contributes nothing.
    expect(independentEvidence([outcome, first, second, orphan])).toEqual(["task-run:run-8"]);
    expect(independentEvidence([first, second, orphan])).toEqual([]);
  });

  test("an unsupported lesson stays provisional until independent verified evidence exists", () => {
    const onlyClaims = [
      parseContinuityEnvelope(envelope({ kind: "claim", epistemic: "asserted", source: { kind: "session-turn", id: "t1", version: "1" } })),
      parseContinuityEnvelope(envelope({ kind: "claim", epistemic: "asserted", source: { kind: "session-turn", id: "t2", version: "1" } })),
    ];
    expect(assessLesson(onlyClaims).status).toBe("provisional");

    const withOutcome = [
      ...onlyClaims,
      parseContinuityEnvelope(
        envelope({ kind: "verified_outcome", epistemic: "verified", source: { kind: "task-run", id: "run-8", version: "1" } }),
      ),
    ];
    const supported = assessLesson(withOutcome);
    expect(supported.status).toBe("supported");
    expect(supported.independentSources).toBe(3);
    expect(supported.requiresValidation).toBe(true);
  });

  test("visibility and memory scope are separate namespaces, so a private scope is not an access label", () => {
    // Every visibility token would otherwise be plausible as a memory scope.
    const parsed = parseContinuityEnvelope(envelope({ visibility: "self", scope: "private" }));
    expect(parsed.scope).toBe("private");
    expect(parsed.visibility).toBe("self");

    // A memory scope is not accepted as a visibility, so the two cannot be
    // confused by a caller that passes the wrong field.
    for (const scope of ["private", "heartwood", "identity"] as const) {
      expect(() => parseContinuityEnvelope(envelope({ visibility: scope, scope }))).toThrow(ContinuityEnvelopeError);
    }
  });

  test("a replay after a colliding event still coalesces, and keeps its first record key", () => {
    const a = () =>
      parseContinuityEnvelope(
        envelope({ kind: "feedback", source: { kind: "review", id: "r-1", version: "1" }, content: "Freeze starts 2026-07-01." }),
      );
    const b = () =>
      parseContinuityEnvelope(
        envelope({ kind: "feedback", source: { kind: "review", id: "r-1", version: "1" }, content: "Freeze starts 2026-07-02." }),
      );

    const firstA = a();
    const firstB = b();
    const coalesced = coalesceExactDuplicates([firstA, firstB, a(), b()]);
    expect(coalesced).toHaveLength(2);
    expect(coalesced[0]!.recordKey).toBe(firstA.idempotencyKey);
    expect(coalesced[1]!.recordKey).toBe(collidedRecordKey(firstB.idempotencyKey, recordSignature(firstB)));
    expect(new Set(coalesced.map((r) => r.recordKey)).size).toBe(2);
  });

  test("a parent key resolves to the canonical record, not a later event that reused the key", () => {
    const canonical = parseContinuityEnvelope(
      envelope({
        kind: "verified_outcome",
        epistemic: "verified",
        source: { kind: "task-run", id: "run-8", version: "1" },
        content: "Deploying on Thursday succeeded.",
      }),
    );
    // A second, unrelated event that claims the same derived key. Its source root
    // is deliberately different, so which record the parent resolves to changes
    // the answer instead of being masked by an identical root.
    const shadower: ContinuityEnvelopeV1 = {
      ...parseContinuityEnvelope(
        envelope({
          kind: "verified_outcome",
          epistemic: "verified",
          source: { kind: "dream-lucid", id: "episode-1", version: "1" },
          content: "An unrelated deployment was abandoned.",
        }),
      ),
      idempotencyKey: canonical.idempotencyKey,
    };
    const reflection = parseContinuityEnvelope(
      envelope({
        kind: "reflection",
        epistemic: "derived",
        source: { kind: "dream-deep", id: "episode-9", version: "1" },
        parents: [canonical.idempotencyKey],
      }),
    );

    const coalesced = coalesceExactDuplicates([canonical, shadower, reflection]);
    expect(coalesced).toHaveLength(3);
    // The parent resolves to the canonical event, so its root is the one that
    // counts. Resolving to the last claimant instead would return "dream-lucid:episode-1".
    expect(independentEvidence(coalesced)).toEqual(["task-run:run-8"]);
    expect(independentEvidence([canonical, reflection])).toEqual(["task-run:run-8"]);

    // Two records that merely reused one key are one event, not two sources: only
    // the canonical claimant contributes, so a duplicated key cannot manufacture
    // the two independent roots a lesson needs to become "supported".
    expect(independentEvidence([canonical, shadower])).toEqual(["task-run:run-8"]);
    expect(assessLesson([canonical, shadower]).independentSources).toBe(1);
    expect(assessLesson([canonical, shadower]).status).toBe("provisional");
  });

  test("origin is an explicit envelope field and an unknown value is rejected", () => {
    expect(parseContinuityEnvelope(envelope({ origin: "hindsight-import" })).origin).toBe("hindsight-import");
    // Absent origin defaults to native capture, so a caller cannot forget it and
    // accidentally get the import (no-delivery) behaviour.
    expect(parseContinuityEnvelope(envelope()).origin).toBe("native");
    expect(() => parseContinuityEnvelope(envelope({ origin: "hindsight" }))).toThrow(ContinuityEnvelopeError);
  });

  test("an import and a native record are distinct events even with the same identity key", () => {
    const native = parseContinuityEnvelope(envelope({ kind: "observation", source: { kind: "tool-event", id: "e9", version: "1" } }));
    const imported = parseContinuityEnvelope(
      envelope({ kind: "observation", origin: "hindsight-import", source: { kind: "tool-event", id: "e9", version: "1" } }),
    );
    // Same derived key, different origin: coalescing them would silently drop the
    // delivery decision, so the signature keeps them apart.
    expect(imported.idempotencyKey).toBe(native.idempotencyKey);
    expect(recordSignature(imported)).not.toBe(recordSignature(native));
    expect(coalesceExactDuplicates([native, imported])).toHaveLength(2);
  });

  test("a subagent record keeps the parent run so authority stays with the parent", () => {
    const parsed: ContinuityEnvelopeV1 = parseContinuityEnvelope(
      envelope({ actor: "subagent:researcher", parentRunId: "run-1", runId: "run-1.sub.1" }),
    );
    expect(parsed.parentRunId).toBe("run-1");
    expect(parsed.actor).toBe("subagent:researcher");
  });

  test("verified_outcome must carry verified epistemic, and only verified_outcome may be verified", () => {
    expect(() => parseContinuityEnvelope(envelope({ kind: "verified_outcome", epistemic: "asserted" }))).toThrow(
      ContinuityEnvelopeError,
    );
    expect(() => parseContinuityEnvelope(envelope({ kind: "claim", epistemic: "verified" }))).toThrow(
      ContinuityEnvelopeError,
    );
    expect(() => parseContinuityEnvelope(envelope({ kind: "observation", epistemic: "verified" }))).toThrow(
      ContinuityEnvelopeError,
    );

    const parsed = parseContinuityEnvelope(envelope({ kind: "verified_outcome", epistemic: "verified" }));
    expect(parsed.kind).toBe("verified_outcome");
    expect(parsed.epistemic).toBe("verified");
  });
});
