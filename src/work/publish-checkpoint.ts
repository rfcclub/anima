/**
 * Host checkpoint commit at a work limit (rfcclub/anima#682).
 *
 * A start-work that stops at its time or session limit is not published: the branch is not pushed and no pull
 * request is opened. What is left uncommitted is committed on the work's own branch instead, so the next session
 * starts from it, and the new head is recorded so the continuation check can verify it. The judge is the host
 * publish judge minus the derived tests: half-done work must still be checkpointed.
 */

import type { CheckName } from "./publish-checks";
import type { WorkRecord } from "./store";
import { checkChange, partitionGenerated } from "./publish-checks";
import type { ChangedFile } from "./publish-snapshot";

export interface CheckpointJudgeDeps {
  /** The change against the base from the host's own Git directory, generated files excluded (snapshotChange bound). */
  snapshot: () => { treeHash: string; files: ChangedFile[] };
  /** Reads the blob the host commit will hold; a missing, oversized or unreadable blob is undefined (fail closed). */
  readText: (path: string) => string | undefined;
}

export type CheckpointFailure = CheckName;

export type CheckpointOutcome =
  | { ok: true; treeHash: string; files: ChangedFile[] }
  | { ok: false; check: CheckpointFailure; detail: string };

/** The checks a checkpoint runs: the host publish checks, without the derived tests and the second snapshot. */
export const CHECKPOINT_CHECKS: readonly CheckpointFailure[] = [
  "no-change", "outside-repo", "denied-path", "too-large", "secret-found",
];

/** Decide whether the host may commit this work tree at a limit stop. */
export function judgeCheckpointTree(deps: CheckpointJudgeDeps): CheckpointOutcome {
  const snapshot = deps.snapshot();
  // Defence in depth: the snapshot is bound with the generated excludes, but never commit one that still appears.
  const { kept } = partitionGenerated(snapshot.files);
  const checked = checkChange(kept, deps.readText);
  if (!checked.ok) return { ok: false, check: checked.check, detail: checked.detail };
  return { ok: true, treeHash: snapshot.treeHash, files: kept };
}

export interface HostCheckpointDeps {
  /** publish-stage.fetchBase bound to the staging repository and the base sha. */
  fetchBase: () => void;
  /** judgeCheckpointTree bound to the host's snapshot and reader. */
  judge: () => CheckpointOutcome;
  /** publish-commit.createHostCommit bound to the judged tree; returns the commit sha. */
  commit: (treeHash: string) => string;
  /**
   * Puts the commit on the work branch in the author's tree and leaves that tree clean at it. Runs last, so a
   * writer that lost the lease leaves no half state: a throw is a failed checkpoint, never a lost lease. It calls
   * `record` as soon as the branch holds the commit and before the work tree is reset to it, so the durable record
   * exists whenever the branch has moved (rfcclub/anima#682).
   */
  adopt: (sha: string, record: (sha: string) => void) => void;
  /**
   * Called once the commit exists and before the branch moves, so the record survives a crash inside the adoption
   * (rfcclub/anima#682). A throw is a failed checkpoint, never a lost lease.
   */
  onCommitted?: (sha: string) => void;
  /** The lease/generation guard. A throw means this writer lost the work: it is NOT caught here. */
  guard: () => Promise<void>;
}

export type CheckpointResult =
  | { checked: true; sha: string; files: ChangedFile[] }
  /** The checkpoint was refused or could not be made; `reason` is a check name or `error`. */
  | { checked: false; reason: string; pushed: false };

/** What a host checkpoint is given: the work whose tree is committed, the stop cause and its lease/generation guard. */
export interface HostCheckpointInput {
  work: WorkRecord;
  stopCause: "deadline" | "max_reached";
  /** Throws when this writer lost the lease or the generation. A throw propagates: it is not a refusal. */
  guard: () => Promise<void>;
  /** Receives the checkpoint sha before it is adopted, so the caller can record it durably (#682). */
  onCommitted?: (sha: string) => void;
  /**
   * Receives the checkpoint sha once the work branch holds it and before the work tree is reset to it: the record
   * then exists whenever the branch has moved, so a crash in the adoption leaves the event the next session needs.
   */
  onAdopted?: (sha: string) => void;
}

/** The host checkpoint commit, bound to one work (production: `createHostCheckpoint` in publish-checkpoint-host.ts). */
export type HostCheckpointCommit = (input: HostCheckpointInput) => Promise<CheckpointResult>;

/** Run the host checkpoint: guard, fetch, judge, commit and adopt, in that order, stopping at the first failure. */
export async function runHostCheckpoint(deps: HostCheckpointDeps): Promise<CheckpointResult> {
  await deps.guard();

  try {
    deps.fetchBase();
  } catch {
    return { checked: false, reason: "error", pushed: false };
  }

  let outcome: CheckpointOutcome;
  try {
    outcome = deps.judge();
  } catch {
    return { checked: false, reason: "error", pushed: false };
  }
  if (!outcome.ok) return { checked: false, reason: outcome.check, pushed: false };

  await deps.guard();

  try {
    const sha = deps.commit(outcome.treeHash);
    deps.onCommitted?.(sha);
    deps.adopt(sha, (adopted) => deps.onAdopted?.(adopted));
    return { checked: true, sha, files: outcome.files };
  } catch {
    return { checked: false, reason: "error", pushed: false };
  }
}
