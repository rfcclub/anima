# Implementation Plan

- [ ] Add four exact reproduction tests to packages/identity-runtime/tests/strip-reasoning.test.ts; run bun test on that file and observe four assertion failures.
- [ ] In packages/identity-runtime/src/strip-reasoning.ts, match plain/bold speaker labels case-insensitively and preserve CRLF as one boundary. Permit carriage return after tag whitespace. Remove the memory-entry stop only from the closed-own-line pass; retain the next-opener guard.
- [ ] Run the full focused tenant filter suite, including authorization and JSON assertions, and the package build.
- [ ] Map scenarios to exact tests and run Orca verify and Seal code gate; report the actual verdict.

## Acceptance mapping
- CRLF after tag whitespace: exact equality with "Assistant: \r\nanswer".
- List line inside closed reasoning: exact equality with "Assistant: \nanswer".
- Formatted speaker labels: exact equality for bold and lowercase labels.
- Truncated CRLF boundary: exact equality with "Assistant: \r\n## Kept".
- Existing suite: all tests pass, including existing JSON and unauthorized caller tests.

## Test command
`bun test packages/identity-runtime/tests/strip-reasoning.test.ts`

## Rollback
Revert the two changed source/test files and the change documentation if a regression is found.
