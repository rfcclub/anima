# Persistent curiosity: 14-day read-only baseline protocol

Work order: rfcclub/anima#1211. Status: protocol and report template, rubric version `curiosity-rubric-v1`. No study data is in this file.

This repository is public. The filled-in report, the setup record and every question text, transcript and provenance pointer stay on the owner's machine, outside the repository. Only an owner-approved aggregate summary may be shared.

## 1. What this change is

It adds this protocol, the frozen rubric and a blank report template. It changes no runtime, prompt, schedule, tool, permission, memory or cron. It makes no model call and starts no session. The 14-day window has not run. A report that does not exist yet must not be described as a result of "zero returns".

This change only references #1211 (`Refs #1211`). It must not close it. Close #1211 only after the window has run and the private baseline report exists.

## 2. Setup record (written before the window opens)

Write the record locally, once, before any result is seen. Do not edit it afterwards; append a dated correction instead.

| Field | Value to record |
|---|---|
| Cohort | Aria, Coda, Aura, Rina (fixed, no substitutes) |
| Identity and session mapping | Per participant: agent id, room, session store. Rina maps to the Mesh endpoint `2b-reasonix`. Never merge identities. |
| Data scope | The operator-authorized local record sets the review may read, per participant |
| Opt-in | Per participant: opted in, opted out, unknown, or offline. Silence and issue review are not consent. |
| Timezone and bounds | IANA timezone, plus start and end in UTC. Window is 14 consecutive days starting on the next full day after the record is written. |
| Rubric | `curiosity-rubric-v1` (section 3) |
| Reviewers | Reviewer ids, and whether each is human or local read-only tooling. No agent scores itself. |
| Budget | 0 extra model calls, 0 extra provider spend, 0 new sessions |

Days 1-7 collect eligible questions. Days 8-14 finish the seven-day follow-up. A qualifying return may fall in either week (for example, a day-1 question returned on day 2), so returns in days 1-7 count. A question first raised in days 8-14 is listed apart and is not in the primary cohort. The window is never extended and participants are never replaced.

## 3. Rubric `curiosity-rubric-v1`

Eligible question: a substantive, unresolved question the agent itself raised. Not eligible: an assigned task, a peer's question the agent repeated, a rhetorical question, an evaluator-invented question. A question inside a scheduled talk may qualify if that specific question was self-originated. Each question gets a stable ID, with original agent, turn, time and context provenance. Paraphrases match by meaning.

Return: the same agent examines the same question in a later session, at least 24 hours after it was first raised and within seven days. Record return and progress separately. Progress is a new argument, counterexample, link to evidence, refinement, resolution or reasoned abandonment. Repetition, greetings and proposal counts are not progress.

Classify each return by the context delivered before the agent chose the question: system and job prompts, identity and always-loaded notes, history, automatic recall, peer and user messages, tool results and the order of retrieval calls.

| Class | Rule |
|---|---|
| A | Same question chosen, and it appears nowhere in the delivered context. May be rediscovery. |
| B | The agent names the specific unresolved point first, then deliberately retrieves its old evidence and uses it. Order and query verified. |
| C | Question was already in loaded notes, history or retrieved context, or a generic memory search surfaced it first. General browsing by the agent is logged apart. |
| D | A person, agent, cron or job told the agent to revisit or assigned that question. |
| E | Records are missing, so context, prior choice, retrieval order or source is uncertain. Never counted as A or B. |

Opportunity: log free-topic turns (including turns that end in rest or no activity) apart from fixed-agenda work, failed runs and offline intervals. A task to find work or produce a deliverable is not a free-topic turn.

## 4. Measures

Primary, per agent: eligible original questions with at least one verified A or B return within seven days, divided by questions with a complete seven-day observation and at least one eligible opportunity with enough provenance. Report A and B separately and combined. Report progress among verified returns separately.

Secondary: 1-, 3- and 7-day rates (each with its own follow-up denominator), time to first return, verified returns per 100 eligible turns. Also report C, D and E counts, distinct eligible questions, missing context, incomplete follow-up and insufficient-opportunity questions. Do not use question-times-opportunity pairs as a denominator.

Adequacy floor (exploratory, not a sample-size claim): at least 5 fully observable eligible free-topic turns and 3 primary-eligible questions with the required follow-up per agent. Below it, the agent's baseline is "inconclusive": give raw observations and do not claim absence of curiosity. Above it, zero verified returns is still only a result about this sample. If no usable context exists, write "could not measure", not "did not happen".

## 5. Review and controls

- Reviewers other than the agent under review. Hide agent identity and class during matching. Review provenance after matching.
- Freeze the rubric before the window. Randomize candidate packets. Log agreement, and Cohen's kappa when there are two reviewers and enough cases. Unreviewed cases are "unknown" or "provisional".
- Offline negative controls built from existing records:
  - a different same-topic question from the same agent raised after the turn (dates hidden while matching, chronology checked after);
  - other-agent questions, evaluator-invented questions, copied summaries, rhetorical questions, keyword-only overlap, repeated text with no new reasoning.
- Offline positive check: existing explicit-reminder and automatic-recall examples. They test that matching finds real follow-ups. They are scored D or C, never A or B.
- No new reminder session and no context-withheld experiment during the window.
- If false matches are common, reviewers disagree materially, or delivered context is missing, say the result cannot establish unprompted return. Note the observer effect: reviewers know the research idea. Feed no live metric, candidate or quota back to them.

## 6. Read-only verification checklist

Fill in at the end of the window, from existing records.

- [ ] No agent memory, substrate or runtime file was written by the study.
- [ ] No prompt, schedule, tool or permission changed (compare config and cron lists at start and end).
- [ ] Model call and provider spend counts for the study are 0.
- [ ] No new agent session was started for the study.
- [ ] No opt-out was crossed. No private text left the machine.

## 7. Report template (private, local)

```
# Persistent curiosity baseline report
Window: <start> to <end> (<timezone>), UTC <start> to <end>
Rubric: curiosity-rubric-v1   Setup record: <local reference>

Cohort and availability
| Agent | Opt-in | Availability | Schedules seen | Model/version | Session/context coverage |

Counts per agent
| Agent | Free-topic turns | Fixed-agenda turns | Failed/offline | Eligible questions | Primary-eligible | Follow-up complete |

Returns per agent
| Agent | A | B | C | D | E | A+B rate (7d) | 1d | 3d | 7d | Median time to return | Returns /100 turns | Progress among A/B | Missing context | Incomplete follow-up | Insufficient opportunity |

Controls and review
Control packets, false-match counts, positive-check results, reviewers, agreement, kappa, unreviewed cases.

Questions
1. Did any agent demonstrably choose its own earlier question unreminded? Evidence; A or B.
2. Was there enough opportunity and observable context, or is it inconclusive?
3. Is a later experiment worth it, and does it target memory persistence, opportunity or topic selection?

Cost: model calls, provider spend, new sessions (all expected 0).
Read-only verification: section 6 checklist.
Limitations.
```

## 8. Out of scope

Runtime changes, reminder schedulers, curiosity rewards, questions-as-tasks, identity changes, and any intervention experiment. #957 Castle decisions, #629 scheduling, #666 reflection, #1170 identity research and #584/#614 mutation rules are unchanged. The owner reviews the report before any intervention issue is opened.
