/** One unresolved review thread, reduced to what an agent needs to act on it. */
export interface UnresolvedThread {
  /** GitHub's id of the thread; the reply file names a thread by it. */
  id?: string;
  path: string;
  line: number | null;
  author: string;
  body: string;
  /** The thread's last comments, used to tell new feedback from feedback an earlier order was already given. */
  latest?: ReadonlyArray<{ author: string; createdAt: string }>;
}

const MAX_THREADS = 25;
const MAX_BODY_CHARS = 8_000;

/**
 * Formats the unresolved review threads of a pull request as the review part of a working prompt. Empty when there
 * are none. The list and each body are capped; the text says when something was cut.
 */
export function formatUnresolvedThreads(threads: readonly UnresolvedThread[]): string {
  if (threads.length === 0) return "";
  const lines = [`Unresolved review threads (${threads.length}):`];
  for (const thread of threads.slice(0, MAX_THREADS)) {
    const where = thread.line === null ? thread.path : `${thread.path}:${thread.line}`;
    const body = thread.body.slice(0, MAX_BODY_CHARS);
    const cut = thread.body.length > body.length ? "\n[comment truncated]" : "";
    const tag = thread.id ? ` [thread ${thread.id}]` : "";
    lines.push(`- ${where}${tag} (${thread.author}):\n${body}${cut}`);
  }
  if (threads.length > MAX_THREADS) lines.push(`[thread list truncated: ${threads.length - MAX_THREADS} more]`);
  return lines.join("\n");
}
