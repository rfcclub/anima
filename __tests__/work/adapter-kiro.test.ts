import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkerAdapterInput } from "../../src/work/adapter";
import {
  buildKiroOrderPrompt,
  buildSanitizedChildEnv,
  createKiroAdapter,
  extractKiroCredits,
  findWindowsTreeDescendants,
  isWindowsProcessTreeAlive,
  parseKiroJsonResult,
  parseWindowsProcessList,
  scrubKiroText,
} from "../../src/work/adapter-kiro";
import type { LaneProvider } from "../../src/work/lane-providers";
import { parseWorkOrdersArgs, runWorkOrdersCommand } from "../../src/work/order-cli";
import { createOrderGitCheckpointCommit, startWorkOrderWorkerTick } from "../../src/work/order-production";
import { WorkOrderQueue } from "../../src/work/order-queue";
import { runNextWorkOrder } from "../../src/work/order-runner";
import { kiroOrderPublishBase, publishKiroOrderWork } from "../../src/work/production";
import { publishCommittedWork, type PublishFallbackDeps } from "../../src/work/publish-fallback";
import { SANDBOX_BINARY } from "../../src/work/sandbox";
import type { SessionRecord, WorkRecord } from "../../src/work/store";

// Host order workspace commit/cleanup runs git inside the write sandbox (`sandbox-exec` on macOS).
const hostTest = test.skipIf(!existsSync(SANDBOX_BINARY));

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  const res = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
  }
  return res.stdout.toString().trim();
}

function createBareOrigin(baseDir: string, name = "origin.git"): string {
  const seed = join(baseDir, `${name}-seed`);
  const bare = join(baseDir, name);
  Bun.spawnSync(["mkdir", "-p", seed]);
  runGit(seed, ["init", "-b", "master"]);
  runGit(seed, ["config", "user.name", "Test Bot"]);
  runGit(seed, ["config", "user.email", "test@example.invalid"]);
  writeFileSync(join(seed, "README.md"), "# test repo\n");
  runGit(seed, ["add", "README.md"]);
  runGit(seed, ["commit", "-m", "initial commit"]);
  runGit(baseDir, ["clone", "--bare", seed, bare]);
  return bare;
}

function makeHighEntropySample(): string {
  const alphabet = "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789";
  return Array.from({ length: 42 }, (_, i) => alphabet[(i * 7 + 3) % alphabet.length]).join("");
}

/** Writes an executable shell shim invoking `bun <script.ts> "$@"`. */
function createFakeKiroBinary(dir: string, scriptBody: string): string {
  const scriptPath = join(dir, "fake-kiro.ts");
  const wrapperPath = join(dir, "kirocrew");
  writeFileSync(scriptPath, scriptBody, "utf8");
  writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, "utf8");
  chmodSync(wrapperPath, 0o755);
  return wrapperPath;
}

