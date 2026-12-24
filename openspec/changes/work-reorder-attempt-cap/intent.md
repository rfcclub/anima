# Intent: stop ordering an issue whose attempts keep ending without a pull request

## Problem
An approved issue that stays open is ordered again on every scan. When its attempts keep ending without a pull request (a merged `Refs` change left only non-code work, or agents cannot finish it), each new chain costs agent sessions with no limit.

## Outcome
After three implement chains in a row end without a pull request, the scanner creates no further order for that issue and logs that a person is needed. A comment from a person, or a finished order, starts the count again.

## Out of scope
Changing how one chain is continued, backing off on infrastructure errors, and closing or relabelling issues.
