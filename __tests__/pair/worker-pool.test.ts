/**
 * Executable safety properties for the pair-mode worker pool slice (rfcclub/anima#375, pilot of #275).
 *
 * Test names start with a stable check id (`[WP-1]`...). The evidence bundle (`src/pair/evidence.ts`) maps those ids
 * to claims, so a rename here is a visible change in the evidence. Which tests use real OS processes and which use
 * controlled fakes is declared in `PILOT_CHECKS` and repeated in each test's comment.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WorkerSlotPool,
  proveCessation,
  provisionSessionHome,
  type CessationProof,
} from "../../src/pair/worker-pool";
import { buildLowEnv } from "../../src/pair/low-backend";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "anima-wp-test-"));
  cleanup.push(dir);
  return dir;
}

function proof(slot: number, sessionId: string): CessationProof {
  return { slot, sessionId, evidence: "process-exited", observedAt: 1, exitCode: 0 };
}

function mintFrom(prefix: string): { mint: () => string; calls: () => number } {
  let n = 0;
  return { mint: () => `${prefix}-${++n}`, calls: () => n };
}

describe("worker pool: slot assignment", () => {
  test("[WP-1] never assigns one slot to two sessions under interleaved reserve calls", async () => {
    // controlled fake: in-memory pool, no processes.
    const pool = new WorkerSlotPool({ size: 3 });
    const minter = mintFrom("s");
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => Promise.resolve().then(() => pool.reserve(`work-${i}`, minter.mint))),
    );
    const granted = results.filter((r) => r.ok);
    expect(granted.length).toBe(3);
    const slots = granted.map((r) => (r.ok ? r.lease.slot : -1));
    expect(new Set(slots).size).toBe(3);
    const sessions = granted.map((r) => (r.ok ? r.lease.sessionId : ""));
    expect(new Set(sessions).size).toBe(3);
    for (const slot of pool.snapshot().slots) expect(slot.status).toBe("held");
  });

  test("[WP-1] gives one work at most one slot", () => {
    const pool = new WorkerSlotPool({ size: 2 });
    const minter = mintFrom("s");
    expect(pool.reserve("w", minter.mint).ok).toBe(true);
    const again = pool.reserve("w", minter.mint);
    expect(again).toEqual({ ok: false, reason: "already-held" });
    expect(minter.calls()).toBe(1);
  });

  test("[WP-2] a full pool consumes no session id and leaves the waiting work untouched", () => {
    // controlled fake: the waiting work is a frozen record, so any write to it throws in strict mode.
    const pool = new WorkerSlotPool({ size: 1 });
    const minter = mintFrom("s");
    expect(pool.reserve("first", minter.mint).ok).toBe(true);
    const waiting = Object.freeze({ workId: "second", state: "waiting", sessionId: null, attempts: 0 });
    const before = JSON.stringify(waiting);
    const beforePool = JSON.stringify(pool.snapshot());
    const result = pool.reserve(waiting.workId, minter.mint);
    expect(result).toEqual({ ok: false, reason: "full" });
    expect(minter.calls()).toBe(1);
    expect(JSON.stringify(waiting)).toBe(before);
    expect(JSON.stringify(pool.snapshot())).toBe(beforePool);
  });
});

describe("worker pool: cessation proof", () => {
  test("[WP-3] release without proof keeps the slot out of service", () => {
    // controlled fake: proof is supplied as data.
    const pool = new WorkerSlotPool({ size: 1 });
    const first = pool.reserve("a", () => "sess-a");
    if (!first.ok) throw new Error("setup");
    expect(pool.release(first.lease.slot, "sess-a", null)).toEqual({ ok: false, reason: "no-proof" });
    expect(pool.snapshot().slots[0]).toMatchObject({ status: "unproven", sessionId: "sess-a" });
    expect(pool.reserve("b", () => "sess-b")).toEqual({ ok: false, reason: "full" });
  });

  test("[WP-3] release rejects a proof for another slot or session", () => {
    const pool = new WorkerSlotPool({ size: 2 });
    const a = pool.reserve("a", () => "sess-a");
    if (!a.ok) throw new Error("setup");
    expect(pool.release(a.lease.slot, "sess-a", proof(a.lease.slot + 1, "sess-a")).ok).toBe(false);
    expect(pool.release(a.lease.slot, "sess-a", proof(a.lease.slot, "sess-other")).ok).toBe(false);
    expect(pool.release(a.lease.slot, "sess-a", { ...proof(a.lease.slot, "sess-a"), evidence: "claimed" as never }).ok).toBe(false);
    expect(pool.snapshot().slots[a.lease.slot]?.status).not.toBe("free");
  });

  test("[WP-4] a crashed worker's slot is reused only after positive cessation proof", () => {
    const pool = new WorkerSlotPool({ size: 1 });
    const a = pool.reserve("a", () => "sess-a");
    if (!a.ok) throw new Error("setup");
    pool.markCrashed(a.lease.slot, "sess-a");
    expect(pool.snapshot().slots[0]).toMatchObject({ status: "unproven", reason: "crashed" });
    expect(pool.reserve("b", () => "sess-b")).toEqual({ ok: false, reason: "full" });
    expect(pool.release(a.lease.slot, "sess-a", proof(a.lease.slot, "sess-a"))).toEqual({ ok: true });
    const b = pool.reserve("b", () => "sess-b");
    expect(b.ok).toBe(true);
  });

  test("[WP-4] markCrashed ignores a stale session id", () => {
    const pool = new WorkerSlotPool({ size: 1 });
    const a = pool.reserve("a", () => "sess-a");
    if (!a.ok) throw new Error("setup");
    pool.markCrashed(a.lease.slot, "sess-stale");
    expect(pool.snapshot().slots[0]?.status).toBe("held");
  });

  test("[WP-5] a restored pool treats every held slot as unproven until proof arrives", () => {
    // controlled fake: the restart is simulated by serializing and restoring the snapshot.
    const pool = new WorkerSlotPool({ size: 2 });
    const a = pool.reserve("a", () => "sess-a");
    const b = pool.reserve("b", () => "sess-b");
    if (!a.ok || !b.ok) throw new Error("setup");
    pool.release(b.lease.slot, "sess-b", proof(b.lease.slot, "sess-b"));
    const revived = WorkerSlotPool.restore(JSON.parse(JSON.stringify(pool.snapshot())));
    expect(revived.snapshot().slots[a.lease.slot]).toMatchObject({ status: "unproven", reason: "restart", sessionId: "sess-a" });
    expect(revived.snapshot().slots[b.lease.slot]?.status).toBe("free");
    // Only the freed slot is available; the restarted one stays out of service.
    expect(revived.reserve("c", () => "sess-c")).toMatchObject({ ok: true, lease: { slot: b.lease.slot } });
    expect(revived.reserve("d", () => "sess-d")).toEqual({ ok: false, reason: "full" });
    expect(revived.release(a.lease.slot, "sess-a", proof(a.lease.slot, "sess-a")).ok).toBe(true);
  });

  test("[WP-5] restore refuses a malformed snapshot", () => {
    expect(() => WorkerSlotPool.restore({ version: 1, size: 1, slots: [] } as never)).toThrow();
    expect(() => WorkerSlotPool.restore({ version: 2, size: 0, slots: [] } as never)).toThrow();
    expect(() => WorkerSlotPool.restore({ version: 1, size: 1, slots: [{ status: "held" }] } as never)).toThrow();
  });
});

describe("worker pool: proveCessation on real processes", () => {
  const sh = Bun.which("sh");

  test.skipIf(!sh)("[WP-6] withholds proof while a grandchild still lives in the worker's process group", async () => {
    // real runtime: a real process group on this host; no VM and no `low` binary.
    const child = Bun.spawn([sh!, "-c", "sleep 30 & echo started; wait"], { detached: true, stdout: "pipe", stderr: "ignore" });
    const pid = child.pid;
    try {
      const reader = child.stdout.getReader();
      await reader.read(); // the grandchild now exists
      reader.releaseLock();
      process.kill(pid, "SIGKILL"); // leader only; the grandchild keeps the group alive
      const early = await proveCessation(child, { slot: 0, sessionId: "s", timeoutMs: 2_000, processGroup: true });
      expect(early).toBeNull();
      process.kill(-pid, "SIGKILL");
      let granted: CessationProof | null = null;
      for (let i = 0; i < 40 && !granted; i++) {
        granted = await proveCessation(child, { slot: 0, sessionId: "s", timeoutMs: 2_000, processGroup: true });
        if (!granted) await Bun.sleep(25);
      }
      expect(granted).toMatchObject({ slot: 0, sessionId: "s", evidence: "process-group-gone" });
    } finally {
      try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
    }
  });

  test.skipIf(!sh)("[WP-6] withholds proof when the process outlives the timeout", async () => {
    // real runtime
    const child = Bun.spawn([sh!, "-c", "sleep 30"], { detached: true, stdout: "ignore", stderr: "ignore" });
    try {
      const result = await proveCessation(child, { slot: 0, sessionId: "s", timeoutMs: 50, processGroup: true });
      expect(result).toBeNull();
    } finally {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
      await child.exited;
    }
  });

  test.skipIf(!sh)("[WP-6] grants proof after a clean exit", async () => {
    // real runtime
    const child = Bun.spawn([sh!, "-c", "exit 0"], { detached: true, stdout: "ignore", stderr: "ignore" });
    const result = await proveCessation(child, { slot: 2, sessionId: "s", timeoutMs: 2_000, processGroup: true });
    expect(result).toMatchObject({ slot: 2, sessionId: "s", exitCode: 0 });
  });
});

describe("worker pool: per-session HOME", () => {
  test("[WP-7] a resumed session gets a fresh HOME with no readiness marker or credentials", () => {
    // controlled fake for the VM: real temp directories on this host stand in for the VM's HOME.
    const root = scratch();
    const first = provisionSessionHome(root, "sess-1");
    writeFileSync(first.readyMarker, "ready");
    mkdirSync(join(first.home, ".config"), { recursive: true });
    writeFileSync(join(first.home, ".config", "credentials.json"), '{"token":"old"}');
    expect(existsSync(first.readyMarker)).toBe(true);

    const resumed = provisionSessionHome(root, "sess-1");
    expect(resumed.home).not.toBe(first.home);
    expect(existsSync(resumed.readyMarker)).toBe(false);
    expect(existsSync(join(resumed.home, ".config", "credentials.json"))).toBe(false);
    expect(existsSync(first.home)).toBe(false);
    expect(resumed.generation).toBe(first.generation + 1);
  });

  test("[WP-7] two sessions never share a HOME", () => {
    const root = scratch();
    const a = provisionSessionHome(root, "sess-a");
    const b = provisionSessionHome(root, "sess-b");
    writeFileSync(a.readyMarker, "ready");
    expect(b.home).not.toBe(a.home);
    expect(existsSync(b.readyMarker)).toBe(false);
    // Provisioning b must not remove a's live HOME.
    expect(readFileSync(a.readyMarker, "utf8")).toBe("ready");
  });

  test("[WP-7] the worker environment points HOME at the fresh directory and carries no host credentials", () => {
    const root = scratch();
    const home = provisionSessionHome(root, "sess-1");
    const env = buildLowEnv({ PATH: "/usr/bin", ANTHROPIC_API_KEY: "host-secret", GH_TOKEN: "host-token" }, { home: home.home, tmp: home.tmp });
    expect(env.HOME).toBe(home.home);
    expect(env.TMPDIR).toBe(home.tmp);
    expect(JSON.stringify(env)).not.toContain("host-secret");
    expect(JSON.stringify(env)).not.toContain("host-token");
  });

  test("[WP-7] rejects a session id that could escape the root", () => {
    const root = scratch();
    for (const bad of ["", "../x", "a/b", "a\0b", ".", ".."]) {
      expect(() => provisionSessionHome(root, bad)).toThrow();
    }
  });
});
