import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewTreePreparer } from "../../src/mesh-jobs/review-tree";
import {
  ApfsCloneError,
  assertNormalRepository,
  assertSameDevice,
  cloneDirectoryApfs,
  cloneDirectoryApfsSync,
} from "../../src/work/apfs-clone";
import { prepareOrderWorkspace } from "../../src/work/order-workspace";
import { sandboxCommand } from "../../src/work/sandbox";
import { seatbeltTest } from "../helpers/seatbelt";

const macTest = test.skipIf(process.platform !== "darwin");

let tmp: string;

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(
    ["git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args],
    {
      cwd,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: tmp,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    },
  );
  if (r.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString().trim()}`);
  }
  return r.stdout.toString().trim();
}

function makeNormalRepo(name: string): { repoDir: string; originDir: string; headSha: string } {
  const originDir = join(tmp, `${name}-origin.git`);
  const repoDir = join(tmp, name);
  git(tmp, "init", "--bare", "-q", "-b", "main", originDir);
  git(tmp, "clone", "-q", originDir, repoDir);
  writeFileSync(join(repoDir, ".gitignore"), "node_modules/\n");
  writeFileSync(join(repoDir, "README.md"), "hello\n");
  git(repoDir, "add", ".gitignore", "README.md");
  git(repoDir, "commit", "-qm", "initial");
  git(repoDir, "push", "-q", "origin", "main");
  mkdirSync(join(repoDir, "node_modules"), { recursive: true });
  writeFileSync(join(repoDir, "node_modules", "marker.txt"), "deps-ok\n");
  const headSha = git(repoDir, "rev-parse", "HEAD");
  return { repoDir, originDir, headSha };
}

function makeFailingCp(partialFile?: string): string {
  const cpPath = join(tmp, `fail-cp-${Math.random().toString(16).slice(2)}.sh`);
  const script = partialFile
    ? `#!/bin/sh\nmkdir -p "$3"\nprintf partial > "$3/${partialFile}"\necho "clonefile unsupported" >&2\nexit 1\n`
    : `#!/bin/sh\necho "clonefile unsupported" >&2\nexit 1\n`;
  writeFileSync(cpPath, script);
  chmodSync(cpPath, 0o755);
  return cpPath;
}

