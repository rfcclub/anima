/**
 * Stop records, trusted checkpoints and the continuation gate (rfcclub/anima#238, cartridge-worker-dispatch,
 * slice 5: AC-8, AC-9, AC-10).
 *
 * Every session end leaves a stop record: the stop cause, whether cessation was proven (and which check failed when
 * it was not), and the head, status and evidence, each a value or explicitly `unknown`, `unavailable` or
 * `untrusted`. A record is a trusted checkpoint only when cessation is proven, the lease and generation still hold
 * and the tree reads succeed under the sandboxed tree-git. Nothing here invents a cause or a checkpoint: a session
 * a host crash left open is recorded as interrupted with what is unknown.
 */

import { join } from "node:path";
import { isHostGeneratedStatusPath } from "./generated-excludes";
import { isGeneratedPath } from "./publish-checks";
import type { SessionRecord, StopRecord, WorkEvent, WorkRecord, WorkStore } from "./store";

/** Read-only git on a work tree; throws when the command fails. Production: `readTreeGit` (sandboxed, neutral). */
export type TreeRead = (tree: string, args: string[]) => string;

export interface StopInput {
  work: WorkRecord;
  session: SessionRecord;
  adapter: string;
  stopCause: string;
  cessation: "proven" | "unproven";
  /** The check that failed when cessation is unproven. */
  cessationCheck?: string;
  leaseHeld: boolean;
  generationCurrent: boolean;
}

/** Evidence is validated in slice 6; until then a record carries none. */
const NO_EVIDENCE = "unavailable";

const HEAD_ARGS = ["rev-parse", "HEAD"];
/**
 * The raw status a stop record keeps, matching the normal-continuation contract on master. Git does not report
 * ignored files here; no assertion is made about ignored files appearing or changing between stops.
 */
const STATUS_ARGS = ["status", "--porcelain", "--untracked-files=all"];

const treeOf = (work: WorkRecord) => join(work.root, "tree");

/**
 * The HEAD of a work's tree when a session is reserved (rfcclub/anima#776): the baseline an automatic budget grant is
 * proven against. Read-only and fail-closed: an unreadable or malformed HEAD is `null`, which proves nothing.
 */
export function readWorkHead(read: TreeRead, work: WorkRecord): string | null {
  try {
    const head = read(treeOf(work), HEAD_ARGS).trim();
    return /^[0-9a-f]{40}$/i.test(head) ? head : null;
  } catch {
    return null;
  }
}

export function createStopRecorder(deps: { store: WorkStore; read: TreeRead }): (input: StopInput) => StopRecord {
  return (input) => {
    const base = {
      sessionId: input.session.sessionId,
      workId: input.work.workId,
      adapter: input.adapter,
      stopCause: input.stopCause,
      cessation: input.cessation,
      cessationCheck: input.cessation === "proven" ? null : input.cessationCheck ?? "unspecified",
      evidence: NO_EVIDENCE,
      interrupted: false,
    };
    // Without proven cessation and the fence, whatever the tree shows may still change or is not ours to take.
    if (input.cessation !== "proven" || !input.leaseHeld || !input.generationCurrent) {
      return deps.store.recordStop({ ...base, head: "untrusted", status: "untrusted", trusted: false });
    }
    let head: string;
    let status: string;
    try {
      head = deps.read(treeOf(input.work), HEAD_ARGS).trim();
      // The raw status is the checkpoint (anima#711): host-generated paths are filtered only on the explicit
      // operator paths (recovery and retry), never in the normal continuation gate.
      status = deps.read(treeOf(input.work), STATUS_ARGS);
    } catch {
      return deps.store.recordStop({ ...base, head: "unavailable", status: "unavailable", trusted: false });
    }
    return deps.store.recordStop({ ...base, head, status, trusted: true });
  };
}

/**
 * After a host crash and `recoverOpenSessions`: an interrupted record for each recovered session that has none,
 * with nothing observed. A work whose session ran an external adapter blocks until an explicit recovery; adapter #0
 * keeps today's step reconciliation (Owner chose A, Telegram 21546). Returns the records written.
 */
