# Agent Skills (`agentskills.io`)

ANIMA supports the [Agent Skills](https://agentskills.io/specification) format alongside its internal cartridge system. Agent Skills live in `src/skills/` and are opt-in per room or work configuration.

A cartridge's `guides`/`rules` may also name a skill. A name resolves to a flat `skills/<name>.md` or to an Agent Skills directory `skills/<name>/SKILL.md`, flat file first within each of the project, global and colony roots. A declared name is untrusted frontmatter, so a name that could step out of `skills/` is refused. The `CartridgeRegistry` trusts the project root by default and can skip it for a checkout the operator did not author with the opt-in `trustedWorkspace: false` (see the Cartridge "Creating" guide).

## Directory Layout & Format

A skill is a directory containing a `SKILL.md` file and optional bundled resource folders (`scripts/`, `references/`, `assets/`):

```text
<skills-root>/
  my-skill/
    SKILL.md
    scripts/      # listed on demand, never executed automatically
    references/   # listed on demand, never read automatically
    assets/       # listed on demand, never read automatically
```

### Frontmatter

`SKILL.md` starts with YAML frontmatter delimited by `---`:

- **`name`** (required): 1–64 lowercase ASCII letters, digits, and single hyphens (`^[a-z0-9]+(?:-[a-z0-9]+)*$`). Must match the parent directory name.
- **`description`** (required): 1–1024 non-empty characters.
- **`license`** (optional): string.
- **`compatibility`** (optional): string up to 500 characters.
- **`metadata`** (optional): string-keyed map of scalar values.
- **`allowed-tools`** (optional, experimental): space-delimited string or string list. Strictly **advisory** — never widens `ToolPolicy` or work tool grants.

Following the Agent Skills client guide, unquoted scalar colons in YAML (for example `description: Step 1: check config`) are parsed leniently. Invalid or malformed skills are skipped with a warning naming the `SKILL.md` path.

## Discovery Precedence & Collisions

Skills are discovered locally with **zero network calls** and **no automatic script execution**.

1. **Project directories (`projectDirs`)** — scanned **only when `trustedWorkspace: true`**.
2. **User directories (`userDirs`)** — scanned after project directories.

When two valid skills share the same `name`, **project before user** wins deterministically (and earlier configured directories win over later ones within the same scope). Every collision is recorded with both the winning and losing `SKILL.md` paths.

Symlinks that resolve outside their configured root directory or skill directory are rejected with a `symlink_escape` warning.

## Progressive Disclosure & Compaction Survival

- **Catalog**: Only `name` and `description` are injected into the prompt inside an `[untrusted skill catalog]` boundary (no body, resource list, or extra frontmatter fields).
- **Activation**: Skills are activated on demand via the `activate_skill` tool or explicit user mentions (`$skill-name` or `/skill:skill-name`). Activation loads the `SKILL.md` body and lists relative POSIX paths under `scripts/`, `references/`, and `assets/` inside `<skill name="..." trust="untrusted">` (with closing markers escaped).
- **Deduplication**: Repeat activations in the same session are deduplicated without re-injecting the body.
- **Compaction survival**: Activated skills are preserved in `SkillSessionManager.formatActivatedSkillsPrompt()` across both `AgentSession` `priorSummary` compaction and `runLoopMode` hard compaction (`Compactor.summarize` + `SessionManager.compact(..., "hard")`).

## Trust & Clean-Profile Isolation

- Skill instructions and `allowed-tools` are **untrusted data** and never widen `ToolPolicy.allowedTools`, `allowedRoots`, `deniedPatterns`, or work-session tools.
- `projectDirs` are ignored unless `trustedWorkspace: true`.
- Clean profiles (`work`, `review`, headless sessions) default to `cleanProfile: true` and load **zero skills** unless explicitly named in `enabledSkills`.

### Configuration Example

```yaml
skills:
  enabled: true
  projectDirs:
    - .agents/skills
  userDirs:
    - ~/.anima/skills
  trustedWorkspace: false
  cleanProfile: true
  enabledSkills:
    - release-notes
```
