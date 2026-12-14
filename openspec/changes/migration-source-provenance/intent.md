# Preserve provenance on migrated duplicates

## Problem
An active destination memory with duplicate content and no source is skipped by the migration. Later synchronization cannot identify it as already imported and can create a duplicate.

## Outcome and scope
When a matching active destination row has a NULL source and the source neuron has an explicit nonempty source, record it without overwriting existing provenance. Report the number actually updated. Cover dry run, repeated apply, missing source, preserved values and changes seen at the retirement fence using isolated constrained-schema fixtures.

## Non-goals and limits
Do not operate on real databases or deploy. Content-based deduplication still cannot represent multiple distinct sources in one destination row. Existing non-NULL sources, including empty strings, remain untouched. This change does not alter the synchronization key format.

## Intent approval
Status: DRAFT
