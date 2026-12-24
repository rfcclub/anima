import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { WorkCaps } from "./config";
import { isCleanStopStatus, planGeneratedCleanup, removePlannedGeneratedPaths } from "./generated-excludes";
import { withoutQuarantinedStatus } from "./quarantine";
import { moveToQuarantine, planQuarantine, quarantineDir, recordedUntrackedPaths } from "./quarantine";
import { RecoveryTreeError, verifyRecoveryTree } from "./recovery-tree";
import type { WorkRecord, WorkStore } from "./store";
import type { TreeRead } from "./stops";
import { acquireWorkLock } from "./supervisor";

/**
 * The read-only checkpoint check an operator recovery and the #712 re-arm share.
 *
 * `base` is the independently verified base SHA of an operator recovery. Without it (the re-arm) the checks that only
 * mean something against that base — a work-writable graft and the ancestry from the original base — are skipped,
 * because no claim about descent is made; the checkpoint, the recorded pull request and the branch must still match
 * the tree, and the tree contents must equal the checkpoint.
 */
export function checkRecoveryCheckpoint(
  deps: { store: WorkStore; read: TreeRead }, current: WorkRecord, base: string | null,
): { ok: true } | { ok: false; reason: string } {
  try {
    const session = deps.store.latestEndedSession(current.workId);
    const stop = session && deps.store.getStop(session.sessionId);
    if (!stop) throw new Error("checkpoint is unavailable");
    const tree = join(current.root, "tree");
    const head = deps.read(tree, ["rev-parse", "HEAD"]).trim().toLowerCase();
    if (head !== stop.head.toLowerCase()) throw new RecoveryTreeError("tree head differs from the checkpoint");
    if (base !== null && head !== base) {
      // A work-writable graft can make unrelated commits appear to be descendants.
      try {
        lstatSync(join(current.root, "git", "info", "grafts"));
        throw new RecoveryTreeError("Git grafts prevent verifying the original base");
      } catch (error) {
        if (error instanceof RecoveryTreeError) throw error;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new RecoveryTreeError("Git history cannot be verified");
        }
      }
      try {
        deps.read(tree, ["merge-base", "--is-ancestor", base, head]);
      } catch {
        throw new RecoveryTreeError("the operator-supplied base is not an ancestor of the checkpoint, or history cannot be verified");
      }
    }
    if (base === null || head !== base) {
      if (typeof current.prNumber !== "number" || !Number.isSafeInteger(current.prNumber) ||
          current.prNumber < 1 || !current.prHead || current.prHead.toLowerCase() !== head) {
        throw new RecoveryTreeError("recorded PR head is missing or differs from the checkpoint");
      }
      const branch = `refs/heads/${current.branch}`;
      let actualBranch: string;
      let branchHead: string;
      try {
        actualBranch = deps.read(tree, ["symbolic-ref", "--quiet", "HEAD"]).trim();
        branchHead = deps.read(tree, ["rev-parse", "--verify", `${branch}^{commit}`]).trim().toLowerCase();
      } catch {
        throw new RecoveryTreeError("work branch head cannot be verified");
      }
      if (actualBranch !== branch || branchHead !== head) {
        throw new RecoveryTreeError("checkpoint is not the current work branch head");
      }
    }
    verifyRecoveryTree(tree, head, deps.read, { tolerateIgnoredGenerated: true });
  } catch (error) {
    if (error instanceof RecoveryTreeError) return { ok: false, reason: `recovery refused: ${error.message}` };
    return { ok: false, reason: "recovery refused: work tree, Git index, or checkpoint contents cannot be verified" };
  }
  return { ok: true };
}

