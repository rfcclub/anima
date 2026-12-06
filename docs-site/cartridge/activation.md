# Activation

Activation decides which cartridges go into the prompt for a turn. `AgentSession` (`src/agents/session.ts`) has two paths:

| Path | Function | Used when |
|------|----------|-----------|
| Legacy activation | `resolveActivation()` | Default |
| Execution plan | `resolveExecutionPlan()` | The room config's `cartridges:` block sets `universal`, `defaults` or `defaultRole` |

Both are in `src/cartridge/activation.ts`. Neither runs when `continuity.identityRuntime` is enabled.

`loadRoomConfig()` keeps the `cartridges:` block, so a room that sets `universal`, `defaults` or `defaultRole` takes the execution-plan path. A room without the block uses legacy activation exactly as before, and `selfSelect`, `taskPatterns` and `budgetTokens` in the block reach legacy activation too. The decision lives in `cartridgeCompositionPath()` (`src/cartridge/composition.ts`) and is shared by the session, the projection compiler and `anima cartridge preview`, so all three agree — including on empty `universal`/`defaults` lists, which name no cartridge and keep legacy activation. The same module holds the write-scope intersection both surfaces apply to the write guard.

Values in the block that name nothing are reported when the room loads: `universal`, `defaults` and `defaultRole` names that match no cartridge in any tier, and a `selfSelect` that is neither a cartridge name nor a category. To see the effect before deploying, run [`anima cartridge preview`](../cli/reference.md#cartridge).

## Legacy activation

1. Every cartridge with scope `shared` or `agent` goes into the prompt as a base block.
2. One pluggable cartridge is picked:
   - an explicit override (`/cartridge <name>`) wins;
   - otherwise `CartridgeLoader.resolveWithSource()` picks a **category**: `selfSelect` if it's a category, then `taskPatterns` keywords in the message, then the [permission mode](../sessions/modes.md#cartridge-category) (`plan` → `think`, `edit` → `craft`, `auto` → `operate`);
   - the first pluggable cartridge with that category is used.
3. Budget check: if the base blocks plus the chosen cartridge are over budget (`budgetTokens`, else the cartridge's `budget_tokens`, else 5000), the cartridge isn't added and a `cartridge_budget_exceeded` event is logged. `force` skips this check.
4. A `cartridge_activated` event records the name and why it was picked (`override`, `self-select`, `task` or `mode`).

## Execution plan

```
Turn arrives
  → Inject universal cartridges (by name)
  → For each layer kind except kernel: score candidates, take the top one
  → Expand the role winner's `requires` (transitively)
  → Resolve conflicts between layer winners
  → Budget gate: drop language/framework/project/task if over budget
  → Compile the substrate retrieval plan
```

An override forces that cartridge to win its kind. An override of `null` turns off all layer winners. Universal cartridges and dependencies still apply.

### Scoring

`CartridgeLoader.resolveLayer()` (`src/cartridge/loader.ts`) scores each cartridge whose `kind` matches the layer:

| Signal | Points |
|--------|--------|
| Persona base (persona layer only) | 1 |
| A `triggers.task` string appears in the message as a whole word | +10 (first match only) |
| `triggers.mode` contains the permission mode or its **category** (no task match) | +3 |
| A `taskPatterns[category]` keyword appears in the message (no task match) | +5 |
| `selfSelect` equals the cartridge name | +2 |
| `selfSelect` equals the cartridge category | +1 |
| Name equals `defaultRole` | +1 |
| Name is in `defaults` | +1 |
| Name is in the recent tasks from the event log | +1 |
| `priority` | + priority × 0.01 |

Only cartridges with a score above 0 are candidates. The highest score wins, and ties go to the name that sorts first. There are no conflict or budget penalties in the score.

::: tip Mode triggers take the permission mode or its category
`triggers.mode` matches the permission mode (`plan`, `edit`, `auto`) or the category it maps to (`think`, `craft`, `operate`). The shipped `programming` cartridge declares `mode: ["edit", "auto"]` and scores on both. Task triggers and `taskPatterns` keywords match whole words only, Unicode aware: `ts` matches "fix the ts module" but not "points", and `py` does not match "happy".
:::

### Conflicts

If one layer winner lists another winner in `conflicts`, the one with the higher `priority` stays (ties keep the one that declared the conflict). A `cartridge_conflict` event names the winner and the dropped cartridge. Within a layer, candidates named in the top candidate's `conflicts` are removed.

### Budget gate

The limit is `budgetTokens`, default **5000**. If the estimated total is over the limit:

1. Language, framework, project and task winners can be dropped. Universal, dependencies, persona and role are protected.
2. Droppable layers are dropped lowest `priority` first, each with a `cartridge_budget_exceeded` event.
3. If the protected layers alone are still over, `cartridge_budget_unrecoverable` is logged and they're kept.

## Events

All activation events go to the agent's event log with the session id: `cartridge_activated`, `cartridge_override_missing`, `cartridge_conflict`, `cartridge_budget_exceeded`, `cartridge_budget_unrecoverable`.
