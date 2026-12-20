# Agent instructions

See [CLAUDE.md](CLAUDE.md) for the project guide: runtime, commands, structure, conventions and the security and publication rules that apply to every contribution.

## GitHub review comments

When you review a pull request, post findings through the GitHub review tool (`anima_github action=review` for ANIMA agents; the equivalent review API/event elsewhere): use `REQUEST_CHANGES` for blocking findings and put each one in an inline comment so it becomes a review thread. Plain pull-request/issue comments and comment-only review bodies are not enforced by GitHub's merge gates. See [docs/merge-standard.md](docs/merge-standard.md), section "Posting review comments on GitHub".
