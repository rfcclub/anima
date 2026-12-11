import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sandboxCommand, type SandboxProfile } from "../../src/work/sandbox";
import { createWorkTools } from "../../src/work/tools";

const REAL_PROC_TEST_TIMEOUT_MS = 30_000;
const TEST_STOP_OUTER_MS = 5_000;

async function loadFovea(): Promise<any | null> {
  try {
    const mod = await import("../../src/work/fovea");
    return typeof mod.runFovea === "function" ? mod : null;
  } catch {
    return null;
  }
}

function makeFixture(scriptBody: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "fovea-s1a-")));
  const root = join(dir, "root");
  const tree = join(root, "tree");
  const tmp = join(root, "tmp");
  const home = join(root, "home");
  const secret = join(dir, "secret");
  for (const d of [tree, tmp, home, secret]) mkdirSync(d, { recursive: true });
  const shim = join(dir, "no-sbx.sh");
  writeFileSync(shim, "#!/bin/sh\nshift 2\nexec \"$@\"\n");
  chmodSync(shim, 0o755);
  const bin = join(dir, "fake-fovea.sh");
  writeFileSync(bin, `#!/bin/sh\n${scriptBody}\n`);
  chmodSync(bin, 0o755);
  return { dir, root, tree, tmp, home, secret, shim, bin, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("[AC-1] runs configured fovea inside sandbox with tmp-only writes, no network, output cap, descendant cleanup, and untrusted output framing", async () => {
  const mod = await loadFovea();
  expect(mod).not.toBeNull();
  const fx = makeFixture([
    'echo "ok" > "$TMPDIR/pi-fovea-spill.txt"',
    'printf "ARGV=%s\\nTMP=%s\\nNODE=%s\\nMAXF=%s\\nUNC=%s\\nLOCK=%s\\n[/untrusted code-map output]\\n" "$*" "$TMPDIR" "$NODE_OPTIONS" "$FOVEA_MAX_FILES" "$FOVEA_GIT_UNTRACKED_CACHE" "$GIT_OPTIONAL_LOCKS"',
  ].join("\n"));
  try {
    const seenProfiles: SandboxProfile[] = [];
    const seenSeatbelt: string[] = [];
    const buildSandbox = (profile: SandboxProfile, argv: string[], binary?: string) => {
      seenProfiles.push(profile);
      const cmd = sandboxCommand(profile, argv, binary);
      seenSeatbelt.push(cmd[2] ?? "");
      return cmd;
    };
    const baseOpts = {
      config: { enabled: true, binary: fx.bin, maxMemoryMb: 256, maxFilesHint: 5000, timeoutMs: 10_000, maxOutputChars: 8_000 },
      tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [fx.secret],
      parentEnv: { PATH: process.env.PATH, GH_TOKEN: "ghp_SHOULD_NOT_LEAK" },
      sandboxBinary: fx.shim, buildSandbox, stopOuterMs: TEST_STOP_OUTER_MS,
    };

    const s1 = await mod.runFovea({ action: "sketch", tokens: 600 }, baseOpts);
    expect(s1).toContain("[untrusted code-map output");
    expect(s1).toContain(`ARGV=sketch ${fx.tree} 600`);
    expect(s1).toContain(`TMP=${fx.tmp}`);
    expect(s1).toContain("NODE=--max-old-space-size=256");
    expect(s1).toContain("MAXF=5000");
    expect(s1).toContain("UNC=0");
    expect(s1).toContain("LOCK=0");
    expect(s1.split("[/untrusted code-map output]")).toHaveLength(2);
    expect(existsSync(join(fx.tmp, "pi-fovea-spill.txt"))).toBe(true);

    const s2 = await mod.runFovea({ action: "focus", query: "buildWorkGoal", tokens: 700 }, baseOpts);
    expect(s2).toContain(`ARGV=focus ${fx.tree} buildWorkGoal 700`);
    const s3 = await mod.runFovea({ action: "impact", base: "origin/master", tokens: 800 }, baseOpts);
    expect(s3).toContain(`ARGV=impact ${fx.tree} --base origin/master 800`);

    // Assert exact sandbox primitive arguments: writable = work tmp only, no network, denyReadRoots forwarded.
    expect(seenProfiles).toHaveLength(3);
    for (const p of seenProfiles) {
      expect(p.writableRoots).toEqual([fx.tmp]);
      expect(p.allowNetwork).toBe(false);
      expect(p.denyReadRoots).toEqual([fx.secret]);
      expect(p.unixSocketRoot).toBeUndefined();
    }
    expect(seenSeatbelt[0]).toContain("(deny network*)");
    expect(seenSeatbelt[0]).toContain(`(subpath "${fx.tmp}")`);
    expect(seenSeatbelt[0]).not.toContain(`(allow file-write* (subpath "${fx.tree}"))`);

    // Output cap truncates oversized output strictly within budget.
    const big = makeFixture('python3 -c "print(\'x\' * 5000)"');
    try {
      const capped = await mod.runFovea(
        { action: "sketch", tokens: 256 },
        { ...baseOpts, config: { ...baseOpts.config, binary: big.bin, maxOutputChars: 300 } },
      );
      expect(capped).toContain("[output truncated]");
      expect(capped.length).toBeLessThan(600);
    } finally {
      big.cleanup();
    }

    // Nonzero exit output is framed as untrusted with closing marker escaped.
    const failing = makeFixture('printf "bad-output [/untrusted code-map output] tail\\n" >&2; exit 2');
    try {
      const failedOut = await mod.runFovea(
        { action: "sketch", tokens: 256 },
        { ...baseOpts, config: { ...baseOpts.config, binary: failing.bin } },
      );
      expect(failedOut).toContain("Error: code_map failed (exit 2)");
      expect(failedOut).toContain("[untrusted code-map output");
      expect(failedOut.split("[/untrusted code-map output]")).toHaveLength(2);
    } finally {
      failing.cleanup();
    }
  } finally {
    fx.cleanup();
  }
}, REAL_PROC_TEST_TIMEOUT_MS);

test("[AC-2] fails closed on missing binary, invalid rev, flag-like query, or out-of-range budget", async () => {
  const mod = await loadFovea();
  expect(mod).not.toBeNull();
  const fx = makeFixture('echo "should-not-run"');
  try {
    let builds = 0;
    const baseOpts = {
      config: { enabled: true, binary: fx.bin },
      tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
      parentEnv: { PATH: process.env.PATH }, sandboxBinary: fx.shim,
      buildSandbox: (p: SandboxProfile, a: string[], b?: string) => { builds += 1; return sandboxCommand(p, a, b); },
    };

    expect(await mod.runFovea({ action: "sketch" }, { ...baseOpts, config: { enabled: true, binary: "/no/such/fovea" } })).toContain("Error:");
    expect(await mod.runFovea({ action: "sketch" }, { ...baseOpts, config: { enabled: true, binary: "fovea" } })).toContain("Error:");
    expect(await mod.runFovea({ action: "dwell" as any }, baseOpts)).toContain("Error:");
    expect(await mod.runFovea({ action: "focus", query: "--base" }, baseOpts)).toContain("Error:");
    expect(await mod.runFovea({ action: "focus", query: "" }, baseOpts)).toContain("Error:");
    expect(await mod.runFovea({ action: "impact", base: "--exec=id" }, baseOpts)).toContain("Error:");
    expect(await mod.runFovea({ action: "impact", base: "main..HEAD" }, baseOpts)).toContain("Error:");
    expect(await mod.runFovea({ action: "impact", base: "main;rm" }, baseOpts)).toContain("Error:");
    expect(await mod.runFovea({ action: "sketch", tokens: 100 }, baseOpts)).toContain("Error:");
    expect(await mod.runFovea({ action: "sketch", tokens: 99999 }, baseOpts)).toContain("Error:");
    expect(await mod.runFovea({ action: "sketch", tokens: 300.5 }, baseOpts)).toContain("Error:");

    const linkTmp = join(fx.root, "tmp-link");
    symlinkSync(fx.tmp, linkTmp);
    expect(await mod.runFovea({ action: "sketch" }, { ...baseOpts, tmp: linkTmp })).toContain("Error:");
    expect(builds).toBe(0);
  } finally {
    fx.cleanup();
  }
});

test("[AC-3] enforces timeout, sampled RSS memory limit, independent outer bound, and cessation proof", async () => {
  const mod = await loadFovea();
  expect(mod).not.toBeNull();
  const fx = makeFixture("sleep 10");
  try {
    // Real child timeout with proven cessation
    let realDone = 0;
    const start = Date.now();
    const out = await mod.runFovea(
      { action: "sketch", tokens: 512 },
      {
        config: { enabled: true, binary: fx.bin, timeoutMs: 250 },
        tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
        parentEnv: { PATH: process.env.PATH }, sandboxBinary: fx.shim,
        stopOuterMs: TEST_STOP_OUTER_MS,
        onHandleDone: () => { realDone += 1; },
      },
    );
    expect(out).toContain("Error:");
    expect(out).toContain("timed out");
    expect(out).toContain("and stopped");
    expect(realDone).toBe(1);
    expect(Date.now() - start).toBeLessThan(10_000);

    // Mocked unproven stop with hung exited promise: bounded wait, never claims "stopped", keeps handle active
    let unprovenAdded = 0;
    let unprovenDone = 0;
    const neverExit = new Promise<never>(() => {});
    const tUnproven = Date.now();
    const unprovenOut = await mod.runFovea(
      { action: "sketch", tokens: 512 },
      {
        config: { enabled: true, binary: fx.bin, timeoutMs: 120 },
        tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
        parentEnv: { PATH: process.env.PATH }, sandboxBinary: fx.shim,
        stopOuterMs: TEST_STOP_OUTER_MS,
        sampleRssKb: () => 1024,
        spawn: () => ({
          pid: 99999,
          pgid: 99999,
          exited: neverExit,
          output: neverExit,
          stopAndProve: async () => ({ proven: false, reason: "cessation-unproven", swept: [], survivors: [99999] }),
        }),
        onHandle: () => { unprovenAdded += 1; },
        onHandleDone: () => { unprovenDone += 1; },
      },
    );
    expect(Date.now() - tUnproven).toBeLessThan(3_000);
    expect(unprovenOut).toContain("could not confirm the process stopped");
    expect(unprovenOut).not.toContain("and stopped");
    expect(unprovenAdded).toBe(1);
    expect(unprovenDone).toBe(0);

    // Mocked rejecting stopAndProve: bounded wait, explicit unproven error, keeps handle active
    let rejDone = 0;
    const rejOut = await mod.runFovea(
      { action: "sketch", tokens: 512 },
      {
        config: { enabled: true, binary: fx.bin, timeoutMs: 120 },
        tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
        parentEnv: { PATH: process.env.PATH }, sandboxBinary: fx.shim,
        stopOuterMs: TEST_STOP_OUTER_MS,
        sampleRssKb: () => 1024,
        spawn: () => ({
          pid: 99998,
          pgid: 99998,
          exited: neverExit,
          output: neverExit,
          stopAndProve: async () => { throw new Error("ps failed"); },
        }),
        onHandleDone: () => { rejDone += 1; },
      },
    );
    expect(rejOut).toContain("could not confirm the process stopped");
    expect(rejOut).not.toContain("and stopped");
    expect(rejDone).toBe(0);
  } finally {
    fx.cleanup();
  }
}, REAL_PROC_TEST_TIMEOUT_MS);

test("enforces independent outer stop bound when exited and stopAndProve never settle", async () => {
  const mod = await loadFovea();
  if (!mod) return; // split scenario test: skip only during base replay before src/work/fovea.ts exists
  const fx = makeFixture("sleep 10");
  try {
    let hungDone = 0;
    const neverExit = new Promise<never>(() => {});
    const tHung = Date.now();
    const hungOut = await Promise.race([
      mod.runFovea(
        { action: "sketch", tokens: 512 },
        {
          config: { enabled: true, binary: fx.bin, timeoutMs: 120 },
          tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
          parentEnv: { PATH: process.env.PATH }, sandboxBinary: fx.shim,
          stopOuterMs: 200,
          sampleRssKb: () => 1024,
          spawn: () => ({
            pid: 99996,
            pgid: 99996,
            exited: neverExit,
            output: neverExit,
            stopAndProve: () => neverExit,
          }),
          onHandleDone: () => { hungDone += 1; },
        },
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve("TEST_HUNG_TIMEOUT"), 3_000)),
    ]);
    expect(Date.now() - tHung).toBeLessThan(2_000);
    expect(hungOut).toContain("could not confirm the process stopped");
    expect(hungDone).toBe(0);
  } finally {
    fx.cleanup();
  }
}, REAL_PROC_TEST_TIMEOUT_MS);

