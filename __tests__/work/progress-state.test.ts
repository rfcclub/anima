import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SANDBOX_BINARY } from "../../src/work/sandbox";

let implementation: Record<string, any> = {};
try { implementation = await import("../../src/work/progress-state"); } catch { /* initial RED */ }
const dirs: string[] = [];
function workspace() {
  const root = mkdtempSync(join(tmpdir(), "progress-state-")); dirs.push(root);
  const tree = join(root, "tree"), gitDir = join(root, "git"), home = join(root, "home"), tmp = join(root, "tmp");
  mkdirSync(home); mkdirSync(tmp);
  const init = Bun.spawnSync(["git", "init", "-q", `--separate-git-dir=${gitDir}`, tree]);
  if (init.exitCode !== 0) throw new Error("git init failed");
  writeFileSync(join(tree, "tracked.txt"), "one");
  if (Bun.spawnSync(["git", "-C", tree, "add", "tracked.txt"]).exitCode !== 0) throw new Error("git add failed");
  if (Bun.spawnSync(["git", "-C", tree, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "initial"]).exitCode !== 0) throw new Error("git commit failed");
  return { root, tree, gitDir, home, tmp, branch: "master", created: true };
}
async function sample(ws: ReturnType<typeof workspace>, signal = new AbortController().signal) {
  expect(typeof implementation.fingerprintWorkState).toBe("function");
  return implementation.fingerprintWorkState({ workspace: ws, denyReadRoots: [], signal, parentEnv: process.env });
}
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

const sandboxAvailable = existsSync(SANDBOX_BINARY);
if (!sandboxAvailable) console.warn("real sandbox fingerprint tests skipped: sandbox is unavailable");
const sandboxTest = sandboxAvailable ? test : test.skip;

function sampleSnapshotLogic(ws: ReturnType<typeof workspace>) {
  expect(typeof implementation.SNAPSHOT_PROGRAM).toBe("string");
  return Bun.spawnSync([implementation.SNAPSHOT_RUNTIME, "-e", implementation.SNAPSHOT_PROGRAM, ws.root, ws.tree, ws.gitDir], {
    cwd: ws.tree, env: { ...process.env, HOME: ws.home, TMPDIR: ws.tmp }, stdout: "pipe", stderr: "pipe",
  });
}

