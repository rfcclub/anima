# Implementation Plan

### Task 1: isolated environment and rules (AC-1, AC-3, AC-4)

- [x] RED: `__tests__/tools/agent-shell-env.test.ts`
- [x] GREEN: `src/tools/agent-shell-env.ts`, `src/tools/agent-shell-rules.ts`
- [x] gdp: six laws proven, broken fixture refused

### Task 2: read token (AC-2)

- [x] GREEN: `mintGithubShellToken` in `src/tools/github-app.ts`

### Task 3: callers, description, deny roots (AC-5, AC-6)

- [x] GREEN: `executor.ts`, `reviewer.ts`, `loader.ts`, `definitions.ts`, `work/sandbox.ts`
- [x] Update the allow-list in `__tests__/tools/bash-env-isolation.test.ts`
