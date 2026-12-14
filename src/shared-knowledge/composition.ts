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
  type KnowledgeQuery,
  type KnowledgeReader,
  type KnowledgeRecallResult,
} from "./recall-source.ts";
import {
  DEFAULT_STALE_AFTER_DAYS,
  defaultKnowledgeIndexPath,
  defaultKnowledgeRoot,
  sharedKnowledgeCatalog,
  type KnowledgePassage,
} from "./knowledge-index.ts";
import {
  sharedKnowledgeMayReachContinuityRecipient,
  sharedKnowledgeMayReachProvider,
} from "./boundary.ts";

export interface SharedKnowledgeComposition {
  reader: KnowledgeReader;
  /** The `rag` dispatch, wired into the identity runtime's existing recall path. */
  dispatcher: (request: KnowledgeQuery) => KnowledgeRecallResult;
  /**
   * The short catalog every agent is told about; empty until something is
   * indexed. Pass the recipient's provider: only a local provider receives it,
   * and a remote one receives nothing.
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

const defaultCompositions = new Map<string, SharedKnowledgeComposition>();

/**
 * The process-wide composition, created on first use. Catalog and reader stay
 * read-only; a host without a shared directory (or without an index) pays
 * nothing, and no file is created by a query or a prompt. Keyed by the
 * configured index path, so a reconfiguration is not masked by the cached one.
 */
export function defaultSharedKnowledgeComposition(): SharedKnowledgeComposition {
  const index = defaultKnowledgeIndexPath();
  let composition = defaultCompositions.get(index);
  if (!composition) {
    composition = createSharedKnowledge({ index });
    defaultCompositions.set(index, composition);
  }
  return composition;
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
 * The catalog a continuity recipient (the joining runtime of one of this
 * machine's own agents) receives. Fail closed: a continuity recipient carries no
 * proof that it runs on this machine, so it receives nothing unless the owner
 * sets `ANIMA_SHARED_KNOWLEDGE_SHARE=1`. An unset setting, `0` or any other
 * value withholds it.
 */
export function sharedKnowledgeCatalogForContinuityRecipient(
  env: Record<string, string | undefined> = Bun.env,
): string {
  if (!sharedKnowledgeMayReachContinuityRecipient(env)) return "";
  try {
    return defaultSharedKnowledgeComposition().catalog({ localOnly: true });
  } catch {
    return "";
  }
}

/**
 * The shared-knowledge passages a continuity recall may return to the joining
 * runtime. Withheld by default, for the same reason as the catalog: the owner
 * must set `ANIMA_SHARED_KNOWLEDGE_SHARE=1` explicitly for passages to cross to
 * it; an unset setting, `0` or any other value keeps them on this machine.
 */
export function sharedKnowledgeReaderForContinuityRecipient(
  env: Record<string, string | undefined> = Bun.env,
): (request: {
  query: string;
  kind?: string;
  since?: string;
}) => KnowledgePassage[] {
  if (!sharedKnowledgeMayReachContinuityRecipient(env)) return () => [];
  const composition = defaultSharedKnowledgeComposition();
  return (request) => composition.reader(request);
}

/**
 * The `rag` dispatcher a *tenant* recall path may use. A tenant is served over
 * the identity runtime's HTTP listener (bound to every interface by default), so
 * its caller is a joining runtime, not this machine: the same fail-closed
 * continuity boundary applies. Withheld unless the owner set
 * `ANIMA_SHARED_KNOWLEDGE_SHARE=1`; the withheld dispatcher returns an empty
 * result, which the recall policy drops rather than surfacing as memory.
 */
export function sharedKnowledgeDispatcherForContinuityRecipient(
  env: Record<string, string | undefined> = Bun.env,
): (request: KnowledgeQuery) => KnowledgeRecallResult {
  if (!sharedKnowledgeMayReachContinuityRecipient(env)) {
    return () => ({ source: "rag", content: "" });
  }
  return defaultSharedKnowledgeComposition().dispatcher;
}
