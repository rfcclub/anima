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
import { isGeneratedPath } from "./publish-checks";
import type { SessionRecord, StopRecord, WorkRecord, WorkStore } from "./store";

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
 * The status a stop record keeps: every untracked file listed one by one, and ignored ones too, so a stop whose only
 * change is an ignored file is not mistaken for lost work.
 */
const STATUS_ARGS = ["status", "--porcelain", "--untracked-files=all", "--ignored"];

const treeOf = (work: WorkRecord) => join(work.root, "tree");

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

/** Whether a new session may start on the work's tree (AC-10). */
export function checkContinuation(store: WorkStore, work: WorkRecord, read: TreeRead): { ok: true } | { ok: false; reason: string } {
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
  // The checkpoint never commits generated or ignored files, so they stay untracked after it: they are not lost work.
  if (head !== latest.head && cleanExceptExcluded(status) && checkpointedHead(store, work, latest.sessionId) === head) {
    return { ok: true };
  }
  if (head !== latest.head) return { ok: false, reason: `recovery needed: the tree head ${head} does not match the checkpoint ${latest.head}` };
  if (status !== latest.status) {
    return { ok: false, reason: "recovery needed: the tree status does not match the checkpoint" };
  }
  return { ok: true };
}

/**
 * Whether one porcelain status line is not lost work: blank, an ignored path (`!! `, which a checkpoint never commits
 * and which belongs to the author's own setup) or an untracked generated file (`.orca-verify.json`, which the host
 * tools rewrite on every run and never commit). Everything else is a change the checkpoint has to keep.
 */
