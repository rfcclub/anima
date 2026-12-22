/**
 * Shared-knowledge retrieval (local RAG over the colony's shared directory).
 *
 * Agents on other hosts write digests, notes, syntheses and decisions into the
 * colony's shared directory every day. Only a small curated lexicon was
 * searchable; everything else was invisible to an agent. This module builds a
 * local SQLite FTS5 index over the human-written documents of that directory,
 * keeps it current incrementally (content hash + mtime), and answers one
 * read-only question: ranked, cited passages.
 *
 * Machine output is never indexed: sidecar/audit logs, run receipts, cycle
 * output files, state databases, backup copies and sentinel files are excluded
 * by the explicit list below. Indexing also never enters credential
 * directories, run state or private configuration.
 *
 * Local only: the index and its content never leave the machine.
 */

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { isCalendarDay } from "./calendar.ts";

/** A cited passage: where it came from, when and by whom, and the matched text. */
export interface KnowledgePassage {
  /** Path of the source document, relative to the indexed root. */
  path: string;
  /** The source the document belongs to (its top-level directory). */
  source: string;
  /** Document date: frontmatter `date:` when valid, else the file's modification date (UTC day). */
  date: string;
  /** Frontmatter `author:`, or the owning agent for `familia/<agent>/…`, else null. */
  author: string | null;
  /** The matched text, without FTS highlighting markup. */
  snippet: string;
}

export interface KnowledgeSourceFreshness {
  source: string;
  documents: number;
  /** Newest document date in the source, or null when the source holds no dated document. */
  newest: string | null;
  stale: boolean;
}

export interface KnowledgeRefreshResult {
  indexed: number;
  updated: number;
  removed: number;
  unchanged: number;
}

export interface KnowledgeQueryInput {
  index: string;
  query: string;
  /** Restrict to one source (its top-level directory), e.g. `notes`. */
  kind?: string;
  /** Keep documents dated on or after this `YYYY-MM-DD` day. */
  since?: string;
  topK?: number;
}

/** Document extensions the index accepts; everything else is machine output by default. */
const DOCUMENT_EXTENSIONS = [".md", ".markdown", ".txt"];

/**
 * The explicit exclusion list. Each pattern matches a path segment or suffix of
 * a machine-written file (or of a credential/private directory) that must never
 * be indexed. Add a category here instead of slicing it out of results later.
 */
export const EXCLUDED_KNOWLEDGE_PATTERNS: readonly RegExp[] = [
  // Sidecar and audit logs.
  /(?:^|[/\\])[^/\\]*\.log$/i,
  /(?:^|[/\\])[^/\\]*\.jsonl$/i,
  /(?:^|[/\\])logs?[/\\]/i,
  // Run receipts and other run state.
  /(?:^|[/\\])[^/\\]*receipt[^/\\]*$/i,
  /(?:^|[/\\])state[/\\]/i,
  /(?:^|[/\\])[^/\\]*\.state\.json$/i,
  /(?:^|[/\\])state\.json$/i,
  /(?:^|[/\\])[^/\\]*\.json$/i,
  // Cycle output files written by the pulse-anima cycle.
  /(?:^|[/\\])(?:BRIDGE|MIRROR|BROADCAST|SUBSTRATE)\.md$/,
  /(?:^|[/\\])pulse-[^/\\]*[/\\]/i,
  // State databases and their sidecars.
  /(?:^|[/\\])[^/\\]*\.db(?:-wal|-shm)?$/i,
  /(?:^|[/\\])[^/\\]*\.sqlite[^/\\]*$/i,
  // Backup copies.
  /(?:^|[/\\])[^/\\]*\.bak[^/\\]*$/i,
  /(?:^|[/\\])[^/\\]*~$/,
  /(?:^|[/\\])backups?[/\\]/i,
  /(?:^|[/\\])_archive[/\\]/i,
  // Sentinel files.
  /(?:^|[/\\])\.sentinel[^/\\]*$/i,
  /(?:^|[/\\])[^/\\]*\.sentinel$/i,
  /(?:^|[/\\])[^/\\]*\.keep$/i,
  // Credential directories, run state and private configuration: never read.
  /(?:^|[/\\])(?:\.ssh|\.gnupg|\.anima|\.identityRuntime|node_modules|\.git)[/\\]/i,
  /(?:^|[/\\])(?:secrets?|credentials?|private|keys?|tokens?)[/\\]/i,
  /(?:^|[/\\])(?:secrets?|credentials?)[^/\\]*$/i,
  /(?:^|[/\\])\.env[^/\\]*$/i,
];

