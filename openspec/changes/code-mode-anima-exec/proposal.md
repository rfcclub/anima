# Proposal: opt-in anima_exec code mode

Add one opt-in tool, `anima_exec`, that accepts a bounded JSON step program, runs its steps through the existing
`executeTool` path (same policy, secrets and logging checks as a direct call), and returns only the final result
plus a trace of the calls made. Off by default: an agent that does not list `anima_exec` in
`policy.allowedTools` never sees it and is refused if it asks for it.

The program language is a restricted data language, not JavaScript: a list of `tool` steps with literal JSON
arguments (`{{name}}` substitutes an already-saved value), plus `pick` (keep saved lines matching a regular
expression) and `join` steps, with step, program, saved-value and returned-value caps. Nothing is evaluated as
host code, so the exposed surface stays exactly the read-only ANIMA tools named by the program.
