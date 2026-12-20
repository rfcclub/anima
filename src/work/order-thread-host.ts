import { redactSecrets } from "./publish-secrets";

/**
 * Host-side handling of review threads for a headless worker (#1130).
 *
 * A headless worker has no `publish` tool, so it cannot reply to or resolve review threads. After its order ends with
 * a new pull request head, the host does it with the same authenticated actions the in-process agents use:
 * - a thread with no worker entry that GitHub marks outdated (the new head changed its code) gets a reply naming the head and is resolved;
 * - any other thread needs an entry in the reply file the worker wrote: `fixed` is replied to and resolved,
 *   `declined` is replied to and left open for the reviewer;
 * - a thread without an entry stays untouched and the order fails naming it.
 * The host never resolves a thread it did not reply to.
 */

export const THREAD_REPLY_FILE = "order-thread-replies.json";
/** The publisher lists each comment body cut to this many characters. */
const LISTED_BODY_CHARS = 500;
export const MAX_THREAD_REPLY_CHARS = 2_000;

export interface ThreadReplyEntry {
  thread: string;
  status: "fixed" | "declined";
  reply: string;
}

export interface HostThread {
  thread: string;
  outdated: boolean;
  /** Database id of the comment a reply goes to (the thread's first comment). */
  commentId: number | null;
  /** Body of the thread's newest comment (as listed, possibly cut), so a reply already posted is not posted again. */
  lastCommentBody?: string;
}

export interface ThreadHostActions {
  /** The unresolved threads of the pull request. */
  list(): Promise<HostThread[]>;
  reply(commentId: number, body: string): Promise<void>;
  resolve(thread: string): Promise<void>;
}

/** The prompt text that tells a headless worker how to answer review threads. */
export function threadReplyContract(replyFile: string): string {
  return `The host replies to and resolves review threads for you; you cannot. After you commit your fix, write the file ${replyFile} as a JSON array with one entry per unresolved thread listed in <review>: {"thread": "<thread id>", "status": "fixed" or "declined", "reply": "<what changed, or why not>"}. A thread whose code your commit changed is handled by the host without an entry. A thread with no entry stays unresolved and fails the order. "declined" posts your reply and leaves the thread open for the reviewer.`;
}

/** Parses the worker's reply file. Entries with an unknown shape are a problem, not silently skipped. */
export function parseThreadReplyFile(text: string): { entries: Map<string, ThreadReplyEntry> } | { problem: string } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { problem: "the reply file is not valid JSON" };
  }
  if (!Array.isArray(data)) return { problem: "the reply file must be a JSON array" };
  const entries = new Map<string, ThreadReplyEntry>();
  for (const [i, item] of data.entries()) {
    const rec = item as Record<string, unknown> | null;
    const thread = typeof rec?.thread === "string" ? rec.thread.trim() : "";
    const reply = typeof rec?.reply === "string" ? rec.reply.trim() : "";
    const status = rec?.status;
    if (!thread) return { problem: `reply file entry ${i} has no thread id` };
    if (status !== "fixed" && status !== "declined") return { problem: `reply file entry ${i} status must be "fixed" or "declined"` };
    if (!reply) return { problem: `reply file entry ${i} has an empty reply` };
    if (reply.length > MAX_THREAD_REPLY_CHARS) return { problem: `reply file entry ${i} reply is over ${MAX_THREAD_REPLY_CHARS} characters` };
    if (entries.has(thread)) return { problem: `reply file names thread ${thread} twice` };
    entries.set(thread, { thread, status, reply });
  }
  return { entries };
}

export type HostThreadResult =
  | { ok: true; resolved: string[]; declined: string[] }
  | { ok: false; reason: string };

/**
 * Handles every unresolved thread of the pull request after the order produced `newHead`. Nothing is posted when a
 * thread has no usable answer, so a retried order does not repeat replies.
 */
