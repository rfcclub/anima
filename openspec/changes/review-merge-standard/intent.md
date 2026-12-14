# Review jobs apply the merge standard

## Problem
The queued review prompt asks for findings and a verdict but says nothing about severity, review rounds or what is already known. Minor findings arrive as change requests or inline threads, and either one blocks the merge. Measured on 2026-12-13: 40 of 49 open non-draft pull requests had unresolved threads, and agent reviewers opened 45 of the newest 48 threads.

## Outcome
- Every finding is labelled SEVERE or NON-SEVERE with a one-line reproduction; only a SEVERE finding requests changes.
- NON-SEVERE findings stay in the review body, not in inline threads.
- The reviewer knows the review round; from round 3 it reports only SEVERE findings.
- The reviewer sees the pull request description, fenced as untrusted data, and does not repeat filed limits.

## Non-goals
- No change to branch rules, required checks or other review tools.
- No automatic filing of tickets for NON-SEVERE findings; that is a separate change.
- No host-side rejection of a verdict: this is instruction only, and its effect is to be measured.
