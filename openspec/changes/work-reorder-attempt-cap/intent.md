# Intent: stop ordering an issue whose attempts keep ending without a pull request

## Problem
An approved issue that stays open is ordered again on every scan. When its attempts keep ending without a pull request (a merged `Refs` change left only non-code work, or agents cannot finish it), each new chain costs agent sessions with no limit.

## Outcome
After three implement chains in a row end without a pull request, the scanner creates no further order for that issue and logs that a person is needed. A comment from a person, or a finished order, starts the count again.

## Success criteria
- SC-1: After three failed chains in a row, a scan creates no implement order for the issue and reports it.
- SC-2: Continuations inside one chain and infrastructure drops do not count.
- SC-3: A comment from a person or a finished order starts the count again; lane agents and automation accounts do not.

## Intent Approval
Status: APPROVED
Source: https://github.com/rfcclub/anima/issues/1326 (orca:approved, applied on the owner's order)

## Out of scope
Changing how one chain is continued, backing off on infrastructure errors, and closing or relabelling issues.