/** True when a path (relative or absolute) must never be indexed. */
export function isExcludedKnowledgePath(path: string): boolean {
  const normalized = path.split(sep).join("/");
  if (normalized.split("/").some((segment) => segment.startsWith("."))) return true;
  return EXCLUDED_KNOWLEDGE_PATTERNS.some((pattern) => pattern.test(normalized));
}

function isDocumentPath(path: string): boolean {
  if (isExcludedKnowledgePath(path)) return false;
  const lower = path.toLowerCase();
  return DOCUMENT_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

/** Default index location: local machine state, never inside the shared tree or a repository. */
export function defaultKnowledgeIndexPath(env: Record<string, string | undefined> = Bun.env): string {
  return env.ANIMA_KNOWLEDGE_INDEX
    ?? join(env.ANIMA_HOME ?? join(homedir(), ".anima"), "shared-knowledge", "index.db");
}

/** Default shared directory: the colony's `~/agora/`, overridable for fixtures and hosts. */
export function defaultKnowledgeRoot(env: Record<string, string | undefined> = Bun.env): string {
  return env.ANIMA_KNOWLEDGE_ROOT ?? env.AGORA_ROOT ?? join(homedir(), "agora");
}

/** Number of days after which a source with no newer document is flagged stale. */
export const DEFAULT_STALE_AFTER_DAYS = 30;

function openIndex(indexPath: string): Database {
  const db = new Database(indexPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_files (
      path         TEXT PRIMARY KEY,
      source       TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      mtime_ms     INTEGER NOT NULL,
      doc_date     TEXT NOT NULL,
      author       TEXT
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_sources (
      source      TEXT PRIMARY KEY,
      last_seen_ms INTEGER NOT NULL
    )
  `);
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
      content,
      path UNINDEXED,
      source UNINDEXED,
      doc_date UNINDEXED,
      author UNINDEXED,
      ordinal UNINDEXED,
      tokenize = 'unicode61'
    )
  `);
  return db;
}

interface WalkResult {
  documents: string[];
  sources: string[];
  /**
   * False when some directory existed but could not be read. A partial walk is
   * not evidence that its files are gone, so a refresh over it must not prune.
   */
  complete: boolean;
}

function walkDocuments(root: string): WalkResult {
  const found: string[] = [];
  const sources = new Set<string>();
  let complete = true;
  const visit = (directory: string): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      // The directory exists (it was entered) but cannot be listed: the walk is
      // incomplete, never an ordinary empty snapshot.
      complete = false;
      return;
    }
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      const relativePath = relative(root, absolute).split(sep).join("/");
      if (isExcludedKnowledgePath(relativePath)) continue;
      if (entry.isSymbolicLink()) {
        // A link is never followed: it could resolve to a credential directory or
        // a private file outside the shared tree. The file read re-checks too.
        continue;
      }
      if (entry.isDirectory()) {
        // A directory that is itself a machine category (state/, backups/,
        // node_modules/) is neither a source nor entered: nothing inside it can be
        // a document, so it is never read at all, not even listed.
        if (isExcludedKnowledgePath(`${relativePath}/`)) continue;
        // A top-level directory is a source whether or not it holds a document:
        // an empty or machine-only source must be visible in the catalog, not silent.
        if (!relativePath.includes("/")) sources.add(relativePath);
        visit(absolute);
      } else if (entry.isFile() && isDocumentPath(relativePath)) {
        found.push(relativePath);
      }
    }
  };
  visit(root);
  return { documents: found.sort(), sources: [...sources].sort(), complete };
}

