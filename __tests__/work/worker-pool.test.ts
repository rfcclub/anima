/**
 * Evidence-first pilot for ANIMA #275 (rfcclub/anima#375): the worker-pool slice.
 * Each check here states one safety property as executable behaviour. Deterministic: no sleeps, no live VM.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { createWorkerPool, type PoolSnapshot } from "../../src/work/pool";

describe("worker pool: one slot, one session (SC-1)", () => {
  test("every concurrently reserved session receives a distinct slot", () => {
    const pool = createWorkerPool({ capacity: 4 });
    const sessions = ["s-1", "s-2", "s-3", "s-4"];
    const reserved = sessions.map((id) => pool.reserve(id));
    expect(reserved.every((r) => r.ok)).toBe(true);
    const slots = reserved.map((r) => (r.ok ? r.slot : -1));
    expect(new Set(slots).size).toBe(sessions.length);
    expect(slots).toEqual([1, 2, 3, 4]);
    // The pool agrees with its own answer: each slot is held by exactly one session.
    const snapshot = pool.snapshot();
    expect(snapshot.occupied.map((o) => o.sessionId).sort()).toEqual([...sessions].sort());
    expect(new Set(snapshot.occupied.map((o) => o.slot)).size).toBe(sessions.length);
  });

  test("reserving the same session twice returns the same slot and never spends a second one", () => {
    const pool = createWorkerPool({ capacity: 2 });
    const first = pool.reserve("s-1");
    const again = pool.reserve("s-1");
    expect(first.ok && again.ok).toBe(true);
    if (first.ok && again.ok) expect(again.slot).toBe(first.slot);
    expect(pool.snapshot().occupied).toEqual([{ slot: first.ok ? first.slot : -1, sessionId: "s-1" }]);
    const second = pool.reserve("s-2");
    expect(second.ok).toBe(true);
    // Only one slot is left: if the repeated reservation had spent one, this would be refused.
    expect(pool.reserve("s-3").ok).toBe(false);
  });
});

describe("worker pool: a full pool refuses without side effects (SC-1)", () => {
  test("a refusal consumes no session and leaves the waiting work's reservation state untouched", () => {
    const pool = createWorkerPool({ capacity: 2 });
    pool.reserve("s-1");
    pool.reserve("s-2");
    const before = pool.snapshot();
    const waiting = pool.reserve("s-3");
    expect(waiting).toEqual({ ok: false, reason: "full" });
    expect(pool.snapshot()).toEqual(before);
    // The waiting session still has no reservation, so nothing was consumed on its behalf.
    expect(pool.reservation("s-3")).toBeNull();
    // Releasing real capacity lets exactly that waiting session in, on the freed slot.
    const s1 = pool.reservation("s-1")!;
    expect(pool.release("s-1", { cessation: "proven" })).toEqual({ ok: true, slot: s1.slot, quarantined: false });
    const next = pool.reserve("s-3");
    expect(next.ok && next.slot).toBe(s1.slot);
  });
});

describe("worker pool: no slot reused without proven cessation (SC-2)", () => {
  test("an unproven stop quarantines the slot, so a full pool keeps refusing", () => {
    const pool = createWorkerPool({ capacity: 1 });
    const reserved = pool.reserve("s-1");
    expect(reserved.ok).toBe(true);
    const slot = reserved.ok ? reserved.slot : -1;
    expect(pool.release("s-1", { cessation: "unproven", check: "sweep found a survivor" }))
      .toEqual({ ok: true, slot, quarantined: true });
    expect(pool.reserve("s-2")).toEqual({ ok: false, reason: "full" });
    expect(pool.snapshot().quarantined).toEqual([{ slot, sessionId: "s-1", reason: "sweep found a survivor" }]);
  });

  test("a slot is reused only after positive cessation proof", () => {
    const pool = createWorkerPool({ capacity: 1 });
    const slot = pool.reserve("s-1").ok ? pool.reservation("s-1")!.slot : -1;
    pool.release("s-1", { cessation: "unproven", check: "unknown" });
    expect(pool.reserve("s-2").ok).toBe(false);
    // Later proof for the same session frees the slot; an unrelated claim of proof does not.
    expect(pool.release("s-2", { cessation: "proven" })).toEqual({ ok: false, reason: "not-reserved" });
    expect(pool.confirmCessation("s-1", "sweep later found nothing")).toEqual({ ok: true, slot });
    expect(pool.reserve("s-2").ok).toBe(true);
  });
});

describe("worker pool: restart (SC-2)", () => {
  test("a restored pool quarantines every slot that was occupied when the host died", () => {
    const first = createWorkerPool({ capacity: 2 });
    first.reserve("s-1");
    first.reserve("s-2");
    first.release("s-1", { cessation: "proven" });
    const snapshot = first.snapshot();

    const restarted = createWorkerPool({ capacity: 2, restored: snapshot });
    // The slot whose cessation was never reported must not serve anyone after the restart.
    expect(restarted.reserve("s-3").ok).toBe(true);
    expect(restarted.reservation("s-3")!.slot).toBe(1);
    expect(restarted.reserve("s-4")).toEqual({ ok: false, reason: "full" });
    expect(restarted.snapshot().quarantined).toEqual([
      { slot: 2, sessionId: "s-2", reason: "host exited without a cessation record" },
    ]);
  });

  test("a real bun process writes the snapshot; the restored pool still refuses the dead session's slot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pool-restart-"));
    const file = join(dir, "pool.json");
    try {
      const script = `
        import { createWorkerPool } from ${JSON.stringify(join(import.meta.dir, "../../src/work/pool.ts"))};
        import { writeFileSync } from "node:fs";
        const pool = createWorkerPool({ capacity: 2 });
        const kept = pool.reserve("s-alive");
        pool.reserve("s-dies");
        pool.release("s-alive", { cessation: "proven" });
        writeFileSync(${JSON.stringify(file)}, JSON.stringify(pool.snapshot()));
        process.exit(Number(kept.ok) === 1 ? 0 : 3);
      `;
      const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(stderr).toBe("");
      expect(code).toBe(0);
      const snapshot = JSON.parse(readFileSync(file, "utf-8")) as PoolSnapshot;
      expect(snapshot.occupied).toEqual([{ slot: 2, sessionId: "s-dies" }]);

      const restored = createWorkerPool({ capacity: 2, restored: snapshot });
      const next = restored.reserve("s-next");
      expect(next.ok && next.slot).toBe(1);
      expect(restored.reserve("s-other").ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("worker pool: inputs are checked (fail closed)", () => {
  test("invalid capacity, session ids and snapshots are refused", () => {
    for (const capacity of [0, -1, 1.5, Number.NaN]) {
      expect(() => createWorkerPool({ capacity })).toThrow();
    }
    const pool = createWorkerPool({ capacity: 1 });
    expect(() => pool.reserve("")).toThrow();
    expect(() => pool.reserve("bad session")).toThrow();
    expect(() => pool.release("never-reserved", { cessation: "proven" })).not.toThrow();
    expect(pool.release("never-reserved", { cessation: "proven" })).toEqual({ ok: false, reason: "not-reserved" });
    expect(pool.confirmCessation("never-reserved", "no")).toEqual({ ok: false, reason: "not-quarantined" });
    expect(() => createWorkerPool({
      capacity: 1, restored: { capacity: 1, occupied: [{ slot: 2, sessionId: "s-1" }], quarantined: [] },
    })).toThrow();
    expect(() => createWorkerPool({
      capacity: 1, restored: { capacity: 2, occupied: [], quarantined: [] },
    })).toThrow();
    expect(() => createWorkerPool({
      capacity: 1, restored: { capacity: 1, occupied: [], quarantined: [{ slot: 1, sessionId: "s", reason: "" }] },
    })).toThrow();
    // A snapshot hand-edited to drop a quarantine cannot make the pool reuse an occupied slot either.
    expect(() => createWorkerPool({
      capacity: 1, restored: { capacity: 1, occupied: [{ slot: 1, sessionId: "a" }, { slot: 1, sessionId: "b" }], quarantined: [] },
    })).toThrow();
  });
});

describe("fresh per-session home (SC-3)", () => {
  test("a resumed session gets a new HOME and inherits no readiness marker or credential", async () => {
    const { createContainerRunner } = await import("../../src/work/container-runner");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pool-home-")));
    for (const part of ["tree", "tmp", "home"]) mkdirSync(join(root, part));
    const seen = join(root, "homes.txt");
    // A controlled fake container (not a VM). Before doing anything it records, per run, whether the HOME it
    // was handed already holds a readiness marker or a credential-shaped file, then leaves its own behind.
    const binary = join(root, "fake-container");
    writeFileSync(binary, `#!/usr/bin/python3
import os, sys, time
if sys.argv[1] == "run":
    home = next(x[5:] for x in sys.argv if x.startswith("HOME="))
    inherited = os.path.exists(os.path.join(home, ".relay-ready")) or os.path.exists(os.path.join(home, "credential"))
    open(${JSON.stringify(seen)}, "a").write(home + " " + ("inherited" if inherited else "fresh") + "\\n")
    open(os.path.join(home, ".relay-ready"), "w").close()
    open(os.path.join(home, "credential"), "w").write("secret")
    time.sleep(0.1)
elif sys.argv[1] == "inspect":
    print("Error: container not found: " + sys.argv[2], file=sys.stderr)
    sys.exit(1)
`, { mode: 0o755 });
    try {
      const runner = createContainerRunner({ binary });
      const input = { sessionId: "s1", root, gatewayUrl: "http://127.0.0.1:12345", gatewayToken: "token", model: "m", task: "t", timeoutMs: 5000 };
      const first = await runner.start(input);
      await first.exited;
      const firstHome = readFileSync(seen, "utf-8").trim().split("\n")[0]!.split(" ")[0]!;
      expect(existsSync(join(firstHome, ".relay-ready"))).toBe(true);
      expect(await first.gone()).toBe(true);
      // The runner removed that whole session home once cessation was proven.
      expect(existsSync(firstHome)).toBe(false);
      expect(existsSync(join(firstHome, "credential"))).toBe(false);

      const second = await runner.start({ ...input, sessionId: "s2" });
      await second.exited;
      const lines = readFileSync(seen, "utf-8").trim().split("\n");
      const [secondHome, freshness] = lines[1]!.split(" ");
      expect(secondHome).not.toBe(firstHome);
      expect(secondHome!.startsWith(join(root, "home") + sep)).toBe(true);
      // The resumed session started from an empty home: no marker, no credential.
      expect(freshness).toBe("fresh");
      expect(await second.gone()).toBe(true);
      expect(existsSync(secondHome!)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
