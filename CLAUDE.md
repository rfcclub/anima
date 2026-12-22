# ANIMA - Project Guide

ANIMA is a multi-agent colony runtime: a Bun/TypeScript backend (agents, memory, narrative, garden) serving a React SPA UI.

## Runtime

Default to using Bun instead of Node.js.

- Use `bun <file>` instead of `node <file>` or `ts-node <file>`
- Use `bun test` instead of `jest` or `vitest`
- Use `bun build <file.html|file.ts|file.css>` instead of `webpack` or `esbuild`
- Use `bun install` instead of `npm install` or `yarn install` or `pnpm install`
- Use `bun run <script>` instead of `npm run <script>` or `yarn run <script>` or `pnpm run <script>`
- Use `bunx <package> <command>` instead of `npx <package> <command>`
- Bun automatically loads .env, so don't use dotenv.

## APIs

- `Bun.serve()` supports WebSockets, HTTPS, and routes. Don't use `express`.
- `bun:sqlite` for SQLite. Don't use `better-sqlite3`.
- `Bun.redis` for Redis. Don't use `ioredis`.
- `Bun.sql` for Postgres. Don't use `pg` or `postgres.js`.
- `WebSocket` is built-in. Don't use `ws`.
- Prefer `Bun.file` over `node:fs`'s readFile/writeFile
- Bun.$`ls` instead of execa.

## Testing

Use `bun test` to run tests.

```ts#index.test.ts
import { test, expect } from "bun:test";

test("hello world", () => {
  expect(1).toBe(1);
});
```

## Project Structure

```
src/
  server.ts            # backend entry (bun src/server.ts)
  cli.ts                # CLI entry (bun src/cli.ts)
  ui/                   # React SPA
    app/                # SPA shell: App.tsx, main.tsx, routes.tsx, router.ts, server.ts
    features/           # one folder per UI feature (castle, cost, logs, status, town, vn-assets, work)
    components/         # shared React components
    services/           # shared UI services (session-store, etc.)
    styles/             # global CSS
    assets/             # static UI assets
  api/                  # backend API handlers
  agents/               # agent substrate + prompter
  continuity/           # agent state + reflection engine
  garden/               # tick engine, briefs, projection (colony autonomy)
  narrative/            # shared narrative store (places, presence)
  memory/               # memory subsystem
  channels/             # chat channels
  session/              # session management
  config/               # config + themes
  core/                 # AnimaPaths: the only resolver of rooms, state, substrate and per-agent paths
packages/
  context-engine/       # context ingestion
  cache-layer/          # caching
scripts/                # deploy, install and maintenance scripts
data/colony.json        # colony roster
__tests__/              # bun:test suites, mirrors src/ layout
```

## Commands

```sh
bun run dev          # backend watch (port 3700)
bun run dev:ui       # backend + UI server (port 3000 + 3700)
bun run start:ui     # UI-enabled server
bun run test         # full test suite
bun run typecheck    # tsc --noEmit
bun run lint         # import-boundary and provider-literal rules (lint/rules.json, lint/baseline.json)
bun run deploy       # build + sync to the runtime directory (scripts/deploy.sh)
bun run build        # build server.js + cli.js only
```

## React UI Conventions

- **SPA entry:** `src/ui/app/main.tsx` -> `App.tsx` -> `routes.tsx` (react-router-dom). Server is `src/ui/app/server.ts` (Bun.serve, port 3000).
- **Feature folders** (`src/ui/features/<name>/`): React pages and components only. Server route handlers belong in `src/ui/app/`, a dedicated routes module, or `src/ui/features/<name>/api/` (the server-handler location for a feature); API client functions belong in `src/ui/services/` or `src/api/`.
- **Styling:** Tailwind + CSS, no CSS-in-JS. No hard-coded hex colors: repeated colors are Tailwind v4 `@theme` tokens in `src/ui/styles/tailwind.css`.
- **Data fetching:** fetch from `/api/*` in service modules or hooks, not inline in render.

## Repository-local generated files