/** Recover a blocked work, without starting a session or dispatching a job. */
export async function recoverWork(
  deps: { store: WorkStore; read: TreeRead },
  input: { workId: string; caps: Partial<WorkCaps>; base: string; quarantine?: readonly string[] },
): Promise<WorkRecord> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(input.base)) {
    throw new Error("recovery requires the independently verified full base SHA");
  }
  const base = input.base.toLowerCase();
  const work = deps.store.getWork(input.workId);
  if (!work) throw new Error(`work ${input.workId} not found`);
  if (work.state !== "blocked") throw new Error(`work ${work.workId} is ${work.state}, not blocked`);
  mkdirSync(work.root, { recursive: true, mode: 0o700 });
  const lock = acquireWorkLock(work.root);
  if (!lock) throw new Error("recovery refused: another supervisor holds the work lock");
  try {
    // The plan runs read-only; it records what it inspected so `apply` removes exactly that, after every check.
    let inspected: { tree: string; head: string; removed: string[]; quarantined: string[] } | null = null;
    // Set once `apply` has removed bytes. If the surrounding transaction then rolls back (a failed audit event,
    // say), the work stays blocked but the deletion stands: SQLite cannot undo it, so the thrown error carries the
    // receipt the rolled-back event cannot, and a retried recovery finds the tree already cleaned.
    let cleaned: string[] | null = null;
    // Read through a function so the compiler does not narrow the variable to `null`: it is assigned in `apply`.
    const removedSoFar = (): string[] | null => cleaned;
    try {
      return deps.store.recoverBlockedWork({
        workId: work.workId, root: work.root, caps: input.caps, base,
        quarantine: (recoverySeq) => quarantineDir(work.root, recoverySeq),
        plan: (current, checkpoint) => {
          try {
            const session = deps.store.latestEndedSession(current.workId);
            const stop = session && deps.store.getStop(session.sessionId);
            if (!stop) throw new RecoveryTreeError("checkpoint is unavailable");
            const tree = join(current.root, "tree");
            const head = deps.read(tree, ["rev-parse", "HEAD"]).trim().toLowerCase();
            if (head !== stop.head.toLowerCase()) throw new RecoveryTreeError("tree head differs from the checkpoint");
            if (head !== base) {
              // A work-writable graft can make unrelated commits appear to be descendants.
              try {
                lstatSync(join(current.root, "git", "info", "grafts"));
                throw new RecoveryTreeError("Git grafts prevent verifying the original base");
              } catch (error) {
                if (error instanceof RecoveryTreeError) throw error;
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                  throw new RecoveryTreeError("Git history cannot be verified");
                }
              }
              try {
                deps.read(tree, ["merge-base", "--is-ancestor", base, head]);
              } catch {
                throw new RecoveryTreeError("the operator-supplied base is not an ancestor of the checkpoint, or history cannot be verified");
              }
              if (typeof current.prNumber !== "number" || !Number.isSafeInteger(current.prNumber) ||
                  current.prNumber < 1 || !current.prHead || current.prHead.toLowerCase() !== head) {
                throw new RecoveryTreeError("recorded PR head is missing or differs from the checkpoint");
              }
              const branch = `refs/heads/${current.branch}`;
              let actualBranch: string;
              let branchHead: string;
              try {
                actualBranch = deps.read(tree, ["symbolic-ref", "--quiet", "HEAD"]).trim();
                branchHead = deps.read(tree, ["rev-parse", "--verify", `${branch}^{commit}`]).trim().toLowerCase();
              } catch {
                throw new RecoveryTreeError("work branch head cannot be verified");
              }
              if (actualBranch !== branch || branchHead !== head) {
                throw new RecoveryTreeError("checkpoint is not the current work branch head");
              }
            }
            // Untracked work the operator names for quarantine (anima#738) is the one checkpoint a clean-status
            // check cannot call clean: the record says the path existed, not what it held. Naming every such path
            // is what makes the checkpoint verifiable; leaving one unnamed keeps the old refusal, by name.
            const named = input.quarantine ?? [];
            const recorded = recordedUntrackedPaths(checkpoint.status);
            const namedDecision = planQuarantine(checkpoint.status, named);
            if ("invalid" in namedDecision) {
              throw new RecoveryTreeError(`quarantine path ${namedDecision.invalid[0]} is not a plain repository-relative path`);
            }
            if (namedDecision.unknown.length) {
              throw new RecoveryTreeError(
                `quarantine path not in the recorded checkpoint status: ${namedDecision.unknown.join(", ")}`);
            }
            const quarantined = namedDecision.matched;
            if (namedDecision.unnamed.length) {
              // Named here instead of in the generic dirty-status message, so the operator knows what to add.
              throw new RecoveryTreeError(
                `checkpoint holds untracked paths not named for quarantine: ${namedDecision.unnamed.join(", ")}`);
            }
            // A tracked change is refused whatever was named: removing the untracked entries the operator covered
            // leaves only what the status held about tracked files, and only a clean remainder is recoverable.
            if (!isCleanStopStatus(withoutQuarantinedStatus(checkpoint.status, quarantined))) {
              throw new RecoveryTreeError("dirty checkpoint contents cannot be verified from Git status");
            }
            // Read-only: plan which untracked host-generated paths recovery would remove, and validate the whole
            // tree as it will look afterwards. Only the planned paths are hidden from the untracked check; every
            // other check (index flags, attributes, hashes) still runs for real. Nothing is written yet.
            const removed = planGeneratedCleanup(tree, deps.read);
            const planned = new Set([...removed, ...quarantined]);
            const filtered: TreeRead = (at, args) => {
              const output = deps.read(at, args);
              return args[0] === "ls-files" && args.includes("--others")
                ? output.split("\0").filter((path) => !planned.has(path)).join("\0")
                : output;
            };
            verifyRecoveryTree(tree, head, filtered);
            inspected = { tree, head, removed, quarantined };
            return { ok: true as const, removed, quarantine: quarantined };
          } catch (error) {
            if (error instanceof RecoveryTreeError) return { ok: false as const, reason: `recovery refused: ${error.message}` };
            return { ok: false as const, reason: "recovery refused: work tree, Git index, or checkpoint contents cannot be verified" };
          }
        },
        apply: (removed, quarantinePaths, dest) => {
          // The plan proved the tree differs from the checkpoint only by these paths, so the moves and the removal
          // below are the steps that make the unchanged check pass. A refusal here is all or nothing: the moved
          // files go back to their exact paths with their exact bytes, and the operator gets the receipt.
          let removedHere: string[] = [];
          let moved: ReturnType<typeof moveToQuarantine> | null = null;
          try {
            if (!inspected) throw new RecoveryTreeError("the tree was not inspected before cleanup");
            const { tree, head } = inspected;
            if (quarantinePaths.length) {
              const result = moveToQuarantine(tree, dest, quarantinePaths);
              if ("reason" in result) throw new RecoveryTreeError(result.reason);
              moved = result;
            }
            removedHere = removePlannedGeneratedPaths(tree, removed);
            // Recorded before the checks below, and before the surrounding transaction can roll back.
            cleaned = removedHere;
            verifyRecoveryTree(tree, head, deps.read);
            // The store runs this if anything after the move fails (a refused audit event, a failed commit): SQLite
            // rolls the work back, and the moved bytes must come back with it.
            const undo = moved && !("reason" in moved) ? moved.undo : undefined;
            return { ok: true as const, removedGenerated: removedHere, quarantined: moved?.files ?? [], ...(undo ? { undo } : {}) };
          } catch (error) {
            if (moved && !("reason" in moved)) moved.undo();
            moved = null;
            const detail = error instanceof RecoveryTreeError
              ? error.message : "work tree generated files cannot be removed";
            const receipt = removedHere.length
              ? ` (removed generated paths: ${removedHere.slice(0, 20).join(", ")}${removedHere.length > 20 ? ", ..." : ""})`
              : " (nothing was removed)";
            return { ok: false as const, reason: `recovery refused: ${detail}${receipt}` };
          }
        },
      });
    } catch (error) {
      // A rollback after a successful cleanup leaves no event: the error must carry the receipt instead.
      const removedList = removedSoFar();
      if (removedList?.length) {
        const listed = removedList.slice(0, 20).join(", ") + (removedList.length > 20 ? ", ..." : "");
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`${detail} (removed generated paths: ${listed}; the work stays blocked and a retried recovery finds them gone)`);
      }
      throw error;
    }
  } finally {
    lock.release();
  }
}

