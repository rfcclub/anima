/**
 * The worker pool for ANIMA #275, piloted by rfcclub/anima#375.
 *
 * A slot is a permission to run one session. Two properties are enforced here and proven by
 * `__tests__/work/worker-pool.test.ts`:
 *
 * - No slot is concurrently assigned to two sessions, and a refused reservation has no side effect
 *   (no session consumed, the waiting work's state untouched).
 * - A slot is reused only with positive cessation proof. A stop that cannot be proven, or a host that
 *   exited while a slot was held, quarantines that slot; only a later `confirmCessation` frees it.
 *
 * Deliberately a pure, deterministic state machine: it never spawns a process, so the checks describe
 * the pool's own contract. Whether a session really stopped is decided by `stopAndProve`
 * (`src/work/supervisor.ts`); this module only refuses to assume it.
 */

export interface PoolReservation {
  /** 1-based slot number; stable for a session while it holds it. */
  slot: number;
}

export type ReserveResult = { ok: true; slot: number } | { ok: false; reason: "full" };

export interface ReleaseInput {
  cessation: "proven" | "unproven";
  /** Why cessation is unproven; recorded with the quarantine. Required when `cessation` is unproven. */
  check?: string;
}

export type ReleaseResult =
  | { ok: true; slot: number; quarantined: boolean }
  | { ok: false; reason: "not-reserved" };

export type ConfirmResult = { ok: true; slot: number } | { ok: false; reason: "not-quarantined" };

export interface PoolSnapshot {
  capacity: number;
  occupied: Array<{ slot: number; sessionId: string }>;
  quarantined: Array<{ slot: number; sessionId: string; reason: string }>;
}

export interface WorkerPool {
  /** Takes the lowest free slot for this session, or the one it already holds. A full pool changes nothing. */
  reserve(sessionId: string): ReserveResult;
  /** Ends a reservation: proven cessation frees the slot, unproven cessation quarantines it. */
  release(sessionId: string, input: ReleaseInput): ReleaseResult;
  /** Frees a quarantined slot after later, positive proof that the session stopped. */
  confirmCessation(sessionId: string, check: string): ConfirmResult;
  /** The session's current reservation, if it holds one. */
  reservation(sessionId: string): PoolReservation | null;
  /** A serialisable copy of the pool; a restarted host restores it instead of guessing. */
  snapshot(): PoolSnapshot;
}

export interface WorkerPoolOptions {
  capacity: number;
  /**
   * The snapshot the previous host wrote. Any slot occupied then is treated as a session whose cessation
   * was never reported, and is quarantined; the snapshot cannot assert cessation on its own.
   */
  restored?: PoolSnapshot;
}

const SESSION_ID = /^[A-Za-z0-9._:-]{1,120}$/;

function isSlot(value: unknown, capacity: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= capacity;
}

function isSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID.test(value);
}

function checkCapacity(capacity: unknown): number {
  if (typeof capacity !== "number" || !Number.isInteger(capacity) || capacity < 1) {
    throw new RangeError(`worker pool capacity must be a positive integer, got ${String(capacity)}`);
  }
  return capacity;
}

function checkSnapshot(snapshot: PoolSnapshot, capacity: number): PoolSnapshot {
  if (typeof snapshot !== "object" || snapshot === null) throw new RangeError("worker pool snapshot must be an object");
  if (snapshot.capacity !== capacity) {
    throw new RangeError(`worker pool snapshot capacity ${String(snapshot.capacity)} does not match ${capacity}`);
  }
  if (!Array.isArray(snapshot.occupied)) throw new RangeError("worker pool snapshot needs an occupied list");
  if (!Array.isArray(snapshot.quarantined)) throw new RangeError("worker pool snapshot needs a quarantined list");
  const slots = new Set<number>();
  const sessions = new Set<string>();
  const claim = (slot: unknown, sessionId: unknown): void => {
    if (!isSlot(slot, capacity)) throw new RangeError("worker pool snapshot has an out-of-range slot");
    if (!isSessionId(sessionId)) throw new RangeError("worker pool snapshot has an invalid session id");
    if (slots.has(slot)) throw new RangeError(`worker pool snapshot assigns slot ${slot} twice`);
    if (sessions.has(sessionId)) throw new RangeError("worker pool snapshot assigns one session to two slots");
    slots.add(slot);
    sessions.add(sessionId);
  };
  const occupied = snapshot.occupied.map((entry) => {
    claim(entry?.slot, entry?.sessionId);
    return { slot: entry.slot, sessionId: entry.sessionId };
  });
  const quarantined = snapshot.quarantined.map((entry) => {
    claim(entry?.slot, entry?.sessionId);
    if (typeof entry.reason !== "string" || entry.reason.trim() === "") {
      throw new RangeError("worker pool snapshot has a quarantine without a reason");
    }
    return { slot: entry.slot, sessionId: entry.sessionId, reason: entry.reason };
  });
  return { capacity, occupied, quarantined };
}