function makeSleepingCp(): string {
  const cpPath = join(tmp, `sleep-cp-${Math.random().toString(16).slice(2)}.sh`);
  writeFileSync(cpPath, `#!/bin/sh\nmkdir -p "$3"\nprintf partial > "$3/partial.txt"\nexec /bin/sleep 30\n`);
  chmodSync(cpPath, 0o755);
  return cpPath;
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "anima-apfs-clone-test-")));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("apfs-clone helpers (#1243)", () => {
  test("assertNormalRepository accepts normal repo and refuses linked worktree and bare repo", () => {
    const { repoDir, originDir } = makeNormalRepo("normal");
    expect(() => assertNormalRepository(repoDir)).not.toThrow();

    const wtDir = join(tmp, "linked-wt");
    git(repoDir, "worktree", "add", "-q", "-b", "wt-branch", wtDir);
    expect(() => assertNormalRepository(wtDir)).toThrow(ApfsCloneError);
    expect(() => assertNormalRepository(wtDir)).toThrow(/linked worktree/i);

    expect(() => assertNormalRepository(originDir)).toThrow(ApfsCloneError);
    expect(() => assertNormalRepository(join(tmp, "does-not-exist"))).toThrow(ApfsCloneError);
  });

  macTest("cloneDirectoryApfs and cloneDirectoryApfsSync fail with ApfsCloneError and remove partial dest", async () => {
    const { repoDir } = makeNormalRepo("fail-src");
    const cpBinary = makeFailingCp("half.txt");

    const syncDest = join(tmp, "sync-dest");
    expect(() => cloneDirectoryApfsSync(repoDir, syncDest, { cpBinary })).toThrow(ApfsCloneError);
    expect(existsSync(syncDest)).toBe(false);

    const asyncDest = join(tmp, "async-dest");
    await expect(cloneDirectoryApfs(repoDir, asyncDest, { cpBinary })).rejects.toThrow(ApfsCloneError);
    expect(existsSync(asyncDest)).toBe(false);
  });

  macTest("cloneDirectoryApfs cleans up partial dest on abort and timeout", async () => {
    const { repoDir } = makeNormalRepo("abort-src");
    const cpBinary = makeSleepingCp();

    const abortDest = join(tmp, "abort-dest");
    const controller = new AbortController();
    const pending = cloneDirectoryApfs(repoDir, abortDest, { cpBinary, signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    const abortErr = await pending.then(() => null, (e) => e);
    expect(abortErr).toBeInstanceOf(ApfsCloneError);
    expect(abortErr?.aborted).toBe(true);
    expect(existsSync(abortDest)).toBe(false);

    const timeoutDest = join(tmp, "timeout-dest");
    const timeoutErr = await cloneDirectoryApfs(repoDir, timeoutDest, { cpBinary, timeoutMs: 120 }).then(() => null, (e) => e);
    expect(timeoutErr).toBeInstanceOf(ApfsCloneError);
    expect(timeoutErr?.aborted).toBe(true);
    expect(existsSync(timeoutDest)).toBe(false);
  });

  test("assertSameDevice succeeds on same volume and rejects missing path", () => {
    const src = join(tmp, "dev-src");
    const dst = join(tmp, "dev-dst");
    mkdirSync(src);
    mkdirSync(dst);
    expect(() => assertSameDevice(src, dst)).not.toThrow();
    expect(() => assertSameDevice(join(tmp, "missing-src"), dst)).toThrow(ApfsCloneError);
  });
});

describe("prepareOrderWorkspace APFS CoW (#1243)", () => {
  macTest("clones templateDir with independent git dirs, independent commits, and preserved node_modules", () => {
    const { repoDir: templateDir, originDir } = makeNormalRepo("order-template");
    const templateMarker = join(templateDir, "node_modules", "marker.txt");
    const templateStat = statSync(templateMarker);
    const templateHead = git(templateDir, "rev-parse", "HEAD");
    const workRootBase = join(tmp, "orders-root");

    const ws1 = prepareOrderWorkspace({
      workRootBase,
      orderId: "ord-1",
      repo: "owner/repo",
      source: originDir,
      templateDir,
      branch: "work/1243-ord-1",
      base: "main",
    });
    const ws2 = prepareOrderWorkspace({
      workRootBase,
      orderId: "ord-2",
      repo: "owner/repo",
      source: originDir,
      templateDir,
      branch: "work/1243-ord-2",
      base: "main",
    });

    const git1 = join(ws1.root, "git");
    const git2 = join(ws2.root, "git");
    expect(existsSync(git1)).toBe(true);
    expect(existsSync(git2)).toBe(true);
    expect(realpathSync(git1)).not.toBe(realpathSync(git2));
    expect(lstatSync(join(ws1.tree, ".git")).isFile()).toBe(true);
    expect(readFileSync(join(ws1.tree, ".git"), "utf8")).toBe(`gitdir: ${realpathSync(git1)}\n`);
    expect(readFileSync(join(ws2.tree, ".git"), "utf8")).toBe(`gitdir: ${realpathSync(git2)}\n`);

    // node_modules preserved with distinct inode and nlink === 1
    for (const tree of [ws1.tree, ws2.tree]) {
      const marker = join(tree, "node_modules", "marker.txt");
      expect(readFileSync(marker, "utf8")).toBe("deps-ok\n");
      const st = statSync(marker);
      expect(st.nlink).toBe(1);
      expect(st.ino).not.toBe(templateStat.ino);
    }

    // Committing on order 1 does not affect order 2 or templateDir
    writeFileSync(join(ws1.tree, "order1.txt"), "one\n");
    git(ws1.tree, "add", "order1.txt");
    git(ws1.tree, "commit", "-qm", "order 1 commit");
    expect(git(ws1.tree, "rev-parse", "HEAD")).not.toBe(templateHead);
    expect(git(ws2.tree, "rev-parse", "HEAD")).toBe(templateHead);
    expect(git(templateDir, "rev-parse", "HEAD")).toBe(templateHead);
    expect(existsSync(join(ws2.tree, "order1.txt"))).toBe(false);

    // Linked worktree template is refused with ApfsCloneError
    const wtDir = join(tmp, "order-linked-wt");
    git(templateDir, "worktree", "add", "-q", "-b", "wt-order", wtDir);
    expect(() =>
      prepareOrderWorkspace({
        workRootBase,
        orderId: "ord-wt",
        repo: "owner/repo",
        source: originDir,
        templateDir: wtDir,
        branch: "work/1243-ord-wt",
        base: "main",
      }),
    ).toThrow(ApfsCloneError);
  });

  macTest("failing cpBinary throws ApfsCloneError and leaves no half-made tree or gitDir", () => {
    const { repoDir: templateDir, originDir } = makeNormalRepo("order-fail-template");
    const workRootBase = join(tmp, "orders-fail-root");
    const cpBinary = makeFailingCp("partial.txt");

    expect(() =>
      prepareOrderWorkspace({
        workRootBase,
        orderId: "ord-fail",
        repo: "owner/repo",
        source: originDir,
        templateDir,
        branch: "work/1243-ord-fail",
        base: "main",
        cpBinary,
      }),
    ).toThrow(ApfsCloneError);

    const root = join(workRootBase, "orders", "ord-fail");
    expect(existsSync(join(root, "tree"))).toBe(false);
    expect(existsSync(join(root, "git"))).toBe(false);
  });
});

describe("reviewTreePreparer APFS CoW (#1243)", () => {
  macTest("clones normal repo preserving node_modules, checks out headSha, disposes, and reports errors without fallback", async () => {
    const { repoDir, headSha } = makeNormalRepo("review-src");
    const baseDir = join(tmp, "review-base");
    mkdirSync(baseDir, { recursive: true });

    const prepare = reviewTreePreparer(() => repoDir, { baseDir });
    const tree = await prepare({ repo: "owner/repo", headSha });
    expect(tree).not.toBeNull();
    expect(git(tree!.dir, "rev-parse", "HEAD")).toBe(headSha);
    expect(readFileSync(join(tree!.dir, "node_modules", "marker.txt"), "utf8")).toBe("deps-ok\n");
    const clonedDir = tree!.dir;
    tree!.dispose();
    expect(existsSync(clonedDir)).toBe(false);

    // Linked worktree returns null and calls onCloneError
    const wtDir = join(tmp, "review-linked-wt");
    git(repoDir, "worktree", "add", "-q", "-b", "wt-review", wtDir);
    const errors: Error[] = [];
    const prepareWt = reviewTreePreparer(() => wtDir, {
      baseDir,
      onCloneError: (err) => errors.push(err),
    });
    expect(await prepareWt({ repo: "owner/repo", headSha })).toBeNull();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(ApfsCloneError);

    // Failing cpBinary returns null, calls onCloneError, and leaves no temp dir behind
    const failErrors: Error[] = [];
    const failBase = join(tmp, "review-fail-base");
    mkdirSync(failBase, { recursive: true });
    const prepareFail = reviewTreePreparer(() => repoDir, {
      baseDir: failBase,
      cpBinary: makeFailingCp("half.txt"),
      onCloneError: (err) => failErrors.push(err),
    });
    expect(await prepareFail({ repo: "owner/repo", headSha })).toBeNull();
    expect(failErrors).toHaveLength(1);
    expect(failErrors[0]).toBeInstanceOf(ApfsCloneError);
    expect(Bun.spawnSync(["ls", "-A", failBase]).stdout.toString().trim()).toBe("");
  });
});

describe("sandbox isolation across APFS clones (#1243)", () => {
  seatbeltTest("writes are confined to ws1.root and blocked on templateDir, source, and sibling ws2.tree", () => {
    if (process.platform !== "darwin") return;
    const { repoDir: templateDir, originDir } = makeNormalRepo("sandbox-template");
    const workRootBase = join(tmp, "sandbox-orders");
    const ws1 = prepareOrderWorkspace({
      workRootBase,
      orderId: "sb-1",
      repo: "owner/repo",
      source: originDir,
      templateDir,
      branch: "work/1243-sb-1",
      base: "main",
    });
    const ws2 = prepareOrderWorkspace({
      workRootBase,
      orderId: "sb-2",
      repo: "owner/repo",
      source: originDir,
      templateDir,
      branch: "work/1243-sb-2",
      base: "main",
    });

    const runInSandbox = (targetFile: string) => {
      const cmd = sandboxCommand({ writableRoots: [ws1.root] }, [
        "/bin/sh",
        "-c",
        `printf ok > "${targetFile}"`,
      ]);
      return Bun.spawnSync(cmd, { cwd: ws1.tree, stdout: "pipe", stderr: "pipe" });
    };

    expect(runInSandbox(join(ws1.tree, "allowed.txt")).exitCode).toBe(0);
    expect(existsSync(join(ws1.tree, "allowed.txt"))).toBe(true);

    expect(runInSandbox(join(templateDir, "escape.txt")).exitCode).not.toBe(0);
    expect(existsSync(join(templateDir, "escape.txt"))).toBe(false);

    expect(runInSandbox(join(originDir, "escape.txt")).exitCode).not.toBe(0);
    expect(existsSync(join(originDir, "escape.txt"))).toBe(false);

    expect(runInSandbox(join(ws2.tree, "escape.txt")).exitCode).not.toBe(0);
    expect(existsSync(join(ws2.tree, "escape.txt"))).toBe(false);
  });
});