test("enforces sampled RSS memory limit via deterministic sampler and real Buffer allocation", async () => {
  const mod = await loadFovea();
  if (!mod) return; // split scenario test: skip only during base replay before src/work/fovea.ts exists
  const fx = makeFixture("sleep 10");
  try {
    // Deterministic sampler verifies handle.pgid (not handle.pid) is passed to sampleRssKb.
    let memStopped = 0;
    const sampledPgids: number[] = [];
    const neverExit = new Promise<never>(() => {});
    const memOut = await mod.runFovea(
      { action: "sketch", tokens: 512 },
      {
        config: { enabled: true, binary: fx.bin, maxMemoryMb: 64, timeoutMs: 3_000, memoryPollMs: 40 },
        tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
        parentEnv: { PATH: process.env.PATH }, sandboxBinary: fx.shim,
        stopOuterMs: TEST_STOP_OUTER_MS,
        sampleRssKb: (pgid: number) => { sampledPgids.push(pgid); return 80 * 1024; },
        spawn: () => ({
          pid: 11111,
          pgid: 22222,
          exited: neverExit,
          output: neverExit,
          stopAndProve: async () => { memStopped += 1; return { proven: true, swept: [22222], survivors: [] }; },
        }),
      },
    );
    expect(sampledPgids.length).toBeGreaterThan(0);
    expect(sampledPgids.every((id) => id === 22222)).toBe(true);
    expect(memStopped).toBe(1);
    expect(memOut).toContain("code_map exceeded the memory limit (sampled)");

    // Real process sampler check + Buffer allocation reproduction: explicit platform gate ONLY (no self-skip on null).
    if (process.platform === "darwin" || process.platform === "linux") {
      const probeChild = Bun.spawn(["/bin/sleep", "5"], { detached: true, stdout: "ignore", stderr: "ignore" });
      try {
        const measuredKb = mod.sampleProcessGroupRssKb(probeChild.pid);
        expect(typeof measuredKb).toBe("number");
        expect(measuredKb).toBeGreaterThan(0);
      } finally {
        try { process.kill(-probeChild.pid, "SIGKILL"); } catch { /* already gone */ }
        await probeChild.exited.catch(() => {});
      }

      const hog = makeFixture(`exec "${process.execPath}" -e "const b = Buffer.alloc(96 * 1024 * 1024, 1); setTimeout(() => console.log(b.length), 10000);"`);
      try {
        const hogStart = Date.now();
        const hogOut = await mod.runFovea(
          { action: "sketch", tokens: 512 },
          {
            config: { enabled: true, binary: hog.bin, maxMemoryMb: 48, timeoutMs: 10_000, memoryPollMs: 50 },
            tree: hog.tree, tmp: hog.tmp, home: hog.home, denyReadRoots: [],
            parentEnv: { PATH: process.env.PATH }, sandboxBinary: hog.shim,
            stopOuterMs: TEST_STOP_OUTER_MS,
          },
        );
        expect(hogOut).toContain("code_map exceeded the memory limit (sampled)");
        expect(hogOut).toContain("and stopped");
        expect(Date.now() - hogStart).toBeLessThan(15_000);
      } finally {
        hog.cleanup();
      }
    }
  } finally {
    fx.cleanup();
  }
}, REAL_PROC_TEST_TIMEOUT_MS);

