# Design: Agent Skills (agentskills.io)

## Overview

ANIMA cartridges remain unchanged (`src/cartridge/registry.ts` keeps ignoring `SKILL.md` directories). Agent Skills live in a dedicated `src/skills/` subsystem with zero network access and no automatic script execution.

## Components

1. **Types & Config (`src/skills/types.ts`, `src/config/types.ts`, `src/work/config.ts`)**:
   - Optional `skills?: SkillsConfig` (`enabled`, `projectDirs`, `userDirs`, `enabledSkills`, `trustedWorkspace`, `cleanProfile`).
   - Clean profiles (`work`, `review`, headless mode) default `cleanProfile: true`, loading only skills explicitly listed in `enabledSkills` (empty catalog by default).
   - Project-level skill directories load only when `trustedWorkspace === true`.

2. **Lenient Frontmatter Parser (`src/skills/frontmatter.ts`)**:
   - Parses YAML frontmatter from `SKILL.md` using `js-yaml`, with a fallback normalizer that quotes unquoted scalar colons (e.g., `description: Step 1: check config`) as allowed by the Agent Skills client implementation guide.
   - Enforces spec constraints: `name` (`1..64` chars, `^[a-z0-9]+(?:-[a-z0-9]+)*$`, matching parent directory name), `description` (`1..1024` non-empty chars), optional `license`, `compatibility` (`<= 500` chars), `metadata`, and advisory `allowed-tools`.
   - Invalid frontmatter or mismatched names emit warnings naming the `SKILL.md` file path and skip the skill.

3. **Deterministic Discovery & Resource Listing (`src/skills/discover.ts`)**:
   - Scans configured `projectDirs` (only when `trustedWorkspace === true`) followed by `userDirs`.
   - Enforces symlink containment (`realpath` stays inside root directory / skill directory).
   - Resolves name collisions in deterministic **project-before-user** order, recording collisions with both winner and loser paths.
   - `listSkillResources(dir)` enumerates relative POSIX paths under `scripts/`, `references/`, and `assets/` only upon activation, without reading file contents or executing scripts.

4. **Progressive Disclosure, Session Deduplication & Compaction Survival (`src/skills/session.ts`)**:
   - `formatSkillCatalog(skills)` emits only `name` and `description` inside an untrusted-data boundary (nothing else).
   - `SkillSessionManager` deduplicates activations per session, handles both model-driven `activate_skill` tool calls and explicit user mentions (`$skill-name` / `/skill:skill-name`), frames activated skill bodies and listed resources inside `<skill name="..." trust="untrusted">` with closing markers escaped, treats `allowed-tools` strictly as advisory (never modifying `ToolPolicy`), and preserves activated skills in `formatActivatedSkillsPrompt()` across `SessionManager.compact()` and `Compactor` / `castle-compaction` summary turns.

5. **Runtime Integration (`src/agents/loop.ts`, `src/agents/session.ts`, `src/agents/turn-runner.ts`, `src/agents/turn-prompt-assembler.ts`, `src/work/executor.ts`)**:
   - Injects the compact catalog + active skills block dynamically so static prompt prefix hashing stays stable until activation and activated skills survive compaction.
   - Exposes `activate_skill` when skills are enabled without altering existing default sessions when unconfigured.

## Rollback Plan

`skills` defaults to off across both `RoomConfig` and `WorkConfig` (and `cleanProfile` loads zero skills unless explicitly enabled). Roll back by omitting `skills` or reverting the commit with `git revert`.
