# Project orientation in the recall hook

The per-turn `identity-client.ts hook` injects a short orientation head for a project when a session first turns to it. The agent does not have to know to ask, and it does not repeat while the session's seen-state holds.

## What is injected

`scripts/claude/orientation.ts` holds one head per project — anima, orca, colony-mesh and garden-hub. Each head answers: what the project is, where its repo and docs are, how it is driven (commands and entry points), how it relates to anima, and its present state and open work. Every head:

- names its source (file and commit or date) and the recorded date, so a stale head is visible;
- separates repository and approved-plan facts from live deployment or acceptance state — a source date alone cannot prove a thing is running now;
- carries no personal data, credentials, host paths or private content: the file is committed and public.

Where a head relies on a Hindsight memory, that is a past record: check it against the repo before relying on it, and the head says so.

## When it is injected

A prompt triggers a head when it names the project as a whole token, **or** when the working directory belongs to that project. A bare project name counts: "orca", "garden-hub" and "colony-mesh" are all shorter than the ordinary recall minimum (`MIN_QUERY_CHARS = 12`), and ordinary recall still skips them, but the orientation does not.

The head for the working directory's project is also injected **only** when the prompt names none of the four. A prompt that names a project is answered with that project's head alone, so the cwd head does not split the budget with it.

## Output budget

One invocation spends at most `ORIENTATION_BUDGET_CHARS` (1200 characters) on orientation. Heads are packed whole in mention order: a head is emitted only if its complete text still fits the budget left, so a delivered head always carries its source line, its live-state boundary and its caveat. A head that does not fit is **deferred whole** — it is never cut into a partial introduction, it is not marked delivered, and it stays eligible on a later turn.

## Deduplication and retries

Orientation uses the same seen-state contract as recall (`docs/recall-session-dedup.md`): 500 recent hashes, two-day expiry, fail-open on state errors, only emitted items marked seen. In addition:

- the seen key is a stable, namespaced key over the head's canonical content (`orientation:v1:<project>:<sha256>`), not the rendered text, so the same head is not repeated merely because a later turn gives it a different budget share or freshness caveat, while changed content is injected again;
- a head excluded by the sensitive-terms guard, the relevance filter or the final budget is **not** marked delivered and remains eligible;
- with no `session_id` the hook cannot de-duplicate, injects at most once per invocation, and writes no state.

Set `IDENTITY_HOOK_ORIENTATION=0` to disable orientation injection. Nothing else about the hook changes: it stays fail-open and exits 0.

## Keeping it current

The heads are regenerated from the projects' own docs and approved plans; they are not one-off writing. `bun scripts/claude/orientation-freshness.ts` compares each head's recorded date against the last commit date of exactly the repository paths that head declares it was written from (`checks` in `scripts/claude/orientation.ts`), in a local checkout. The orca head, for instance, was written from anima's `openspec/changes`, not from an orca README, so that is what its freshness follows:

- `stale` — the newest of the declared paths changed after the recorded date; the command warns and `--check` exits 1;
- `unverified` — no checkout was found, or a declared path has no readable date;
- `current`.

The same resolver feeds the production hook (`observedFreshness`), so a head whose local source is detected stale is injected marked `STALE` rather than left `unknown`; an unavailable source still fails open as not re-checked. The check reads local files only and calls no network service. A stale report is the signal to read the repo and rewrite the head; the check never edits a head itself.

## Limits

- This covers Claude Code sessions through the `UserPromptSubmit` hook. It does not reach a native ANIMA agent's inference path; that is a separate change.
- The Windows PowerShell hook does not use this mechanism.
- When a head does not cover a question, the answer should be "not covered" or a Hindsight search, not a guess.
