/**
 * Native prewalk for work sessions (#276):
 * - walker reads/explores and records a plan before any mutation
 * - unplanned mutations are withheld; failed mutations do not cross the boundary
 * - first successful mutation swaps atomically between turns inside the same conversation
 * - swap failure continues on walker with recorded reason
 * - revise starts on executor unless review asks for a new plan
 * - executor completion compacts the single conversation transcript
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionExecutor, type ExecutorDeps } from "../../src/work/executor";
import { WorkStore, type WorkRecord } from "../../src/work/store";
import { loadWorkConfig } from "../../src/work/config";
import { SANDBOX_BINARY } from "../../src/work/sandbox";
import { isMutationToolCall, isReadOnlyShellCommand, parseRecordedPlan } from "../../src/work/prewalk";
import { SessionStore } from "../../src/memory/session-store";
import { SessionManager } from "../../src/session/manager";
import type { Provider, ProviderRequest, ProviderResponse, ProviderToolCall } from "../../src/providers/interface";

const available = existsSync(SANDBOX_BINARY);
const sbx = available ? describe : describe.skip;

let dir: string;
let source: string;
let store: WorkStore;
let sessions: SessionStore;
let manager: SessionManager;

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "work-prewalk-")));
  source = join(dir, "source");
  mkdirSync(source);
  git(source, "init", "-q", "-b", "main");
  writeFileSync(join(source, "README.md"), "hello\n");
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "first");
  store = WorkStore.open(":memory:", { rootBase: join(dir, "roots") });
  sessions = new SessionStore(join(dir, "sessions.db"));
  manager = new SessionManager({ store: sessions, maxTokens: 200_000 });
});

afterEach(() => {
  store.close();
  sessions.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = (id: string, name: string, args: Record<string, unknown>): ProviderToolCall => ({
  id, name, arguments: JSON.stringify(args),
});

type Step = { text: string; tools?: ProviderToolCall[] } | ((r: ProviderRequest) => Promise<{ text: string; tools?: ProviderToolCall[] }>);

function fakeProvider(name: string, steps: Step[]): Provider & { requests: ProviderRequest[] } {
  const requests: ProviderRequest[] = [];
  let idx = 0;
  return {
    name,
    requests,
    async query(req: ProviderRequest): Promise<ProviderResponse> {
      requests.push(req);
      if (req.agent === "compactor") {
        return { message: { role: "assistant", content: "Compact summary of walker+executor session." } };
      }
      let step = steps[idx++] ?? { text: '<DONE reason="done" />' };
      if (typeof step === "function") step = await step(req);
      return {
        message: { role: "assistant", content: step.text },
        ...(step.tools ? { tool_calls: step.tools } : {}),
      };
    },
  };
}

function prewalkWork(issue = 276): WorkRecord {
  const config = loadWorkConfig({
    provider: "cheap-exec",
    model: "exec-mini",
    walker: { provider: "strong-walk", model: "walk-opus" },
  });
  return store.createWork({
    repo: "rfcclub/anima",
    issue,
    approvedDigest: "d1d1d1d1d1d1",
    config,
  }).work;
}

function runSession(work: WorkRecord, createProvider: ExecutorDeps["createProvider"], over: { kind?: "start-work" | "revise"; feedback?: string } = {}) {
  const executor = createSessionExecutor({
    store,
    sessionStore: sessions,
    sessionManager: manager,
    createProvider,
    loadIdentity: async () => ({ name: "finn", label: "Finn" }),
    issue: async () => ({ title: "Prewalk test", body: "Implement prewalk cleanly." }),
    ...(over.feedback !== undefined ? { reviewFeedback: async () => over.feedback! } : {}),
    cloneSource: () => source,
    publish: async (_w, args) => `ok ${String(args.action)}`,
    perToolCallMs: 10_000,
    parentEnv: { PATH: process.env.PATH },
    handoffTurns: 0,
  });
  const reserved = store.reserveSession(work.workId, { jobId: "job-1", claimId: "claim-1" });
  if (!reserved.ok) throw new Error(`not reserved: ${reserved.reason}`);
  return executor.runSession({
    work: store.getWork(work.workId)!,
    session: reserved.session,
    maxIterations: 10,
    deadlineMs: reserved.deadlineMs,
    signal: new AbortController().signal,
    claim: { id: "claim-1", jobId: "job-1" },
    kind: over.kind ?? "start-work",
  });
}

describe("prewalk helpers & config", () => {
  test("parses valid plans and rejects missing fields", () => {
    expect(parseRecordedPlan(JSON.stringify({ outcome: "Ship fix", steps: ["Edit file"], verification: "bun test" }))).toEqual({
      ok: true,
      plan: { outcome: "Ship fix", steps: ["Edit file"], verification: "bun test" },
    });
    expect(parseRecordedPlan(JSON.stringify({ outcome: "", steps: ["a"], verification: "b" })).ok).toBe(false);
    expect(parseRecordedPlan(JSON.stringify({ outcome: "a", steps: [], verification: "b" })).ok).toBe(false);
    expect(parseRecordedPlan("not-json").ok).toBe(false);
  });

  test("distinguishes read-only exploration from mutations fail-closed", () => {
    for (const allowed of [
      "git status",
      "git diff --no-textconv --no-ext-diff --stat",
      "git diff --no-ext-diff --no-textconv",
      "git log --no-textconv --no-ext-diff -n 5",
      "git show --no-textconv --no-ext-diff HEAD",
      "git rev-parse HEAD",
      "git ls-files",
      "git branch",
      "git branch -a",
      "git branch --list --verbose --no-color",
      "git branch --show-current",
      "find src -name '*.ts'",
      'find . "[-]delete"',
      "find . '~'",
      "ls 'a*b'",
      "rg foo src",
      'rg "foo bar" src',
      "rg -ni foo src",
      "file -b package.json",
    ]) {
      expect(isReadOnlyShellCommand(allowed)).toBe(true);
    }

    for (const blocked of [
      "echo hi > file.txt",
      "bun test",
      "git status && touch x",
      "find . -fprintf out.txt x",
      "find . -fprint0 out",
      "find . -fprint out",
      "find . -fls out",
      'find . "-fprintf" out.txt x',
      "find . -cpio out.cpio",
      "find . -ncpio out.cpio",
      "find . *",
      "find . ?",
      "find . [-]delete",
      "find . [-]*",
      "find . a?b",
      "find . -name *.ts",
      "find ~ -name x",
      "ls ~",
      "ls ~/src",
      "cat ~/file",
      "rg foo ~/src",
      "rg -g *.ts foo",
      "find . ''*",
      "git diff --outpu[t]=y.txt",
      "git diff --output*=y.txt",
      "find . ${IFS}-delete",
      "find . $'-delete'",
      "find . -exec sh {} \\;",
      "find . -delete",
      "git diff --output=x.txt",
      "git diff --output x.txt",
      'git diff "--output=x.txt"',
      "git diff --output${IFS}x",
      "git diff --ext-diff",
      'git diff "--ext-diff"',
      "git diff",
      "git diff --stat",
      "git diff --no-textconv",
      "git diff --no-ext-diff",
      "git diff --textconv",
      'git diff "--textconv"',
      "git diff --no-textconv --textconv",
      "git diff --no-textconv --no-ext-diff --ext-diff",
      "git diff --no-textconv --no-ext-diff --textconv",
      "git diff -p --src-prefix --no-textconv --no-ext-diff",
      "git diff -- --no-textconv",
      "git log -n 5",
      "git log -p",
      "git log --no-textconv -n 5",
      "git log -p --grep --no-textconv --no-ext-diff",
      "git log --textconv -n 1",
      "git log --output=x",
      "git show HEAD",
      "git show --no-textconv HEAD",
      "git show --textconv HEAD",
      "git show --output=x HEAD",
      "git branch newbranch",
      "git branch -f main HEAD",
      "git branch -l newbranch",
      "git branch -d old",
      "rg --pre ./script x",
      "rg --pre=./script x",
      'rg "--pre=./script" x',
      "rg --pre${IFS}./x",
      "rg --pre-glob '*.sh' x",
      "rg --pre-glob='*.sh' x",
      "rg --hostname-bin=./script x",
      "rg --hostname-bin ./script x",
      "file -C -m magic",
      "file -Cm magic",
      'rg "unclosed',
    ]) {
      expect(isReadOnlyShellCommand(blocked)).toBe(false);
    }

    expect(isMutationToolCall(call("1", "read", { path: "README.md" }))).toBe(false);
    expect(isMutationToolCall(call("2", "record_plan", {}))).toBe(false);
    expect(isMutationToolCall(call("3", "bash", { command: "git status" }))).toBe(false);
    expect(isMutationToolCall(call("4", "write", { path: "a.txt", content: "x" }))).toBe(true);
    expect(isMutationToolCall(call("5", "edit", { path: "a.txt", old_string: "x", new_string: "y" }))).toBe(true);
    expect(isMutationToolCall(call("6", "bash", { command: "touch a.txt" }))).toBe(true);
  });

  test("git diff with diff.external configured fails closed without --no-ext-diff and suppresses driver with both flags", () => {
    const repoDir = mkdtempSync(join(tmpdir(), "prewalk-extdiff-"));
    try {
      const marker = join(repoDir, "extdiff-ran.txt");
      const driver = join(repoDir, "driver.sh");
      writeFileSync(driver, `#!/bin/sh\necho ran > "${marker}"\n`);
      chmodSync(driver, 0o755);

      const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repoDir });
      expect(git("init", "-q").exitCode).toBe(0);
      expect(git("config", "user.name", "test").exitCode).toBe(0);
      expect(git("config", "user.email", "test@example.com").exitCode).toBe(0);
      expect(git("config", "diff.external", driver).exitCode).toBe(0);

      writeFileSync(join(repoDir, "file.txt"), "v1\n");
      expect(git("add", "file.txt").exitCode).toBe(0);
      expect(git("commit", "-qm", "init").exitCode).toBe(0);
      writeFileSync(join(repoDir, "file.txt"), "v2\n");

      expect(isReadOnlyShellCommand("git diff --no-textconv")).toBe(false);
      expect(isReadOnlyShellCommand("git diff --no-textconv --no-ext-diff")).toBe(true);

      expect(git("diff", "--no-textconv", "--no-ext-diff").exitCode).toBe(0);
      expect(existsSync(marker)).toBe(false);

      expect(git("diff", "--no-textconv").exitCode).toBe(0);
      expect(existsSync(marker)).toBe(true);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  test("WorkStore persists and reloads walkerProvider and walkerModel", () => {
    const work = prewalkWork(276);
    expect(work.walkerProvider).toBe("strong-walk");
    expect(work.walkerModel).toBe("walk-opus");
    const reloaded = store.getWork(work.workId)!;
    expect(reloaded.walkerProvider).toBe("strong-walk");
    expect(reloaded.walkerModel).toBe("walk-opus");

    const plain = store.createWork({ repo: "rfcclub/anima", issue: 277, approvedDigest: "e1e1e1e1e1d1", config: loadWorkConfig({}) }).work;
    expect(plain.walkerProvider).toBeUndefined();
    expect(plain.walkerModel).toBeUndefined();
  });
});

sbx("native prewalk integration (#276)", () => {
  test("plan-required, failed-mutation non-swap, atomic same-conversation swap, and compaction-on-return", async () => {
    const work = prewalkWork(2761);
    const walker = fakeProvider("strong-walk", [
      // Turn 1: read-only ok, unplanned write withheld!
      {
        text: '<LOOP reason="tried write before plan" />',
        tools: [
          call("t1", "read", { path: "README.md" }),
          call("t2", "write", { path: "unplanned.txt", content: "nope" }),
        ],
      },
      // Turn 2: record plan + failing edit (NOTFOUND) -> must stay on walker!
      {
        text: '<LOOP reason="recorded plan, edit failed" />',
        tools: [
          call("t3", "record_plan", {
            outcome: "Create hello.txt cleanly",
            steps: ["Write hello.txt"],
            verification: "Read back hello.txt",
          }),
          call("t4", "edit", { path: "README.md", old_string: "DOES_NOT_EXIST", new_string: "nope" }),
        ],
      },
      // Turn 3: first successful mutation -> triggers swap after this turn!
      {
        text: '<LOOP reason="wrote hello.txt" />',
        tools: [call("t5", "write", { path: "hello.txt", content: "from prewalk\n" })],
      },
    ]);
    const executor = fakeProvider("cheap-exec", [
      // Turn 4: runs on executor, sees same sessionId + steering plan, verifies & finishes
      { text: '<DONE reason="verified hello.txt" />' },
    ]);

    const seenModels: Array<{ provider: string; model: string }> = [];
    const res = await runSession(work, async (w) => {
      seenModels.push({ provider: w.provider, model: w.model });
      return w.model === "walk-opus" ? walker : executor;
    });

    expect(res.stopCause).toBe("done");
    expect(seenModels).toEqual([
      { provider: "strong-walk", model: "walk-opus" },
      { provider: "cheap-exec", model: "exec-mini" },
    ]);
    // Unplanned write was withheld and never written to disk; planned write landed.
    expect(existsSync(join(work.root, "tree", "unplanned.txt"))).toBe(false);
    expect(readFileSync(join(work.root, "tree", "hello.txt"), "utf-8")).toBe("from prewalk\n");

    // Walker ran turns 1-3 with record_plan available and phase=walker.
    expect(walker.requests).toHaveLength(3);
    for (const req of walker.requests) {
      expect(req.model).toBe("walk-opus");
      expect(req.work?.phase).toBe("walker");
      expect(req.tools?.map((t) => t.name)).toContain("record_plan");
    }
    // Turn 2 message carries withheld error; turn 3 runs after failed edit without swapping early.
    expect(JSON.stringify(walker.requests[1]!.messages)).toContain("record an execution plan first");

    // Executor inherited the exact same live sessionId, lost record_plan, received steering plan, plus compactor ran on settle!
    expect(executor.requests.length).toBe(2); // 1 work turn + 1 compactor query
    const execTurn = executor.requests[0]!;
    const compactorTurn = executor.requests[1]!;
    expect(execTurn.sessionId).toBe(walker.requests[0]!.sessionId);
    expect(execTurn.model).toBe("exec-mini");
    expect(execTurn.work?.phase).toBe("executor");
    expect(execTurn.tools?.map((t) => t.name)).not.toContain("record_plan");
    expect(JSON.stringify(execTurn.messages)).toContain("Create hello.txt cleanly");
    expect(compactorTurn.agent).toBe("compactor");
    expect(compactorTurn.model).toBe("exec-mini");
    expect(compactorTurn.work?.phase).toBe("executor");

    // Durable work events capture plan, blocked mutation, single swap, and per-phase spend.
    const events = store.listEvents(work.workId);
    expect(events.some((e) => e.kind === "prewalk-mutation-blocked")).toBe(true);
    expect(events.some((e) => e.kind === "prewalk-plan")).toBe(true);
    expect(events.filter((e) => e.kind === "prewalk-swap")).toHaveLength(1);
    const spend = events.find((e) => e.kind === "prewalk-spend")?.detail as { walkerTurns: number; executorTurns: number };
    expect(spend.walkerTurns).toBe(3);
    expect(spend.executorTurns).toBe(1);
  });

  test("swap-failure continues on walker without stalling and records reason", async () => {
    const work = prewalkWork(2762);
    const walker = fakeProvider("strong-walk", [
      {
        text: '<LOOP reason="plan + edit" />',
        tools: [
          call("p1", "record_plan", { outcome: "Edit", steps: ["Write note", "Write follow-up note"], verification: "Read notes" }),
          call("w1", "write", { path: "fallback.txt", content: "ok\n" }),
        ],
      },
      {
        text: '<LOOP reason="second mutation on walker after swap failure" />',
        tools: [
          call("w2", "write", { path: "fallback2.txt", content: "ok2\n" }),
        ],
      },
      { text: '<DONE reason="finished on walker after swap failure" />' },
    ]);

    let calls = 0;
    const res = await runSession(work, async (w) => {
      calls += 1;
      if (w.model === "exec-mini") throw new Error("executor quota exhausted");
      return walker;
    });

    expect(res.stopCause).toBe("done");
    expect(calls).toBe(2);
    expect(walker.requests).toHaveLength(3);
    expect(readFileSync(join(work.root, "tree", "fallback.txt"), "utf-8")).toBe("ok\n");
    expect(readFileSync(join(work.root, "tree", "fallback2.txt"), "utf-8")).toBe("ok2\n");
    const failedSwaps = store.listEvents(work.workId).filter((e) => e.kind === "prewalk-swap-failed");
    expect(failedSwaps).toHaveLength(1);
    expect(JSON.stringify(failedSwaps[0]!.detail)).toContain("executor quota exhausted");
  });

  test("revise starts on executor unless feedback explicitly asks for a new plan", async () => {
    const work = prewalkWork(2763);
    const executorOnly = fakeProvider("cheap-exec", [{ text: '<DONE reason="revised directly" />' }]);
    const walkerRevise = fakeProvider("strong-walk", [{ text: '<DONE reason="replanned" />' }]);

    const r1 = await runSession(work, async (w) => (w.model === "exec-mini" ? executorOnly : walkerRevise), {
      kind: "revise",
      feedback: "Fix null check on line 10.",
    });
    expect(r1.stopCause).toBe("done");
    // No walker->executor swap occurred, so settle compaction must not fire an extra compactor call.
    expect(executorOnly.requests).toHaveLength(1);
    expect(executorOnly.requests[0]!.tools?.map((t) => t.name)).not.toContain("record_plan");
    expect(walkerRevise.requests).toHaveLength(0);
    expect(store.listEvents(work.workId).some((e) => e.kind === "prewalk-revise-executor")).toBe(true);

    const work2 = prewalkWork(2764);
    const r2 = await runSession(work2, async (w) => (w.model === "exec-mini" ? executorOnly : walkerRevise), {
      kind: "revise",
      feedback: "Please create a new plan and redesign the interface before editing.",
    });
    expect(r2.stopCause).toBe("done");
    expect(walkerRevise.requests).toHaveLength(1);
    expect(walkerRevise.requests[0]!.tools?.map((t) => t.name)).toContain("record_plan");
  });

  test("settle compaction failure records prewalk-compact-failed without failing done", async () => {
    const work = prewalkWork(2765);
    const walker = fakeProvider("strong-walk", [
      {
        text: '<LOOP reason="plan + edit" />',
        tools: [
          call("p1", "record_plan", { outcome: "Write note", steps: ["Write c.txt"], verification: "Read c.txt" }),
          call("w1", "write", { path: "c.txt", content: "ok\n" }),
        ],
      },
    ]);
    const failingCompactorExec: Provider & { requests: ProviderRequest[] } = {
      name: "cheap-exec",
      requests: [],
      async query(req: ProviderRequest): Promise<ProviderResponse> {
        this.requests.push(req);
        if (req.agent === "compactor") throw new Error("compactor down");
        return { message: { role: "assistant", content: '<DONE reason="finished" />' } };
      },
    };

    const res = await runSession(work, async (w) => (w.model === "walk-opus" ? walker : failingCompactorExec));
    expect(res.stopCause).toBe("done");
    expect(failingCompactorExec.requests).toHaveLength(2);
    expect(failingCompactorExec.requests[1]!.agent).toBe("compactor");
    const compactFailed = store.listEvents(work.workId).find((e) => e.kind === "prewalk-compact-failed");
    expect(compactFailed).toBeDefined();
    expect(JSON.stringify(compactFailed!.detail)).toContain("compactor down");
  });
});