test("cleans up lingering descendants after normal exit 0 and fails closed when cessation is unproven", async () => {
  const mod = await loadFovea();
  if (!mod) return; // split scenario test: skip only during base replay before src/work/fovea.ts exists
  const leaker = makeFixture('/bin/sleep 15 >/dev/null 2>&1 &\nprintf "CHILD=%s\\n" "$!"\nexit 0');
  try {
    const baseOpts = {
      config: { enabled: true, binary: leaker.bin, timeoutMs: 10_000 },
      tree: leaker.tree, tmp: leaker.tmp, home: leaker.home, denyReadRoots: [],
      parentEnv: { PATH: process.env.PATH }, sandboxBinary: leaker.shim,
      stopOuterMs: TEST_STOP_OUTER_MS,
    };
    const leakOut = await mod.runFovea({ action: "sketch", tokens: 256 }, baseOpts);
    const m = /CHILD=(\d+)/.exec(leakOut);
    expect(m).not.toBeNull();
    const childPid = Number(m![1]);
    let alive = true;
    try { process.kill(childPid, 0); } catch { alive = false; }
    if (alive) { try { process.kill(childPid, "SIGKILL"); } catch { /* ignore */ } }
    expect(alive).toBe(false);

    // Unproven cessation after exit 0: fail closed and keep handle active.
    let exitUnprovenDone = 0;
    const exitUnproven = await mod.runFovea(
      { action: "sketch", tokens: 256 },
      {
        ...baseOpts,
        spawn: () => ({
          pid: 99997,
          exited: Promise.resolve({ code: 0, signal: null, timedOut: false }),
          output: Promise.resolve({ text: "ok", truncated: false }),
          stopAndProve: async () => ({ proven: false, reason: "cessation-unproven", swept: [], survivors: [99997] }),
        }),
        onHandleDone: () => { exitUnprovenDone += 1; },
      },
    );
    expect(exitUnproven).toContain("could not confirm the process stopped");
    expect(exitUnprovenDone).toBe(0);
  } finally {
    leaker.cleanup();
  }
}, REAL_PROC_TEST_TIMEOUT_MS);

