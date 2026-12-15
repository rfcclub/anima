# Skill activation eval

Moving a skill from "always inlined" to "catalog entry plus on-demand activation" is a decision about
the model, not about the text. The model sees a name and a description and decides whether to load the
body; this page describes how ANIMA measures that decision before a skill is served on-demand.

`skills discovery, catalog and activation` is separate — see the Agent Skills guidance for the format.

## Why measure

A measured run on a recall skill (a skill whose only job is "query long-term memory before answering a
question about past decisions") showed the problem clearly: 0 of 10 near-miss negatives triggered, but
positives triggered in only 17–22% of runs. Rewriting the description did not move the rate. For that
skill the description was not the bottleneck: the model prefers to act or answer, and a skill whose job
is "call tool X" is a redundant step when tool X is already offered.

Trigger behaviour is model-specific. A result measured on one model therefore says nothing about a
different model, and every result is tied to the model it was measured with.

## The eval runner

`runSkillActivationEval()` (`src/skills/eval.ts`) runs each query in an eval set N times (default 3)
through a provider, with the real catalog and an activation tool in the prompt. A run stops at the first
tool call. Each run is recorded as one of:

| Outcome | Meaning |
|---------|---------|
| `activated` | the run called `activate_skill` |
| `direct_tool` | the run called the tool a wrapper skill exists to call |
| `other` | any other tool, or no tool call |

Per query the report gives `activated`, `direct_tool`, `other`, `activation_rate` and `pass`. A positive
query (`should_trigger: true`) passes at or above the threshold (0.5); a negative query passes only when
it never activates. The report also carries the positives/negatives summary, a `passed` verdict, and
`redundant` — true when a wrapper skill's tool is called directly (on a should-trigger query) at all: the
agent reached the tool without loading the skill, so the skill only adds a step.
The result is JSON, tied to the description text (`description_hash`) and the model.

```ts
const report = await runSkillActivationEval({
  skill: { name: "recall-history", description, tool: "recall_search" },
  evalSet: [{ query: "what did we decide about the retry budget", should_trigger: true }, ...],
  provider,               // the agent's own configured provider
  agent: "cleo",
  model: "the-agent-model",
  runsPerQuery: 3,        // 3 runs per query, as in the measured method
  maxRuns: 60,            // a run budget: the eval stops when it is spent
});
```

A run budget bounds cost: the eval stops at `maxRuns` model calls, and a query that did not get its
runs is reported `pass: false` with `truncated: true` on the report — an incomplete measurement never
justifies a switch to on-demand.

A single run is also bounded in wall-clock time (`runTimeoutMs`, 120 s by default) and by the caller's
signal: a provider that streams without ever making a tool call, or never answers, does not hang the
eval. A run the deadline ended is counted under `timed_out` for its query and `timed_out_runs` on the
report, never as an activation, and it makes `passed` false.

## Running it from the CLI

```
anima skills eval <skill> --eval-set <path> --agent <room> [--runs N] [--budget N] [--tool <name>] [--description <text>] [--dry-run]
```

The command resolves the room the same way the runtime does (`ANIMA_ROOMS_DIR`, else `~/.anima/rooms`),
reads the room's `provider.model`, and uses the room's own provider. It stores the result next to the
skill (`skills/<name>.eval.json`, or `skills/<name>/eval.json` for a directory skill) unless `--dry-run`
is passed. The eval set is JSON: `[{ "query": "...", "should_trigger": true }, ...]`.

`<skill>` is either a bare name resolved under a root's `skills/` directory, or a path to a
`*.md` file. Both are untrusted input: a name that could step out of `skills/` (a separator, a `..`
segment, an absolute path) is refused, and a path is accepted only when it resolves inside one of the
roots' `skills/` directories — so the command cannot read, and cannot store an eval result next to, a
file elsewhere on disk.

`--description <text>` measures a draft description (an override) rather than the stored one. Because a
result is tied to the exact description it measured, an override is only accepted with `--dry-run` and is
never recorded — recording it would produce a result the gate can never match.

Eval sets in the repository use invented queries only, never real chat text.

## The inline / on-demand field

A declared skill takes an `activation` mode. A plain skill name is `inline` (the default); a mapping adds
the mode:

```yaml
guides:
  - programming-kernel                 # inline: the body is always in the prompt
  - name: recall-history
    activation: on-demand              # catalog entry, once an eval passes
rules:
  - qa-code                            # rules are always inlined
```

`on-demand` takes effect only when a stored eval result for the **same description** and the **current
model** passes. Without one — no stored result, a failing result, a result for another model, or a
description edited since the result — the skill stays inlined and a warning names it. `anima cartridge
validate` reports invalid declarations.

Knowledge an agent must always have is never on-demand: a `rules` declaration is always inlined,
whatever an eval says, and an `on-demand` rule is reported and inlined. Identity, safety and publication
rules belong in `rules`, not in an on-demand guide.

An `on-demand` guide that passes replaces its body with a single catalog line (`- <name>: <description>`)
in the expanded cartridge, under a short header that tells the agent to call `activate_skill` with the
skill's name to load the body. A turn only offers that tool — and only serves the catalog line — when it
has a way to answer the activation; the session adds `activate_skill` to the turn's tool set exactly when
a line was served, so a body can never be withheld from a prompt that cannot load it. The body is loaded
when the agent activates it and returned as the tool result.

## Isolation

The runner has no memory, inbox or work-queue handles: it takes a provider and an eval set, and the only
file it writes is the skill's own eval result. An eval run therefore leaves memory stores, inboxes and
the work queue unchanged.
