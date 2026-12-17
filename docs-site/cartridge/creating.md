# Creating a Cartridge

A cartridge is a Markdown file with YAML frontmatter. `CartridgeRegistry` (`src/cartridge/registry.ts`) reads it.

## Example

```yaml
---
name: my-cartridge          # required
category: craft             # required: craft | think | create | operate
kind: role                  # optional, see Kinds
guides: [skill-name-1]      # skills inlined before the body
rules: [qa-skill-name]      # skills inlined after the guides
requires: [engineering-common-lite]   # dependencies (used when this is the role winner)
conflicts: [other-role]
priority: 10
triggers:
  task: ["refactor", "unit test"]     # substring match in the message
  mode: ["craft"]                     # categories, not plan/edit/auto
retrieval:
  scopes: [project, episode]
  top_k: 8
  max_tokens: 2000
budget_tokens: 3000
memory:
  write_scopes: [project, episode]
---

# My Cartridge

Content that enters the prompt when this cartridge is active.
```

## Frontmatter fields

| Field | Type | Notes |
|-------|------|-------|
| `name` | string | Required |
| `category` | `craft` \| `think` \| `create` \| `operate` | Required. Anything else skips the file |
| `kind` | see [Kinds](./kinds.md) | Optional. An invalid value skips the file |
| `guides` | string[] | Skill names. `skills` is the legacy name, used only when `guides` is empty |
| `rules` | string[] | Skill names. Always inlined: review-time knowledge is never on-demand |
| `persona` | string | Text inlined after the skills |
| `requires` | string[] | Cartridge names, expanded transitively |
| `conflicts` | string[] | Cartridge names |
| `priority` | number | Tie-breaker and conflict/budget order |
| `triggers.task` | string[] | Case-insensitive substrings of the message |
| `triggers.mode` | string[] | Category names |
| `retrieval` | object | See [Retrieval Policy](../api/retrieval-policy.md) |
| `budget_tokens` | number | Default 5000 |
| `memory.write_scopes` | string[] | Memory scopes this cartridge may write. `identity`, `private` and `heartwood` are locked and fail validation |

Other keys (such as `type` or `description`) are ignored.

When a cartridge is expanded, the parts are joined with `---` in this order: guides (or legacy skills), rules, `persona`, then the body.

## Skills

A skill is `skills/<name>.md` in the project, global or colony root (searched in that order). The file needs frontmatter. Only the text after it is inlined. A missing skill is logged and skipped. A directory skill (`skills/<name>/SKILL.md`, the Agent Skills layout) is read the same way.

Within one root the flat file is tried before the directory, so a project `skills/<name>/SKILL.md` is not shadowed by a colony `skills/<name>.md`: the earlier root wins before the later one is consulted.

A declared name is untrusted frontmatter, so a name that could step out of `skills/` — a path separator, a `..` segment or an absolute path — is refused rather than resolved.

The project root is trusted by default, because it is normally the agent's own repository — every runtime construction in this repository relies on that default, so nothing here filters project skills on its own. A caller that runs inside a checkout the operator did not author passes `trustedWorkspace: false`, which skips `<project root>/skills/` entirely while the operator-owned global and colony roots stay readable. The gate is opt-in: it protects only the callers that set it.

## Inline or on-demand

A skill declared in `guides` enters the prompt in one of two ways:

```yaml
guides: [always-inline]                      # a plain name: inlined (the default)
guides:
  - name: recall-history
    activation: inline                       # explicit default
  - name: pdf-forms
    activation: on-demand                    # catalog entry, body loaded by the model
```

`activation` defaults to `inline`. A skill declared `on-demand` is served as a catalog line (name and
description) **only when a stored eval result for the same description and the turn's model passes**;
otherwise it stays inlined and a warning names it. A rule is never on-demand, whatever an eval says.
See [Skill activation eval](./skills.md) for the measurement and the result file.

## Where to put it

Cartridges are loaded from four tiers. A later tier overrides an earlier one with the same `name` and `category`:

| Tier | Root | Folders |
|------|------|---------|
| Colony | `~/agora` | `cartridges/shared`, `cartridges/pluggable`, `cartridges/dynamic` |
| Global | `~/.anima` | same |
| Project | the project root | same |
| Agent | `<project root>/rooms/<agent>/cartridges` | the folder itself, scope `agent` |

`shared` gives scope `shared`. `pluggable` and the legacy `dynamic` both give scope `pluggable`. The project root is the parent of the rooms directory for the server and channels, and the current directory for `anima cartridge` and `/cartridge`.

## Check it

```bash
anima cartridge validate      # parse errors, locked write scopes, over budget
anima cartridge list          # scope/category/name and path
anima cartridge expand <name> # the expanded text
```

`validate` exits with 1 if anything fails.