export function recordInterruptedStops(store: WorkStore): StopRecord[] {
  const written: StopRecord[] = [];
  for (const session of store.unrecordedEndedSessions()) {
    const adapter = store.sessionAdapter(session.sessionId) ?? "loop";
    const block = adapter !== "loop"
      ? `session ${session.no} interrupted by a host crash: no trusted checkpoint, explicit recovery needed`
      : null;
    written.push(store.recordInterruptedStop({
      sessionId: session.sessionId,
      workId: session.workId,
      adapter,
      stopCause: "unknown",
      cessation: "unproven",
      cessationCheck: "host-crash",
      head: "unknown",
      status: "unknown",
      evidence: "unknown",
      trusted: false,
      interrupted: true,
    }, block));
  }
  return written;
}

/** The store reads the continuation check needs; `WorkStore` and a narrowed dependency both satisfy it. */
export interface ContinuationReads {
  latestEndedSession(workId: string): SessionRecord | null;
  getStop(sessionId: string): StopRecord | null;
  listEvents(workId: string): WorkEvent[];
}

/** Whether a new session may start on the work's tree (AC-10). */
export function checkContinuation(
  store: ContinuationReads, work: WorkRecord, read: TreeRead,
): { ok: true } | { ok: false; reason: string } {
  const session = store.latestEndedSession(work.workId);
  if (!session) return { ok: true };
  const latest = store.getStop(session.sessionId);
  if (!latest) return { ok: false, reason: `recovery needed: session ${session.no} ended with no stop record` };
  if (!latest.trusted) {
    return { ok: false, reason: `recovery needed: session stop has no trusted checkpoint (${latest.interrupted ? "interrupted" : latest.stopCause})` };
  }
  let head: string;
  let status: string;
  try {
    head = read(treeOf(work), HEAD_ARGS).trim();
    status = read(treeOf(work), STATUS_ARGS);
  } catch {
    return { ok: false, reason: "recovery needed: the work tree cannot be read" };
  }
  if (head === latest.head && status === latest.status) return { ok: true };
  // A limit stop is followed by a host checkpoint commit on the work branch (#682): the tree is then clean at a
  // head the stop record predates. Only a checkpoint recorded for this session and naming this head counts, and only
  // when the head actually moved off the stop record's head: a checkpoint always commits on the branch tip, so a
  // record naming the head the stop already holds adopted nothing. Accepting it would let a tree that lost its change
  // pass as checkpointed and would let the same session be checkpointed twice (rfcclub/anima#682).
  // Only unchanged, untracked generated entries may be left behind by this checkpoint. Tracked paths remain work.
  if (head !== latest.head && cleanExceptExcluded(status) &&
      excludedStatus(status) === excludedStatus(latest.status) && checkpointedHead(store, work, latest.sessionId) === head) {
    if (checkedOutWorkHead(read, work, head)) return { ok: true };
    return { ok: false, reason: "recovery needed: the checkpoint is not the checked-out work branch head" };
  }
  if (head !== latest.head) return { ok: false, reason: `recovery needed: the tree head ${head} does not match the checkpoint ${latest.head}` };
  if (status !== latest.status) {
    return { ok: false, reason: "recovery needed: the tree status does not match the checkpoint" };
  }
  return { ok: true };
}

/**
 * Whether one porcelain status line may be left behind: blank, an ignored path in an older stop, or an untracked
 * host-generated path. Tracked entries remain work even when their names look generated.
 */
export function isExcludedStatusLine(line: string): boolean {
  const text = line.trim();
  if (text === "") return true;
  if (text.startsWith("!! ")) return true;
  if (!text.startsWith("?? ")) return false;
  const path = text.slice(3).trim();
  return isGeneratedPath(path) || isHostGeneratedStatusPath(path);
}

/** Preserve the raw excluded entries from the stop, including order and spelling. */
function excludedStatus(status: string): string {
  return status.split("\n").filter((line) => line.trim() !== "" && isExcludedStatusLine(line)).join("\n");
}

/**
 * True when a porcelain status holds no lost work: only ignored paths, generated files and blank lines. A checkpoint
 * commit leaves the excluded ones behind, so they must not refuse the continuation that follows it.
 */
export function cleanExceptExcluded(status: string): boolean {
  return status.split("\n").every(isExcludedStatusLine);
}

/** Written before the host checkpoint moves the branch, so an interrupted adoption can be reconciled or refused. */
export const LIMIT_CHECKPOINT_PENDING = "limit-checkpoint-pending";
/** Written after checkpoint adoption and index reset; legacy events may have been written before the reset. */
export const LIMIT_CHECKPOINT = "limit-checkpoint";
/**
 * Written when the host refused the checkpoint before it committed anything (a secret, a denied path, a broken tree):
 * the pending record is then closed, so a reconciliation does not mistake the untouched branch for a lost adoption.
 */
