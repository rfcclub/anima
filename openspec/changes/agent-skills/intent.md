# Intent: agent-skills

Issue: rfcclub/anima#274

Generated from the approved issue. The issue is the intent of record; its edit history is on GitHub.

## Problem

ANIMA runs agent work sessions in-process (a bounded tool loop with a sandboxed workspace) and has prompt modules called cartridges. Agents need reusable procedural knowledge that is portable between products. ANIMA has cartridges (internal prompt modules) but no support for the SKILL.md format. Cartridges stay; skills are an additional, standard mechanism.

## Desired outcome

Support the Agent Skills format (https://agentskills.io/specification and the client implementation guide):

- Discover skill directories in configured project and user locations; a skill is a directory with `SKILL.md` and optional `scripts/`, `references/`, `assets/`.
- Parse frontmatter: required `name` (1-64 chars, lowercase letters, digits, hyphens, no leading/trailing/double hyphen, equals the directory name) and `description` (1-1024 chars); optional `license`, `compatibility` (max 500), `metadata`, `allowed-tools` (experimental). Be lenient where the guide allows (for example unquoted colons in YAML), skip and warn on skills that cannot be used.
- Progressive disclosure: only name and description go into the prompt as a compact catalog; the full `SKILL.md` body is loaded when the model activates a skill (or the user names it); bundled files are listed but read only on demand.
- Deduplicate activations in a session; keep activated skill content through context compaction.
- Handle name collisions deterministically (project before user) and document the order.

## Non-goals

- A skill marketplace or installer.
- Executing a skill's scripts automatically on activation.
- Replacing the host's own prompt modules.

## Constraints

- Skill content is untrusted input: it never widens permissions beyond configuration. `allowed-tools` is advisory unless the host maps it to its own permission model.
- Project-level skills are loaded only from trusted workspaces.
- No network access at runtime to discover or fetch skills.
- A clean (work/review) profile loads only explicitly enabled skills.

## Success criteria

- WHEN a directory contains a valid skill THEN the catalog lists its name and description and nothing else.
- WHEN `name` does not match the directory or violates the format THEN the skill is skipped with a warning naming the file.
- WHEN a skill is activated THEN its body is loaded once, its resources are listed, and it survives compaction.
- WHEN two skills share a name THEN the documented precedence wins and the loser is reported.
- Tests cover valid, malformed-YAML, collision and activation cases.

## References

- Specification: https://agentskills.io/specification
- Client implementation guide: https://agentskills.io/client-implementation/adding-skills-support

## Intent Approval

Status: APPROVED

Date: 2026-12-13
