/**
 * Worker slot pool for ANIMA Pair mode (rfcclub/anima#375, a pilot slice of #275).
 *
 * The pool hands out a fixed number of worker slots. Its safety rules:
 *
 * - A slot is held by at most one session, and a work holds at most one slot.
 * - A full pool refuses without minting a session id, so a waiting work's reservation state is never touched.
 * - A slot returns to service only with a positive cessation proof for that slot and session. A crash, a restart or
 *   a release with no proof leaves the slot `unproven`, which is out of service. When cessation cannot be shown the
 *   pool shrinks; it never guesses.
 * - Every resume of a session gets a fresh HOME, so a readiness marker or credential from an earlier run is gone.
 *
 * Limits: the pool is in-process and synchronous. It does not coordinate several host processes, and it trusts the
 * proof object's shape; `proveCessation` is the one producer that checks the real process.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { USE_PROCESS_GROUP, type KillableChild } from "./process";

export type UnprovenReason = "crashed" | "restart" | "release-unproven";

export type SlotRecord =
  | { status: "free" }
  | { status: "held"; sessionId: string; workId: string }
  | { status: "unproven"; sessionId: string; workId: string; reason: UnprovenReason };

export interface PoolSnapshot {
  version: 1;
  size: number;
  slots: SlotRecord[];
}

export interface Lease {
  slot: number;
  sessionId: string;
  workId: string;
}

export type ReserveResult =
  | { ok: true; lease: Lease }
  | { ok: false; reason: "full" | "already-held" };

export type ReleaseResult =
  | { ok: true }
  | { ok: false; reason: "no-proof" | "invalid-proof" | "not-held" };

export type CessationEvidence = "process-exited" | "process-group-gone";

export interface CessationProof {
  slot: number;
  sessionId: string;
  evidence: CessationEvidence;
  observedAt: number;
  exitCode?: number;
}

const EVIDENCE_KINDS: ReadonlySet<string> = new Set<CessationEvidence>(["process-exited", "process-group-gone"]);

export class WorkerSlotPool {
  private readonly slots: SlotRecord[];

  constructor(options: { size: number }) {
    if (!Number.isInteger(options.size) || options.size < 1) {
      throw new RangeError("worker pool size must be a positive integer");
    }
    this.slots = Array.from({ length: options.size }, (): SlotRecord => ({ status: "free" }));
  }

  /**
   * Reserves a free slot for `workId`. `mintSession` runs only after a slot is found, so a full pool consumes
   * nothing. The method is synchronous, so interleaved callers cannot both see the same slot as free.
   */
  reserve(workId: string, mintSession: () => string): ReserveResult {
    if (this.slots.some((s) => s.status !== "free" && s.workId === workId)) {
      return { ok: false, reason: "already-held" };
    }
    const slot = this.slots.findIndex((s) => s.status === "free");
    if (slot < 0) return { ok: false, reason: "full" };
    const sessionId = mintSession();
    this.slots[slot] = { status: "held", sessionId, workId };
    return { ok: true, lease: { slot, sessionId, workId } };
  }

  /** Marks a held slot unproven after a worker crash. A stale session id is ignored. */
  markCrashed(slot: number, sessionId: string): void {
    const record = this.slots[slot];
    if (!record || record.status !== "held" || record.sessionId !== sessionId) return;
    this.slots[slot] = { status: "unproven", sessionId, workId: record.workId, reason: "crashed" };
  }

  /**
   * Frees a slot only when `proof` names this slot and session and carries a known kind of evidence. Without proof
   * the slot is held out of service as `unproven`.
   */
  release(slot: number, sessionId: string, proof: CessationProof | null): ReleaseResult {
    const record = this.slots[slot];
    if (!record || record.status === "free" || record.sessionId !== sessionId) return { ok: false, reason: "not-held" };
    if (!proof) {
      if (record.status === "held") {
        this.slots[slot] = { status: "unproven", sessionId, workId: record.workId, reason: "release-unproven" };
      }
      return { ok: false, reason: "no-proof" };
    }
    if (proof.slot !== slot || proof.sessionId !== sessionId || !EVIDENCE_KINDS.has(proof.evidence)) {
      return { ok: false, reason: "invalid-proof" };
    }
    this.slots[slot] = { status: "free" };
    return { ok: true };
  }

  snapshot(): PoolSnapshot {
    return { version: 1, size: this.slots.length, slots: this.slots.map((s) => ({ ...s })) };
  }

  /**
   * Rebuilds a pool after a restart. A slot that was held has an unknown worker behind it, so it comes back
   * `unproven` and needs a proof before it is reused.
   */
  static restore(snapshot: PoolSnapshot): WorkerSlotPool {
    if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.slots) || snapshot.slots.length !== snapshot.size) {
      throw new Error("invalid worker pool snapshot");
    }
    const pool = new WorkerSlotPool({ size: snapshot.size });
    snapshot.slots.forEach((record, index) => {
      if (record.status === "free") return;
      if ((record.status !== "held" && record.status !== "unproven")
        || typeof record.sessionId !== "string" || typeof record.workId !== "string") {
        throw new Error("invalid worker pool snapshot");
      }
      pool.slots[index] = {
        status: "unproven",
        sessionId: record.sessionId,
        workId: record.workId,
        reason: record.status === "unproven" ? record.reason : "restart",
      };
    });
    return pool;
  }
}

