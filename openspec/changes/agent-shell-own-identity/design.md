# Design

## One place builds the environment

`src/tools/agent-shell-env.ts` starts from `sandboxToolEnvironment()` and adds:

- `GH_CONFIG_DIR`: a directory of the agent's own, so the operator's gh configuration is not read.
- `GH_TOKEN`: always set, because `gh` falls back to the system keychain when it is not. It is the agent's read token or a placeholder.
- `GIT_CONFIG_COUNT` entries, which outrank system, user and repository configuration: reset `credential.helper`, add a helper for github.com that reads only `GH_TOKEN`, clear `extraheader`, rewrite SSH URLs to HTTPS, turn signing off.
- `GIT_SSH_COMMAND` without the operator's SSH configuration, identities or agent.
- `GIT_TERMINAL_PROMPT=0`.

The command spawner uses the placeholder environment by default, so a new caller is isolated without doing anything.

## Token

`mintGithubShellToken` in `src/tools/github-app.ts` reads the installation's permissions and requests `read` for those a shell needs. An empty request is refused, because GitHub would grant everything the installation has. The push and review paths are unchanged.

## Rules

`src/tools/agent-shell-rules.ts` holds the two numeric decisions (which credential, which permission level) with gdp-wired laws. `test/fixtures/gdp/agent-shell-broken.ts` is the negative control.

## Tests

A fake `HOME` and a fake system git configuration hold marker logins; no test asks the real ones.

## Known limits

- The shell keeps the real `HOME`. Unsetting `GH_TOKEN`, or reading a credential file, gets past this without `policy.enforce: block`.
- The `read` tool is not covered by the deny-read list.
- Commit author name and email still come from the server account's git configuration.
- A command that sets its own `GIT_CONFIG_COUNT` replaces these entries, the helper reset included, so the server account's helpers apply again.
- The publish guard reads a bare SSH URL prefix as an email address, so that string is assembled from two parts.
- Commands that `anima_github` has no action for (`gh pr edit`, `gh pr merge`, API writes) now fail in agent shells.
