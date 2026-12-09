/**
 * The `rag` dispatch of the existing recall path, backed by the local
 * shared-knowledge index. Read-only by construction: the reader may refresh the
 * index incrementally (that writes only the local index file, never the shared
 * directory), and it never returns anything but ranked, cited passages.
 */

import type { RecallResult } from "../../packages/identity-runtime/src/bruno-recall-policy.ts";
import {
  defaultKnowledgeIndexPath,
  defaultKnowledgeRoot,
  queryKnowledge,
  refreshKnowledgeIndex,
  type KnowledgePassage,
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

export function createKnowledgeReader(options: {
  root?: string;
  index?: string;
  /** Refresh the index incrementally before answering; defaults on. */
  refresh?: boolean;
  topK?: number;
} = {}): KnowledgeReader {
  const root = options.root ?? defaultKnowledgeRoot();
  const index = options.index ?? defaultKnowledgeIndexPath();
  return (query) => {
    if (options.refresh !== false) {
      try {
        refreshKnowledgeIndex({ root, index });
      } catch {
        // An unwritable index degrades to the last successfully built one.
      }
    }
    return queryKnowledge({ index, ...query, topK: options.topK });
  };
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
): (query: string) => RecallResult {
  return (query) => ({
    source: "rag",
    content: formatKnowledgePassages(reader({ query })),
  });
}
