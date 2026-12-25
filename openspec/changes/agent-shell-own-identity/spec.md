# Spec: agent shell GitHub identity

## Acceptance Criteria

- AC-1: WHEN the server account has stored `gh` and git logins and an agent shell asks for one THEN it never receives the operator's credential.
- AC-2: WHEN the agent has a GitHub App THEN its shell token asks only for read access, and only for permissions the installation has.
- AC-3: WHEN no token can be minted, the agent has no App, or a web-chat boundary is active THEN the shell has a placeholder that logs in as nobody, and a failed mint is not retried on every command.
- AC-4: WHEN git in an agent shell is given a GitHub SSH URL THEN it uses HTTPS, SSH finds no operator key or agent, and commits and tags are not signed.
- AC-5: WHEN any code path runs a command for an agent (bash tool, reviewer shell, room boot action, search helpers) THEN that environment is applied, and a token printed by a command is masked.
- AC-6: WHEN the sandbox builds its default deny-read list THEN git's plain-text credential files are in it.