describe("progress state fingerprint", () => {
  test("regression #705: snapshot launcher ignores worker PATH and uses the host runtime", async () => {
    const ws = workspace();
    const spawn = Bun.spawn;
    let argv: string[] = [];
    (Bun as any).spawn = (args: string[]) => { argv = args; throw new Error("capture only"); };
    try {
      await implementation.fingerprintWorkState({
        workspace: ws, denyReadRoots: [], signal: new AbortController().signal, parentEnv: { PATH: ws.tree },
      });
    } finally { (Bun as any).spawn = spawn; }
    const node = process.platform === "darwin" ? Bun.which("node", { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin" }) : null;
    const index = argv.indexOf(implementation.SNAPSHOT_GUARDIAN);
    expect(index).toBeGreaterThan(1);
    expect(argv[index - 2]).toBe(node ?? process.execPath);
  });

  test("review-pid: abort after child exit never signals a remembered process group", async () => {
    const ws = workspace();
    const originalSpawn = Bun.spawn; const originalKill = process.kill;
    const signals: unknown[] = []; let output!: ReadableStreamDefaultController<Uint8Array>; let endCount = 0;
    const fake = { pid: 41818, exited: Promise.resolve(0), stdout: new ReadableStream<Uint8Array>({ start(c) { output = c; } }), stdin: { end() { endCount++; } }, kill() { signals.push("child.kill"); } };
    (Bun as any).spawn = () => fake;
    (process as any).kill = (...args: unknown[]) => { signals.push(args); return true; };
    try {
      const abort = new AbortController();
      const pending = sample(ws, abort.signal);
      await fake.exited;
      abort.abort(); output.close();
      expect(await pending).toBeNull();
      expect(signals).toEqual([]);
      expect(endCount).toBe(1);
    } finally { (Bun as any).spawn = originalSpawn; (process as any).kill = originalKill; }
  });

  test("review-pid: a live guardian terminates its own worker group when its control pipe closes", async () => {
    expect(typeof implementation.SNAPSHOT_GUARDIAN).toBe("string");
    const root = mkdtempSync(join(tmpdir(), "progress-guardian-")); dirs.push(root);
    const marker = join(root, "worker-pid");
    const worker = 'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 3000);';
    const child = Bun.spawn([implementation.SNAPSHOT_RUNTIME, "-e", implementation.SNAPSHOT_GUARDIAN, worker, marker], { stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true });
    try {
      const deadline = Date.now() + 2_000;
      while (!existsSync(marker) && Date.now() < deadline) await Bun.sleep(10);
      expect(existsSync(marker)).toBe(true);
      const pid = Number((await Bun.file(marker).text()).trim());
      child.stdin.end();
      const exit = await Promise.race([child.exited, Bun.sleep(2_000).then(() => null)]);
      expect(exit).not.toBeNull();
      const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
      const goneBy = Date.now() + 1_000;
      while (alive() && Date.now() < goneBy) await Bun.sleep(10);
      expect(alive()).toBe(false);
    } finally { if (child.exitCode === null) child.kill("SIGKILL"); }
  });

  test("review-snapshot: snapshot logic detects changes without following outside links", () => {
    const ws = workspace(); const outside = join(ws.root, "outside.txt");
    writeFileSync(outside, "first"); symlinkSync(outside, join(ws.tree, "link"));
    const first = sampleSnapshotLogic(ws); expect(first.exitCode).toBe(0);
    expect(first.stdout.toString()).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(outside, "changed");
    expect(sampleSnapshotLogic(ws).stdout.toString()).toBe(first.stdout.toString());
    writeFileSync(join(ws.tree, "tracked.txt"), "two");
    expect(sampleSnapshotLogic(ws).stdout.toString()).not.toBe(first.stdout.toString());
  });

  test("review-snapshot: oversized input is rejected by the actual snapshot logic", () => {
    const ws = workspace(); writeFileSync(join(ws.tree, "large.bin"), Buffer.alloc(9 * 1024 * 1024));
    expect(sampleSnapshotLogic(ws).exitCode).not.toBe(0);
  });

  test.skipIf(sandboxAvailable)("review-snapshot: unavailable sandbox produces unknown", async () => {
    expect(await sample(workspace())).toBeNull();
  });

  sandboxTest("detects same-size changes to tracked and nonignored untracked files", async () => {
    const ws = workspace();
    const first = await sample(ws); expect(first).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(join(ws.tree, "tracked.txt"), "two");
    const second = await sample(ws); expect(second).not.toBe(first);
    writeFileSync(join(ws.tree, "untracked.txt"), "abc");
    const third = await sample(ws); expect(third).not.toBe(second);
    writeFileSync(join(ws.tree, "untracked.txt"), "def");
    expect(await sample(ws)).not.toBe(third);
    console.info("sandbox verified: detects same-size changes to tracked and nonignored untracked files");
  });

  sandboxTest("does not follow a worktree symlink to an outside file", async () => {
    const ws = workspace(); const outside = join(ws.root, "outside.txt");
    writeFileSync(outside, "first"); symlinkSync(outside, join(ws.tree, "link"));
    const first = await sample(ws); expect(first).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(outside, "changed");
    expect(await sample(ws)).toBe(first);
  });

  sandboxTest("returns unknown for an oversized snapshot", async () => {
    const ws = workspace(); writeFileSync(join(ws.tree, "large.bin"), Buffer.alloc(9 * 1024 * 1024));
    expect(await sample(ws)).toBeNull();
  });

  test("returns unknown for an aborted snapshot", async () => {
    const ws = workspace();
    const controller = new AbortController(); controller.abort();
    expect(await sample(ws, controller.signal)).toBeNull();
  });
});
