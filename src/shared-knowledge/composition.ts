/**
 * Production composition for shared knowledge. One reader and one catalog,
 * built from local configuration only; the index never leaves the machine and
 * is never committed.
 */

import {
  createKnowledgeDispatcher,
  createKnowledgeReader,
  type KnowledgeReader,
} from "./recall-source.ts";
import {
  DEFAULT_STALE_AFTER_DAYS,
  defaultKnowledgeIndexPath,
  defaultKnowledgeRoot,
  refreshKnowledgeIndex,
  sharedKnowledgeCatalog,
} from "./knowledge-index.ts";
import type { RecallResult } from "../../packages/identity-runtime/src/bruno-recall-policy.ts";

export interface SharedKnowledgeComposition {
  reader: KnowledgeReader;
  /** The `rag` dispatch, wired into the identity runtime's existing recall path. */
  dispatcher: (query: string) => RecallResult;
  /** The short catalog every agent is told about; empty until something is indexed. */
  catalog: () => string;
}

export function createSharedKnowledge(options: {
  root?: string;
  index?: string;
  staleAfterDays?: number;
} = {}): SharedKnowledgeComposition {
  const root = options.root ?? defaultKnowledgeRoot();
  const index = options.index ?? defaultKnowledgeIndexPath();
  const staleAfterDays = options.staleAfterDays ?? DEFAULT_STALE_AFTER_DAYS;
  const reader = createKnowledgeReader({ root, index });
  return {
    reader,
    dispatcher: createKnowledgeDispatcher(reader),
    catalog: () => {
      try {
        // Refresh so the catalog's freshness reflects the shared directory as it is now.
        refreshKnowledgeIndex({ root, index });
        return sharedKnowledgeCatalog({ index, staleAfterDays });
      } catch {
        return "";
      }
    },
  };
}

let defaultComposition: SharedKnowledgeComposition | undefined;

/**
 * The process-wide composition, created on first use. Catalog and reader stay
 * lazy, so a host without a shared directory (or without an index) pays
 * nothing and no file is created until an agent actually queries.
 */
export function defaultSharedKnowledgeComposition(): SharedKnowledgeComposition {
  defaultComposition ??= createSharedKnowledge();
  return defaultComposition;
}

/**
 * The catalog as a prompt string, safe to call from any prompt-building path.
 * A host without a shared directory, or without an index, gets an empty string.
 */
export function sharedKnowledgeCatalogText(): string {
  try {
    return defaultSharedKnowledgeComposition().catalog();
  } catch {
    return "";
  }
}
