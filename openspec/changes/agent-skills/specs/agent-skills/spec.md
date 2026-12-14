## ADDED Requirements

### Requirement: Skill discovery and compact catalog only
Discovery SHALL scan configured project and user skill directories for subdirectories containing `SKILL.md` with zero network calls and no automatic script execution, and the prompt catalog SHALL include only `name` and `description` for each enabled skill.

#### Scenario: Valid catalog format
- **WHEN** a configured directory contains a valid skill directory with `SKILL.md` and bundled `scripts/`/`references/`/`assets/`
- **THEN** discovery finds it and the compact prompt catalog contains only its `name` and `description` and excludes its body, resources, and extra frontmatter fields

### Requirement: Frontmatter validation and lenient parsing
The frontmatter parser SHALL require `name` (1-64 lowercase alphanumeric/hyphen characters matching the directory name) and `description` (1-1024 characters), support optional `license`, `compatibility` (<= 500), `metadata`, and `allowed-tools`, accept lenient unquoted YAML scalar colons, and skip invalid or malformed skills with a warning naming the file.

#### Scenario: Invalid or mismatched skill skipped
- **WHEN** `SKILL.md` has a mismatched `name`, invalid `name` syntax, missing `description`, over-long `compatibility`, or unrecoverable malformed YAML
- **THEN** the skill is skipped and a warning naming its `SKILL.md` path is recorded, while valid skills with unquoted colons parse cleanly

### Requirement: Progressive disclosure, deduplication, and compaction survival
Activating a skill (via model tool call or explicit user mention) SHALL inject the untrusted-fenced `SKILL.md` body and listed relative resource paths under `scripts/`, `references/`, `assets/` once per session, deduplicate repeat activations, and preserve activated skill content through context compaction.

#### Scenario: Activate once, list resources, and survive compaction
- **WHEN** a skill is activated once, activated a second time, and the session then undergoes compaction
- **THEN** the body and resource list appear once (without reading resource contents or executing scripts), the repeat activation does not duplicate content, and the activated skill stays available post-compaction

### Requirement: Deterministic collision resolution
When two discovered skills share the same `name`, project skills SHALL take precedence over user skills in documented order and the collision warning SHALL report both winner and loser.

#### Scenario: Project before user collision winner and loser
- **WHEN** both a project directory and a user directory define a valid skill with the same `name`
- **THEN** the project skill is active in the catalog and the loser user skill path is reported in collision warnings

### Requirement: Trust, clean profile, and untrusted isolation
Project-level skills SHALL be loaded only from trusted workspaces, clean (`work`/`review`) profiles SHALL load only explicitly enabled skills, and skill content or `allowed-tools` SHALL never widen configured tool permissions.

#### Scenario: Trust and permission boundaries
- **WHEN** `trustedWorkspace` is false, or `cleanProfile` is true without `enabledSkills`, or an activated skill specifies `allowed-tools`
- **THEN** untrusted project skills are skipped, clean profiles expose only `enabledSkills`, and configured `ToolPolicy` / work tools remain unchanged