export function isExcludedStatusLine(line: string): boolean {
  const text = line.trim();
  if (text === "") return true;
  if (text.startsWith("!! ")) return true;
  return text.startsWith("?? ") && isGeneratedPath(text.slice(3).trim());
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
/** Written once the checkpoint commit is on the work branch; the continuation check reads it back. */
export const LIMIT_CHECKPOINT = "limit-checkpoint";
/**
 * Written when the host refused the checkpoint before it committed anything (a secret, a denied path, a broken tree):
 * the pending record is then closed, so a reconciliation does not mistake the untouched branch for a lost adoption.
 */
export const LIMIT_CHECKPOINT_REFUSED = "limit-checkpoint-refused";
/**
 * Written once the checkpoint commit exists and before the work branch is moved to it: durable proof that the commit
 * was created, so a reconciliation can finish an adoption whose head is no longer distinguishable (rfcclub/anima#682).
 */
export const LIMIT_CHECKPOINT_COMMITTING = "limit-checkpoint-committing";

/** The last event of `kind` for a work, or undefined. */
function lastEvent(store: WorkStore, workId: string, kind: string) {
  return store.listEvents(workId).filter((event) => event.kind === kind).at(-1);
}

/** The block a consumer writes when the checkpoint commit could not be recorded. Reconcilable, never an operator block. */
export const LIMIT_UNRECORDED_BLOCK = "limit checkpoint adoption unrecorded: the checkpoint could not be recorded";
/** A block written for the unrecorded-adoption gap; reconciliation may lift it once the adoption is proven. */
const UNRECORDED_ADOPTION = /^limit checkpoint adoption unrecorded: /;

/**
 * Finish or refuse an adoption a previous host process could not record (rfcclub/anima#682).
 *
 * The checkpoint commit writes the branch before the `limit-checkpoint` event is durable; a stop in between leaves a
 * moved tree nothing later recognises. For every work with a pending record and no later `limit-checkpoint`, the tree
 * head decides: a head that moved off the recorded old head is the adopted checkpoint, recorded now so the work can
 * continue; an unchanged head adopted nothing, so a work that is still open is blocked with that reason. A work the
 * consumer already blocked keeps its own reason. Runs at startup, before any session starts.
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
    if (recorded && recorded.seq > pending.seq) continue;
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
    let head: string;
    try {
      head = read(treeOf(work), HEAD_ARGS).trim();
    } catch {
      if (work.state !== "blocked") {
        store.setState(work.workId, "blocked", `${LIMIT_UNRECORDED_BLOCK} (the work tree cannot be read)`);
      }
      refused.push(work.workId);
      continue;
    }
    // A moved branch is the adoption. An unmoved one still is when the host recorded the commit it made before moving
    // it: the commit exists, so the checkpoint is not lost, and the branch may have been rewound to the old head by
    // another actor. Only a pending record with neither proof adopted nothing.
    const committing = lastEvent(store, work.workId, LIMIT_CHECKPOINT_COMMITTING);
    const committingDetail = committing && committing.seq > pending.seq
      ? committing.detail as { sha?: unknown; sessionId?: unknown } | null : null;
    const committedSha = committingDetail?.sessionId === sessionId && typeof committingDetail.sha === "string"
      ? committingDetail.sha : undefined;
    if (head === expectedOldHead && !committedSha) {
      // Nothing was adopted: the consumer's own refusal reason, when it wrote one, is the better one.
      if (work.state !== "blocked") {
        store.setState(work.workId, "blocked", `${LIMIT_UNRECORDED_BLOCK} (the work branch did not move)`);
      }
      refused.push(work.workId);
      continue;
    }
    const sha = head === expectedOldHead && committedSha ? committedSha : head;
    // The recorded head must be on the branch the continuation will read. A branch rewound after the commit leaves a
    // commit that is no longer reachable: recording it would name a head the tree does not have, and the continuation
    // would then read a tree that lost its work. Refuse instead of guessing (rfcclub/anima#682).
    if (sha !== head && !isAncestor(read, treeOf(work), sha, head)) {
      if (work.state !== "blocked") {
        store.setState(work.workId, "blocked", `${LIMIT_UNRECORDED_BLOCK} (the recorded commit is not on the work branch)`);
      }
      refused.push(work.workId);
      continue;
    }
    store.appendEvent(work.workId, LIMIT_CHECKPOINT, { sha, sessionId, stopCause });
    // The work is now continued exactly as the consumer would have: the checkpoint names its own head, so the
    // continuation predicate sees a clean tree at a head the stop record predates. A block written for this very
    // gap (the consumer could not record the adoption) is lifted first; any other block keeps its reason.
    if (work.state === "blocked" && UNRECORDED_ADOPTION.test(work.blockedReason ?? "")) store.setState(work.workId, "checkpointed");
    if (!store.continueAfterLimit({ workId: work.workId, root: work.root, generation: work.generation,
      sessionId, jobType: "start-work", state: "checkpointed" })) {
      // The work keeps the checkpoint; recovery or the dispatcher's blocked path owns it from here.
      if (store.getWork(work.workId)?.state !== "blocked") store.setState(work.workId, "blocked", LIMIT_UNRECORDED_BLOCK);
    }
    adopted.push(work.workId);
  }
  return { adopted, refused };
}

/** Whether `sha` is reachable from `head` in the work tree; a git failure is not proof, so it reads as false. */
function isAncestor(read: TreeRead, tree: string, sha: string, head: string): boolean {
  if (sha === head) return true;
  try {
    read(tree, ["merge-base", "--is-ancestor", sha, head]);
    return true;
  } catch {
    return false;
  }
}

/** The head of the latest `limit-checkpoint` event of this work when it was recorded for `sessionId`, else undefined. */
function checkpointedHead(store: WorkStore, work: WorkRecord, sessionId: string): string | undefined {
  const detail = store.listEvents(work.workId).filter((event) => event.kind === "limit-checkpoint").at(-1)?.detail as
    { sha?: unknown; sessionId?: unknown } | undefined;
  if (detail?.sessionId !== sessionId || typeof detail.sha !== "string") return undefined;
  return detail.sha;
}