export interface ProveCessationOptions {
  slot: number;
  sessionId: string;
  timeoutMs: number;
  /** True for children spawned with `detached: true` on POSIX: the whole group must be gone. */
  processGroup?: boolean;
  now?: () => number;
}

/**
 * Observes the worker's real process and returns a proof only when it has exited within `timeoutMs` and, for a
 * process-group worker, no member of the group remains. Anything else returns null, which keeps the slot unproven.
 */
export async function proveCessation(child: KillableChild, options: ProveCessationOptions): Promise<CessationProof | null> {
  const now = options.now ?? (() => Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exitCode = await Promise.race([
    child.exited.then((code) => code, () => null),
    new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), options.timeoutMs); }),
  ]);
  if (timer) clearTimeout(timer);
  if (exitCode === "timeout") return null;
  const useGroup = Boolean(options.processGroup) && USE_PROCESS_GROUP && typeof child.pid === "number" && child.pid > 0;
  if (useGroup) {
    try {
      process.kill(-child.pid!, 0);
      return null; // a member of the group is still alive
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return null; // cannot tell: no proof
    }
  }
  return {
    slot: options.slot,
    sessionId: options.sessionId,
    evidence: useGroup ? "process-group-gone" : "process-exited",
    observedAt: now(),
    ...(typeof exitCode === "number" ? { exitCode } : {}),
  };
}

export interface SessionHome {
  home: string;
  tmp: string;
  /** Path where the worker writes its readiness marker. It does not exist in a fresh HOME. */
  readyMarker: string;
  /** 1 for the first run of a session, one more for each resume. */
  generation: number;
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Creates a fresh HOME and TMPDIR for one run of a session and removes the session's earlier ones, so a resume never
 * sees a readiness marker or credential left by a previous run. Other sessions' directories are not touched.
 */
export function provisionSessionHome(root: string, sessionId: string): SessionHome {
  if (!SESSION_ID.test(sessionId) || sessionId.includes("..")) {
    throw new RangeError(`unsafe session id: ${JSON.stringify(sessionId)}`);
  }
  mkdirSync(root, { recursive: true });
  const prefix = `${sessionId}.g`;
  let generation = 0;
  for (const name of readdirSync(root)) {
    const match = name.startsWith(prefix) ? /^(\d+)\./.exec(name.slice(prefix.length)) : null;
    if (!match) continue;
    generation = Math.max(generation, Number(match[1]));
    rmSync(join(root, name), { recursive: true, force: true });
  }
  generation += 1;
  const dir = mkdtempSync(join(root, `${prefix}${generation}.`));
  const home = join(dir, "home");
  const tmp = join(dir, "tmp");
  mkdirSync(home, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  return { home, tmp, readyMarker: join(home, ".worker-ready"), generation };
}

/** True when a HOME carries a readiness marker. A provisioned HOME starts without one. */
export function hasReadyMarker(home: SessionHome): boolean {
  return existsSync(home.readyMarker);
}
