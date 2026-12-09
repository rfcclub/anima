/**
 * Production composition for shared knowledge. One reader, one catalog and one
 * bounded refresh job, built from local configuration only; the index never
 * leaves the machine and is never committed.
 *
 * The reader and the catalog are read-only: neither walks the shared directory
 * nor writes SQLite. The refresh job does that on its own interval.
 */

import {
  createKnowledgeDispatcher,
  createKnowledgeReader,
  runKnowledgeRefresh,
  startKnowledgeRefreshJob,
  type KnowledgeReader,
} from "./recall-source.ts";
import {
  DEFAULT_STALE_AFTER_DAYS,
  defaultKnowledgeIndexPath,
  defaultKnowledgeRoot,
  sharedKnowledgeCatalog,
  type KnowledgePassage,
} from "./knowledge-index.ts";
import {
  sharedKnowledgeMayReachProvider,
  sharedKnowledgeMayReachRemoteRecipient,
} from "./boundary.ts";
import type { RecallResult } from "../../packages/identity-runtime/src/bruno-recall-policy.ts";

export interface SharedKnowledgeComposition {
  reader: KnowledgeReader;
  /** The `rag` dispatch, wired into the identity runtime's existing recall path. */
  dispatcher: (request: { query: string; kind?: string; since?: string }) => RecallResult;
  /**
   * The short catalog every agent is told about; empty until something is
   * indexed. Pass the recipient's provider: by default only a local provider
   * receives it, and a remote one receives nothing.
   */
  catalog: (provider?: { localOnly?: boolean }) => string;
  /** Run the bounded refresh job once, on this process's own schedule. */
  refresh: () => void;
}

export function createSharedKnowledge(options: {
  root?: string;
  index?: string;
  staleAfterDays?: number;
} = {}): SharedKnowledgeComposition {
  const root = options.root ?? defaultKnowledgeRoot();
  const index = options.index ?? defaultKnowledgeIndexPath();
  const staleAfterDays = options.staleAfterDays ?? DEFAULT_STALE_AFTER_DAYS;
  const reader = createKnowledgeReader({ index });
  return {
    reader,
    dispatcher: createKnowledgeDispatcher(reader),
    catalog: (provider) => {
      // A remote recipient gets no catalog at all: directory names, document
      // counts and dates are source metadata that must not leave the machine.
      if (!sharedKnowledgeMayReachProvider(provider)) return "";
      return sharedKnowledgeCatalog({ index, staleAfterDays });
    },
    refresh: () => {
      runKnowledgeRefresh({ root, index });
    },
  };
}

let defaultComposition: SharedKnowledgeComposition | undefined;

/**
 * The process-wide composition, created on first use. Catalog and reader stay
 * read-only; a host without a shared directory (or without an index) pays
 * nothing, and no file is created by a query or a prompt.
 */
export function defaultSharedKnowledgeComposition(): SharedKnowledgeComposition {
  defaultComposition ??= createSharedKnowledge();
  return defaultComposition;
}

/**
 * The catalog as a prompt string for one recipient, safe to call from any
 * prompt-building path. A remote provider of a host without an index gets "".
 */
export function sharedKnowledgeCatalogText(provider?: { localOnly?: boolean }): string {
  try {
    return defaultSharedKnowledgeComposition().catalog(provider);
  } catch {
    return "";
  }
}

/**
 * The refresh job for the process. Started once by the server composition root;
 * a test or a CLI that never starts it simply reads whatever index exists.
 */
export function startSharedKnowledgeRefreshJob(options: {
  intervalMs?: number;
  onResult?: (result: { indexed: number; updated: number; removed: number; unchanged: number }) => void;
} = {}): { stop(): void } {
  return startKnowledgeRefreshJob(options);
}

/**
 * The catalog for a continuity recipient: a joining runtime on another host. It
 * receives the catalog only when the owner opted in with
 * `ANIMA_SHARED_KNOWLEDGE_SHARE=1`; the default is no source metadata.
 */
export function sharedKnowledgeCatalogForRemoteRecipient(
  env: Record<string, string | undefined> = Bun.env,
): string {
  if (!sharedKnowledgeMayReachRemoteRecipient(env)) return "";
  try {
    return defaultSharedKnowledgeComposition().catalog({ localOnly: true });
  } catch {
    return "";
  }
}

/**
 * The shared-knowledge passages a continuity recall may return to the joining
 * runtime. The default is none: a remote recipient receives neither passages nor
 * source metadata unless the owner opted in with `ANIMA_SHARED_KNOWLEDGE_SHARE=1`.
 */
export function sharedKnowledgeReaderForRemoteRecipient(
  env: Record<string, string | undefined> = Bun.env,
): (request: {
  query: string;
  kind?: string;
  since?: string;
}) => KnowledgePassage[] {
  if (!sharedKnowledgeMayReachRemoteRecipient(env)) return () => [];
  const composition = defaultSharedKnowledgeComposition();
  return (request) => composition.reader(request);
}