export async function hostHandleThreads(input: {
  actions: ThreadHostActions;
  newHead: string;
  /** The reply file's text, or undefined when the worker wrote none. */
  replyFileText: string | undefined;
  /**
   * When true (default) an outdated thread with no entry is answered as already changed in `newHead`. A worker that
   * changed no code sets this false: its reply file must name every thread it answered (#1137).
   */
  autoResolveOutdated?: boolean;
}): Promise<HostThreadResult> {
  const threads = await input.actions.list();
  if (threads.length === 0) return { ok: true, resolved: [], declined: [] };

  let entries = new Map<string, ThreadReplyEntry>();
  let problem: string | undefined;
  if (input.replyFileText !== undefined) {
    const parsed = parseThreadReplyFile(input.replyFileText);
    if ("problem" in parsed) problem = parsed.problem;
    else entries = parsed.entries;
  }

  const plan: Array<{ thread: HostThread; body: string; resolve: boolean }> = [];
  const missing: string[] = [];
  const short = input.newHead.slice(0, 12);
  for (const thread of threads) {
    const entry = entries.get(thread.thread);
    if (!entry && thread.outdated && input.autoResolveOutdated !== false) {
      plan.push({ thread, body: `The code this thread points at was changed in ${short}.`, resolve: true });
      continue;
    }
    if (!entry) {
      missing.push(thread.thread);
      continue;
    }
    plan.push({ thread, body: redactSecrets(entry.reply), resolve: entry.status === "fixed" });
  }
  if (missing.length > 0) {
    const why = problem ? ` (${problem})` : input.replyFileText === undefined ? " (no reply file)" : "";
    return { ok: false, reason: `no reply-file entry for unresolved review thread(s) ${missing.join(", ")}${why}` };
  }
  if (plan.some((p) => p.thread.commentId === null)) {
    return { ok: false, reason: "a review thread has no comment to reply to" };
  }

  const resolved: string[] = [];
  const declined: string[] = [];
  for (const step of plan) {
    // A retry must not post the same reply twice.
    const alreadyReplied = step.thread.lastCommentBody !== undefined && step.thread.lastCommentBody.trim() === step.body.trim().slice(0, LISTED_BODY_CHARS);
    if (!alreadyReplied) await input.actions.reply(step.thread.commentId!, step.body);
    if (step.resolve) {
      await input.actions.resolve(step.thread.thread);
      resolved.push(step.thread.thread);
    } else {
      declined.push(step.thread.thread);
    }
  }
  return { ok: true, resolved, declined };
}

/** Builds the actions over the publisher's `review_threads`, `review_reply` and `review_resolve` (the author's own App). */
export function publisherThreadActions(call: (args: Record<string, unknown>) => Promise<string>): ThreadHostActions {
  const checked = async (args: Record<string, unknown>): Promise<string> => {
    const out = await call(args);
    if (/^\s*Error/i.test(out)) throw new Error(`${String(args.action)} refused: ${out.slice(0, 300)}`);
    return out;
  };
  return {
    async list() {
      const parsed = JSON.parse(await checked({ action: "review_threads" })) as {
        threads?: Array<{ thread?: string; outdated?: boolean; comments?: Array<{ id?: number; body?: string }> }>;
        truncated?: boolean;
      };
      if (parsed.truncated) throw new Error("review threads were truncated; refusing to handle a partial list");
      return (parsed.threads ?? []).flatMap((t) =>
        typeof t.thread === "string"
          ? [{
              thread: t.thread,
              outdated: t.outdated === true,
              commentId: Number.isInteger(t.comments?.[0]?.id) ? t.comments![0]!.id! : null,
              ...(typeof t.comments?.at(-1)?.body === "string" ? { lastCommentBody: t.comments.at(-1)!.body! } : {}),
            }]
          : []);
    },
    async reply(commentId, body) {
      await checked({ action: "review_reply", comment: commentId, body });
    },
    async resolve(thread) {
      await checked({ action: "review_resolve", thread });
    },
  };
}