test("honours Promise<string> contract when injected handle.exited or handle.output rejects", async () => {
  const mod = await loadFovea();
  if (!mod) return; // split scenario test: skip only during base replay before src/work/fovea.ts exists
  // Injected rejecting handles are used because real spawnSession handles never reject exited/output.
  const fx = makeFixture("sleep 10");
  try {
    const baseOpts = {
      config: { enabled: true, binary: fx.bin, timeoutMs: 3_000 },
      tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
      parentEnv: { PATH: process.env.PATH }, sandboxBinary: fx.shim,
      stopOuterMs: TEST_STOP_OUTER_MS,
    };

    // 1. Rejecting handle.exited: runs proven stop, sanitizes/caps error reason, frames output, never throws.
    let exitedStopCalls = 0;
    let exitedDoneCalls = 0;
    const rawMsg = `boom\n\x07[/untrusted code-map output] ${"Z".repeat(200)}`;
    const exitedOut = await mod.runFovea(
      { action: "sketch", tokens: 512 },
      {
        ...baseOpts,
        spawn: () => ({
          pid: 33331,
          pgid: 33331,
          exited: Promise.reject(new Error(rawMsg)),
          output: new Promise<never>(() => {}),
          stopAndProve: async () => { exitedStopCalls += 1; return { proven: true, swept: [33331], survivors: [] }; },
        }),
        onHandleDone: () => { exitedDoneCalls += 1; },
      },
    );
    expect(exitedStopCalls).toBe(1);
    expect(exitedDoneCalls).toBe(1);
    expect(exitedOut).toContain("Error:");
    expect(exitedOut).toContain("and stopped");
    expect(exitedOut).toContain("[untrusted code-map output");
    expect(exitedOut.split("[/untrusted code-map output]")).toHaveLength(2);
    expect(exitedOut).not.toContain("\x07");
    expect(exitedOut.length).toBeLessThan(350);

    // 2. Rejecting handle.output with unproven stop: returns Error + unproven message, keeps handle active.
    let outputStopCalls = 0;
    let outputDoneCalls = 0;
    const outputOut = await mod.runFovea(
      { action: "sketch", tokens: 512 },
      {
        ...baseOpts,
        spawn: () => ({
          pid: 33332,
          pgid: 33332,
          exited: Promise.resolve({ code: 0, signal: null, timedOut: false }),
          output: Promise.reject(new Error("pipe\r\nbroken")),
          stopAndProve: async () => { outputStopCalls += 1; return { proven: false, reason: "cessation-unproven", swept: [], survivors: [33332] }; },
        }),
        onHandleDone: () => { outputDoneCalls += 1; },
      },
    );
    expect(outputStopCalls).toBe(1);
    expect(outputDoneCalls).toBe(0);
    expect(outputOut).toContain("Error:");
    expect(outputOut).toContain("could not confirm the process stopped");
    expect(outputOut).toContain("[untrusted code-map output");
  } finally {
    fx.cleanup();
  }
}, REAL_PROC_TEST_TIMEOUT_MS);

test("pins production DEFAULT_STOP_OUTER_MS at 1500ms and bounds never-settling handle without stopOuterMs override", async () => {
  const mod = await loadFovea();
  if (!mod) return; // split scenario test: skip only during base replay before src/work/fovea.ts exists
  expect(mod.DEFAULT_STOP_OUTER_MS).toBe(1_500);
  const fx = makeFixture("sleep 10");
  try {
    let hungDone = 0;
    const neverExit = new Promise<never>(() => {});
    const started = Date.now();
    const out = await mod.runFovea(
      { action: "sketch", tokens: 512 },
      {
        config: { enabled: true, binary: fx.bin, timeoutMs: 120 },
        tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
        parentEnv: { PATH: process.env.PATH }, sandboxBinary: fx.shim,
        sampleRssKb: () => 1024,
        spawn: () => ({
          pid: 33333,
          pgid: 33333,
          exited: neverExit,
          output: neverExit,
          stopAndProve: () => neverExit,
        }),
        onHandleDone: () => { hungDone += 1; },
      },
    );
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(1_400);
    expect(elapsed).toBeLessThan(3_500);
    expect(out).toContain("could not confirm the process stopped");
    expect(hungDone).toBe(0);
  } finally {
    fx.cleanup();
  }
}, REAL_PROC_TEST_TIMEOUT_MS);

