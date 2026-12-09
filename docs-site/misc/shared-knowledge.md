# Shared Knowledge

Agents write digests, notes, syntheses and decisions into the colony's shared directory (`~/agora/`, see [Garden System](./garden-system.md)) every day. This page describes how ANIMA makes that material searchable.

## The problem

Only a small curated lexicon used to be searchable. The large majority of the shared directory had no index, so an agent could not find it, and nothing told an agent that it existed. The compiled wiki that should summarise it had not been refreshed in months.

## The index

`src/shared-knowledge/knowledge-index.ts` builds a local SQLite FTS5 index over the **human-written documents** of the shared directory (`.md`, `.markdown`, `.txt`).

- **Incremental.** A file is (re)indexed only when its content hash changes — a touched file with the same bytes is not re-indexed, and an edited file is re-indexed even if its modification time did not move. A file that no longer exists is removed from results.
- **Local only.** The index and its content never leave the machine and are never committed. It lives at `ANIMA_KNOWLEDGE_INDEX` (default `~/.anima/shared-knowledge/index.db`); the shared directory is `ANIMA_KNOWLEDGE_ROOT`, then `AGORA_ROOT`, then `~/agora`.
- **Read-only by construction.** The query operation opens the index with SQLite's `readonly` flag and never touches the shared directory.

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

A source whose newest document is older than `staleAfterDays` (default 30) is flagged stale, so an empty or stale source is visible instead of silent. Directories that hold only machine output appear with `0 documents`.

The catalog is volatile, so it is appended after the prompt's cache boundary and never perturbs the static prefix hash.

## Non-goals

- No vector embeddings; they are added only if measuring this version shows missed results.
- No file in the shared directory is ever deleted or rewritten.
- Nothing is published outside the machine.