/**
 * True when the resolved file lives inside the resolved root. The root itself is
 * not a document. A filesystem root (`/`) already ends in the separator, so
 * appending another one would make every file look outside the tree.
 */
export function isWithinKnowledgeRoot(realRoot: string, realFile: string): boolean {
  if (realFile === realRoot) return false;
  const prefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
  return realFile.startsWith(prefix);
}

/**
 * The path the kernel itself gives an open descriptor, or null when the platform
 * has no descriptor filesystem. Unlike resolving a path again, this names the
 * object that was actually opened, so a component swapped after it was checked
 * cannot disguise where the bytes came from.
 */
function openedFilePath(fd: number): string | null {
  for (const descriptorPath of [`/dev/fd/${fd}`, `/proc/self/fd/${fd}`]) {
    try {
      return realpathSync(descriptorPath);
    } catch {
      // Try the next descriptor filesystem.
    }
  }
  return null;
}

/**
 * Read a document, or return null when it is not a regular file inside the root.
 *
 * The walk only descends real directories and only records real files, but a
 * path component can still be swapped for a symlink between the walk and the
 * read. Opening the path again would follow that swap, so containment is decided
 * by the opened descriptor's own identity, never by a path resolved earlier:
 *
 * - `O_NOFOLLOW` refuses a link swapped in for the final component.
 * - `O_NONBLOCK` keeps the open itself from waiting. A FIFO or a device swapped
 *   in for a document would otherwise block `openSync()` forever before the
 *   regular-file check below could reject it; a non-blocking open of those
 *   returns at once and `fstat` then refuses them. It has no effect on the
 *   regular files this function reads.
 * - The descriptor is then named by the kernel (`/dev/fd`, `/proc/self/fd`), and
 *   that object must live inside the resolved root. A swapped parent component
 *   shows up here as an outside file and is rejected before anything is read.
 *
 * Exported so the race can be exercised deterministically: a test swaps the
 * directory after the walk and before this call, which is exactly the window a
 * writer races.
 *
 * On a platform without a descriptor filesystem the check falls back to
 * resolving the path after the open and requiring both containment and the same
 * identity as the descriptor. That platform (Windows) only creates symlinks with
 * elevated privileges, so the fallback keeps indexing working there.
 */
