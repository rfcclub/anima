/**
 * The `rag` dispatch of the existing recall path, backed by the local
 * shared-knowledge index.
 *
 * Two things are deliberately separate:
 * - the request-time reader, which only opens the finished index read-only and
 *   never walks the shared directory or writes SQLite before answering; and
 * - the bounded refresh job (`runKnowledgeRefresh` / `startKnowledgeRefreshJob`),
 *   which walks the directory and updates the index on its own schedule.
 *
 * A query may carry an optional source kind and an optional since date; both are
 * validated before they reach SQLite.
 */

import {
  defaultKnowledgeIndexPath,
  defaultKnowledgeRoot,
  queryKnowledge,
  refreshKnowledgeIndex,
  type KnowledgePassage,
  type KnowledgeRefreshResult,
} from "./knowledge-index.ts";

/** One read-only question over the shared knowledge: a query, an optional source kind and an optional since date. */
export interface KnowledgeQuery {
  query: string;
  /** Restrict to one source (its top-level directory), e.g. `notes`. */
  kind?: string;
  /** Keep documents dated on or after this `YYYY-MM-DD` day. */
  since?: string;
}

export type KnowledgeReader = (query: KnowledgeQuery) => KnowledgePassage[];

/**
 * The shape the existing recall path dispatches: a `{source, content}` result.
 * Declared structurally here so this module never imports the identity runtime
 * package (the package imports *this* module for one agent's `rag` source, and a
 * round trip would be a cycle).
 */
export interface KnowledgeRecallResult {
  source: "rag";
  content: string;
}

/**
 * The request-time reader. It never refreshes: an agent's recall question reads
 * the index as the refresh job last left it, and cannot write to it or traverse
 * the shared directory.
 */
export function createKnowledgeReader(options: {
  root?: string;
  index?: string;
  topK?: number;
} = {}): KnowledgeReader {
  const index = options.index ?? defaultKnowledgeIndexPath();
  return (query) => queryKnowledge({ index, ...query, topK: options.topK });
}

/** The bounded refresh job: walks the shared directory and brings the index up to date. */
export function runKnowledgeRefresh(options: {
  root?: string;
  index?: string;
} = {}): KnowledgeRefreshResult {
  return refreshKnowledgeIndex({
    root: options.root ?? defaultKnowledgeRoot(),
    index: options.index ?? defaultKnowledgeIndexPath(),
  });
}

export interface KnowledgeRefreshJobOptions {
  root?: string;
  index?: string;
  /** How often to refresh; defaults to every 30 minutes. */
  intervalMs?: number;
  /** Called with the job result; a failure is the caller's to log, never fatal. */
  onResult?: (result: KnowledgeRefreshResult) => void;
}

const DEFAULT_REFRESH_INTERVAL_MS = 30 * 60 * 1000;

/**
 * Run the refresh job on its own interval (not on any request). The first run is
 * immediate, so a fresh install bootstraps the index without waiting a period.
 * The timer is unref'd so it never keeps a process alive by itself.
 */
export function startKnowledgeRefreshJob(options: KnowledgeRefreshJobOptions = {}): { stop(): void } {
  const tick = (): void => {
    try {
      options.onResult?.(runKnowledgeRefresh(options));
    } catch {
      // A failed refresh leaves the last successfully built index in place.
    }
  };
  tick();
  const timer = setInterval(tick, options.intervalMs ?? DEFAULT_REFRESH_INTERVAL_MS);
  (timer as { unref?: () => void }).unref?.();
  return { stop: () => clearInterval(timer) };
}

/** Render passages as cited text: source path, date and author travel with every hit. */
export function formatKnowledgePassages(passages: readonly KnowledgePassage[]): string {
  return passages
    .map((passage) => {
      const author = passage.author ?? "unknown author";
      return `[${passage.source} ${passage.date} ${author}] ${passage.path}\n${passage.snippet}`;
    })
    .join("\n\n");
}

/** The `rag` dispatcher the recall path uses when a knowledge reader is configured. */
export function createKnowledgeDispatcher(
  reader: KnowledgeReader,
): (request: KnowledgeQuery) => KnowledgeRecallResult {
  return (request) => ({
    source: "rag",
    content: formatKnowledgePassages(reader(request)),
  });
}