export function createWorkerPool(options: WorkerPoolOptions): WorkerPool {
  const capacity = checkCapacity(options.capacity);
  /** slot → session */
  const occupied = new Map<number, string>();
  /** session → slot */
  const held = new Map<string, number>();
  /** session → { slot, reason } */
  const quarantined = new Map<string, { slot: number; reason: string }>();

  if (options.restored !== undefined) {
    const restored = checkSnapshot(options.restored, capacity);
    for (const entry of restored.occupied) {
      // The restoring host cannot know these sessions stopped, so it never hands their slot to a new
      // session before someone proves cessation separately.
      quarantined.set(entry.sessionId, { slot: entry.slot, reason: "host exited without a cessation record" });
    }
    for (const entry of restored.quarantined) quarantined.set(entry.sessionId, { slot: entry.slot, reason: entry.reason });
  }

  const used = (): Set<number> => {
    const slots = new Set(occupied.keys());
    for (const entry of quarantined.values()) slots.add(entry.slot);
    return slots;
  };

  return {
    reserve(sessionId) {
      if (!isSessionId(sessionId)) throw new RangeError(`invalid worker pool session id ${JSON.stringify(sessionId)}`);
      const current = held.get(sessionId);
      if (current !== undefined) return { ok: true, slot: current };
      // A session that stopped without proof must not be handed a slot again: it would run beside a
      // survivor of its own previous process.
      if (quarantined.has(sessionId)) return { ok: false, reason: "full" };
      const taken = used();
      for (let slot = 1; slot <= capacity; slot++) {
        if (taken.has(slot)) continue;
        occupied.set(slot, sessionId);
        held.set(sessionId, slot);
        return { ok: true, slot };
      }
      return { ok: false, reason: "full" };
    },

    release(sessionId, input) {
      if (!isSessionId(sessionId)) throw new RangeError(`invalid worker pool session id ${JSON.stringify(sessionId)}`);
      const slot = held.get(sessionId);
      if (slot === undefined) return { ok: false, reason: "not-reserved" };
      if (input.cessation === "proven") {
        occupied.delete(slot);
        held.delete(sessionId);
        return { ok: true, slot, quarantined: false };
      }
      const reason = typeof input.check === "string" && input.check.trim() !== "" ? input.check : "cessation-unproven";
      occupied.delete(slot);
      held.delete(sessionId);
      quarantined.set(sessionId, { slot, reason });
      return { ok: true, slot, quarantined: true };
    },

    confirmCessation(sessionId, check) {
      if (!isSessionId(sessionId)) throw new RangeError(`invalid worker pool session id ${JSON.stringify(sessionId)}`);
      const entry = quarantined.get(sessionId);
      if (!entry) return { ok: false, reason: "not-quarantined" };
      if (typeof check !== "string" || check.trim() === "") {
        throw new RangeError("confirmCessation needs the proof that was obtained");
      }
      quarantined.delete(sessionId);
      return { ok: true, slot: entry.slot };
    },

    reservation(sessionId) {
      const slot = held.get(sessionId);
      return slot === undefined ? null : { slot };
    },

    snapshot() {
      return {
        capacity,
        occupied: [...occupied.entries()].sort((a, b) => a[0] - b[0]).map(([slot, sessionId]) => ({ slot, sessionId })),
        quarantined: [...quarantined.entries()]
          .sort((a, b) => a[1].slot - b[1].slot)
          .map(([sessionId, entry]) => ({ slot: entry.slot, sessionId, reason: entry.reason })),
      };
    },
  };
}
