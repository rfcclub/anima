# Shared Knowledge

Agents write digests, notes, syntheses and decisions into the colony's shared directory (`~/agora/`, see [Garden System](./garden-system.md)) every day. This page describes how ANIMA makes that material searchable.

## The problem

Only a small curated lexicon used to be searchable. The large majority of the shared directory had no index, so an agent could not find it, and nothing told an agent that it existed. The compiled wiki that should summarise it had not been refreshed in months.

## The index

`src/shared-knowledge/knowledge-index.ts` builds a local SQLite FTS5 index over the **human-written documents** of the shared directory (`.md`, `.markdown`, `.txt`).

- **Incremental.** A file is (re)indexed only when its content hash changes — a touched file with the same bytes is not re-indexed, and an edited file is re-indexed even if its modification time did not move. A file that no longer exists is removed from results.
- **A failed traversal never prunes.** If the shared root or a subdirectory exists but cannot be listed, the walk is recorded as incomplete and the refresh makes no removals at all: an inaccessible directory is not evidence that its documents were deleted, so the last known index and catalog survive.
- **Local only.** The index and its content never leave the machine and are never committed. It lives at `ANIMA_KNOWLEDGE_INDEX` (default `~/.anima/shared-knowledge/index.db`); the shared directory is `ANIMA_KNOWLEDGE_ROOT`, then `AGORA_ROOT`, then `~/agora`.
- **Read-only by construction.** The query operation opens the index with SQLite's `readonly` flag and never touches the shared directory. Two things are deliberately separate: the *request-time reader* (an agent's question) only opens the finished index, and the *refresh job* (`runKnowledgeRefresh` / `startSharedKnowledgeRefreshJob`) walks the directory and updates the index on its own interval. The job is started once by the server composition root (`startServer`); its first tick is immediate, so a fresh install bootstraps `~/.anima/shared-knowledge/` on first start rather than on the first question.

## What is never indexed

Machine output is excluded by an explicit list (`EXCLUDED_KNOWLEDGE_PATTERNS`), instead of being filtered out of results afterwards:

| Category | Examples |
|----------|----------|
| Sidecar and audit logs | `*.log`, `*.jsonl`, `logs/` |
| Run receipts and run state | `*receipt*`, `state/`, `*.json`, `state.json` |
| Cycle output files | `BRIDGE.md`, `MIRROR.md`, `BROADCAST.md`, `SUBSTRATE.md`, `pulse-*/` |
| State databases | `*.db`, `*.db-wal`, `*.db-shm`, `*.sqlite*` |
| Backup copies | `*.bak*`, `*~`, `backups/`, `_archive/` |
| Sentinel files | `.sentinel*`, `*.sentinel`, `*.keep` |
| Never read at all | `.ssh/`, `.gnupg/`, `.anima/`, `node_modules/`, `.git/`, `secrets/`, `credentials/`, `.env*` |

Cleaning up existing machine logs in the shared tree is a separate operational step; this change only guarantees they are never indexed.

## How an agent queries it

One read-only question: a query, an optional source kind and an optional since date.

```ts
queryKnowledge({ index, query: "escalation guard", kind: "hive", since: "2026-01-01", topK: 5 })
```

The result is ranked passages, each cited with its source path, date and author:

```
[notes 2026-02-01 eli] notes/decisions.md
The escalation guard decides tie breaks between the twin sentinels.
```

This runs through the identity runtime's **existing recall path**: the `rag` source of `recall()` is dispatched by `createKnowledgeDispatcher`, and an agent asking its own memory (`combineDirectRecall`) also receives the shared-knowledge passages. A missing or broken index degrades to the agent's own memory — it never becomes an error the agent has to handle.

The optional `kind` and `since` filters travel across the public recall boundary too: the tenant HTTP route (`/identity-runtime/continuity/direct-recall`), the tenant runtime, `AnimaContinuityService.directRecall` and the direct-recall policy all carry them to the reader unchanged. `kind` must be a non-empty string (at most 128 characters) and `since` a real `YYYY-MM-DD` calendar day; anything else — including a well-shaped but unreal day such as `2026-13-01` — is rejected at every boundary (`src/shared-knowledge/calendar.ts`) and in the reader itself, never silently dropped, because dropping the predicate would return exactly the older documents the caller excluded.

