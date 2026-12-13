# Attributed Claims

> Substrate is written by more than one Bruno instance. A claim records who says
> it, on what evidence, how sure they are, and whether anyone disagrees.

The implementation lives in `src/substrate/attributed-claims.ts`; the pinned
contract is asserted by `__tests__/substrate/attributed-claims.test.ts`.

## Layers

The plain files stay the substrate. Attribution adds an append-only claim layer
next to the existing files; the projected self-model is derived, not
authoritative.

| Path | Purpose |
|------|---------|
| `_claims/claims.jsonl` | Append-only claim log, one JSON record per line |
| `_claims/resolutions.jsonl` | Append-only log of resolution acts |
| `_claims/manifest.json` | Freeze hash manifest written before any attribution |

## Claim record

```json
{
  "id": "clm_0123456789abcdef",
  "version": 1,
  "kind": "observation",
  "topic": "substrate-writes",
  "statement": "…",
  "author": "claude-code-bruno",
  "subject": "claude-code-bruno",
  "evidence": ["episode:2026-10-23-exchange"],
  "uncertainty": "likely",
  "status": "open",
  "supersedes": "clm_…",
  "recordedAt": "2026-10-27T00:00:00.000Z"
}
```

- **id scheme**: `clm_` + the first 16 hex characters of a sha256 over the
  record's identifying fields. Resolutions use the `res_` prefix.
- **kind** (closed): `observation`, `commitment`. A third kind does not exist.
- **status** (closed): `open`, `contested`, `resolved`, `retracted`.
- **uncertainty** (closed, ordered): `speculative`, `possible`, `likely`,
  `certain`.
- `evidence` holds at least one reference; `supersedes` links the previous claim
  by the same author on the same topic, which is never rewritten.
- `subject` names the instance whose self-model the claim is about. It defaults
  to `author`: a claim is about the writer unless it says otherwise. It survives
  projection exactly like `author`.

## Rules

1. **Append-only, serialized.** Conflicting claims are both kept with
   attribution. Appends run inside one cross-process locked transaction
   (O_EXCL lock file; dead-owner locks reclaimed, live locks waited on, never
   stolen) and each record is a single `O_APPEND` write plus fsync, so
   concurrent writers lose nothing. `detectDisagreements` reports topics where
   more than one author's *latest* claim is still open — a retraction,
   superseding agreement, or recorded resolution closes it.
2. **Resolution is a separate, recorded act.** `recordResolution` appends to
   `resolutions.jsonl`; it never edits the claim log. A writer may only choose
   `open`/`retracted` status; `contested`/`resolved` come from recorded acts.
   A resolution can be written by anyone the file system lets write — the
   residual below applies to it exactly as it applies to `author`.
3. **Projection cannot raise authority.** `projectClaims` may shorten evidence
   (summarised as `episode:+N more`), but kind, author, subject and uncertainty
   survive verbatim. `projectionAuthorityViolations` fails closed: a higher
   kind/uncertainty rank, a changed author/subject, rewritten text, an unknown
   id, or an out-of-vocabulary value is a violation.
4. **Promotion is explicit and governed.** No observation acquires normative
   authority by passing through memory ingestion, reflection or identity
   compilation; only the governed revision step (reflection and approval record,
   #584) may raise a claim's level.
5. **Migration freezes before it attributes.** `writeAttributionManifest` hashes
   the current files and refuses to overwrite an existing manifest (a second
   freeze would mask loss); `verifyAttributionManifest` recomputes them and
   reports `missing` and `changed`, so content loss is visible. Manifest paths
   cannot escape the substrate root.
6. **Detection feed.** `attributionFlags` reports two shapes, each with no
   recorded resolution: a commitment rewrite whose writer differs from the
   latest live commitment holder on the topic, and a rewrite of another
   instance's self-model compared against that instance's own latest claim on
   the topic (`subject` differs from `author`). Intervening claims by anyone
   else never hide a rewrite. Each flag names the writer as claimed and the
   absent revision record; a revision to your own self-model is not flagged.
   Detection, reporting and refusal of the write belong to #584's write gate.

## Residual: attribution is a claim, not authentication

`author` is a string a writer types into a plain file, so any instance can write
any author string. Until #584's boundary separates actors, a claim's author is
recorded evidence of who says they wrote it — not proof. The same applies to a
recorded resolution: `resolved.has(id)` accepts any resolution the writer
managed to append. Tests assert that the attribution is recorded and preserved,
never that it is authenticated. Stored records are re-validated on read, so a
hand-edited line outside the pinned vocabularies is refused rather than
silently projected.

## Residual: subject defaults to author

The self-model boundary only triggers when a writer declares `subject`
differing from `author`. A claim about topic `A/self` written by B without an
explicit `subject` defaults to B and is not flagged. Owning topics by subject
(e.g. `A/self` owned by A) is a vocabulary decision for #584, not assumed here.
