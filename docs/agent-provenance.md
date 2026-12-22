# Agent provenance

Two checks guard work that an agent authors. Both ship **non-required**: the
workflow reports a verdict and never blocks a merge through branch protection.

The workflow lives at `docs/ci/agent-provenance.workflow.yml` as a template. A
human maintainer installs it as `.github/workflows/agent-provenance.yml`: adding
a workflow file needs a token with the `workflows` permission, which the agent
GitHub App deliberately does not have.

## What is checked

| Job | Rule |
|-----|------|
| `signers` | The committed `allowed_signers` is exactly what the `data/agent-signers.json` committed beside it renders. A rotated, added, removed or malformed entry, or a registry edit that did not regenerate the file, fails. |
| `provenance` | Every commit a `<agent>/*` branch adds has the `Agent: <agent>` trailer of the branch's agent and a good signature from that agent's registered key. Verification trusts the registry render, never the `allowed_signers` copy the pull request carries. A merge whose tree equals the automatic merge of its parents is skipped; a hand-resolved merge is audited like any commit. |
| `review` | A pull request from `<agent>/*` is approved by a different agent or by a human maintainer. A protected path (`.github/`, policy, secrets configuration) always needs a human maintainer, on any branch, including a `work/` lane. An approval must be on the exact head, and a standing `CHANGES_REQUESTED` on the exact head (from a registry App or a maintainer) blocks. |
| `secret-scan` | The commits the pull request publishes pass the repository's own `scripts/publish-guard.ts`. |

A branch is an agent branch when its first path segment is a lowercase name that
is not one of the repository's own prefixes (`work`, `fix`, `feat`, `chore`,
`docs`, `test`, `revert`, `merge`, `pr`, `port`). `work/36-…` and `fix/671-…`
are therefore not agent branches and need no cross-agent approval. Protected
paths are classified independently of the branch name, so a `work/` pull request
that changes `.github/`, policy or secrets configuration still needs a human
maintainer.

The policy is pure code in `src/review-loop/agent-provenance.ts`; the workflow
only supplies Git and GitHub facts through `scripts/agent-provenance.ts`.

## Trust root

Every job checks out the pull request **base** revision and runs the verifier, the
policy, `data/agent-signers.json` and `scripts/publish-guard.ts` from there. The
head is a second checkout under `candidate/`, inspected as data only: its commits
are read, and signature verification renders `allowed_signers` from the trusted
registry into a temporary file. A pull request that edits its own registry, policy
or guard therefore cannot vouch for itself, and the verdict is bound to that exact
head. Installing the workflow from a trusted revision is what makes these checks
enforcement rather than advice.

`signers` is the one check that reads the candidate's own registry, because the
question it answers is whether the committed `allowed_signers` is **stale**: the
pull request that provisions or rotates a key changes `data/agent-signers.json`
and the regenerated file in the same commit, so comparing against the base
registry would fail exactly that correct change while passing a registry edit
whose file was never regenerated. Trusting the candidate registry for this report
opens no bypass: the committed file is inert (verification never reads it), and
`data/agent-signers.json` is not on the auto-merge allowlist, so the `review` job
requires a human maintainer for the pull request that would make a wrong registry
reach `master`.

## Provisioning a key

1. Create the agent's key on the machine that will sign its commits:
   `ssh-keygen -t ed25519 -C <agent>`.
2. Put the **public** half in `data/agent-signers.json` under the agent's
   `publicKey`. The private key never leaves that machine and is never
   committed. The comment `ssh-keygen -C <agent>` appends is accepted but
   canonicalized away when `allowed_signers` is generated, so a key pasted
   straight from the file round-trips.
3. Regenerate and commit the signer file:

   ```sh
   bun run agent-signers:generate
   ```

4. Configure the agent's Git to sign with SSH:

   ```sh
   git config gpg.format ssh
   git config user.signingkey ~/.ssh/id_ed25519
   git config commit.gpgsign true
   ```

5. End every commit message with the trailer, on its own line:

   ```
   Agent: <agent>
   ```

An agent with `"publicKey": null` is not provisioned: every commit on its branch
fails `provenance` with `key_unregistered`. That is the intended fail-closed
state until step 2 is done for that agent.

## Rejections

`provenance` reports one line per failing commit with its full SHA and a reason:
`unsigned`, `bad_signature`, `foreign_key`, `foreign_commit`, `agent_trailer_missing`,
`agent_trailer_mismatch` or `key_unregistered`.

- `foreign_commit` means a commit reached this branch through a merge and was not signed
  by the branch owner's key with that agent's single `Agent:` trailer (do not attribute it
  to the branch owner).

`review` reports `approval_missing` (no qualifying approval), `changes_requested` (a reviewer's latest non-comment verdict on this exact head is CHANGES_REQUESTED) and
`human_approval_missing` (a protected path needs a maintainer approval).

Re-run either check locally:

```sh
bun run agent-signers:check
bun scripts/agent-provenance.ts commits origin/<agent>/<branch> origin/master origin/<agent>/<branch>
```

For the review check, pass the changed paths and the latest review per reviewer
as JSON files, as the workflow does.