/** Parse repeatable `--caps key=value` without silently discarding a duplicate or unknown flag. */
export function parseRecoveryArgs(args: string[]): {
  workId: string; caps: Partial<WorkCaps>; base: string; quarantine: string[];
} {
  if (args[0] !== "recover" || !args[1] || args[1].startsWith("-")) {
    throw new Error("usage: anima work recover <workId> --base <full SHA> [--caps key=value ...] [--quarantine <path> ...]");
  }
  const caps: Record<string, number> = Object.create(null);
  const quarantine: string[] = [];
  let base: string | undefined;
  for (let i = 2; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === "--base" || flag.startsWith("--base=")) {
      if (base !== undefined) throw new Error("duplicate --base");
      base = flag === "--base" ? args[++i] : flag.slice("--base=".length);
      if (!base || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(base)) {
        throw new Error("--base requires the independently verified full base SHA");
      }
      continue;
    }
    if (flag === "--quarantine" || flag.startsWith("--quarantine=")) {
      const path = flag === "--quarantine" ? args[++i] : flag.slice("--quarantine=".length);
      if (!path) throw new Error("--quarantine requires a repository-relative path");
      if (quarantine.includes(path)) throw new Error(`duplicate --quarantine ${path}`);
      quarantine.push(path);
      continue;
    }
    let entry: string | undefined;
    if (flag === "--caps") entry = args[++i];
    else if (flag.startsWith("--caps=")) entry = flag.slice("--caps=".length);
    else throw new Error(`unknown work recovery option ${flag}`);
    const match = entry?.match(/^([A-Za-z][A-Za-z0-9]*)=([1-9][0-9]*)$/);
    if (!match) throw new Error("--caps requires key=positive-integer");
    const [, key, raw] = match as [string, string, string];
    if (Object.hasOwn(caps, key)) throw new Error(`duplicate work cap ${key}`);
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) throw new Error(`work cap ${key} must be a safe positive integer`);
    caps[key] = value;
  }
  if (!base) throw new Error("recovery requires --base <full SHA>");
  return { workId: args[1], caps, base: base.toLowerCase(), quarantine };
}
