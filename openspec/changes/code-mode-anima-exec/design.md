# Design: opt-in anima_exec code mode

## Shape of the program

The program is data, never evaluated source. A small deterministic interpreter keeps every effect inside ANIMA's
existing tool surface, so no OS-level isolation is claimed or needed:

```json
{
  "result": "kept",
  "steps": [
    { "tool": "read", "args": { "path": "src/a.ts" }, "save": "a" },
    { "tool": "grep", "args": { "pattern": "export", "path": "src/b.ts" }, "save": "b" },
    { "pick": ["a", "b"], "where": "^export", "save": "kept" }
  ]
}
```

- `tool` steps run `read`, `grep` or `glob`; `{{name}}` in a string argument is replaced from a saved value.
- `pick` keeps the saved values' lines containing a literal `where` string (a leading `^` or trailing `$`
  anchors it) and joins the matches. No regular-expression engine runs over untrusted input, so matching is
  linear and cannot outlast the turn's cancellation.
- `join` joins saved values with a separator.
- The returned result is the saved key named by `result`, or the last saved key.

The `pick`/`join` steps make "read several files, keep the relevant lines, return the small derived value" a single
program without giving the model an expression language to exploit.

## Runner (`src/tools/code-mode.ts`)

- Validates shape first, whatever form the arguments arrive in: the serialized arguments (the published
  schema sends `steps` as a parsed object) may be at most 16,000 characters, `steps` is a non-empty array of
  at most 32, and `where` is at most 256 characters.
- Tool steps go through `executeTool` with the caller's `agentName`, `cwd`, `sessionId`, `signal` and `policy`, so
  `checkPolicy`, `checkSecretsPath`, `checkBroadScan` and the violation logger behave exactly as for a direct call.
  The surface is also intersected with the agent's `allowedTools`, mirroring the auto guard.
- Bounds: saved values and the returned value are cut at the same 8,000-character cap (the result is always a
  saved value, so a larger result cap would be unreachable), and a cumulative materialization budget
  (500,000 characters) is charged before substitution builds an argument and before a filter or join scans or
  concatenates. Truncating the returned value alone would not bound the work, so exceeding the budget fails
  the program closed.
- Refusals: a refused tool step keeps its `Error: ...` text in the trace, is listed in the result's `refused`
  indices, sets `ok` to false, and saves nothing — so a later `pick`/`join`/`result` cannot return an error
  string as if it were data. The program keeps running so one denied path does not discard the rest.
- Cancellation/timeout: the caller signal is checked before each step and passed to each step, and the filter
  loop rechecks it every 256 lines; a step deadline stops the program before the next step starts.
- Result selection: the top-level `result` name is honoured (`args.program ?? args` preserves it), falling back
  to the last step's saved value.

## Wiring

- `src/tools/definitions.ts` gains the `anima_exec` definition, so the tool exists only when an agent lists it in
  `allowedTools` (off by default; the existing loops see no change).
- `src/tools/executor.ts` routes `anima_exec` to the runner and refuses it unless `policy.allowedTools` names it.

## Rollback plan

No schema or config migration. Removing `anima_exec` from `allowedTools` disables the feature; reverting the commit
removes it entirely.