export const LIMIT_CHECKPOINT_REFUSED = "limit-checkpoint-refused";
/**
 * Written once the checkpoint commit exists and before the work branch is moved to it: durable proof that the commit
 * was created. Reconciliation still requires that exact commit as the current checked-out work branch head.
 */
export const LIMIT_CHECKPOINT_COMMITTING = "limit-checkpoint-committing";

/** The last event of `kind` for a work, or undefined. */
function lastEvent(store: WorkStore, workId: string, kind: string) {
  return store.listEvents(workId).filter((event) => event.kind === kind).at(-1);
}

/** The block a consumer writes when the checkpoint commit could not be recorded. Reconcilable, never an operator block. */
export const LIMIT_UNRECORDED_BLOCK = "limit checkpoint adoption unrecorded: the checkpoint could not be recorded";
/** Blocks written by this checkpoint path can be lifted only after branch and index/worktree proof. */
const CHECKPOINT_RECOVERY_BLOCK = /^limit checkpoint adoption (?:unrecorded|incomplete): /;

/**
 * Finish or refuse an adoption a previous host process could not record (rfcclub/anima#682).
 *
 * The checked-out work branch must still point at the matching committing SHA, and current status must match the
 * post-reset shape. Legacy completion events may precede reset, so they are not trusted without this check. A
 * continuation already granted for the same session is final and is not granted again.
 */
