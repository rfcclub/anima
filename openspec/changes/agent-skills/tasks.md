# Plan: Agent Skills (rfcclub/anima#274)

- [x] Author OpenSpec change artifacts and pass `orca gate-plan`.
- [x] Add RED tests in `__tests__/skills/agent-skills.test.ts` covering SC-1..SC-5 (valid discovery/catalog, invalid/malformed YAML & lenient unquoted colon, activation deduplication + resource listing + compaction survival, project-before-user collision precedence & reporting, trust/clean-profile/advisory `allowed-tools` constraints) and run `orca record-red`.
- [x] Implement `src/skills/` (`types.ts`, `frontmatter.ts`, `discover.ts`, `session.ts`, `index.ts`).
- [x] Wire optional `skills` config and runtime support into `src/config/types.ts`, `src/work/config.ts`, `src/work/executor.ts`, `src/agents/loop.ts`, `src/agents/session.ts`, `src/agents/turn-runner.ts`, `src/agents/turn-prompt-assembler.ts`, and `src/agents/turn-toolset-builder.ts`, plus `docs/agent-skills.md`.
- [x] Verify focused tests, `bun run typecheck`, and runtime compaction survival integration tests.

## Acceptance criteria mapping
- SC-1 (compact catalog with name and description only): `__tests__/skills/agent-skills.test.ts` -> `[SC-1] catalog lists valid skill name and description and nothing else`
- SC-2 (name validation, malformed YAML & lenient colons, warning naming file): `__tests__/skills/agent-skills.test.ts` -> `[SC-2] skips mismatched or invalid skills with file warning and parses unquoted colons leniently`
- SC-3 (single activation, resource listing on demand, compaction survival): `__tests__/skills/agent-skills.test.ts` -> `[SC-3] activates skill once with resource list and preserves content through compaction`, `[SC-3][SC-5] AgentSession activates skills, survives priorSummary compaction, and keeps default sessions & policy unchanged`, `[SC-3] runLoopMode preserves activated skill content across hard compaction + Compactor.summarize`
- SC-4 (deterministic project-before-user collision precedence and reporting): `__tests__/skills/agent-skills.test.ts` -> `[SC-4] resolves name collisions project-before-user and reports loser`
- SC-5 (trust gate, clean profile opt-in, advisory allowed-tools): `__tests__/skills/agent-skills.test.ts` -> `[SC-5] gates project skills on trustedWorkspace, enforces clean-profile opt-in, and never widens permissions`