export function readDocumentWithinRoot(
  root: string,
  relativePath: string,
): { content: string; mtimeMs: number } | null {
  let fd: number | null = null;
  try {
    const realRoot = realpathSync(root);
    // `O_NONBLOCK` is guarded: it exists on POSIX but not on Windows. A failed
    // open for any other reason is handled by the catch below, not here.
    fd = openSync(
      join(root, relativePath),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const opened = openedFilePath(fd);
    if (opened !== null) {
      if (!isWithinKnowledgeRoot(realRoot, opened)) return null;
    } else {
      const realFile = realpathSync(join(root, relativePath));
      if (!isWithinKnowledgeRoot(realRoot, realFile)) return null;
      const resolved = statSync(realFile);
      if (resolved.dev !== stat.dev || resolved.ino !== stat.ino) return null;
    }
    return { content: readFileSync(fd, "utf8"), mtimeMs: Math.floor(stat.mtimeMs) };
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function sourceOf(relativePath: string): string {
  const [first] = relativePath.split("/");
  return relativePath.includes("/") && first ? first : "root";
}

function frontmatter(content: string): Record<string, string> {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return {};
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const pair = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.+?)\s*$/);
    if (pair) fields[pair[1]!.toLowerCase()] = pair[2]!.replace(/^["']|["']$/g, "");
  }
  return fields;
}

function bodyOf(content: string): string {
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
}

function documentDate(fields: Record<string, string>, mtimeMs: number): string {
  const declared = fields.date ?? fields.created ?? fields.updated;
  if (isCalendarDay(declared)) return declared;
  return new Date(mtimeMs).toISOString().slice(0, 10);
}

function documentAuthor(fields: Record<string, string>, relativePath: string): string | null {
  const declared = fields.author;
  if (declared && declared.trim()) return declared.trim();
  const familia = relativePath.match(/^familia\/([^/]+)\//);
  return familia?.[1] ?? null;
}

const CHUNK_TARGET_CHARS = 1_000;

/** Split a document into paragraph-aligned chunks so a hit cites a passage, not the whole file. */
function chunkDocument(body: string): string[] {
  const blocks = body.split(/\r?\n\s*\r?\n/).map((block) => block.trim()).filter(Boolean);
  const chunks: string[] = [];
  let current = "";
  for (const block of blocks) {
    if (current && current.length + block.length + 2 > CHUNK_TARGET_CHARS) {
      chunks.push(current);
      current = block;
    } else {
      current = current ? `${current}\n\n${block}` : block;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/** FTS5 match expression: every distinctive term, OR-joined, each quoted so operators cannot leak in. */
function matchExpression(query: string): string {
  const terms = query
    .split(/[^\p{L}\p{N}_]+/u)
    .map((term) => term.trim())
    .filter((term) => term.length > 1 || /[\p{L}\p{N}]/u.test(term));
  return terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(" OR ");
}

/**
 * Bring the index up to date with the shared directory.
 *
 * Incremental: a file whose content hash is unchanged is not re-indexed (even if
 * its modification time moved), an added or edited file is (re)indexed, and a
 * file that no longer exists is removed from results.
 */
export function refreshKnowledgeIndex(input: { root: string; index: string }): KnowledgeRefreshResult {
  const result: KnowledgeRefreshResult = { indexed: 0, updated: 0, removed: 0, unchanged: 0 };
  if (!existsSync(input.root)) return result;
  try {
    // A fresh home has no `shared-knowledge` directory yet: create the path this
    // index was configured at before SQLite opens it for writing.
    mkdirSync(dirname(input.index), { recursive: true });
  } catch {
    // If we cannot create the parent directory, degrade gracefully: nothing to index.
    return result;
  }
  // Construction can throw (a directory at the index path, an unopenable or
  // corrupt file), so it is guarded on its own: a broken index is a refresh that
  // indexed nothing, never an error the scheduler has to handle. Guarding here
  // also keeps `db` assigned before the `finally` below ever runs.
  let db: Database;
  try {
    db = openIndex(input.index);
  } catch {
    // An unopenable or corrupt index is a no-op refresh: whatever was indexed
    // before stays queryable, and the scheduler never sees a crash.
    return result;
  }
  try {
    const known = new Map(
      (db.prepare("SELECT path, content_hash FROM knowledge_files").all() as Array<{ path: string; content_hash: string }>)
        .map((row) => [row.path, row.content_hash]),
    );
    const deleteChunks = db.prepare("DELETE FROM knowledge_fts WHERE path = ?");
    const deleteFile = db.prepare("DELETE FROM knowledge_files WHERE path = ?");
    const insertChunk = db.prepare(
      "INSERT INTO knowledge_fts (content, path, source, doc_date, author, ordinal) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const insertFile = db.prepare(
      "INSERT INTO knowledge_files (path, source, content_hash, mtime_ms, doc_date, author) VALUES (?, ?, ?, ?, ?, ?)",
    );

    const recordSource = db.prepare(
      "INSERT INTO knowledge_sources (source, last_seen_ms) VALUES (?, ?) " +
      "ON CONFLICT(source) DO UPDATE SET last_seen_ms = excluded.last_seen_ms",
    );
    const walked = walkDocuments(input.root);
    const seenSources = new Set(walked.sources);
    for (const source of walked.sources) recordSource.run(source, Date.now());
    // A source directory that is gone is forgotten: the catalog must not keep
    // telling agents to query a `kind` that no longer exists. A host whose shared
    // directory is absent returns before this point, so an unmounted tree keeps
    // the last catalog instead of emptying it.
    const forgetSource = db.prepare("DELETE FROM knowledge_sources WHERE source = ?");
    if (walked.complete) {
      for (const source of db.prepare("SELECT source FROM knowledge_sources").all() as Array<{ source: string }>) {
        if (!seenSources.has(source.source)) forgetSource.run(source.source);
      }
    }

    const present = new Set<string>();
    // A directory that exists but cannot be listed is not evidence that its files
    // were deleted: refreshing over a partial walk would erase the last known
    // index. Skip the snapshot's removals entirely and keep what was indexed.
    db.transaction(() => {
      for (const relativePath of walked.documents) {
        // Still on disk: an unreadable file must never be pruned as if removed.
        present.add(relativePath);
        const document = readDocumentWithinRoot(input.root, relativePath);
        if (!document) continue;
        const { content, mtimeMs } = document;
        const contentHash = createHash("sha256").update(content).digest("hex");
        const previous = known.get(relativePath);
        if (previous === contentHash) {
          result.unchanged += 1;
          continue;
        }
        const fields = frontmatter(content);
        const source = sourceOf(relativePath);
        const docDate = documentDate(fields, mtimeMs);
        const author = documentAuthor(fields, relativePath);
        deleteChunks.run(relativePath);
        deleteFile.run(relativePath);
        chunkDocument(bodyOf(content)).forEach((chunk, ordinal) => {
          insertChunk.run(chunk, relativePath, source, docDate, author, ordinal);
        });
        insertFile.run(relativePath, source, contentHash, mtimeMs, docDate, author);
        if (previous === undefined) result.indexed += 1;
        else result.updated += 1;
      }
      if (!walked.complete) return;
      for (const path of known.keys()) {
        if (present.has(path)) continue;
        deleteChunks.run(path);
        deleteFile.run(path);
        result.removed += 1;
      }
    })();
    return result;
  } finally {
    db.close();
  }
}

/**
 * Open an existing index strictly read-only, or return null.
 *
 * Construction itself can throw (a directory at the index path, an unopenable or
 * corrupt file), so it is guarded here rather than at each call site: a broken
 * index must degrade to an empty source, never to an error an agent has to
 * handle. The caller owns the returned handle and closes it.
 */
function openReadonlyIndex(indexPath: string): Database | null {
  try {
    return new Database(indexPath, { readonly: true });
  } catch {
    return null;
  }
}

/**
 * The one read-only question an agent asks. Opens the index read-only: it cannot
 * write the index, and it never touches the shared directory at all.
 */
export function queryKnowledge(input: KnowledgeQueryInput): KnowledgePassage[] {
  // Reject an unreal day, never silently drop it: dropping the predicate would
  // return exactly the older documents the caller excluded. Validated before the
  // index is opened, so a bad day is an error even on a missing index.
  if (input.since !== undefined && !isCalendarDay(input.since)) {
    throw new RangeError("since must be a YYYY-MM-DD calendar day");
  }
  const since = input.since;
  if (!existsSync(input.index)) return [];
  const match = matchExpression(input.query);
  if (!match) return [];
  const topK = Math.max(1, Math.min(input.topK ?? 5, 50));
  const clauses = ["knowledge_fts MATCH ?"];
  const parameters: Array<string | number> = [match];
  if (input.kind) {
    clauses.push("source = ?");
    parameters.push(input.kind);
  }
  if (since !== undefined) {
    clauses.push("doc_date >= ?");
    parameters.push(since);
  }
  parameters.push(topK);
  const db = openReadonlyIndex(input.index);
  // A missing or unreadable index is an empty source, never an error an agent has to handle.
  if (!db) return [];
  try {
    const rows = db.prepare(`
      SELECT path, source, doc_date, author, snippet(knowledge_fts, 0, '', '', '…', 24) AS snippet
      FROM knowledge_fts
      WHERE ${clauses.join(" AND ")}
      ORDER BY bm25(knowledge_fts)
      LIMIT ?
    `).all(...parameters) as Array<{ path: string; source: string; doc_date: string; author: string | null; snippet: string }>;
    return rows.map((row) => ({
      path: row.path,
      source: row.source,
      date: row.doc_date,
      author: row.author,
      snippet: row.snippet,
    }));
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/** Per-source freshness, so an empty or stale source is visible instead of silent. */
export function knowledgeCatalog(input: {
  index: string;
  now?: Date;
  staleAfterDays?: number;
}): KnowledgeSourceFreshness[] {
  if (!existsSync(input.index)) return [];
  const staleAfterDays = input.staleAfterDays ?? DEFAULT_STALE_AFTER_DAYS;
  const now = input.now ?? new Date();
  const db = openReadonlyIndex(input.index);
  if (!db) return [];
  try {
    const rows = db.prepare(`
      SELECT source, COUNT(*) AS documents, MAX(doc_date) AS newest
      FROM knowledge_files
      GROUP BY source
    `).all() as Array<{ source: string; documents: number; newest: string | null }>;
    const known = (db.prepare("SELECT source FROM knowledge_sources").all() as Array<{ source: string }>)
      .map((row) => row.source);
    const bySource = new Map(rows.map((row) => [row.source, row]));
    const sources = [...new Set([...known, ...rows.map((row) => row.source)])].sort();
    const floor = new Date(now.getTime() - staleAfterDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    return sources.map((source) => {
      const row = bySource.get(source);
      const newest = row?.newest ?? null;
      return {
        source,
        documents: row?.documents ?? 0,
        newest,
        stale: newest === null || newest < floor,
      };
    });
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/** Longest source label rendered in the catalog; a longer name is cut, never wrapped. */
const CATALOG_SOURCE_MAX_CHARS = 80;

/**
 * A source name as one inert label, never as prompt text.
 *
 * A source is a top-level directory name, so a writer with access to the shared
 * tree controls it — and this catalog is appended to every eligible agent's
 * prompt. Newlines, other control characters and line/paragraph separators are
 * folded to a single space so a name cannot start a new line or a new prompt
 * section, backticks are replaced so the quoted span cannot be closed, and the
 * result is trimmed and length-capped. The name stays visible as data.
 */
function formatCatalogSourceName(source: string): string {
  const folded = source
    // Unicode line/paragraph separators are line breaks to a tokenizer too.
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/`/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  if (!folded) return "(unnamed)";
  const chars = [...folded];
  if (chars.length <= CATALOG_SOURCE_MAX_CHARS) return folded;
  return `${chars.slice(0, CATALOG_SOURCE_MAX_CHARS - 1).join("")}…`;
}

/** The short catalog every agent gets: what exists, how many, how fresh, and how to query it. */
export function formatKnowledgeCatalog(sources: readonly KnowledgeSourceFreshness[]): string {
  if (sources.length === 0) return "";
  const lines = sources.map((entry) => {
    const newest = entry.newest ?? "no dated document";
    const flag = entry.stale ? " — stale, nothing recent when this catalog was built" : "";
    const name = formatCatalogSourceName(entry.source);
    return `- \`${name}\`: ${entry.documents} document${entry.documents === 1 ? "" : "s"}, newest ${newest}${flag}`;
  });
  return [
    "## Shared Knowledge",
    "",
    "The colony's shared directory is indexed locally (full-text, read-only). Ask it one question and get",
    "ranked passages, each cited with its source file, date and author: `recall` dispatches the `rag`",
    "source for documentation and shared-knowledge queries. Machine logs, run receipts, cycle output,",
    "state databases and backups are deliberately not indexed.",
    "",
    ...lines,
  ].join("\n");
}

/** Freshness catalog text for the configured index; empty when nothing is indexed yet. */
export function sharedKnowledgeCatalog(options: {
  index?: string;
  now?: Date;
  staleAfterDays?: number;
} = {}): string {
  return formatKnowledgeCatalog(
    knowledgeCatalog({
      index: options.index ?? defaultKnowledgeIndexPath(),
      now: options.now,
      staleAfterDays: options.staleAfterDays,
    }),
  );
}