A `rag` result whose reader found no passage is not returned at all: direct recall filters an empty result instead of surfacing it as if it were memory.

## The catalog every agent receives

The compiled projection carries a short generated catalog: what each source holds, how many documents, and how fresh it is.

```
## Shared Knowledge

The colony's shared directory is indexed locally (full-text, read-only). Ask it one question and get
ranked passages, each cited with its source file, date and author: `recall` dispatches the `rag`
source for documentation and shared-knowledge queries. Machine logs, run receipts, cycle output,
state databases and backups are deliberately not indexed.

- familia: 12 documents, newest 2026-02-08
- hive: 0 documents, newest no dated document — stale, nothing recent when this catalog was built
- notes: 84 documents, newest 2026-02-11
```

A source whose newest document is older than `staleAfterDays` (default 30) is flagged stale, so an empty or stale source is visible instead of silent. Directories that hold only machine output appear with `0 documents`. A source directory that disappears is forgotten on the next refresh, so the catalog never keeps advertising a `kind` that no longer exists; a host whose shared directory is entirely absent (an unmounted tree) keeps its last catalog rather than emptying it.

The catalog is volatile, so it is appended after the prompt's cache boundary and never perturbs the static prefix hash.

### Local only, by default

A catalog of directory names, counts and dates is source metadata, and recalled passages are document content: both must stay on the machine. They are therefore gated at the recipient boundary (`src/shared-knowledge/boundary.ts`) and fail closed:

| Recipient | Receives catalog / passages |
|-----------|-----------------------------|
| A provider whose base URL is loopback (`127.0.0.0/8`, `localhost`, `[::1]`, `file:`, or a local executable/socket path) | yes |
| Any other provider, or one that does not declare itself local (`Provider.localOnly`) | no |
| A continuity recipient (the joining runtime that talks to the continuity port) | no (fails closed) |
| Any provider or continuity recipient, when the owner sets `ANIMA_SHARED_KNOWLEDGE_SHARE=1` | yes (explicit opt-in) |

`Provider.localOnly` is set by the OpenAI-compatible provider from its base URL; Anthropic is always remote. A host that runs a local model sees the catalog and the passages; a host pointed at a remote API does not, unless the owner deliberately opts in.

The provider check fails closed on an unidentifiable destination: a scheme-less value that does not positively name this machine (`api.openai.com/v1`, `example.com`, a malformed string) is remote, and `0.0.0.0`/`[::]` — which mean "all interfaces", not loopback — are remote too.

A continuity recipient fails closed too. The `RemoteDirectRecallRequest` path exists precisely so a joining runtime can ask a host for passages, and a runtime may join over a network address: the request carries no proof that the recipient runs on this machine. Shared knowledge therefore reaches a continuity recipient (both its direct-recall passages and the catalog appended to its compiled projection) only when the owner sets `ANIMA_SHARED_KNOWLEDGE_SHARE=1`; an unset setting, `0` or any other value withholds it. An agent's own prompt path is separate and does not depend on this gate: its provider is judged by the same positive locality check as above, so a local model on this machine still receives the catalog.

The tenant recall policy is a continuity recipient, not a local agent. A tenant is served by the identity runtime's HTTP listener (bound to every interface by default, with a permissive admission default), so whoever calls it is a joining client on the network. Bruno's `rag` dispatcher is therefore wired through `sharedKnowledgeDispatcherForContinuityRecipient()`: with the opt-in unset it returns an empty result, which the policy drops, so a joined client receives no indexed passages.

The prompt builder itself (`src/agents/prompter.ts`) fails closed independently: it renders the catalog only for a recipient that positively declares itself local (`provider.localOnly === true`) or when the owner opted in. An omitted or unknown recipient gets nothing, so a caller that forgets to gate cannot leak source metadata. A path that pre-gates its own catalog (the continuity services, whose catalog function already fails closed) still passes the same gate: its catalog can only be non-empty when the owner set `ANIMA_SHARED_KNOWLEDGE_SHARE=1`, which this gate honours.

## Non-goals

- No vector embeddings; they are added only if measuring this version shows missed results.
- No file in the shared directory is ever deleted or rewritten.
- Nothing is published outside the machine.