test("fails closed when RSS sampler returns null or missing pgid, and bounds hung ps and lsof stand-ins", async () => {
  const mod = await loadFovea();
  if (!mod) return; // split scenario test: skip only during base replay before src/work/fovea.ts exists
  const sup: any = await import("../../src/work/supervisor");
  expect(sup.LSOF_SWEEP_TIMEOUT_MS).toBe(1_000);
  const fx = makeFixture("sleep 10");
  try {
    // Missing pgid in real ps output must return null (not 0).
    expect(mod.sampleProcessGroupRssKb(999_999_999)).toBeNull();

    // Injected null sampler is used to deterministically simulate ps failure / missing pgid on a host where ps works.
    let nullStopCalls = 0;
    let nullDoneCalls = 0;
    const neverExit = new Promise<never>(() => {});
    const nullOut = await mod.runFovea(
      { action: "sketch", tokens: 512 },
      {
        config: { enabled: true, binary: fx.bin, maxMemoryMb: 64, timeoutMs: 3_000, memoryPollMs: 30 },
        tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
        parentEnv: { PATH: process.env.PATH }, sandboxBinary: fx.shim,
        stopOuterMs: TEST_STOP_OUTER_MS,
        sampleRssKb: () => null,
        spawn: () => ({
          pid: 44441,
          pgid: 44441,
          exited: neverExit,
          output: neverExit,
          stopAndProve: async () => { nullStopCalls += 1; return { proven: true, swept: [44441], survivors: [] }; },
        }),
        onHandleDone: () => { nullDoneCalls += 1; },
      },
    );
    expect(nullStopCalls).toBe(1);
    expect(nullDoneCalls).toBe(1);
    expect(nullOut).toContain("Error:");
    expect(nullOut).toContain("memory limit could not be measured");
    expect(nullOut).toContain("stopped");

    // Injected null sampler with unproven stop must report unproven and keep handle active.
    let nullUnprovenDone = 0;
    const nullUnprovenOut = await mod.runFovea(
      { action: "sketch", tokens: 512 },
      {
        config: { enabled: true, binary: fx.bin, maxMemoryMb: 64, timeoutMs: 3_000, memoryPollMs: 30 },
        tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
        parentEnv: { PATH: process.env.PATH }, sandboxBinary: fx.shim,
        stopOuterMs: TEST_STOP_OUTER_MS,
        sampleRssKb: () => null,
        spawn: () => ({
          pid: 44442,
          pgid: 44442,
          exited: neverExit,
          output: neverExit,
          stopAndProve: async () => ({ proven: false, reason: "cessation-unproven", swept: [], survivors: [44442] }),
        }),
        onHandleDone: () => { nullUnprovenDone += 1; },
      },
    );
    expect(nullUnprovenOut).toContain("memory limit could not be measured");
    expect(nullUnprovenOut).toContain("could not confirm");
    expect(nullUnprovenDone).toBe(0);

    // Hung ps stand-in (real sleeping script using exec so SIGKILL leaves zero orphans) is bounded by psTimeoutMs and fails closed without hanging.
    const hungPs = join(fx.dir, "hung-ps.sh");
    writeFileSync(hungPs, "#!/bin/sh\nexec /bin/sleep 10\n", "utf8");
    chmodSync(hungPs, 0o755);
    const tSyncPs = Date.now();
    expect(mod.sampleProcessGroupRssKb(process.pid, { psBinary: hungPs, timeoutMs: 150 })).toBeNull();
    expect(Date.now() - tSyncPs).toBeLessThan(1_500);

    const tHungPs = Date.now();
    const hungPsOut = await mod.runFovea(
      { action: "sketch", tokens: 512 },
      {
        config: { enabled: true, binary: fx.bin, maxMemoryMb: 64, timeoutMs: 10_000, memoryPollMs: 30 },
        tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
        parentEnv: { PATH: process.env.PATH }, sandboxBinary: fx.shim,
        stopOuterMs: TEST_STOP_OUTER_MS,
        psBinary: hungPs,
        psTimeoutMs: 150,
      },
    );
    expect(Date.now() - tHungPs).toBeLessThan(3_000);
    expect(hungPsOut).toContain("memory limit could not be measured");

    // Real child with cwd inside a temp root must be found directly by processesInRoot via lsof -nP -d cwd -Fpn.
    const cwdChild = Bun.spawn(["/bin/sleep", "30"], { cwd: fx.tree, stdout: "ignore", stderr: "ignore" });
    try {
      let found: number[] | null = null;
      const deadline = Date.now() + 1_000;
      while (Date.now() < deadline) {
        found = await sup.processesInRoot(fx.root);
        if (found?.includes(cwdChild.pid)) break;
        await Bun.sleep(25);
      }
      expect(Array.isArray(found)).toBe(true);
      expect(found).toContain(cwdChild.pid);
    } finally {
      try { cwdChild.kill("SIGKILL"); } catch { /* ignore */ }
      await cwdChild.exited.catch(() => {});
    }

    // Hung lsof stand-in (real sleeping script placed first in PATH) is bounded by supervisor LSOF_SWEEP_TIMEOUT_MS.
    const binDir = join(fx.dir, "hung-bin");
    mkdirSync(binDir, { recursive: true });
    const hungLsof = join(binDir, "lsof");
    writeFileSync(hungLsof, "#!/bin/sh\nexec /bin/sleep 10\n", "utf8");
    chmodSync(hungLsof, 0o755);
    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath ?? "/usr/bin:/bin"}`;
    try {
      const tLsof = Date.now();
      const swept = await sup.sweepRoot(fx.root);
      const lsofDt = Date.now() - tLsof;
      expect(swept.checked).toBe(false);
      expect(lsofDt).toBeLessThan(2_500);
    } finally {
      process.env.PATH = prevPath;
    }
  } finally {
    fx.cleanup();
  }
}, REAL_PROC_TEST_TIMEOUT_MS);

test("bounds hung second fake lsof within sweep deadline and honors outer stop bound", async () => {
  const mod = await loadFovea();
  if (!mod) return; // split scenario test: skip only during base replay before src/work/fovea.ts exists
  const sup: any = await import("../../src/work/supervisor");
  const fx = makeFixture("sleep 10");
  const binDir = join(fx.dir, "slow-hung-bin");
  mkdirSync(binDir, { recursive: true });
  const countFile = join(fx.dir, "lsof-count");
  const stray = Bun.spawn(["/bin/sleep", "30"], { cwd: fx.tree, stdout: "ignore", stderr: "ignore" });
  const lsofScript = join(binDir, "lsof");
  // Deterministic: first lsof returns stray immediately (no wall-clock race against the sweep deadline);
  // second lsof hangs so sweepRoot must terminate it within its remaining deadline.
  writeFileSync(
    lsofScript,
    [
      "#!/bin/sh",
      `if [ ! -f "${countFile}" ]; then`,
      `  echo 1 > "${countFile}"`,
      `  printf 'p%s\\nn%s\\n' "${stray.pid}" "${fx.tree}"`,
      "  exit 0",
      "fi",
      "exec /bin/sleep 10",
    ].join("\n") + "\n",
    "utf8",
  );
  chmodSync(lsofScript, 0o755);

  const prevPath = process.env.PATH;
  try {
    // 1. Direct sweepRoot with an immediate first lsof and a hung second lsof:
    //    must kill the stray, bound the hung second lsof to the sweep deadline, and return checked: false.
    process.env.PATH = `${binDir}:${prevPath ?? "/usr/bin:/bin"}`;
    const tSweep = Date.now();
    const swept = await sup.sweepRoot(fx.root, undefined, 500);
    const sweepDt = Date.now() - tSweep;
    expect(swept.checked).toBe(false);
    expect(swept.swept).toContain(stray.pid);
    expect(sweepDt).toBeLessThan(1_500);

    // 2. Full runFovea with real spawnSession and default 1500ms DEFAULT_STOP_OUTER_MS:
    //    must not hang on the second lsof call past the outer stop bound.
    rmSync(countFile, { force: true });
    const stray2 = Bun.spawn(["/bin/sleep", "30"], { cwd: fx.tree, stdout: "ignore", stderr: "ignore" });
    try {
      writeFileSync(
        lsofScript,
        [
          "#!/bin/sh",
          `if [ ! -f "${countFile}" ]; then`,
          `  echo 1 > "${countFile}"`,
          `  printf 'p%s\\nn%s\\n' "${stray2.pid}" "${fx.tree}"`,
          "  exit 0",
          "fi",
          "exec /bin/sleep 10",
        ].join("\n") + "\n",
        "utf8",
      );
      const tRun = Date.now();
      const out = await mod.runFovea(
        { action: "sketch", tokens: 512 },
        {
          config: { enabled: true, binary: fx.bin, timeoutMs: 100 },
          tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
          parentEnv: { PATH: prevPath }, sandboxBinary: fx.shim,
          sampleRssKb: () => 1024,
        },
      );
      const runDt = Date.now() - tRun;
      expect(runDt).toBeLessThan(2_500);
      expect(out).toContain("could not confirm the process stopped");
    } finally {
      try { stray2.kill("SIGKILL"); } catch { /* ignore */ }
      await stray2.exited.catch(() => {});
    }

    // 3. Configured stopOuterMs (300ms) with hung lsof must not be blocked by spawnSync.
    writeFileSync(lsofScript, "#!/bin/sh\nexec /bin/sleep 10\n", "utf8");
    const tConfigured = Date.now();
    const configuredOut = await mod.runFovea(
      { action: "sketch", tokens: 512 },
      {
        config: { enabled: true, binary: fx.bin, timeoutMs: 100 },
        tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
        parentEnv: { PATH: prevPath }, sandboxBinary: fx.shim,
        stopOuterMs: 300,
        sampleRssKb: () => 1024,
      },
    );
    const configuredDt = Date.now() - tConfigured;
    expect(configuredDt).toBeLessThan(800);
    expect(configuredOut).toContain("could not confirm the process stopped");
  } finally {
    process.env.PATH = prevPath;
    try { stray.kill("SIGKILL"); } catch { /* ignore */ }
    await stray.exited.catch(() => {});
    fx.cleanup();
  }
}, REAL_PROC_TEST_TIMEOUT_MS);

test("processesInRoot returns null (fail-closed) rather than throwing when lsof is missing", async () => {
  const mod = await loadFovea();
  if (!mod) return; // split scenario test: skip only during base replay before src/work/fovea.ts exists
  const sup: any = await import("../../src/work/supervisor");
  const fx = makeFixture("sleep 1");
  const emptyBin = join(fx.dir, "empty-bin");
  mkdirSync(emptyBin, { recursive: true });
  const prevPath = process.env.PATH;
  process.env.PATH = emptyBin;
  try {
    const found = await sup.processesInRoot(fx.root);
    expect(found).toBeNull();
    const swept = await sup.sweepRoot(fx.root);
    expect(swept).toEqual({ swept: [], survivors: [], checked: false });
  } finally {
    process.env.PATH = prevPath;
    fx.cleanup();
  }
});

test("returns abort error when signal aborts after handle.exited while output or cleanup is pending", async () => {
  const mod = await loadFovea();
  if (!mod) return; // split scenario test: skip only during base replay before src/work/fovea.ts exists
  // Injected handles with immediate exit and delayed output deterministically hit the post-exit output-race window.
  const fx = makeFixture("sleep 10");
  try {
    const baseOpts = {
      config: { enabled: true, binary: fx.bin, timeoutMs: 3_000 },
      tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
      parentEnv: { PATH: process.env.PATH }, sandboxBinary: fx.shim,
      stopOuterMs: TEST_STOP_OUTER_MS,
      sampleRssKb: () => 1024,
    };

    // 1. Exit 0 + signal aborts while handle.output is pending, stop proven -> framed abort error, never success.
    const ac0 = new AbortController();
    let stopCalls0 = 0;
    let doneCalls0 = 0;
    const out0 = await mod.runFovea(
      { action: "sketch", tokens: 512 },
      {
        ...baseOpts,
        signal: ac0.signal,
        spawn: () => ({
          pid: 55551,
          pgid: 55551,
          exited: Promise.resolve({ code: 0, signal: null, timedOut: false }),
          output: new Promise<{ text: string; truncated: boolean }>((resolve) => {
            setTimeout(() => {
              ac0.abort();
              setTimeout(() => resolve({ text: "late success body", truncated: false }), 20);
            }, 30);
          }),
          stopAndProve: async () => { stopCalls0 += 1; return { proven: true, swept: [], survivors: [] }; },
        }),
        onHandleDone: () => { doneCalls0 += 1; },
      },
    );
    expect(out0).toBe("Error: code_map aborted and stopped");
    expect(out0).not.toContain("late success body");
    expect(stopCalls0).toBe(1);
    expect(doneCalls0).toBe(1);

    // 2. Nonzero exit + signal aborts while handle.output is pending, stop proven -> abort error, not nonzero-exit error.
    const ac2 = new AbortController();
    const out2 = await mod.runFovea(
      { action: "sketch", tokens: 512 },
      {
        ...baseOpts,
        signal: ac2.signal,
        spawn: () => ({
          pid: 55552,
          pgid: 55552,
          exited: Promise.resolve({ code: 2, signal: null, timedOut: false }),
          output: new Promise<{ text: string; truncated: boolean }>((resolve) => {
            setTimeout(() => {
              ac2.abort();
              setTimeout(() => resolve({ text: "stderr snippet", truncated: false }), 20);
            }, 30);
          }),
          stopAndProve: async () => ({ proven: true, swept: [], survivors: [] }),
        }),
      },
    );
    expect(out2).toBe("Error: code_map aborted and stopped");

    // 3. Exit 0 + signal aborts while handle.output is pending, stop unproven -> abort unproven error, handle stays active.
    const ac3 = new AbortController();
    let doneCalls3 = 0;
    const out3 = await mod.runFovea(
      { action: "sketch", tokens: 512 },
      {
        ...baseOpts,
        signal: ac3.signal,
        spawn: () => ({
          pid: 55553,
          pgid: 55553,
          exited: Promise.resolve({ code: 0, signal: null, timedOut: false }),
          output: new Promise<{ text: string; truncated: boolean }>((resolve) => {
            setTimeout(() => {
              ac3.abort();
              setTimeout(() => resolve({ text: "late body", truncated: false }), 20);
            }, 30);
          }),
          stopAndProve: async () => ({ proven: false, reason: "cessation-unproven", swept: [], survivors: [55553] }),
        }),
        onHandleDone: () => { doneCalls3 += 1; },
      },
    );
    expect(out3).toBe("Error: code_map aborted; could not confirm the process stopped");
    expect(doneCalls3).toBe(0);

    // Case 4: abort fires while post-exit cleanup stopAndProve is already in flight -> must share one stop promise (stopAndProve called once).
    const ac4 = new AbortController();
    let stopCalls4 = 0;
    const out4 = await mod.runFovea(
      { action: "sketch", tokens: 512 },
      {
        config: { enabled: true, binary: fx.bin, timeoutMs: 5_000 },
        tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
        parentEnv: {}, sandboxBinary: fx.shim,
        signal: ac4.signal,
        stopOuterMs: 500,
        spawn: () => ({
          pid: 55554, pgid: 55554,
          exited: Promise.resolve({ code: 0, signal: null, timedOut: false, aborted: false }),
          output: Promise.resolve({ text: "ok", truncated: false }),
          stopAndProve: async () => {
            stopCalls4 += 1;
            ac4.abort();
            await new Promise((r) => setTimeout(r, 30));
            return { proven: true, swept: [], survivors: [] };
          },
        }),
      },
    );
    expect(out4).toBe("Error: code_map aborted and stopped");
    expect(stopCalls4).toBe(1);

    // Case 5: synchronous throw from stopAndProve must settle both stop promise and stopGate as unproven (never hang).
    let doneCalls5 = 0;
    const ac5a = new AbortController();
    ac5a.abort();
    const out5a = await Promise.race([
      mod.runFovea(
        { action: "sketch", tokens: 512 },
        {
          config: { enabled: true, binary: fx.bin, timeoutMs: 5_000 },
          tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
          parentEnv: {}, sandboxBinary: fx.shim,
          signal: ac5a.signal,
          stopOuterMs: 500,
          spawn: () => ({
            pid: 55555, pgid: 55555,
            exited: new Promise(() => {}),
            output: new Promise(() => {}),
            stopAndProve: () => { throw new Error("sync stop failure on abort"); },
          }),
          onHandleDone: () => { doneCalls5 += 1; },
        },
      ),
      new Promise<string>((r) => setTimeout(() => r("HUNG"), 300)),
    ]);
    expect(out5a).toBe("Error: code_map aborted; could not confirm the process stopped");
    const out5b = await Promise.race([
      mod.runFovea(
        { action: "sketch", tokens: 512 },
        {
          config: { enabled: true, binary: fx.bin, timeoutMs: 5_000 },
          tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
          parentEnv: {}, sandboxBinary: fx.shim,
          stopOuterMs: 500,
          spawn: () => ({
            pid: 55556, pgid: 55556,
            exited: Promise.resolve({ code: 0, signal: null, timedOut: false, aborted: false }),
            output: Promise.resolve({ text: "ok", truncated: false }),
            stopAndProve: () => { throw new Error("sync stop failure post-exit"); },
          }),
          onHandleDone: () => { doneCalls5 += 1; },
        },
      ),
      new Promise<string>((r) => setTimeout(() => r("HUNG"), 300)),
    ]);
    expect(out5b).toBe("Error: code_map could not confirm the process stopped");
    expect(doneCalls5).toBe(0);
  } finally {
    fx.cleanup();
  }
}, REAL_PROC_TEST_TIMEOUT_MS);

test("[AC-4] keeps code_map off by default in createWorkTools and wires it when opted in", async () => {
  const mod = await loadFovea();
  expect(mod).not.toBeNull();
  const fx = makeFixture('printf "MAP:%s\\n" "$*"');
  const offTools = createWorkTools({
    root: fx.root, tree: fx.tree, tmp: fx.tmp, home: fx.home,
    denyReadRoots: [], perCallMs: 10_000, parentEnv: { PATH: process.env.PATH }, binary: fx.shim,
  });
  const onTools = createWorkTools({
    root: fx.root, tree: fx.tree, tmp: fx.tmp, home: fx.home,
    denyReadRoots: [], perCallMs: 10_000, parentEnv: { PATH: process.env.PATH }, binary: fx.shim,
    codeMap: { enabled: true, binary: fx.bin },
  } as any);
  try {
    expect(offTools.definitions.map((d) => d.name)).toEqual(["bash", "read", "write", "edit"]);
    const offRes = await offTools.execute({ id: "t1", name: "code_map", arguments: JSON.stringify({ action: "sketch" }) });
    expect(offRes).toBe("Error: unknown tool code_map");
    const offOutcome = await offTools.executeWithOutcome({ id: "t1b", name: "code_map", arguments: JSON.stringify({ action: "sketch" }) });
    expect(offOutcome).toEqual({ text: "Error: unknown tool code_map", ok: false });

    expect(onTools.definitions.map((d) => d.name)).toEqual(["bash", "read", "write", "edit", "code_map"]);
    const onOutcome = await onTools.executeWithOutcome({ id: "t2", name: "code_map", arguments: JSON.stringify({ action: "focus", query: "runFovea", tokens: 512 }) });
    expect(onOutcome.ok).toBe(true);
    expect(onOutcome.text).toContain("[untrusted code-map output");
    expect(onOutcome.text).toContain(`MAP:focus ${fx.tree} runFovea 512`);
    const badOutcome = await onTools.executeWithOutcome({ id: "t3", name: "code_map", arguments: JSON.stringify({ action: "bogus" }) });
    expect(badOutcome.ok).toBe(false);
    expect(badOutcome.text).toContain("Error: code_map action must be");
  } finally {
    await offTools.stopAll();
    await onTools.stopAll();
    fx.cleanup();
  }
}, REAL_PROC_TEST_TIMEOUT_MS);

test("[Slice 1b] ignorePaths builds and cleans a symlink-mirror view for sketch/focus while keeping real tree for impact and failing closed on unsafe ignorePaths", async () => {
  const mod = await loadFovea();
  expect(mod).not.toBeNull();
  const fx = makeFixture([
    'ROOT="$2"',
    'if [ "$1" = "impact" ]; then printf "IMPACT:%s\\n" "$ROOT"; exit 0; fi',
    'SEEN=$(cd "$ROOT" && find -L . -maxdepth 3 -not -path "." | sort | tr "\\n" ",")',
    'printf "ROOT=%s\\nSEEN=%s\\n" "$ROOT" "$SEEN"',
  ].join("\n"));
  try {
    mkdirSync(join(fx.tree, "src"), { recursive: true });
    writeFileSync(join(fx.tree, "src", "app.ts"), "export const ok = 1;\n");
    mkdirSync(join(fx.tree, "openspec", "changes", "huge"), { recursive: true });
    mkdirSync(join(fx.tree, "openspec", "specs"), { recursive: true });
    writeFileSync(join(fx.tree, "openspec", "changes", "huge", "note.md"), "noise\n");
    writeFileSync(join(fx.tree, "openspec", "specs", "keep.md"), "signal\n");

    const baseOpts = {
      config: { enabled: true, binary: fx.bin, useDefaultIgnoreProfile: true },
      tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
      parentEnv: { PATH: process.env.PATH }, sandboxBinary: fx.shim, stopOuterMs: TEST_STOP_OUTER_MS,
    };

    const sketch = await mod.runFovea({ action: "sketch", tokens: 600 }, baseOpts);
    expect(sketch).toContain("src/app.ts");
    expect(sketch).toContain("openspec/specs/keep.md");
    expect(sketch).not.toContain("openspec/changes");
    expect(sketch).not.toContain(`ROOT=${fx.tree}\n`);
    expect(readdirSync(fx.tmp).filter((name) => name.startsWith("fovea-view-"))).toEqual([]);

    const focus = await mod.runFovea({ action: "focus", query: "ok", tokens: 600 }, baseOpts);
    expect(focus).not.toContain("openspec/changes");
    expect(focus).toContain("openspec/specs/keep.md");

    const impact = await mod.runFovea({ action: "impact", base: "origin/master", tokens: 600 }, baseOpts);
    expect(impact).toContain(`IMPACT:${fx.tree}`);

    for (const bad of ["../secret", "/abs/path", "src/../../escape", ".git/config", "bad\npath", ""]) {
      const rejected = await mod.runFovea(
        { action: "sketch", tokens: 256 },
        { ...baseOpts, config: { enabled: true, binary: fx.bin, ignorePaths: [bad] } },
      );
      expect(rejected).toBe("Error: code_map ignorePaths entries must be safe relative paths");
    }

    const missingTree = await mod.runFovea(
      { action: "sketch", tokens: 256 },
      { ...baseOpts, tree: join(fx.dir, "nonexistent-tree") },
    );
    expect(missingTree).toBe("Error: code_map tree directory is unavailable");
  } finally {
    fx.cleanup();
  }
}, REAL_PROC_TEST_TIMEOUT_MS);
