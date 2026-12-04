# Work provider profiles

A work lane host may offer several model providers. Which provider and model a work uses is decided when
the work is created and pinned on the work record, not read from one host-wide value at call time. The
mechanism lives in `src/work/config.ts` (profiles), `src/work/store.ts` (pinning, per-profile concurrency,
the alternate switch) and `src/work/consumer.ts` (assignment and dispatch). The lane's inputs (work order,
pinned profile, caps) and outputs (events, stops, publish) stay behind the existing interfaces, so the lane
can later run as a separate service without changing what a profile is.

## Configuration

The `work` block of `mesh-jobs.json` gains a `profiles` map and a `defaultProfile` name:

```json
{
  "work": {
    "enabled": true,
    "author": "someone",
    "defaultProfile": "steady",
    "profiles": {
      "steady": { "provider": "<provider-name>", "model": "<model-name>" },
      "cheap": {
        "provider": "<provider-name>",
        "model": "<model-name>",
        "maxConcurrentSessions": 1,
        "caps": { "maxSessions": 6, "sessionWallMs": 1200000, "workWallMs": 3600000 },
        "alternate": "steady",
        "alternateAfter": 2
      }
    }
  }
}
```

- A profile names a provider and model, and may carry `maxConcurrentSessions`, its own `caps` (any subset
  of the work caps), one `alternate` profile and `alternateAfter` (consecutive `provider_error` sessions
  before the switch, default 2).
- A profile never carries a key, token, base URL or account. Those stay in the secret store, referenced by
  the provider name only; a profile with such a field is refused as an unknown field.
- The alternate must name a configured profile, and `defaultProfile` must exist. Both are checked when the
  configuration is loaded, so a typo never reaches a running work.

With no `profiles` map, the existing single `provider`/`model` pair is the default profile and every work
behaves as before; `works.profile` stays null.

## Assigning a profile to a work

A work is pinned when it is created: the default profile, or the profile named by a `profile:<name>` label
on the approved issue. The profile name and the resolved provider and model are stored on the work row and
recorded in the `profile-pinned` event. A label naming no configured profile blocks creation with the reason
`unknown profile label: profile:<name>` — it never silently falls back to the default.

The worker calls only the pair pinned on the work. A work keeps its profile for its whole life, except
through the recorded alternate switch below. Operator recovery of a blocked work keeps the pinned profile;
only creation reads the label.

The pinned profile is visible: the work row carries it (`works.profile`), the castle's work projection and
its plain-language summary name it (`profile <name> · <provider>/<model>`), and the `profile-pinned` and
`profile-switch` events carry the profile, provider and model.

## Per-profile concurrency

`maxConcurrentSessions` caps the sessions that may run at once on a profile. The running count is derived
from the open session rows (`work_sessions.profile` where `ended_at IS NULL`) at dispatch time, so a crash
cannot leave a separate counter that disagrees with the ledger.

A work whose profile is full is not failed and spends no session: the claim is handed back and the work
stays queued for a later dispatch. Other profiles keep running.

## Alternate on repeated provider errors

When a profile declares an alternate and the work's latest sessions end with `alternateAfter` consecutive
`provider_error` stops (counted back from the newest ended session), the next session is reserved on the
alternate. The switch and the reservation happen in one transaction, so a crash cannot move the work
without the event:

- the work's `profile`, `provider` and `model` are updated to the alternate's;
- a `profile-switch` event records `from`, `to`, `provider`, `model` and the reason;
- the session row stores the profile it ran on.

Only `provider_error` switches, only once per work, and only to the single declared alternate. Any other
stop cause breaks the run of consecutive errors and never switches. The original profile's errors stay on
the record.
