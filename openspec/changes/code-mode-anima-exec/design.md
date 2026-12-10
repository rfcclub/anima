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
- `pick` filters the saved values' lines by a regular expression and joins the matches.
- `join` joins saved values with a separator.
- The returned result is the saved key named by `result`, or the last saved key.

The `pick`/`join` steps make "read several files, keep the relevant lines, return the small derived value" a single
program without giving the model an expression language to exploit.

## Runner (`src/tools/code-mode.ts`)

- Validates shape first: `steps` array, at most `maxSteps` (32), program JSON at most 16,000 characters.
- Tool steps go through `executeTool` with the caller's `agentName`, `cwd`, `sessionId`, `signal` and `policy`, so
  `checkPolicy`, `checkSecretsPath`, `checkBroadScan` and the violation logger behave exactly as for a direct call.
  The surface is also intersected with the agent's `allowedTools`, mirroring the auto guard.
- Bounds: saved values are cut to 8,000 characters, the returned result to 20,000 characters.
- Cancellation/timeout: the caller signal is checked before each step and passed to each step; a step deadline
  stops the program before the next step starts.

## Wiring

- `src/tools/definitions.ts` gains the `anima_exec` definition, so the tool exists only when an agent lists it in
  `allowedTools` (off by default; the existing loops see no change).
- `src/tools/executor.ts` routes `anima_exec` to the runner and refuses it unless `policy.allowedTools` names it.

## Rollback plan

No schema or config migration. Removing `anima_exec` from `allowedTools` disables the feature; reverting the commit
removes it entirely.