Generated code graphs (`graphify-out/`), runtime `state/`, build metadata (`*.tsbuildinfo`),
backup files (`*.bak*`), package tarballs (`*.tar.gz`), review output (`.qwen-review-output.json`)
and `_archive/` copies are ignored and must not be committed; git history retains the old blobs.
Regenerate the local code graph with `graphify extract . --code-only --no-cluster`, then refresh it
with `graphify update .`. The optional `graphify-out/GRAPH_REPORT.md` is the only graph file
that may be committed; everything else under `graphify-out/` stays local.

The four OpenSpec skills live once in `skills/openspec-*`. `bun install` runs `bun run skills:sync`
to copy them into each agent skill directory; `bun run skills:check` verifies they match.
Bun is the only package manager: only `bun.lock` files are tracked, never `package-lock.json`,
`pnpm-lock.yaml` or `yarn.lock`.

## Sibling projects

Four projects are worked on across this workspace. Their short orientation heads live in
`scripts/claude/orientation.ts` and are injected by the per-turn recall hook (see
[docs/project-orientation.md](docs/project-orientation.md)); each head names its source and date,
and a stale or unverified head is a signal to search the repository instead of asserting.

- **anima** — this repo: the colony runtime.
- **orca** (`rfcclub/orca`) — the workflow framework that gates OpenSpec changes (`orca gate-plan`, `orca verify`).
- **colony-mesh** (`rfcclub/colony-mesh`) — the agent-to-agent bus, a pinned private dependency here.
- **garden-hub** (`rfcclub/garden-hub`) — the local-first, read-only control plane for the colony.

Check freshness of the heads with `bun scripts/claude/orientation-freshness.ts` (add `--check` to fail on a stale head).

## Security and publication rules

This repository is public. Everything committed, and every issue, pull request and comment, is public and permanent.

- English only. No personal data: names, emails, chat identifiers, hostnames, absolute paths of a real user, provider endpoints or account names, keys or tokens.
- Commit with a GitHub noreply address only.
- Evidence logs, receipts, handoffs, run state and transcripts stay on the machine and are gitignored.
- Before pushing, run `bun scripts/publish-guard.ts . --public --since origin/master` and fix every error. The Publish guard workflow runs the same scan on every pushed branch; a red run blocks the pull request.
- The full `--public --history` scan is not a per-push step: it is slow and loads the machine. Run it only before making a repository public, a release or package publish, or a history rewrite, each of which also needs an explicit order from the owner.
- If you are unsure whether something may be published, ask before publishing it.

## Merge standard

Every pull request is judged by [docs/merge-standard.md](docs/merge-standard.md): normal operation and the main flows decide a merge, only a severe finding blocks it, non-severe findings become bugs, and review stops after two rounds. The same document has the review-thread rule: resolve every comment locally before a push; after the push reply on every thread (even an already resolved one) and resolve it. It also has the GitHub review-posting rule: blocking findings go through the review tool as a `REQUEST_CHANGES` review with inline comments (review threads), never as a plain pull-request comment or a `COMMENT` review body, which GitHub does not enforce.

Before working an `orca:approved` issue outside the work lane, follow the `claimed:<agent>` claim workflow in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#claiming-an-approved-issue) (check no `claimed:*` / `orca:assigned` label or open PR exists, apply `claimed:<agent>` + a short claim comment, and remove only your own claim when done or giving up).

## Paths and per-agent config

- Resolve anima paths only through `AnimaPaths` (`src/core/paths.ts`). Do not read `ANIMA_ROOMS_DIR`, `ANIMA_STATE_DIR` or `homedir()` for anima paths elsewhere. Defaults: rooms `~/.anima/rooms`, state `./state`, substrate `~/substrate`, per-agent data `~/.anima/agents/<agent>/`.
- Do not branch on an agent name in `src/memory`, `src/agents`, `src/server.ts` or `src/tools`. Use `memory.backend` (`abel-mem | bruno-entity | entity-store | module | custom`), `memory.substrateDir` and `continuity.tenant` from the room's `config.yaml`. A new agent is config only.