export function reconcileLimitCheckpoints(store: WorkStore, read: TreeRead, only?: string): {
  adopted: string[]; refused: string[];
} {
  const adopted: string[] = [];
  const refused: string[] = [];
  for (const work of store.listWorks().filter((candidate) => only === undefined || candidate.workId === only)) {
    const pending = lastEvent(store, work.workId, LIMIT_CHECKPOINT_PENDING);
    if (!pending) continue;
    const recorded = lastEvent(store, work.workId, LIMIT_CHECKPOINT);
    // A refusal the consumer already recorded is final: nothing was committed, so there is no adoption to finish and
    // the work keeps the refusal's own block reason (rfcclub/anima#682).
    const refusal = lastEvent(store, work.workId, LIMIT_CHECKPOINT_REFUSED);
    if (refusal && refusal.seq > pending.seq) continue;
    if (work.state === "accepted") continue;
    const detail = pending.detail as { sessionId?: unknown; expectedOldHead?: unknown; stopCause?: unknown } | null;
    const sessionId = typeof detail?.sessionId === "string" ? detail.sessionId : undefined;
    const expectedOldHead = typeof detail?.expectedOldHead === "string" ? detail.expectedOldHead : undefined;
    const stopCause = typeof detail?.stopCause === "string" ? detail.stopCause : "deadline";
    if (!sessionId || !expectedOldHead) {
      if (work.state !== "blocked") store.setState(work.workId, "blocked", `${LIMIT_UNRECORDED_BLOCK} (the record is incomplete)`);
      refused.push(work.workId);
      continue;
    }
    const completed = recorded && recorded.seq > pending.seq ? recorded : undefined;
    const alreadyContinued = store.listEvents(work.workId).some((event) => event.kind === "limit-continuation" &&
      event.seq > pending.seq && (event.detail as { sessionId?: unknown } | null)?.sessionId === sessionId);
    if (completed && alreadyContinued && (work.state !== "blocked" || !CHECKPOINT_RECOVERY_BLOCK.test(work.blockedReason ?? ""))) continue;
    let head: string;
    try {
      head = read(treeOf(work), HEAD_ARGS).trim();
      if (!checkedOutWorkHead(read, work, head)) {
        throw new Error("work branch not checked out");
      }
    } catch {
      if (work.state !== "blocked") {
        store.setState(work.workId, "blocked", `${LIMIT_UNRECORDED_BLOCK} (the work tree cannot be read)`);
      }
      refused.push(work.workId);
      continue;
    }
    // COMMITTING means the object exists, not that update-ref happened. It counts only when that exact commit is
    // still the checked-out work branch HEAD. A descendant could itself have removed checkpointed work.
    const committing = lastEvent(store, work.workId, LIMIT_CHECKPOINT_COMMITTING);
    const committingDetail = committing && committing.seq > pending.seq
      ? committing.detail as { sha?: unknown; sessionId?: unknown } | null : null;
    const committedSha = committingDetail?.sessionId === sessionId && typeof committingDetail.sha === "string"
      ? committingDetail.sha : undefined;
    if (!committedSha || committedSha === expectedOldHead) {
      if (work.state !== "blocked") {
        const reason = head === expectedOldHead ? "the work branch did not move" : "matching checkpoint proof is unavailable";
        store.setState(work.workId, "blocked", `${LIMIT_UNRECORDED_BLOCK} (${reason})`);
      }
      refused.push(work.workId);
      continue;
    }
    // A different tip, even a descendant, may have discarded the checkpoint's contents. Do not infer its safety.
    if (committedSha !== head) {
      if (work.state !== "blocked") {
        store.setState(work.workId, "blocked", `${LIMIT_UNRECORDED_BLOCK} (the recorded commit is not the current work branch head)`);
      }
      refused.push(work.workId);
      continue;
    }
    const stop = store.getStop(sessionId);
    const completedDetail = completed?.detail as { sha?: unknown; sessionId?: unknown } | null | undefined;
    if (!stop?.trusted || stop.workId !== work.workId || stop.head !== expectedOldHead ||
        (completed && (completedDetail?.sha !== head || completedDetail?.sessionId !== sessionId))) {
      if (work.state !== "blocked") store.setState(work.workId, "blocked", `${LIMIT_UNRECORDED_BLOCK} (the stop or completion proof does not match)`);
      refused.push(work.workId);
      continue;
    }
    try {
      const status = read(treeOf(work), STATUS_ARGS);
      if (!cleanExceptExcluded(status) || excludedStatus(status) !== excludedStatus(stop.status)) throw new Error("index or worktree differs");
    } catch {
      if (work.state !== "blocked" || CHECKPOINT_RECOVERY_BLOCK.test(work.blockedReason ?? "")) {
        store.setState(work.workId, "blocked", `${LIMIT_UNRECORDED_BLOCK} (index or worktree not verified; manual intervention required)`);
      }
      refused.push(work.workId);
      continue;
    }
    if (work.state === "blocked" && !CHECKPOINT_RECOVERY_BLOCK.test(work.blockedReason ?? "")) {
      refused.push(work.workId);
      continue;
    }
    if (alreadyContinued && !completed) {
      if (work.state !== "blocked") store.setState(work.workId, "blocked", `${LIMIT_UNRECORDED_BLOCK} (continuation lacks completion proof)`);
      refused.push(work.workId);
      continue;
    }
    if (!completed) store.appendEvent(work.workId, LIMIT_CHECKPOINT, { sha: head, sessionId, stopCause });
    // The work is now continued exactly as the consumer would have: the checkpoint names its own head, so the
    // continuation predicate sees a clean tree at a head the stop record predates. A block written for this very
    // gap (the consumer could not record the adoption) is lifted first; any other block keeps its reason.
    if (work.state === "blocked") store.setState(work.workId, "checkpointed");
    if (!alreadyContinued && !store.continueAfterLimit({ workId: work.workId, root: work.root, generation: work.generation,
      sessionId, jobType: "start-work", state: "checkpointed" })) {
      // The work keeps the checkpoint; recovery or the dispatcher's blocked path owns it from here.
      if (store.getWork(work.workId)?.state !== "blocked") store.setState(work.workId, "blocked", LIMIT_UNRECORDED_BLOCK);
      refused.push(work.workId);
      continue;
    }
    adopted.push(work.workId);
  }
  return { adopted, refused };
}

/** A detached HEAD or another branch at the same commit is not the work branch. */
function checkedOutWorkHead(read: TreeRead, work: WorkRecord, head: string): boolean {
  try {
    const name = `refs/heads/${work.branch}`;
    return read(treeOf(work), ["symbolic-ref", "--quiet", "HEAD"]).trim() === name &&
      read(treeOf(work), ["rev-parse", "--verify", `${name}^{commit}`]).trim() === head;
  } catch {
    return false;
  }
}

/** The head of the latest `limit-checkpoint` event of this work when it was recorded for `sessionId`, else undefined. */
function checkpointedHead(store: Pick<WorkStore, "listEvents">, work: WorkRecord, sessionId: string): string | undefined {
  const detail = store.listEvents(work.workId).filter((event) => event.kind === "limit-checkpoint").at(-1)?.detail as
    { sha?: unknown; sessionId?: unknown } | undefined;
  if (detail?.sessionId !== sessionId || typeof detail.sha !== "string") return undefined;
  return detail.sha;
}