function makeAdapterInput(overrides: Partial<WorkerAdapterInput> & { root: string; tree: string; tmp: string; home: string }): WorkerAdapterInput {
  const ac = new AbortController();
  const work: WorkRecord = {
    workId: "ord_test_1",
    repo: "acme/public-app",
    issue: 42,
    lane: "anima",
    approvedDigest: "0".repeat(12),
    author: "worker-a",
    provider: "kiro",
    model: "auto",
    profile: null,
    state: "running",
    generation: 1,
    branch: "worker-a/42-ord_test_1",
    root: overrides.root,
    caps: { maxStalledRounds: 3, maxIterationsPerSession: 1, sessionWallMs: 60_000 },
    sessionsUsed: 0,
    iterationsUsed: 0,
    execMsUsed: 0,
    prNumber: null,
    prHead: null,
    prUrl: null,
    blockedReason: null,
    startJobId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...(overrides.work ?? {}),
  };
  const session: SessionRecord = {
    sessionId: "ses_test_1",
    kind: "start-work",
    workId: work.workId,
    no: 1,
    jobId: work.workId,
    claimId: work.workId,
    generation: 1,
    deadlineMs: 10_000,
    profile: null,
    provider: null,
    graceMs: 0,
    heldMs: 0,
    startedAt: new Date().toISOString(),
    endedAt: null,
    stopCause: null,
    iterations: 0,
    execMs: 0,
    endedUnknown: false,
    handoffNote: null,
    ...(overrides.session ?? {}),
  };
  return {
    work,
    session,
    claim: { id: work.workId, jobId: work.workId },
    kind: "start-work",
    maxIterations: 1,
    deadlineMs: 10_000,
    signal: ac.signal,
    workspace: {
      root: overrides.root,
      tree: overrides.tree,
      gitDir: join(overrides.root, "git"),
      tmp: overrides.tmp,
      home: overrides.home,
      branch: work.branch,
      created: true,
    },
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("adapter-kiro unit helpers", () => {
  test("extractKiroCredits and parseKiroJsonResult parse headless JSON output", () => {
    expect(extractKiroCredits({ credits: 0.1459 })).toBe(0.1459);
    expect(extractKiroCredits({ usage: { credits: 0 } })).toBe(0);
    expect(extractKiroCredits({ cost: { credits: 1.75 } })).toBe(1.75);
    expect(extractKiroCredits({ credits: -1 })).toBe("unreported");
    expect(extractKiroCredits({})).toBe("unreported");

    const parsed = parseKiroJsonResult('starting gateway turn...\n{"status":"completed","completed":true,"credits":0.1459,"exit_code":0}');
    expect(parsed?.completed).toBe(true);
    expect(parsed?.credits).toBe(0.1459);
  });

  test("scrubKiroText removes explicit secret values, auth headers, and URLs", () => {
    const shortSecret = "kiro-secret-123";
    const highEntropy = makeHighEntropySample();
    const text = `Bearer ${shortSecret} failed at http://127.0.0.1:4096/run with ${highEntropy}`;
    const scrubbed = scrubKiroText(text, [shortSecret]);
    expect(scrubbed).not.toContain(shortSecret);
    expect(scrubbed).not.toContain(highEntropy);
    expect(scrubbed).not.toContain("127.0.0.1");
    expect(scrubbed).toContain("<url>");
  });

  test("buildKiroOrderPrompt contains order text and repo instructions without ANIMA identity substrate", () => {
    const prompt = buildKiroOrderPrompt({
      repo: "acme/public-app",
      branch: "worker-a/42-ord_1",
      kind: "implement",
      issue: 42,
      title: "Fix widget",
      body: "Please fix the widget.",
    });
    expect(prompt).toContain("Repository: acme/public-app");
    expect(prompt).toContain("Issue: #42 — Fix widget");
    expect(prompt).toContain("Repository instructions:");
    expect(prompt).not.toContain("SOUL.md");
    expect(prompt).not.toContain("substrate-view");
  });
});

describe("createKiroAdapter (#1051)", () => {
  test("passes exact headless CLI args, keeps trust off by default, enables trust per slot, and commits host work on done", async () => {
    const dir = makeTempDir("anima-kiro-ok-");
    const tree = join(dir, "tree");
    const tmp = join(dir, "tmp");
    const home = join(dir, "home");
    Bun.spawnSync(["mkdir", "-p", tree, tmp, home]);
    runGit(tree, ["init", "-b", "worker-a/42-ord_test_1"]);
    runGit(tree, ["config", "user.name", "Test Bot"]);
    runGit(tree, ["config", "user.email", "test@example.invalid"]);
    writeFileSync(join(tree, "README.md"), "seed\n");
    runGit(tree, ["add", "README.md"]);
    runGit(tree, ["commit", "-m", "initial"]);

    const capturePath = join(dir, "captured.json");
    const bin = createFakeKiroBinary(
      dir,
      `
      import { readFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      const args = process.argv.slice(2);
      const msgIdx = args.indexOf("--message-file");
      const cwdIdx = args.indexOf("--cwd");
      const msgFile = args[msgIdx + 1];
      const cwd = args[cwdIdx + 1];
      const msgText = readFileSync(msgFile, "utf8");
      writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
        args,
        msgText,
        hasAnimaEnv: Object.keys(process.env).some((k) => k.startsWith("ANIMA_") || k === "GH_TOKEN"),
      }));
      writeFileSync(join(cwd, "FIX.txt"), "fixed by kiro\\n");
      console.log(JSON.stringify({
        status: "completed",
        completed: true,
        credits: 0.1459,
        wall_s: 5,
        exit_code: 0,
        transcript: "done",
        asks: [],
      }));
      `,
    );

    const prevToken = process.env.GH_TOKEN;
    process.env.GH_TOKEN = "should-not-leak-to-kiro";
    try {
      const adapterDefault = createKiroAdapter({
        binary: bin,
        allowedRepos: ["acme/public-app"],
        budget: 1.5,
        buildTask: () => "Order #42: fix widget",
        treeGit: (cwd, args) => runGit(cwd, args),
        author: () => ({ name: "Worker A", email: "worker-a@users.noreply.github.com" }),
      });

      const res = await adapterDefault.run(makeAdapterInput({ root: dir, tree, tmp, home }));
      expect(res.stopCause).toBe("done");
      expect(res.iterations).toBe(1);
      expect(res.cessation).toBe("proven");
      expect(res.credits).toBe(0.1459);

      const captured = JSON.parse(readFileSync(capturePath, "utf8")) as {
        args: string[];
        msgText: string;
        hasAnimaEnv: boolean;
      };
      expect(captured.args[0]).toBe("chat");
      expect(captured.args).toContain("--headless");
      expect(captured.args).toContain("--model");
      expect(captured.args[captured.args.indexOf("--model") + 1]).toBe("auto");
      expect(captured.args).toContain("--budget");
      expect(captured.args[captured.args.indexOf("--budget") + 1]).toBe("1.5");
      expect(captured.args).toContain("--json");
      expect(captured.args).not.toContain("--approval-mode");
      expect(captured.msgText).toBe("Order #42: fix widget");
      expect(captured.hasAnimaEnv).toBe(false);
      // Host committed FIX.txt cleanly on the work branch.
      expect(runGit(tree, ["status", "--porcelain"])).toBe("");
      expect(runGit(tree, ["log", "-1", "--pretty=%s"])).toContain("work for #42");

      // Now verify per-slot trust option adds --approval-mode trust.
      const adapterTrusted = createKiroAdapter({
        binary: bin,
        trust: true,
        allowedRepos: ["acme/public-app"],
        buildTask: () => "Order #42 trusted",
      });
      await adapterTrusted.run(makeAdapterInput({ root: dir, tree, tmp, home }));
      const capturedTrust = JSON.parse(readFileSync(capturePath, "utf8")) as { args: string[] };
      expect(capturedTrust.args).toContain("--approval-mode");
      expect(capturedTrust.args[capturedTrust.args.indexOf("--approval-mode") + 1]).toBe("trust");
    } finally {
      if (prevToken === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = prevToken;
    }
  });

  test("a completed worker with a clean tree and the order's pull request head returns 'no change made' (#1130)", async () => {
    const dir = makeTempDir("anima-kiro-noop-");
    const tree = join(dir, "tree");
    const tmp = join(dir, "tmp");
    const home = join(dir, "home");
    Bun.spawnSync(["mkdir", "-p", tree, tmp, home]);
    runGit(tree, ["init", "-b", "worker-a/42-ord_test_1"]);
    runGit(tree, ["config", "user.name", "Test Bot"]);
    runGit(tree, ["config", "user.email", "test@example.invalid"]);
    writeFileSync(join(tree, "README.md"), "seed\n");
    runGit(tree, ["add", "README.md"]);
    runGit(tree, ["commit", "-m", "initial"]);
    const head = runGit(tree, ["rev-parse", "HEAD"]).trim();
    const bin = createFakeKiroBinary(
      dir,
      `console.log(JSON.stringify({ status: "completed", completed: true, exit_code: 0, asks: [] }));`,
    );
    const adapter = createKiroAdapter({
      binary: bin,
      allowedRepos: ["acme/public-app"],
      buildTask: () => "task",
      treeGit: (cwd, args) => runGit(cwd, args),
      author: () => ({ name: "Worker A", email: "worker-a@users.noreply.github.com" }),
    });
    const withHead = (prHead: string): WorkerAdapterInput => {
      const input = makeAdapterInput({ root: dir, tree, tmp, home });
      return { ...input, work: { ...input.work, prHead } };
    };
    const noop = await adapter.run(withHead(head));
    expect(noop.stopCause).toBe("worker_error");
    expect(noop.blockedReason).toBe("no change made");

    // A different pull request head is not a no-op.
    const moved = await adapter.run(withHead("f".repeat(40)));
    expect(moved.stopCause).toBe("done");

    // A resolve-review check (kind "revise") may legitimately have nothing to change: the verifier decides (#1137).
    const revise = await adapter.run({ ...withHead(head), kind: "revise" });
    expect(revise.stopCause).toBe("done");
  });

  test("handles exit code 3 (needs a person) -> stopCause 'question' with credits", async () => {
    const dir = makeTempDir("anima-kiro-exit3-");
    const tree = join(dir, "tree");
    const tmp = join(dir, "tmp");
    const home = join(dir, "home");
    Bun.spawnSync(["mkdir", "-p", tree, tmp, home]);

    const bin = createFakeKiroBinary(
      dir,
      `
      console.log(JSON.stringify({
        status: "asked",
        completed: false,
        credits: 0.05,
        wall_s: 1,
        exit_code: 3,
        transcript: "paused",
        asks: ["Confirm running database migration?"],
      }));
      process.exit(3);
      `,
    );

    const adapter = createKiroAdapter({
      binary: bin,
      allowedRepos: ["acme/public-app"],
      buildTask: () => "Run task",
    });

    const res = await adapter.run(makeAdapterInput({ root: dir, tree, tmp, home }));
    expect(res).toEqual({
      stopCause: "question",
      iterations: 1,
      cessation: "proven",
      blockedReason: "Confirm running database migration?",
      credits: 0.05,
    });
  });

  test("an approval request with no question is a retryable worker error that keeps status and stderr", async () => {
    const dir = makeTempDir("anima-kiro-exit3-noask-");
    const tree = join(dir, "tree");
    const tmp = join(dir, "tmp");
    const home = join(dir, "home");
    Bun.spawnSync(["mkdir", "-p", tree, tmp, home]);
    const bin = createFakeKiroBinary(
      dir,
      `
      console.error("tool needs approval: shell");
      console.log(JSON.stringify({ status: "asked", completed: false, exit_code: 3 }));
      process.exit(3);
      `,
    );
    const adapter = createKiroAdapter({ binary: bin, allowedRepos: ["acme/public-app"], buildTask: () => "Run task" });
    const res = await adapter.run(makeAdapterInput({ root: dir, tree, tmp, home }));
    expect(res.stopCause).toBe("worker_error");
    expect(res.blockedReason).toContain("without a question");
    expect(res.blockedReason).toContain("status asked");
    expect(res.blockedReason).toContain("tool needs approval: shell");
  });

  test("scrubs a secret that straddles the stderr tail cut in a questionless ask", async () => {
    const dir = makeTempDir("anima-kiro-ask-straddle-");
    const tree = join(dir, "tree");
    const tmp = join(dir, "tmp");
    const home = join(dir, "home");
    Bun.spawnSync(["mkdir", "-p", tree, tmp, home]);
    const secret = "straddle-secret-value-0123456789";
    const bin = createFakeKiroBinary(
      dir,
      `
      console.error("x".repeat(480) + "${secret}" + "y".repeat(10));
      console.log(JSON.stringify({ status: "asked", completed: false, exit_code: 3 }));
      process.exit(3);
      `,
    );
    const adapter = createKiroAdapter({
      binary: bin,
      allowedRepos: ["acme/public-app"],
      secretValues: [secret],
      buildTask: () => "Run task",
    });
    const res = await adapter.run(makeAdapterInput({ root: dir, tree, tmp, home }));
    expect(res.blockedReason).toContain("without a question");
    expect(res.blockedReason).not.toContain("secret-value");
    expect(res.blockedReason).not.toContain("0123456789");
  });

  test("handles exit code 5 (credit budget cap) with no JSON status -> stopCause 'max_reached' and runs host commit (#1067)", async () => {
    const dir = makeTempDir("anima-kiro-exit5-");
    const tree = join(dir, "tree");
    const tmp = join(dir, "tmp");
    const home = join(dir, "home");
    Bun.spawnSync(["mkdir", "-p", tree, tmp, home]);

    runGit(dir, ["init", "-b", "master", tree]);
    runGit(tree, ["config", "user.name", "Test"]);
    runGit(tree, ["config", "user.email", "test@users.noreply.github.com"]);
    writeFileSync(join(tree, "README.md"), "init\n");
    runGit(tree, ["add", "README.md"]);
    runGit(tree, ["commit", "-m", "initial"]);
    runGit(tree, ["checkout", "-b", "worker-a/42-ord_1"]);

    const bin = createFakeKiroBinary(
      dir,
      `
      const fs = require("node:fs");
      fs.writeFileSync("PARTIAL.txt", "budget cap work\\n");
      process.exit(5);
      `,
    );

    const adapter = createKiroAdapter({
      binary: bin,
      allowedRepos: ["acme/public-app"],
      buildTask: () => "Run task",
      treeGit: runGit,
      author: () => ({ name: "worker-a[bot]", email: "123+worker-a[bot]@users.noreply.github.com" }),
    });

    const res = await adapter.run(
      makeAdapterInput({
        root: dir,
        tree,
        tmp,
        home,
        work: { repo: "acme/public-app", issue: 42, branch: "worker-a/42-ord_1", root: dir } as WorkRecord,
      }),
    );
    expect(res).toEqual({
      stopCause: "max_reached",
      iterations: 1,
      cessation: "proven",
      credits: "unreported",
    });
    expect(runGit(tree, ["log", "-1", "--pretty=%s"]).trim()).toBe("work for #42 (session 1)");
  });

  test("handles nonzero exit and scrubs credentials from logs and blockedReason", async () => {
    const dir = makeTempDir("anima-kiro-err-");
    const tree = join(dir, "tree");
    const tmp = join(dir, "tmp");
    const home = join(dir, "home");
    Bun.spawnSync(["mkdir", "-p", tree, tmp, home]);

    const shortToken = "kiro-short-tok";
    const highEntropy = makeHighEntropySample();
    const logs: string[] = [];

    const bin = createFakeKiroBinary(
      dir,
      `
      console.error("fatal: Bearer ${shortToken} key=${highEntropy} http://127.0.0.1:4096/v1");
      console.log(JSON.stringify({
        status: "failed",
        completed: false,
        exit_code: 1,
        error: { message: "refused Bearer ${shortToken} and ${highEntropy}" },
      }));
      process.exit(1);
      `,
    );

    const adapter = createKiroAdapter({
      binary: bin,
      allowedRepos: ["acme/public-app"],
      secretValues: [shortToken],
      buildTask: () => "Run task",
      log: (msg) => logs.push(msg),
    });

    const res = await adapter.run(makeAdapterInput({ root: dir, tree, tmp, home }));
    expect(res.stopCause).toBe("worker_error");
    expect(res.cessation).toBe("proven");
    expect(res.credits).toBe("unreported");
    expect(res.blockedReason).not.toContain(shortToken);
    expect(res.blockedReason).not.toContain(highEntropy);
    expect(logs.join("\n")).not.toContain(shortToken);
    expect(logs.join("\n")).not.toContain(highEntropy);
  });

  hostTest("timeout kills child process tree (including grandchild) and reports cessation 'proven' with commit-at-limit", async () => {
    const dir = makeTempDir("anima-kiro-timeout-");
    const origin = createBareOrigin(dir);
    const workRootBase = join(dir, "work");
    const queue = WorkOrderQueue.open(":memory:");
    const grandchildPidFile = join(dir, "grandchild.pid");

    const bin = createFakeKiroBinary(
      dir,
      `
      import { writeFileSync } from "node:fs";
      import { join } from "node:path";
      const cwd = process.argv[process.argv.indexOf("--cwd") + 1];
      writeFileSync(join(cwd, "partial.txt"), "wip before timeout\\n");
      const sub = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
      writeFileSync(${JSON.stringify(grandchildPidFile)}, String(sub.pid));
      await new Promise((r) => setTimeout(r, 30000));
      `,
    );

    try {
      queue.enqueue({ kind: "implement", repo: "acme/public-app", issue: 15, assignee: "worker-a" });
      const res = await runNextWorkOrder({
        agent: "worker-a",
        queue,
        workRootBase,
        resolveRepoSource: () => origin,
        allowedRepos: ["acme/public-app"],
        checkpointCommit: createOrderGitCheckpointCommit((cwd, _home, args) => {
          const out = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
          return { ok: out.exitCode === 0, out: out.stdout.toString().trim(), err: out.stderr.toString().trim() };
        }),
        runSession: async ({ order, workspace, context, signal }) => {
          const adapter = createKiroAdapter({
            binary: bin,
            allowedRepos: ["acme/public-app"],
            buildTask: () =>
              buildKiroOrderPrompt({
                repo: order.repo,
                branch: workspace.branch,
                kind: "implement",
                issue: order.issue,
                title: context.title,
                body: context.body,
              }),
          });
          const r = await adapter.run(
            makeAdapterInput({
              root: workspace.root,
              tree: workspace.tree,
              tmp: workspace.tmp,
              home: workspace.home,
              deadlineMs: 1500,
              signal,
              work: {
                workId: order.orderId,
                repo: order.repo,
                issue: order.issue ?? 0,
                lane: "anima",
                approvedDigest: "0".repeat(12),
                author: "worker-a",
                provider: "kiro",
                model: "auto",
                profile: null,
                state: "running",
                generation: 1,
                branch: workspace.branch,
                root: workspace.root,
                caps: { maxStalledRounds: 3, maxIterationsPerSession: 1, sessionWallMs: 1500 },
                sessionsUsed: 0,
                iterationsUsed: 0,
                execMsUsed: 0,
                prNumber: null,
                prHead: null,
                prUrl: null,
                blockedReason: null,
                startJobId: null,
                createdAt: order.createdAt,
                updatedAt: order.updatedAt,
              },
            }),
          );
          expect(r.stopCause).toBe("deadline");
          expect(r.cessation).toBe("proven");
          return {
            status: "limit",
            reason: r.stopCause,
            credits: r.credits ?? "unreported",
          };
        },
      });

      expect(res.status).toBe("handed-off");
      if (res.status === "handed-off") {
        expect(res.previous.state).toBe("dropped");
        expect(res.previous.credits).toBe("unreported");
        expect(res.next.credits).toBeNull();
        expect(res.next.handoffNote).toContain("stop=deadline");
        expect(res.next.handoffNote).toContain("partial.txt");
      }

      if (existsSync(grandchildPidFile)) {
        const gpid = Number(readFileSync(grandchildPidFile, "utf8").trim());
        let alive = false;
        try {
          process.kill(gpid, 0);
          alive = true;
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);
      }
    } finally {
      queue.close();
    }
  });

  test("reports cessation 'unproven' if child process tree remains alive after kill", async () => {
    const dir = makeTempDir("anima-kiro-unproven-");
    const tree = join(dir, "tree");
    const tmp = join(dir, "tmp");
    const home = join(dir, "home");
    Bun.spawnSync(["mkdir", "-p", tree, tmp, home]);

    const adapter = createKiroAdapter({
      allowedRepos: ["acme/public-app"],
      killGraceMs: 50,
      buildTask: () => "Task",
      spawnProcess: () => ({
        pid: 999999,
        exited: new Promise<number>(() => {}),
        stdout: null,
        stderr: null,
        kill: () => {},
      }),
      isProcessGroupAlive: () => true,
    });

    const res = await adapter.run(makeAdapterInput({ root: dir, tree, tmp, home, deadlineMs: 40 }));
    expect(res).toEqual({
      stopCause: "deadline",
      iterations: 1,
      cessation: "unproven",
      cessationCheck: "kiro-process-tree-alive",
      credits: "unreported",
    });
  });

  hostTest("external AbortSignal and queue.drop cancel in-flight kiro child without checkpoint commit or handoff", async () => {
    const dir = makeTempDir("anima-kiro-cancel-");
    const origin = createBareOrigin(dir);
    const workRootBase = join(dir, "work");
    const queue = WorkOrderQueue.open(":memory:");
    let checkpointCalled = false;

    const readyFile = join(dir, "child.ready");
    const bin = createFakeKiroBinary(
      dir,
      `
      import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(readyFile)}, "ready");
      await new Promise((r) => setTimeout(r, 30000));
      `,
    );

    try {
      const enq = queue.enqueue({ kind: "implement", repo: "acme/public-app", issue: 16, assignee: "worker-a" });
      const ac = new AbortController();
      const abortWhenReady = (async () => {
        const deadline = Date.now() + 5000;
        while (!existsSync(readyFile) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
        ac.abort();
      })();

      const res = await runNextWorkOrder({
        agent: "worker-a",
        queue,
        workRootBase,
        resolveRepoSource: () => origin,
        allowedRepos: ["acme/public-app"],
        signal: ac.signal,
        checkpointCommit: async () => {
          checkpointCalled = true;
          return { committed: false };
        },
        runSession: async ({ order, workspace, signal }) => {
          const adapter = createKiroAdapter({
            binary: bin,
            allowedRepos: ["acme/public-app"],
            buildTask: () => "Task",
          });
          const r = await adapter.run(
            makeAdapterInput({
              root: workspace.root,
              tree: workspace.tree,
              tmp: workspace.tmp,
              home: workspace.home,
              deadlineMs: 10_000,
              signal,
            }),
          );
          expect(r.stopCause).toBe("interrupted");
          expect(r.cessation).toBe("proven");
          return {
            status: "error",
            reason: "order cancelled",
            cancelled: true,
            credits: r.credits ?? "unreported",
          };
        },
      });
      await abortWhenReady;

      expect(checkpointCalled).toBe(false);
      expect(res.status).toBe("dropped");
      if (res.status === "dropped") {
        expect(res.order.orderId).toBe(enq.order.orderId);
        expect(res.order.state).toBe("dropped");
        expect(res.order.credits).toBe("unreported");
      }
      expect(queue.list({ state: "open" })).toHaveLength(0);
    } finally {
      queue.close();
    }
  });

  test("repo allow-list blocks disallowed repo before spawn and mixed layout routes public repo to kiro and others to providers", async () => {
    const dir = makeTempDir("anima-kiro-mixed-");
    const origin = createBareOrigin(dir);
    const workRootBase = join(dir, "work");
    const queue = WorkOrderQueue.open(":memory:");
    let kiroRuns = 0;

    const bin = createFakeKiroBinary(
      dir,
      `
      console.log(JSON.stringify({
        status: "completed",
        completed: true,
        credits: 0.25,
        wall_s: 2,
        exit_code: 0,
      }));
      `,
    );

    const lanes: LaneProvider[] = [
      { kind: "kiro", provider: "kiro", model: "auto", slots: 1, trust: false, repos: [] },
      { kind: "kiro", provider: "kiro", model: "auto", slots: 1, trust: false, repos: ["acme/public-app"] },
      { provider: "coral-sub", model: "m1", slots: 1 },
      { provider: "kourier", model: "m2", slots: 4 },
    ];

    const routed: Array<{ repo: string; provider: string; model: string }> = [];

    try {
      // Disallowed repo refused without spawning kirocrew.
      const tree = join(dir, "disallowed-tree");
      const tmp = join(dir, "disallowed-tmp");
      const home = join(dir, "disallowed-home");
      Bun.spawnSync(["mkdir", "-p", tree, tmp, home]);
      let spawned = false;
      const blockedAdapter = createKiroAdapter({
        allowedRepos: ["acme/public-app"],
        buildTask: () => "Task",
        spawnProcess: () => {
          spawned = true;
          throw new Error("should not spawn");
        },
      });
      const blocked = await blockedAdapter.run(
        makeAdapterInput({
          root: dir,
          tree,
          tmp,
          home,
          work: {
            workId: "ord_priv",
            repo: "acme/private-app",
            issue: 1,
            lane: "anima",
            approvedDigest: "0".repeat(12),
            author: "worker-a",
            provider: "kiro",
            model: "auto",
            profile: null,
            state: "running",
            generation: 1,
            branch: "b",
            root: dir,
            caps: { maxStalledRounds: 3, maxIterationsPerSession: 1, sessionWallMs: 60_000 },
            sessionsUsed: 0,
            iterationsUsed: 0,
            execMsUsed: 0,
            prNumber: null,
            prHead: null,
            prUrl: null,
            blockedReason: null,
            startJobId: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        }),
      );
      expect(spawned).toBe(false);
      expect(blocked.stopCause).toBe("blocked");

      const priv = queue.enqueue({ kind: "implement", repo: "acme/private-app", issue: 101, assignee: "worker-a" });
      const pub = queue.enqueue({ kind: "implement", repo: "acme/public-app", issue: 102, assignee: "worker-b" });

      const stop = startWorkOrderWorkerTick({
        queue,
        agents: ["worker-a", "worker-b"],
        workRootBase,
        resolveRepoSource: () => origin,
        lanes,
        intervalMs: 100,
        runOnStart: true,
        runSession: async ({ order, workspace, context, lane, signal }) => {
          routed.push({
            repo: order.repo,
            provider: lane?.provider ?? "default",
            model: lane?.model ?? "default",
          });
          if (lane?.kind === "kiro") {
            kiroRuns += 1;
            const adapter = createKiroAdapter({
              binary: bin,
              allowedRepos: lane.repos ?? [],
              trust: lane.trust,
              buildTask: () =>
                buildKiroOrderPrompt({
                  repo: order.repo,
                  branch: workspace.branch,
                  kind: "implement",
                  issue: order.issue,
                  title: context.title,
                  body: context.body,
                }),
            });
            const r = await adapter.run(
              makeAdapterInput({
                root: workspace.root,
                tree: workspace.tree,
                tmp: workspace.tmp,
                home: workspace.home,
                signal,
                work: {
                  workId: order.orderId,
                  repo: order.repo,
                  issue: order.issue ?? 0,
                  lane: "anima",
                  approvedDigest: "0".repeat(12),
                  author: "worker-b",
                  provider: "kiro",
                  model: "auto",
                  profile: null,
                  state: "running",
                  generation: 1,
                  branch: workspace.branch,
                  root: workspace.root,
                  caps: { maxStalledRounds: 3, maxIterationsPerSession: 1, sessionWallMs: 60_000 },
                  sessionsUsed: 0,
                  iterationsUsed: 0,
                  execMsUsed: 0,
                  prNumber: null,
                  prHead: null,
                  prUrl: null,
                  blockedReason: null,
                  startJobId: null,
                  createdAt: order.createdAt,
                  updatedAt: order.updatedAt,
                },
              }),
            );
            return {
              status: r.stopCause === "done" ? "done" : "error",
              reason: r.blockedReason ?? r.stopCause,
              credits: r.credits ?? "unreported",
            };
          }
          return { status: "done", prNumber: 91 };
        },
      });

      try {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          if (queue.list({ state: "done" }).length === 2) break;
          await new Promise((r) => setTimeout(r, 25));
        }
      } finally {
        await stop();
      }

      expect(kiroRuns).toBe(1);
      expect(routed.find((r) => r.repo === "acme/public-app")).toEqual({
        repo: "acme/public-app",
        provider: "kiro",
        model: "auto",
      });
      expect(routed.find((r) => r.repo === "acme/private-app")).toEqual({
        repo: "acme/private-app",
        provider: "coral-sub",
        model: "m1",
      });
      expect(queue.get(pub.order.orderId)?.credits).toBe(0.25);
      expect(queue.get(priv.order.orderId)?.state).toBe("done");

      const cliOut = runWorkOrdersCommand(queue, parseWorkOrdersArgs(["orders", "list", "--state", "done"]));
      expect(cliOut).toContain("credits=0.25");
    } finally {
      queue.close();
    }
  });

  test("returns worker_error result instead of rejecting when buildTask throws or rejects", async () => {
    const dir = makeTempDir("anima-kiro-buildtask-err-");
    const tree = join(dir, "tree");
    const tmp = join(dir, "tmp");
    const home = join(dir, "home");
    Bun.spawnSync(["mkdir", "-p", tree, tmp, home]);

    const secret = makeHighEntropySample();
    const logs: string[] = [];

    const asyncRejectAdapter = createKiroAdapter({
      allowedRepos: ["acme/public-app"],
      secretValues: [secret],
      log: (msg) => logs.push(msg),
      buildTask: async () => {
        throw new Error(`prompt build failed Bearer ${secret}`);
      },
      spawnProcess: () => {
        throw new Error("should not spawn");
      },
    });
    const asyncRes = await asyncRejectAdapter.run(makeAdapterInput({ root: dir, tree, tmp, home }));
    expect(asyncRes.stopCause).toBe("worker_error");
    expect(asyncRes.cessation).toBe("proven");
    expect(asyncRes.credits).toBe("unreported");
    expect(asyncRes.iterations).toBe(0);
    expect(asyncRes.blockedReason).toContain("prompt build failed");
    expect(asyncRes.blockedReason).not.toContain(secret);
    expect(logs.join("\n")).not.toContain(secret);

    const syncThrowAdapter = createKiroAdapter({
      allowedRepos: ["acme/public-app"],
      buildTask: () => {
        throw new Error("sync buildTask failure");
      },
    });
    const syncRes = await syncThrowAdapter.run(makeAdapterInput({ root: dir, tree, tmp, home }));
    expect(syncRes).toEqual({
      stopCause: "worker_error",
      blockedReason: "sync buildTask failure",
      iterations: 0,
      cessation: "proven",
      credits: "unreported",
    });
  });

  test("timeout and AbortSignal kill child process tree (including grandchild) with cessation 'proven'", async () => {
    const dir = makeTempDir("anima-kiro-killtree-");
    const tree = join(dir, "tree");
    const tmp = join(dir, "tmp");
    const home = join(dir, "home");
    Bun.spawnSync(["mkdir", "-p", tree, tmp, home]);

    const grandchildPidFile = join(dir, "grandchild.pid");
    const bin = createFakeKiroBinary(
      dir,
      `
      import { writeFileSync } from "node:fs";
      const sub = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
      writeFileSync(${JSON.stringify(grandchildPidFile)}, String(sub.pid));
      await new Promise((r) => setTimeout(r, 30000));
      `,
    );

    const adapter = createKiroAdapter({
      binary: bin,
      allowedRepos: ["acme/public-app"],
      buildTask: () => "Task",
    });

    const timeoutRes = await adapter.run(makeAdapterInput({ root: dir, tree, tmp, home, deadlineMs: 1500 }));
    expect(timeoutRes.stopCause).toBe("deadline");
    expect(timeoutRes.cessation).toBe("proven");
    expect(existsSync(grandchildPidFile)).toBe(true);
    const timeoutGrandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
    expect(() => process.kill(timeoutGrandchildPid, 0)).toThrow();

    rmSync(grandchildPidFile, { force: true });
    const ac = new AbortController();
    const abortWhenReady = (async () => {
      const deadline = Date.now() + 5000;
      while (!existsSync(grandchildPidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      ac.abort();
    })();
    const abortRes = await adapter.run(
      makeAdapterInput({ root: dir, tree, tmp, home, deadlineMs: 10_000, signal: ac.signal }),
    );
    await abortWhenReady;
    expect(abortRes.stopCause).toBe("interrupted");
    expect(abortRes.interruptionSource).toBe("abort");
    expect(abortRes.cessation).toBe("proven");
    expect(existsSync(grandchildPidFile)).toBe(true);
    const abortGrandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
    expect(() => process.kill(abortGrandchildPid, 0)).toThrow();

    // Deterministic injected-fault timeout reproduction (zero real process timing sensitivity).
    let alive = true;
    const signals: string[] = [];
    let resolveExited!: (code: number) => void;
    const detAdapter = createKiroAdapter({
      allowedRepos: ["acme/public-app"],
      killGraceMs: 25,
      buildTask: () => "Task",
      spawnProcess: () => ({
        pid: 424242,
        exited: new Promise<number>((r) => {
          resolveExited = r;
        }),
        stdout: null,
        stderr: null,
        kill: (sig) => {
          signals.push(String(sig));
          alive = false;
          resolveExited(137);
        },
      }),
      isProcessGroupAlive: () => alive,
    });
    const detRes = await detAdapter.run(makeAdapterInput({ root: dir, tree, tmp, home, deadlineMs: 20 }));
    expect(detRes).toEqual({
      stopCause: "deadline",
      iterations: 1,
      cessation: "proven",
      credits: "unreported",
    });
    expect(signals.length).toBeGreaterThanOrEqual(1);
  });

  test("Windows process-tree liveness checks descendants even after root PID exits", () => {
    const psOut = [
      "ProcessId=100 ParentProcessId=10",
      "ProcessId=200 ParentProcessId=100",
      "ProcessId=300 ParentProcessId=200",
      "ProcessId=400 ParentProcessId=99",
    ].join("\n");
    const parsedPs = parseWindowsProcessList(psOut);
    expect(parsedPs).toEqual([
      { pid: 100, ppid: 10 },
      { pid: 200, ppid: 100 },
      { pid: 300, ppid: 200 },
      { pid: 400, ppid: 99 },
    ]);

    const wmicOut = [
      "",
      "ParentProcessId=10",
      "ProcessId=100",
      "",
      "ParentProcessId=100",
      "ProcessId=200",
      "",
    ].join("\r\n");
    expect(parseWindowsProcessList(wmicOut)).toEqual([
      { pid: 100, ppid: 10 },
      { pid: 200, ppid: 100 },
    ]);

    expect(findWindowsTreeDescendants(100, parsedPs)).toEqual([200, 300]);

    // Root PID 100 exited, but direct child 200 (ppid=100) and grandchild 300 remain alive.
    expect(
      isWindowsProcessTreeAlive(100, {
        isPidAlive: () => false,
        listProcesses: () => [
          { pid: 200, ppid: 100 },
          { pid: 300, ppid: 200 },
          { pid: 400, ppid: 99 },
        ],
      }),
    ).toBe(true);

    // Multi-hop: tracked tree sees 200 and 300 while 100 is alive; then 100 and 200 exit leaving 300.
    const knownTree = new Set<number>([100]);
    expect(
      isWindowsProcessTreeAlive(100, {
        isPidAlive: (p) => p === 100,
        listProcesses: () => parsedPs,
        knownTreePids: knownTree,
      }),
    ).toBe(true);
    expect(knownTree.has(300)).toBe(true);
    expect(
      isWindowsProcessTreeAlive(100, {
        isPidAlive: () => false,
        listProcesses: () => [
          { pid: 300, ppid: 200 },
          { pid: 400, ppid: 99 },
        ],
        knownTreePids: knownTree,
      }),
    ).toBe(true);

    // All descendants gone -> false.
    expect(
      isWindowsProcessTreeAlive(100, {
        isPidAlive: () => false,
        listProcesses: () => [{ pid: 400, ppid: 99 }],
        knownTreePids: knownTree,
      }),
    ).toBe(false);

    // Enumeration failure fails closed (reports alive).
    expect(
      isWindowsProcessTreeAlive(100, {
        isPidAlive: () => false,
        listProcesses: () => null,
      }),
    ).toBe(true);
  });

  test("preserves or defaults KIROCREW_HOME in spawned child env while keeping HOME isolated", async () => {
    const dir = makeTempDir("anima-kiro-env-");
    const tree = join(dir, "tree");
    const tmp = join(dir, "tmp");
    const home = join(dir, "isolated-home");
    const parentHome = join(dir, "parent-home");
    const explicitCrewHome = join(dir, "custom-kirocrew");
    const overrideCrewHome = join(dir, "override-kirocrew");
    Bun.spawnSync(["mkdir", "-p", tree, tmp, home, parentHome]);

    // Unit checks for buildSanitizedChildEnv (explicit, HOME fallback, USERPROFILE fallback, extraEnv override, secret stripping).
    expect(
      buildSanitizedChildEnv(
        { PATH: "/usr/bin", HOME: parentHome, KIROCREW_HOME: explicitCrewHome, GH_TOKEN: "secret" },
        { home, tmp },
      ),
    ).toEqual({
      PATH: "/usr/bin",
      HOME: home,
      TMPDIR: tmp,
      KIROCREW_HOME: explicitCrewHome,
    });

    expect(
      buildSanitizedChildEnv({ HOME: parentHome }, { home, tmp }).KIROCREW_HOME,
    ).toBe(join(parentHome, ".kiro", "crew"));

    expect(
      buildSanitizedChildEnv({ USERPROFILE: parentHome }, { home, tmp }).KIROCREW_HOME,
    ).toBe(join(parentHome, ".kiro", "crew"));

    expect(
      buildSanitizedChildEnv(
        { HOME: parentHome, KIROCREW_HOME: explicitCrewHome },
        { home, tmp },
        { KIROCREW_HOME: overrideCrewHome },
      ).KIROCREW_HOME,
    ).toBe(overrideCrewHome);

    // Integration check through adapter.run() verifying the spawned env receives KIROCREW_HOME.
    const capturedEnvs: Array<Record<string, string>> = [];
    const makeSpawnAdapter = (childEnv?: Readonly<Record<string, string | undefined>>) =>
      createKiroAdapter({
        allowedRepos: ["acme/public-app"],
        buildTask: () => "Order #42",
        ...(childEnv ? { childEnv } : {}),
        spawnProcess: (opts) => {
          capturedEnvs.push(opts.env);
          const payload = JSON.stringify({ status: "completed", completed: true, exit_code: 0 });
          return {
            pid: 999999,
            exited: Promise.resolve(0),
            stdout: new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(payload));
                controller.close();
              },
            }),
            stderr: null,
            kill: () => {},
          };
        },
        isProcessGroupAlive: () => false,
      });

    const prevKiroCrewHome = process.env.KIROCREW_HOME;
    const prevHome = process.env.HOME;
    try {
      process.env.KIROCREW_HOME = explicitCrewHome;
      process.env.HOME = parentHome;
      const explicitRes = await makeSpawnAdapter().run(makeAdapterInput({ root: dir, tree, tmp, home }));
      expect(explicitRes.stopCause).toBe("done");
      expect(capturedEnvs[0]?.HOME).toBe(home);
      expect(capturedEnvs[0]?.KIROCREW_HOME).toBe(explicitCrewHome);

      delete process.env.KIROCREW_HOME;
      process.env.HOME = parentHome;
      const fallbackRes = await makeSpawnAdapter().run(makeAdapterInput({ root: dir, tree, tmp, home }));
      expect(fallbackRes.stopCause).toBe("done");
      expect(capturedEnvs[1]?.HOME).toBe(home);
      expect(capturedEnvs[1]?.KIROCREW_HOME).toBe(join(parentHome, ".kiro", "crew"));

      const overrideRes = await makeSpawnAdapter({ KIROCREW_HOME: overrideCrewHome }).run(
        makeAdapterInput({ root: dir, tree, tmp, home }),
      );
      expect(overrideRes.stopCause).toBe("done");
      expect(capturedEnvs[2]?.KIROCREW_HOME).toBe(overrideCrewHome);
    } finally {
      if (prevKiroCrewHome === undefined) delete process.env.KIROCREW_HOME;
      else process.env.KIROCREW_HOME = prevKiroCrewHome;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  test("passes origin-prefixed base to publishCommittedWork for Kiro orders (#1062)", async () => {
    expect(kiroOrderPublishBase(undefined, "master", "acme/public-app")).toBe("origin/master");
    expect(kiroOrderPublishBase({ "acme/public-app": "main" }, "master", "acme/public-app")).toBe("origin/main");
    expect(kiroOrderPublishBase(undefined, "origin/develop", "acme/public-app")).toBe("origin/develop");

    const seenDeps: PublishFallbackDeps[] = [];
    const fakeWork = makeAdapterInput({ root: "/tmp/unused", tree: "/tmp/unused/tree", tmp: "/tmp/unused/tmp", home: "/tmp/unused/home" }).work;
    const noopPublish = (async () => JSON.stringify({ status: "ok" })) as unknown as PublishFallbackDeps["publish"];

    await publishKiroOrderWork(
      {
        work: fakeWork,
        kind: "start-work",
        repoBases: { "acme/public-app": "main" },
        base: "master",
        publish: noopPublish,
        findPullRequest: async () => null,
        issue: async () => ({ title: "Fix widget", body: "" }),
        git: () => "",
      },
      async (deps) => {
        seenDeps.push(deps);
        return { published: true, pushedSha: "a".repeat(40) };
      },
    );

    expect(seenDeps).toHaveLength(1);
    expect(seenDeps[0]!.base).toBe("origin/main");
    expect(seenDeps[0]!.repoBases).toBeUndefined();

    // End-to-end git reproduction on a remote-tracking-only order tree (no local 'master' branch).
    const dir = makeTempDir("anima-kiro-publish-base-");
    const remote = join(dir, "remote.git");
    const seed = join(dir, "seed");
    const orderRoot = join(dir, "order");
    const tree = join(orderRoot, "tree");
    Bun.spawnSync(["mkdir", "-p", seed, orderRoot]);
    runGit(dir, ["init", "--bare", "-b", "master", remote]);
    runGit(seed, ["init", "-b", "master"]);
    runGit(seed, ["config", "user.name", "Seed Bot"]);
    runGit(seed, ["config", "user.email", "seed@example.invalid"]);
    writeFileSync(join(seed, "README.md"), "seed\n");
    runGit(seed, ["add", "README.md"]);
    runGit(seed, ["commit", "-m", "initial"]);
    runGit(seed, ["remote", "add", "origin", remote]);
    runGit(seed, ["push", "-u", "origin", "master"]);

    runGit(orderRoot, ["clone", "--no-checkout", remote, tree]);
    runGit(tree, ["fetch", "--prune", "--no-tags", remote, "+refs/heads/*:refs/remotes/origin/*"]);
    runGit(tree, ["checkout", "-B", "worker-a/42-ord_1", "refs/remotes/origin/master"]);
    // Remove any local master ref so only refs/remotes/origin/master exists (matching createOrderTree).
    Bun.spawnSync(["git", "-C", tree, "branch", "-D", "master"]);
    runGit(tree, ["config", "user.name", "Worker A"]);
    runGit(tree, ["config", "user.email", "worker-a@users.noreply.github.com"]);
    writeFileSync(join(tree, "KIRO.txt"), "committed change\n");
    runGit(tree, ["add", "KIRO.txt"]);
    runGit(tree, ["commit", "-m", "kiro work"]);
    const committedSha = runGit(tree, ["rev-parse", "HEAD"]).trim();

    const orderWork = makeAdapterInput({
      root: orderRoot,
      tree,
      tmp: orderRoot,
      home: orderRoot,
      work: { repo: "acme/public-app", branch: "worker-a/42-ord_1", root: orderRoot } as WorkRecord,
    }).work;
    const actions: Array<Record<string, unknown>> = [];
    const fakePublisher = (async (_work: WorkRecord, req: Record<string, unknown>) => {
      actions.push(req);
      return JSON.stringify({ status: "ok" });
    }) as unknown as PublishFallbackDeps["publish"];

    // Unprefixed base ("master") fails on a remote-tracking-only order tree.
    await expect(
      publishCommittedWork(
        {
          publish: fakePublisher,
          findPullRequest: async () => null,
          issue: async () => ({ title: "Fix widget", body: "" }),
          base: "master",
          git: runGit,
        },
        { work: orderWork, kind: "start-work", stopCause: "done" },
      ),
    ).rejects.toThrow();

    // publishKiroOrderWork uses origin/master and publishes cleanly.
    const published = await publishKiroOrderWork({
      work: orderWork,
      kind: "start-work",
      base: "master",
      publish: fakePublisher,
      findPullRequest: async () => null,
      issue: async () => ({ title: "Fix widget", body: "" }),
      git: runGit,
    });
    expect(published).toEqual({ published: true, pushedSha: committedSha });
    expect(actions.map((a) => a.action)).toEqual(["push", "open_pr"]);
  });
});
