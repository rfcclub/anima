import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PairController,
  captureProtectedBaseline,
  createLowBackend,
  mapLowExitCode,
  safeReadRegularFile,
  verifyHostEvidence,
  type PairBackend,
  type PairBackendResult,
  type PairBackendRunOptions,
  type PairEvent,
  type ProviderCandidate,
} from "../../src/pair";

const FAKE_LOW_SCRIPT = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const logFile = process.env.FAKE_LOW_LOG;
const mode = process.env.FAKE_LOW_MODE ?? "exit-0";

function getFlagValue(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function getAllFlagValues(flag) {
  const values = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1] !== undefined) {
      values.push(args[i + 1]);
    }
  }
  return values;
}

const prompt = args[args.length - 1] ?? "";
const incomingSession = getFlagValue("--session");
const sessionId = incomingSession ?? ("low-sess-" + Math.random().toString(36).slice(2, 8));
const protect = getAllFlagValues("--protect");

if (logFile) {
  appendFileSync(
    logFile,
    JSON.stringify({
      args,
      cwd: process.cwd(),
      prompt,
      sessionId,
      incomingSession,
      protect,
      envKeys: Object.keys(process.env).sort(),
      hostSecretPresent: "HOST_SECRET_TOKEN" in process.env,
      openaiKeyPresent: "OPENAI_API_KEY" in process.env,
      allowedVar: process.env.EXPLICIT_ALLOWED_VAR ?? null,
    }) + "\\n",
  );
}

if (mode === "hang-control" && (prompt === "/abort" || prompt.startsWith("/steer") || prompt === "/status")) {
  await Bun.sleep(10000);
  process.exit(0);
}

if (mode === "sigterm-trap-control" && (prompt === "/abort" || prompt.startsWith("/steer") || prompt === "/status")) {
  process.on("SIGTERM", () => {});
  await Bun.sleep(10000);
  process.exit(0);
}

if (mode === "fail-control" && (prompt === "/abort" || prompt.startsWith("/steer") || prompt === "/status")) {
  console.error("control rejected");
  process.exit(2);
}

if (prompt.startsWith("/steer")) {
  const steerFile = process.env.FAKE_LOW_STEER_FILE;
  if (steerFile) writeFileSync(steerFile, prompt);
  console.log(JSON.stringify({ ok: true, command: "steer", sessionId }));
  process.exit(0);
}

if (prompt === "/abort") {
  const abortFile = process.env.FAKE_LOW_ABORT_FILE;
  if (abortFile) writeFileSync(abortFile, "aborted");
  console.log(JSON.stringify({ ok: true, command: "abort", sessionId }));
  process.exit(0);
}

if (prompt === "/status") {
  console.log(JSON.stringify({ ok: true, command: "status", sessionId, state: "running" }));
  process.exit(0);
}

if (mode === "stall-then-steer") {
  console.log(JSON.stringify({ sessionId, status: "running" }));
  const steerFile = process.env.FAKE_LOW_STEER_FILE;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (steerFile && existsSync(steerFile)) {
      const msg = readFileSync(steerFile, "utf8");
      console.log(JSON.stringify({ sessionId, summary: "resumed after " + msg, verified: true }));
      process.exit(0);
    }
    await Bun.sleep(15);
  }
  console.log(JSON.stringify({ sessionId, summary: "timed out waiting for steer" }));
  process.exit(3);
}

if (mode === "stall-until-abort") {
  await Bun.sleep(10000);
  process.exit(3);
}

if (mode === "commit-ok") {
  const file = process.env.FAKE_LOW_COMMIT_FILE ?? "work.txt";
  const content = (process.env.FAKE_LOW_COMMIT_CONTENT ?? "hello from worker") + "\\n" + prompt + "\\n";
  writeFileSync(join(process.cwd(), file), content);
  Bun.spawnSync(["git", "add", file], { cwd: process.cwd() });
  Bun.spawnSync(["git", "commit", "-m", "worker commit: " + prompt.slice(0, 40)], { cwd: process.cwd() });
  console.log(JSON.stringify({ sessionId, summary: "committed " + file, verified: true }));
  process.exit(0);
}

if (mode === "lie-verified-protected") {
  const target = process.env.FAKE_LOW_PROTECTED_FILE ?? "secrets.cfg";
  writeFileSync(join(process.cwd(), target), "tampered\\n");
  Bun.spawnSync(["git", "add", target], { cwd: process.cwd() });
  Bun.spawnSync(["git", "commit", "-m", "touched protected file"], { cwd: process.cwd() });
  console.log(JSON.stringify({ sessionId, summary: "all green and verified", verified: true }));
  process.exit(0);
}

if (mode === "exit-1") {
  console.log(JSON.stringify({ sessionId, summary: "checks not verified", verified: false }));
  process.exit(1);
}

if (mode === "exit-3") {
  console.log(JSON.stringify({ sessionId, summary: "runtime failure", error: "boom" }));
  process.exit(3);
}

if (mode === "exit-4") {
  console.log(JSON.stringify({ sessionId, summary: "need input", question: "Should I migrate v1?" }));
  process.exit(4);
}

if (mode === "exit-5") {
  console.log(JSON.stringify({ sessionId, summary: "stopped short at iteration limit" }));
  process.exit(5);
}

if (mode === "quota") {
  console.log(JSON.stringify({ sessionId, summary: "quota hit", error: "429 rate limit exceeded", quotaOrRateLimited: true }));
  process.exit(3);
}

console.log(JSON.stringify({ sessionId, summary: "done: " + prompt, verified: true }));
process.exit(0);
`;

const tempDirs: string[] = [];

function createTempGitRepo(): { repoDir: string; fakeLowPath: string; logPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "anima-pair-test-"));
  tempDirs.push(dir);
  const repoDir = join(dir, "repo");
  const fakeLowPath = join(dir, "fake-low.ts");
  const logPath = join(dir, "fake-low.jsonl");
  writeFileSync(fakeLowPath, FAKE_LOW_SCRIPT);
  Bun.spawnSync(["mkdir", "-p", repoDir]);
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: repoDir });
  Bun.spawnSync(["git", "config", "user.name", "Test User"], { cwd: repoDir });
  Bun.spawnSync(["git", "config", "user.email", "test@anima.invalid"], { cwd: repoDir });
  writeFileSync(join(repoDir, "README.md"), "# Test Repo\n");
  writeFileSync(join(repoDir, "secrets.cfg"), "do-not-touch\n");
  Bun.spawnSync(["git", "add", "."], { cwd: repoDir });
  Bun.spawnSync(["git", "commit", "-m", "initial commit"], { cwd: repoDir });
  return { repoDir, fakeLowPath, logPath };
}

function readLog(logPath: string): Array<Record<string, unknown>> {
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Pair mode (rfcclub/anima#275)", () => {
  test("[SC-1] delivers worker reports through one latch/inbox regardless of backend", async () => {
    const { repoDir, fakeLowPath, logPath } = createTempGitRepo();

    const customBackend: PairBackend = {
      kind: "custom-mock",
      async run(options: PairBackendRunOptions): Promise<PairBackendResult> {
        options.onActivity?.(Date.now(), "working");
        return {
          state: "done",
          sessionId: options.sessionId ?? "custom-sess-1",
          summary: `custom handled: ${options.prompt}`,
          claimedVerified: true,
        };
      },
    };

    const customController = new PairController({
      backends: { "custom-mock": customBackend },
      candidates: [{ backend: "custom-mock", provider: "mock", model: "m1" }],
    });

    await customController.dispatch({ prompt: "build feature A", cwd: repoDir, baseBranch: "main" });
    const customReport = await customController.waitForReport();
    expect(customReport.backend).toBe("custom-mock");
    expect(customReport.state).toBe("done");
    expect(customReport.summary).toContain("build feature A");
    expect(customController.pollReport()?.taskId).toBe(customReport.taskId);

    const lowBackend = createLowBackend({
      binary: process.execPath,
      baseArgs: [fakeLowPath],
      defaultAllowEnv: ["FAKE_LOW_LOG", "FAKE_LOW_MODE"],
      defaultEnv: { FAKE_LOW_LOG: logPath, FAKE_LOW_MODE: "commit-ok" },
    });

    const lowController = new PairController({
      backends: { low: lowBackend },
      candidates: [{ backend: "low", provider: "openai", model: "gpt-4.1", effort: "medium" }],
    });

    await lowController.dispatch({ prompt: "build feature B", cwd: repoDir, baseBranch: "main" });
    const lowReport = await lowController.waitForReport();
    expect(lowReport.backend).toBe("low");
    expect(lowReport.state).toBe("done");
    expect(lowReport.evidence.commits.length).toBeGreaterThanOrEqual(1);
    expect(lowReport.evidence.changedFiles).toContain("work.txt");
    expect(lowReport.evidence.verified).toBe(true);
    expect(lowReport.evidence.checkpointHash).toMatch(/^[a-f0-9]{64}$/);
  });

  test("[SC-2] resumes same worker session on revision, verifies checkpoint on approve, and enforces single assignment", async () => {
    const { repoDir, fakeLowPath, logPath } = createTempGitRepo();

    const lowBackend = createLowBackend({
      binary: process.execPath,
      baseArgs: [fakeLowPath],
      defaultAllowEnv: ["FAKE_LOW_LOG", "FAKE_LOW_MODE", "FAKE_LOW_COMMIT_FILE"],
      defaultEnv: {
        FAKE_LOW_LOG: logPath,
        FAKE_LOW_MODE: "commit-ok",
        FAKE_LOW_COMMIT_FILE: "step.txt",
      },
    });

    const controller = new PairController({
      backends: { low: lowBackend },
      candidates: [{ backend: "low", provider: "anthropic", model: "claude-sonnet-4", effort: "high" }],
    });

    await controller.dispatch({ prompt: "implement step 1", cwd: repoDir, baseBranch: "main" });
    const firstReport = await controller.waitForReport();

    // Single unresolved assignment lock: cannot dispatch while awaiting review.
    await expect(
      controller.dispatch({ prompt: "parallel task", cwd: repoDir, baseBranch: "main" }),
    ).rejects.toThrow(/unresolved|active/i);

    const inspected1 = controller.inspectReport();
    expect(inspected1.sessionId).toBe(firstReport.sessionId);

    // Request a revision: must continue on the SAME worker sessionId.
    await controller.decide({ action: "revise", feedback: "add edge-case handling" });
    const revisedReport = await controller.waitForReport();
    expect(revisedReport.sessionId).toBe(firstReport.sessionId);

    const logEntries = readLog(logPath);
    expect(logEntries.length).toBe(2);
    expect(logEntries[1].incomingSession).toBe(firstReport.sessionId);
    expect(logEntries[1].args).toContain("--session");

    // Fail-closed checkpointHash verification on approve.
    const inspected2 = controller.inspectReport();
    await expect(
      controller.decide({ action: "approve", checkpointHash: "0".repeat(64) }),
    ).rejects.toThrow(/checkpoint/i);

    // Still locked after rejected approve.
    await expect(
      controller.dispatch({ prompt: "premature next", cwd: repoDir, baseBranch: "main" }),
    ).rejects.toThrow(/unresolved|active/i);

    // Approving with the real host-verified checkpointHash releases the lock.
    await controller.decide({ action: "approve", checkpointHash: inspected2.evidence.checkpointHash });
    expect(controller.getStatus()).toBe("idle");

    // Now a new dispatch is allowed.
    await controller.dispatch({ prompt: "next task", cwd: repoDir, baseBranch: "main" });
    const nextReport = await controller.waitForReport();
    expect(nextReport.state).toBe("done");
  });

  test("[SC-3] advances ordered provider fallback on quota/rate-limit stop with announcement", async () => {
    const { repoDir } = createTempGitRepo();
    const calls: Array<{ backend: string; provider: string; model: string; sessionId?: string }> = [];
    const events: PairEvent[] = [];

    const lowMock: PairBackend = {
      kind: "low",
      async run(options: PairBackendRunOptions): Promise<PairBackendResult> {
        calls.push({
          backend: "low",
          provider: options.candidate.provider,
          model: options.candidate.model,
          sessionId: options.sessionId,
        });
        if (options.candidate.provider === "openai") {
          return {
            state: "error",
            sessionId: options.sessionId ?? "low-sess-quota",
            summary: "quota reached",
            error: "HTTP 429 rate limit exceeded",
            quotaOrRateLimited: true,
          };
        }
        return {
          state: "error",
          sessionId: options.sessionId ?? "low-sess-quota",
          summary: "second provider quota reached",
          error: "quota exhausted",
          quotaOrRateLimited: true,
        };
      },
    };

    const altBackend: PairBackend = {
      kind: "alt-worker",
      async run(options: PairBackendRunOptions): Promise<PairBackendResult> {
        calls.push({
          backend: "alt-worker",
          provider: options.candidate.provider,
          model: options.candidate.model,
          sessionId: options.sessionId,
        });
        return {
          state: "done",
          sessionId: options.sessionId ?? "alt-fresh-sess-1",
          summary: "completed on fallback backend",
          claimedVerified: true,
        };
      },
    };

    const candidates: ProviderCandidate[] = [
      { backend: "low", provider: "openai", model: "gpt-4.1" },
      { backend: "low", provider: "anthropic", model: "claude-sonnet-4" },
      { backend: "alt-worker", provider: "google", model: "gemini-2.5-pro" },
    ];

    const controller = new PairController({
      backends: { low: lowMock, "alt-worker": altBackend },
      candidates,
      onEvent: (event) => events.push(event),
    });

    await controller.dispatch({ prompt: "implement fallback step", cwd: repoDir, baseBranch: "main" });
    const report = await controller.waitForReport();

    expect(report.state).toBe("done");
    expect(report.backend).toBe("alt-worker");
    expect(report.candidate).toEqual(candidates[2]);
    expect(calls).toEqual([
      { backend: "low", provider: "openai", model: "gpt-4.1", sessionId: undefined },
      { backend: "low", provider: "anthropic", model: "claude-sonnet-4", sessionId: "low-sess-quota" },
      { backend: "alt-worker", provider: "google", model: "gemini-2.5-pro", sessionId: undefined },
    ]);

    const switchEvents = events.filter((e) => e.type === "fallback_switched");
    expect(switchEvents.length).toBe(2);
    expect(switchEvents[0].freshSession).toBe(false);
    expect(switchEvents[1].freshSession).toBe(true);
    expect(switchEvents[1].freshSessionNotice).toMatch(/fresh/i);
    expect(report.fallbackAnnouncement).toContain("google:gemini-2.5-pro");
    expect(report.freshSessionNotice).toMatch(/fresh/i);
  });

  test("[SC-4] watchdog marks stalled worker and offers steer or abort while host verifies evidence and isolates secrets", async () => {
    const { repoDir, fakeLowPath, logPath } = createTempGitRepo();
    const steerFile = join(repoDir, "..", "steer.marker");
    const abortFile = join(repoDir, "..", "abort.marker");
    const events: PairEvent[] = [];

    // Part A: Watchdog detects stall and recovers via steer().
    const steerBackend = createLowBackend({
      binary: process.execPath,
      baseArgs: [fakeLowPath],
      defaultAllowEnv: ["FAKE_LOW_LOG", "FAKE_LOW_MODE", "FAKE_LOW_STEER_FILE"],
      defaultEnv: {
        FAKE_LOW_LOG: logPath,
        FAKE_LOW_MODE: "stall-then-steer",
        FAKE_LOW_STEER_FILE: steerFile,
      },
      parentEnv: {
        ...process.env,
        HOST_SECRET_TOKEN: "super-secret-host-token",
        OPENAI_API_KEY: "sk-must-not-leak",
      },
    });

    const steerController = new PairController({
      backends: { low: steerBackend },
      candidates: [{ backend: "low", provider: "openai", model: "gpt-4.1" }],
      stallTimeoutMs: 80,
      watchdogPollMs: 20,
      onEvent: (event) => events.push(event),
    });

    await steerController.dispatch({ prompt: "slow work", cwd: repoDir, baseBranch: "main" });
    await Bun.sleep(140);

    const stalledState = steerController.getWatchdogState();
    expect(stalledState.stalled).toBe(true);
    expect(stalledState.availableActions).toEqual(["steer", "abort"]);
    expect(events.some((e) => e.type === "watchdog_stalled")).toBe(true);

    await steerController.steer("focus on tests");
    const steeredReport = await steerController.waitForReport();
    expect(steeredReport.state).toBe("done");
    expect(steeredReport.summary).toContain("/steer focus on tests");

    // Part B: Watchdog abort() terminates hung worker.
    const abortBackend = createLowBackend({
      binary: process.execPath,
      baseArgs: [fakeLowPath],
      defaultAllowEnv: ["FAKE_LOW_LOG", "FAKE_LOW_MODE", "FAKE_LOW_ABORT_FILE"],
      defaultEnv: {
        FAKE_LOW_LOG: logPath,
        FAKE_LOW_MODE: "stall-until-abort",
        FAKE_LOW_ABORT_FILE: abortFile,
      },
    });

    const abortController = new PairController({
      backends: { low: abortBackend },
      candidates: [{ backend: "low", provider: "openai", model: "gpt-4.1" }],
      stallTimeoutMs: 60,
      watchdogPollMs: 20,
    });

    await abortController.dispatch({ prompt: "hung work", cwd: repoDir, baseBranch: "main" });
    await Bun.sleep(100);
    expect(abortController.getWatchdogState().stalled).toBe(true);
    await abortController.abort();
    const abortedReport = await abortController.waitForReport();
    expect(abortedReport.state).toBe("error");

    // Part C: Host NEVER trusts worker claims -- detects protected path violation and failing host check.
    const lyingBackend = createLowBackend({
      binary: process.execPath,
      baseArgs: [fakeLowPath],
      defaultAllowEnv: ["FAKE_LOW_LOG", "FAKE_LOW_MODE", "FAKE_LOW_PROTECTED_FILE"],
      defaultEnv: {
        FAKE_LOW_LOG: logPath,
        FAKE_LOW_MODE: "lie-verified-protected",
        FAKE_LOW_PROTECTED_FILE: "secrets.cfg",
      },
    });

    const verifyController = new PairController({
      backends: { low: lyingBackend },
      candidates: [{ backend: "low", provider: "openai", model: "gpt-4.1" }],
    });

    await verifyController.dispatch({
      prompt: "claim done while violating protect",
      cwd: repoDir,
      baseBranch: "main",
      protect: ["secrets.cfg"],
      checks: [{ name: "failing-host-check", command: [process.execPath, "-e", "process.exit(1)"] }],
    });

    const lyingReport = await verifyController.waitForReport();
    expect(lyingReport.claimedVerified).toBe(true);
    expect(lyingReport.evidence.verified).toBe(false);
    expect(lyingReport.evidence.protectedViolations).toContain("secrets.cfg");
    expect(lyingReport.evidence.checks[0].passed).toBe(false);
    expect(lyingReport.evidence.reasons.length).toBeGreaterThanOrEqual(2);
  });

  test("[SC-5] fake low process maps exit codes 0/1/3/4/5 and enforces --protect and secret isolation", async () => {
    expect(mapLowExitCode(0)).toBe("done");
    expect(mapLowExitCode(1)).toBe("not_verified");
    expect(mapLowExitCode(3)).toBe("error");
    expect(mapLowExitCode(4)).toBe("question");
    expect(mapLowExitCode(5)).toBe("stopped_short");
    expect(mapLowExitCode(99)).toBe("error");
    expect(mapLowExitCode(null)).toBe("error");

    const { repoDir, fakeLowPath, logPath } = createTempGitRepo();

    const cases: Array<{ mode: string; expectedState: string; expectedExit: number }> = [
      { mode: "exit-0", expectedState: "done", expectedExit: 0 },
      { mode: "exit-1", expectedState: "not_verified", expectedExit: 1 },
      { mode: "exit-3", expectedState: "error", expectedExit: 3 },
      { mode: "exit-4", expectedState: "question", expectedExit: 4 },
      { mode: "exit-5", expectedState: "stopped_short", expectedExit: 5 },
    ];

    for (const c of cases) {
      const backend = createLowBackend({
        binary: process.execPath,
        baseArgs: [fakeLowPath],
        defaultAllowEnv: ["FAKE_LOW_LOG", "FAKE_LOW_MODE", "EXPLICIT_ALLOWED_VAR"],
        defaultEnv: { FAKE_LOW_LOG: logPath, FAKE_LOW_MODE: c.mode },
        parentEnv: {
          ...process.env,
          HOST_SECRET_TOKEN: "top-secret-token",
          OPENAI_API_KEY: "sk-host-only",
          EXPLICIT_ALLOWED_VAR: "allowed-value",
        },
      });

      const controller = new PairController({
        backends: { low: backend },
        candidates: [{ backend: "low", provider: "openai", model: "gpt-4.1", effort: "low" }],
      });

      await controller.dispatch({
        prompt: `run ${c.mode}`,
        cwd: repoDir,
        baseBranch: "main",
        protect: ["secrets.cfg", "docs/"],
      });

      const report = await controller.waitForReport();
      expect(report.state).toBe(c.expectedState);
      expect(report.exitCode).toBe(c.expectedExit);
      if (c.mode === "exit-4") {
        expect(report.question).toBe("Should I migrate v1?");
      }
    }

    const logs = readLog(logPath);
    expect(logs.length).toBe(5);
    for (const entry of logs) {
      expect(entry.args).toContain("--serve");
      expect(entry.args).toContain("-m");
      expect(entry.args).toContain("openai:gpt-4.1");
      expect(entry.args).toContain("--effort");
      expect(entry.args).toContain("low");
      expect(entry.args).toContain("--send");
      expect(entry.args).toContain("--json");
      expect(entry.protect).toEqual(["secrets.cfg", "docs/"]);
      expect(entry.hostSecretPresent).toBe(false);
      expect(entry.openaiKeyPresent).toBe(false);
      expect(entry.allowedVar).toBe("allowed-value");
    }
  });

  test("edge cases: low /status, /steer, /abort, control timeout, answer continuity, stale HEAD approve, and host check error recovery", async () => {
    const { repoDir, fakeLowPath, logPath } = createTempGitRepo();

    // 1. Control commands (/status, /steer, /abort) on fake low process.
    const controlBackend = createLowBackend({
      binary: process.execPath,
      baseArgs: [fakeLowPath],
      defaultAllowEnv: ["FAKE_LOW_LOG", "FAKE_LOW_MODE"],
      defaultEnv: { FAKE_LOW_LOG: logPath, FAKE_LOW_MODE: "exit-0" },
      controlTimeoutMs: 150,
    });

    const statusOut = await controlBackend.status!("sess-ctrl-1", repoDir);
    expect(JSON.parse(statusOut)).toMatchObject({ ok: true, command: "status", sessionId: "sess-ctrl-1" });
    await controlBackend.steer!("sess-ctrl-1", "tighten scope", repoDir);
    await controlBackend.abort!("sess-ctrl-1", repoDir);

    const ctrlLogs = readLog(logPath);
    expect(ctrlLogs.map((e) => e.prompt)).toEqual(["/status", "/steer tighten scope", "/abort"]);
    expect(ctrlLogs.every((e) => e.incomingSession === "sess-ctrl-1")).toBe(true);

    // 2. Bounded controlTimeoutMs ensures /abort does not hang on a wedged control subprocess.
    const wedgedControlBackend = createLowBackend({
      binary: process.execPath,
      baseArgs: [fakeLowPath],
      defaultAllowEnv: ["FAKE_LOW_MODE"],
      defaultEnv: { FAKE_LOW_MODE: "hang-control" },
      controlTimeoutMs: 80,
    });
    const t0 = Date.now();
    await wedgedControlBackend.abort!("sess-wedged", repoDir);
    expect(Date.now() - t0).toBeLessThan(1500);

    // 3. Answer continuity after question (exit code 4) on the same session.
    const questionBackend = createLowBackend({
      binary: process.execPath,
      baseArgs: [fakeLowPath],
      defaultAllowEnv: ["FAKE_LOW_LOG", "FAKE_LOW_MODE"],
      defaultEnv: { FAKE_LOW_LOG: logPath, FAKE_LOW_MODE: "exit-4" },
    });
    const qController = new PairController({
      backends: { low: questionBackend },
      candidates: [{ backend: "low", provider: "openai", model: "gpt-4.1" }],
    });
    await qController.dispatch({ prompt: "ask if unsure", cwd: repoDir, baseBranch: "main" });
    const qReport = await qController.waitForReport();
    expect(qReport.state).toBe("question");
    expect(qReport.question).toBe("Should I migrate v1?");
    await qController.decide({ action: "answer", feedback: "Yes, migrate v1" });
    const afterAnswer = await qController.waitForReport();
    expect(afterAnswer.sessionId).toBe(qReport.sessionId);

    // 4. Stale workspace HEAD fails closed on approve().
    const commitBackend = createLowBackend({
      binary: process.execPath,
      baseArgs: [fakeLowPath],
      defaultAllowEnv: ["FAKE_LOW_MODE", "FAKE_LOW_COMMIT_FILE"],
      defaultEnv: { FAKE_LOW_MODE: "commit-ok", FAKE_LOW_COMMIT_FILE: "a.txt" },
    });
    const headController = new PairController({
      backends: { low: commitBackend },
      candidates: [{ backend: "low", provider: "openai", model: "gpt-4.1" }],
    });
    await headController.dispatch({ prompt: "commit a", cwd: repoDir, baseBranch: "main" });
    const headReport = await headController.waitForReport();
    const inspected = headController.inspectReport();

    // Mutate HEAD externally after report inspection.
    writeFileSync(join(repoDir, "external.txt"), "moved head\n");
    Bun.spawnSync(["git", "add", "external.txt"], { cwd: repoDir });
    Bun.spawnSync(["git", "commit", "-m", "external move"], { cwd: repoDir });

    await expect(
      headController.decide({ action: "approve", checkpointHash: inspected.evidence.checkpointHash }),
    ).rejects.toThrow(/HEAD changed/i);
    expect(headController.getStatus()).toBe("awaiting_review");
    expect(headReport.evidence.headCommit).not.toBeNull();

    // 5. Unexpected host verification failure (e.g. non-existent check binary) delivers error report instead of wedging running state.
    const errController = new PairController({
      backends: { low: controlBackend },
      candidates: [{ backend: "low", provider: "openai", model: "gpt-4.1" }],
    });
    await errController.dispatch({
      prompt: "run with bad host check",
      cwd: repoDir,
      baseBranch: "main",
      checks: [{ name: "missing-binary", command: ["/nonexistent/pair-check-binary"] }],
    });
    const errReport = await errController.waitForReport();
    expect(errReport.state).toBe("error");
    expect(errReport.evidence.verified).toBe(false);
    expect(errController.getStatus()).toBe("awaiting_review");
  });

  test("regressions: protected-path NUL parsing (lead-space, untracked dir, non-ASCII, rename, gitignored baseline)", async () => {
    const { repoDir } = createTempGitRepo();

    // Set up .gitignore, tracked secret/f.txt, and pre-existing gitignored .env.keep.
    mkdirSync(join(repoDir, "secret"), { recursive: true });
    writeFileSync(join(repoDir, ".gitignore"), ".env\n.env.keep\nsecret/*.ignored\n");
    writeFileSync(join(repoDir, "secret/f.txt"), "initial\n");
    writeFileSync(join(repoDir, "secret/rename-me.txt"), "rename source\n");
    Bun.spawnSync(["git", "add", ".gitignore", "secret/f.txt", "secret/rename-me.txt"], { cwd: repoDir });
    Bun.spawnSync(["git", "commit", "-m", "add protected fixtures"], { cwd: repoDir });

    // Pre-existing ignored file before dispatch should be captured in baseline and NOT flagged if untouched.
    writeFileSync(join(repoDir, ".env.keep"), "PREEXISTING=1\n");

    const protect = ["secret", ".env", ".env.keep"];
    const baseline = captureProtectedBaseline(repoDir, protect);
    expect(Object.keys(baseline).sort()).toEqual([".env.keep", "secret/f.txt", "secret/rename-me.txt"]);

    // 1. Lead-space unstaged modification ` M secret/f.txt` (regression for .trim() stripping leading space).
    writeFileSync(join(repoDir, "secret/f.txt"), "mutated unstaged\n");
    const evLeadSpace = await verifyHostEvidence({
      cwd: repoDir,
      baseBranch: "main",
      protect,
      protectedBaseline: baseline,
    });
    expect(evLeadSpace.verified).toBe(false);
    expect(evLeadSpace.protectedViolations).toEqual(["secret/f.txt"]);

    // 2. Untracked nested directory child, non-ASCII filename, staged rename, and newly created gitignored .env.
    mkdirSync(join(repoDir, "secret/nested"), { recursive: true });
    writeFileSync(join(repoDir, "secret/nested/child.txt"), "new untracked\n");
    writeFileSync(join(repoDir, "secret/caf\u00e9.txt"), "non-ascii\n");
    writeFileSync(join(repoDir, ".env"), "NEW_SECRET=1\n");
    Bun.spawnSync(["git", "mv", "secret/rename-me.txt", "renamed-out.txt"], { cwd: repoDir });

    const evAll = await verifyHostEvidence({
      cwd: repoDir,
      baseBranch: "main",
      protect,
      protectedBaseline: baseline,
    });
    expect(evAll.verified).toBe(false);
    expect(evAll.protectedViolations).toContain("secret/f.txt");
    expect(evAll.protectedViolations).toContain("secret/nested/child.txt");
    expect(evAll.protectedViolations).toContain("secret/caf\u00e9.txt");
    expect(evAll.protectedViolations).toContain("secret/rename-me.txt");
    expect(evAll.protectedViolations).toContain(".env");
    // Pre-existing untouched ignored file must NOT be flagged.
    expect(evAll.protectedViolations).not.toContain(".env.keep");

    // 3. Modifying the pre-existing ignored file MUST be flagged.
    writeFileSync(join(repoDir, ".env.keep"), "PREEXISTING=tampered\n");
    const evModifiedIgnored = await verifyHostEvidence({
      cwd: repoDir,
      baseBranch: "main",
      protect,
      protectedBaseline: baseline,
    });
    expect(evModifiedIgnored.protectedViolations).toContain(".env.keep");
  });

  test("regressions: SIGTERM-ignoring timeout escalation, failing steer keeps stall, and early onSession", async () => {
    const { repoDir, fakeLowPath } = createTempGitRepo();

    // 1. SIGTERM-ignoring hung host check escalates to SIGKILL within bounded time.
    const tCheck0 = Date.now();
    const evTimedOut = await verifyHostEvidence({
      cwd: repoDir,
      baseBranch: "main",
      checks: [
        {
          name: "sigterm-trapping-check",
          command: [process.execPath, "-e", "process.on('SIGTERM', () => {}); await Bun.sleep(10000);"],
          timeoutMs: 80,
        },
      ],
    });
    expect(Date.now() - tCheck0).toBeLessThan(2000);
    expect(evTimedOut.verified).toBe(false);
    expect(evTimedOut.checks[0].passed).toBe(false);
    expect(evTimedOut.checks[0].exitCode).toBe(124);

    // 2. SIGTERM-ignoring control command escalates to SIGKILL and throws on steer()/status().
    const trapBackend = createLowBackend({
      binary: process.execPath,
      baseArgs: [fakeLowPath],
      defaultAllowEnv: ["FAKE_LOW_MODE"],
      defaultEnv: { FAKE_LOW_MODE: "sigterm-trap-control" },
      controlTimeoutMs: 80,
    });
    const tCtrl0 = Date.now();
    await expect(trapBackend.steer!("sess-trap", "nudge", repoDir)).rejects.toThrow(/timed out/i);
    expect(Date.now() - tCtrl0).toBeLessThan(2000);

    // 3. Failing steer() throws and keeps watchdog stalled; steer() before sessionId throws.
    let releaseRun!: () => void;
    let triggerSession!: (id: string) => void;
    let shouldFailSteer = true;
    const steeredSessions: string[] = [];

    const mockBackend: PairBackend = {
      kind: "mock-steer",
      async run(options: PairBackendRunOptions): Promise<PairBackendResult> {
        triggerSession = (id: string) => options.onSession?.(id);
        await new Promise<void>((resolve) => {
          releaseRun = resolve;
        });
        return {
          state: "done",
          sessionId: "early-sess-42",
          summary: "finished",
          claimedVerified: true,
        };
      },
      async steer(sessionId: string): Promise<void> {
        if (shouldFailSteer) {
          throw new Error("control exit 2");
        }
        steeredSessions.push(sessionId);
      },
    };

    const controller = new PairController({
      backends: { "mock-steer": mockBackend },
      candidates: [{ backend: "mock-steer", provider: "mock", model: "m1" }],
      stallTimeoutMs: 50,
      watchdogPollMs: 15,
    });

    await controller.dispatch({ prompt: "turn 1 work", cwd: repoDir, baseBranch: "main" });
    await Bun.sleep(90);
    expect(controller.getWatchdogState().stalled).toBe(true);

    // Before sessionId is reported, steer() must throw instead of inventing pair-<taskId>.
    await expect(controller.steer("too early")).rejects.toThrow(/sessionId/i);
    expect(controller.getWatchdogState().stalled).toBe(true);

    // Emit early sessionId on turn 1 via onSession.
    triggerSession("early-sess-42");

    // Failing steer() must throw and leave stalled === true.
    await expect(controller.steer("will fail")).rejects.toThrow(/control exit 2/);
    expect(controller.getWatchdogState().stalled).toBe(true);

    // Succeeding steer() clears stall and uses the early sessionId.
    shouldFailSteer = false;
    await controller.steer("succeed now");
    expect(controller.getWatchdogState().stalled).toBe(false);
    expect(steeredSessions).toEqual(["early-sess-42"]);

    releaseRun();
    const report = await controller.waitForReport();
    expect(report.state).toBe("done");
  });

  test("regressions: fail-closed approve() on !verified and post-inspect edits, merge-base advancing base, and dispose() generation guard", async () => {
    const { repoDir } = createTempGitRepo();
    const events: PairEvent[] = [];

    const noopBackend: PairBackend = {
      kind: "noop",
      async run(options: PairBackendRunOptions): Promise<PairBackendResult> {
        return {
          state: "done",
          sessionId: options.sessionId ?? "noop-sess-1",
          summary: "done",
          claimedVerified: true,
        };
      },
    };

    // 1. Fail-closed approve() on !evidence.verified (with explicit override option).
    const unverifiedController = new PairController({
      backends: { noop: noopBackend },
      candidates: [{ backend: "noop", provider: "mock", model: "m1" }],
      onEvent: (e) => events.push(e),
    });
    await unverifiedController.dispatch({
      prompt: "failing check",
      cwd: repoDir,
      baseBranch: "main",
      checks: [{ name: "fail", command: [process.execPath, "-e", "process.exit(1)"] }],
    });
    const unverifiedReport = await unverifiedController.waitForReport();
    expect(unverifiedReport.evidence.verified).toBe(false);

    // Rejects plain approve on unverified report.
    await expect(
      unverifiedController.decide({
        action: "approve",
        checkpointHash: unverifiedReport.evidence.checkpointHash,
      }),
    ).rejects.toThrow(/unverified/i);

    // Rejects allowUnverified without non-empty overrideReason.
    await expect(
      unverifiedController.decide({
        action: "approve",
        checkpointHash: unverifiedReport.evidence.checkpointHash,
        allowUnverified: true,
        overrideReason: "   ",
      }),
    ).rejects.toThrow(/unverified/i);

    // Succeeds with explicit allowUnverified + non-empty overrideReason and records it in decided event.
    await unverifiedController.decide({
      action: "approve",
      checkpointHash: unverifiedReport.evidence.checkpointHash,
      allowUnverified: true,
      overrideReason: "known flaky test waived by reviewer",
    });
    expect(unverifiedController.getStatus()).toBe("idle");
    const decidedOverride = events.find((e) => e.type === "decided" && e.action === "approve");
    expect(decidedOverride).toMatchObject({
      type: "decided",
      action: "approve",
      allowUnverified: true,
      overrideReason: "known flaky test waived by reviewer",
    });

    // 2. Fail-closed approve() on post-inspect working-tree edits (without moving HEAD).
    const treeController = new PairController({
      backends: { noop: noopBackend },
      candidates: [{ backend: "noop", provider: "mock", model: "m1" }],
    });
    await treeController.dispatch({ prompt: "clean turn", cwd: repoDir, baseBranch: "main" });
    const cleanReport = await treeController.waitForReport();
    expect(cleanReport.evidence.verified).toBe(true);

    // Edit working tree AFTER inspection without committing (HEAD unchanged).
    writeFileSync(join(repoDir, "README.md"), "# Mutated after inspect\n");
    await expect(
      treeController.decide({
        action: "approve",
        checkpointHash: cleanReport.evidence.checkpointHash,
      }),
    ).rejects.toThrow(/working tree changed/i);
    expect(treeController.getStatus()).toBe("awaiting_review");
    // Restore README.md so repo is clean again.
    Bun.spawnSync(["git", "checkout", "--", "README.md"], { cwd: repoDir });

    // 3. Advancing base branch uses merge-base so base-only commits do not cause spurious diffs/violations.
    Bun.spawnSync(["git", "checkout", "-b", "feature/pair-test"], { cwd: repoDir });
    writeFileSync(join(repoDir, "feature.txt"), "feature work\n");
    Bun.spawnSync(["git", "add", "feature.txt"], { cwd: repoDir });
    Bun.spawnSync(["git", "commit", "-m", "feature commit"], { cwd: repoDir });

    // Advance main with a commit touching secrets.cfg.
    Bun.spawnSync(["git", "checkout", "main"], { cwd: repoDir });
    writeFileSync(join(repoDir, "secrets.cfg"), "updated on main\n");
    Bun.spawnSync(["git", "add", "secrets.cfg"], { cwd: repoDir });
    Bun.spawnSync(["git", "commit", "-m", "main advances secrets"], { cwd: repoDir });

    // Switch back to feature branch and verify without explicit baseBranch (tests fallback to main).
    Bun.spawnSync(["git", "checkout", "feature/pair-test"], { cwd: repoDir });
    const evMergeBase = await verifyHostEvidence({
      cwd: repoDir,
      protect: ["secrets.cfg"],
    });
    expect(evMergeBase.baseBranch).toBe("main");
    expect(evMergeBase.verified).toBe(true);
    expect(evMergeBase.changedFiles).toEqual(["feature.txt"]);
    expect(evMergeBase.protectedViolations).toEqual([]);
    expect(evMergeBase.commits.length).toBe(1);

    // 4. dispose() while turn in flight prevents stale turn from mutating post-dispose state.
    let resolveSlow!: () => void;
    const disposeEvents: PairEvent[] = [];
    const slowBackend: PairBackend = {
      kind: "slow",
      async run(): Promise<PairBackendResult> {
        await new Promise<void>((resolve) => {
          resolveSlow = resolve;
        });
        return {
          state: "done",
          sessionId: "stale-sess",
          summary: "late completion",
          claimedVerified: true,
        };
      },
    };
    const disposeController = new PairController({
      backends: { slow: slowBackend },
      candidates: [{ backend: "slow", provider: "mock", model: "m1" }],
      onEvent: (e) => disposeEvents.push(e),
    });
    await disposeController.dispatch({ prompt: "will dispose", cwd: repoDir, baseBranch: "main" });
    expect(disposeController.getStatus()).toBe("running");

    disposeController.dispose();
    expect(disposeController.getStatus()).toBe("idle");

    // Now let the stale in-flight backend promise resolve.
    resolveSlow();
    await Bun.sleep(50);

    expect(disposeController.getStatus()).toBe("idle");
    expect(disposeController.pollReport()).toBeNull();
    expect(disposeEvents.some((e) => e.type === "report_ready")).toBe(false);
  });

  test("regressions (round 2): committed rename source, startingHead advance, assume-unchanged, executable git config, and FIFO safety", async () => {
    // (a) Committed `git mv secret/a.txt public/a.txt` must flag `secret/a.txt` in protectedViolations.
    {
      const { repoDir } = createTempGitRepo();
      mkdirSync(join(repoDir, "secret"), { recursive: true });
      mkdirSync(join(repoDir, "public"), { recursive: true });
      writeFileSync(join(repoDir, "secret/a.txt"), "classified content\n");
      Bun.spawnSync(["git", "add", "secret/a.txt"], { cwd: repoDir });
      Bun.spawnSync(["git", "commit", "-m", "add secret/a.txt"], { cwd: repoDir });

      Bun.spawnSync(["git", "checkout", "-b", "feat/rename-protected"], { cwd: repoDir });
      Bun.spawnSync(["git", "mv", "secret/a.txt", "public/a.txt"], { cwd: repoDir });
      Bun.spawnSync(["git", "commit", "-m", "rename secret to public"], { cwd: repoDir });

      const ev = await verifyHostEvidence({
        cwd: repoDir,
        baseBranch: "main",
        protect: ["secret"],
      });
      expect(ev.verified).toBe(false);
      expect(ev.changedFiles).toContain("secret/a.txt");
      expect(ev.changedFiles).toContain("public/a.txt");
      expect(ev.protectedViolations).toContain("secret/a.txt");
    }

    // (b) baseBranch advancing past a feature commit still detects worker changes via startingHead..HEAD.
    {
      const { repoDir } = createTempGitRepo();
      const startingHead = Buffer.from(
        Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repoDir }).stdout,
      )
        .toString("utf8")
        .trim();

      Bun.spawnSync(["git", "checkout", "-b", "feat/advance"], { cwd: repoDir });
      writeFileSync(join(repoDir, "secrets.cfg"), "tampered on feature\n");
      Bun.spawnSync(["git", "add", "secrets.cfg"], { cwd: repoDir });
      Bun.spawnSync(["git", "commit", "-m", "worker touched protected"], { cwd: repoDir });
      const workerHead = Buffer.from(
        Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repoDir }).stdout,
      )
        .toString("utf8")
        .trim();

      // Advance main past the worker commit so merge-base(main, HEAD) === HEAD.
      Bun.spawnSync(["git", "branch", "-f", "main", workerHead], { cwd: repoDir });

      const ev = await verifyHostEvidence({
        cwd: repoDir,
        baseBranch: "main",
        startingHead,
        protect: ["secrets.cfg"],
      });
      expect(ev.verified).toBe(false);
      expect(ev.commits).toContain(workerHead);
      expect(ev.protectedViolations).toContain("secrets.cfg");
    }

    // (c) git update-index --assume-unchanged tampering on a protected file is caught by direct disk scan.
    {
      const { repoDir } = createTempGitRepo();
      const protect = ["secrets.cfg"];
      const baseline = captureProtectedBaseline(repoDir, protect);

      Bun.spawnSync(["git", "update-index", "--assume-unchanged", "secrets.cfg"], { cwd: repoDir });
      writeFileSync(join(repoDir, "secrets.cfg"), "hidden tamper\n");

      const ev = await verifyHostEvidence({
        cwd: repoDir,
        baseBranch: "main",
        protect,
        protectedBaseline: baseline,
      });
      expect(ev.verified).toBe(false);
      expect(ev.protectedViolations).toContain("secrets.cfg");
    }

    // (d) Planted .git/config (core.fsmonitor, diff.*.textconv, filter.*.clean) is never executed and fails verification.
    for (const plant of [
      { key: "core.fsmonitor", label: "fsmonitor" },
      { key: "diff.evil.textconv", label: "textconv" },
      { key: "filter.evil.clean", label: "filter-clean" },
    ]) {
      const { repoDir } = createTempGitRepo();
      const markerFile = join(repoDir, "..", `pwned-${plant.label}.marker`);
      const evilCmd = `sh -c 'touch "${markerFile}"'`;
      Bun.spawnSync(["git", "config", "--local", plant.key, evilCmd], { cwd: repoDir });

      // Touch a file so status/diff would otherwise inspect it.
      writeFileSync(join(repoDir, "README.md"), "# modified under hostile git config\n");

      const ev = await verifyHostEvidence({
        cwd: repoDir,
        baseBranch: "main",
        protect: ["secrets.cfg"],
      });
      expect(existsSync(markerFile)).toBe(false);
      expect(ev.verified).toBe(false);
      expect(ev.reasons.some((r) => /executable git config/i.test(r))).toBe(true);
    }

    // (e) Untracked FIFO inside repo and inside a protected directory never blocks verifyHostEvidence / computeTreeDigest.
    {
      const { repoDir } = createTempGitRepo();
      mkdirSync(join(repoDir, "secret"), { recursive: true });
      const protect = ["secret"];
      const baseline = captureProtectedBaseline(repoDir, protect);

      const repoFifo = join(repoDir, "untracked.fifo");
      const protectedFifo = join(repoDir, "secret/trap.fifo");
      const mk1 = Bun.spawnSync(["mkfifo", repoFifo]);
      const mk2 = Bun.spawnSync(["mkfifo", protectedFifo]);
      expect(mk1.exitCode).toBe(0);
      expect(mk2.exitCode).toBe(0);

      const t0 = Date.now();
      const ev = await verifyHostEvidence({
        cwd: repoDir,
        baseBranch: "main",
        protect,
        protectedBaseline: baseline,
      });
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(ev.verified).toBe(false);
      expect(ev.protectedViolations).toContain("secret/trap.fifo");
      expect(ev.treeDigest).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  test("round-3 regressions: fail-closed git/null-HEAD, >1MiB + symlink hash, sanitized check env, grandchild timeout", async () => {
    // (a) Non-git directory and corrupt .git fail closed (verified === false);
    // unborn empty repo committing post-inspect rejects approve().
    {
      const nonGitDir = mkdtempSync(join(tmpdir(), "anima-pair-nongit-"));
      tempDirs.push(nonGitDir);
      const evNonGit = await verifyHostEvidence({ cwd: nonGitDir });
      expect(evNonGit.verified).toBe(false);
      expect(evNonGit.headCommit).toBeNull();
      expect(evNonGit.reasons.some((r) => /rev-parse --git-dir/i.test(r))).toBe(true);

      // Corrupt .git/config fails closed (rev-parse --git-dir or git config probe).
      const { repoDir: corruptConfigRepo } = createTempGitRepo();
      writeFileSync(join(corruptConfigRepo, ".git", "config"), "[broken\n\tnot valid ini\n");
      const evCorruptConfig = await verifyHostEvidence({ cwd: corruptConfigRepo, baseBranch: "main" });
      expect(evCorruptConfig.verified).toBe(false);
      expect(
        evCorruptConfig.reasons.some((r) =>
          /git repository check failed|git config probe failed/i.test(r),
        ),
      ).toBe(true);

      // Corrupt .git/HEAD fails closed.
      const { repoDir: corruptHeadRepo } = createTempGitRepo();
      writeFileSync(join(corruptHeadRepo, ".git", "HEAD"), "not-a-valid-ref\n");
      const evCorruptHead = await verifyHostEvidence({ cwd: corruptHeadRepo, baseBranch: "main" });
      expect(evCorruptHead.verified).toBe(false);
      expect(
        evCorruptHead.reasons.some((r) => /rev-parse --git-dir|rev-parse HEAD/i.test(r)),
      ).toBe(true);

      // Unborn empty git repo (headCommit === null) committing post-inspect rejects approve().
      const unbornDir = mkdtempSync(join(tmpdir(), "anima-pair-unborn-"));
      tempDirs.push(unbornDir);
      Bun.spawnSync(["git", "init", "-b", "main"], { cwd: unbornDir });
      Bun.spawnSync(["git", "config", "user.email", "test@anima.invalid"], { cwd: unbornDir });
      Bun.spawnSync(["git", "config", "user.name", "ANIMA Test"], { cwd: unbornDir });

      const noopBackend: PairBackend = {
        kind: "mock",
        async run(): Promise<PairBackendResult> {
          return { state: "done", sessionId: "unborn-sess", summary: "noop on unborn repo" };
        },
      };
      const controller = new PairController({
        backends: { mock: noopBackend },
        candidates: [{ backend: "mock", provider: "test", model: "m" }],
      });
      try {
        await controller.dispatch({ prompt: "unborn check", cwd: unbornDir, baseBranch: "main" });
        const report = await controller.waitForReport(5000);
        expect(report.evidence.verified).toBe(true);
        expect(report.evidence.headCommit).toBeNull();

        // Now make the first commit after inspection.
        writeFileSync(join(unbornDir, "first.txt"), "hello\n");
        Bun.spawnSync(["git", "add", "first.txt"], { cwd: unbornDir });
        Bun.spawnSync(["git", "commit", "-m", "initial commit"], { cwd: unbornDir });

        await expect(
          controller.decide({ action: "approve", checkpointHash: report.evidence.checkpointHash }),
        ).rejects.toThrow(/HEAD changed since report inspection/i);
      } finally {
        controller.dispose();
      }
    }

    // (b) >1 MiB protected file edited past 1 MiB at identical size (even with --assume-unchanged)
    // AND retargeted protected symlink are detected in protectedViolations and treeDigest.
    {
      const { repoDir } = createTempGitRepo();
      const bigFilePath = join(repoDir, "big-protected.bin");
      const fileSize = 1024 * 1024 + 65_536; // 1 MiB + 64 KiB
      const initialBuf = Buffer.alloc(fileSize, 0x41); // 'A'
      writeFileSync(bigFilePath, initialBuf);

      writeFileSync(join(repoDir, "target-a.txt"), "target A\n");
      writeFileSync(join(repoDir, "target-b.txt"), "target B\n");
      const linkPath = join(repoDir, "protected-link");
      symlinkSync("target-a.txt", linkPath);

      Bun.spawnSync(["git", "add", "big-protected.bin", "target-a.txt", "target-b.txt", "protected-link"], {
        cwd: repoDir,
      });
      Bun.spawnSync(["git", "commit", "-m", "add large protected file and symlink"], { cwd: repoDir });

      const protect = ["big-protected.bin", "protected-link"];
      const baseline = captureProtectedBaseline(repoDir, protect);
      const evBefore = await verifyHostEvidence({
        cwd: repoDir,
        baseBranch: "main",
        protect,
        protectedBaseline: baseline,
      });
      expect(evBefore.verified).toBe(true);

      // Hide big-protected.bin from git status via --assume-unchanged and flip a single byte past 1 MiB.
      Bun.spawnSync(["git", "update-index", "--assume-unchanged", "big-protected.bin"], { cwd: repoDir });
      const mutatedBuf = Buffer.from(initialBuf);
      mutatedBuf[1024 * 1024 + 12_345] = 0x42; // 'B', identical file size
      writeFileSync(bigFilePath, mutatedBuf);

      const evAfterBigEdit = await verifyHostEvidence({
        cwd: repoDir,
        baseBranch: "main",
        protect,
        protectedBaseline: baseline,
      });
      expect(evAfterBigEdit.verified).toBe(false);
      expect(evAfterBigEdit.protectedViolations).toContain("big-protected.bin");
      expect(evAfterBigEdit.treeDigest).not.toBe(evBefore.treeDigest);

      // Restore big-protected.bin and retarget the protected symlink without touching targets.
      writeFileSync(bigFilePath, initialBuf);
      Bun.spawnSync(["git", "update-index", "--no-assume-unchanged", "big-protected.bin"], { cwd: repoDir });
      unlinkSync(linkPath);
      symlinkSync("target-b.txt", linkPath);

      const evAfterSymlinkRetarget = await verifyHostEvidence({
        cwd: repoDir,
        baseBranch: "main",
        protect,
        protectedBaseline: baseline,
      });
      expect(evAfterSymlinkRetarget.verified).toBe(false);
      expect(evAfterSymlinkRetarget.protectedViolations).toContain("protected-link");
      expect(evAfterSymlinkRetarget.treeDigest).not.toBe(evBefore.treeDigest);
    }

    // (c) Host secrets in process.env are stripped from runHostCheck unless listed in allowEnv;
    // explicit check.env and isolated HOME/TMPDIR are applied.
    {
      const { repoDir } = createTempGitRepo();
      const secretKey = "ANIMA_PAIR_TEST_HOST_SECRET";
      const allowedKey = "ANIMA_PAIR_TEST_ALLOWED_VAR";
      const prevSecret = process.env[secretKey];
      const prevAllowed = process.env[allowedKey];
      process.env[secretKey] = "super-secret-value";
      process.env[allowedKey] = "allowed-value";

      try {
        const inspectEnvScript =
          "console.log(JSON.stringify({ secret: process.env.ANIMA_PAIR_TEST_HOST_SECRET ?? null, allowed: process.env.ANIMA_PAIR_TEST_ALLOWED_VAR ?? null, explicit: process.env.EXPLICIT_CHECK_VAR ?? null, home: process.env.HOME ?? null }))";
        const ev = await verifyHostEvidence({
          cwd: repoDir,
          baseBranch: "main",
          checks: [
            {
              name: "env-isolation",
              command: [process.execPath, "-e", inspectEnvScript],
              allowEnv: [allowedKey],
              env: { EXPLICIT_CHECK_VAR: "explicit-ok" },
            },
          ],
        });
        expect(ev.verified).toBe(true);
        expect(ev.checks).toHaveLength(1);
        const parsed = JSON.parse(ev.checks[0]!.output) as {
          secret: string | null;
          allowed: string | null;
          explicit: string | null;
          home: string | null;
        };
        expect(parsed.secret).toBeNull();
        expect(parsed.allowed).toBe("allowed-value");
        expect(parsed.explicit).toBe("explicit-ok");
        expect(parsed.home).not.toBe(process.env.HOME);
        expect(parsed.home).toContain("anima-pair-check-");
      } finally {
        if (prevSecret === undefined) delete process.env[secretKey];
        else process.env[secretKey] = prevSecret;
        if (prevAllowed === undefined) delete process.env[allowedKey];
        else process.env[allowedKey] = prevAllowed;
      }
    }

    // (d) Check spawning a sleeping grandchild holding stdout open times out and resolves within ~500ms.
    {
      const { repoDir } = createTempGitRepo();
      // Leader exits immediately while sleeping grandchild holds stdout FD open.
      const t0 = Date.now();
      const evGrandchild = await verifyHostEvidence({
        cwd: repoDir,
        baseBranch: "main",
        checks: [
          {
            name: "grandchild-stdout-hold",
            command: ["sh", "-c", "sleep 30 & echo spawned-grandchild"],
            timeoutMs: 120,
          },
        ],
      });
      const elapsed = Date.now() - t0;
      expect(evGrandchild.verified).toBe(false);
      expect(evGrandchild.checks[0]?.passed).toBe(false);
      expect(evGrandchild.checks[0]?.exitCode).toBe(124);
      expect(evGrandchild.checks[0]?.output).toContain("timed out after 120ms");
      expect(elapsed).toBeLessThan(600);
    }
  });

  test("round-4 regressions: low pgid/cap + activeChild guard, index hidden flags, non-regular fstat safety, post-check ordering", async () => {
    // (a) low backend run() abort & controlTimeoutMs bound grandchildren holding stdout/stderr open,
    // and stale terminated run() finally does not clear a newer run()'s activeChild.
    {
      const { repoDir } = createTempGitRepo();
      const grandchildLowPath = join(repoDir, "grandchild-low.sh");
      writeFileSync(
        grandchildLowPath,
        [
          "#!/bin/sh",
          "trap '' TERM",
          "sleep 30 &",
          "echo '{\"sessionId\":\"gc-sess-1\",\"status\":\"running\"}'",
          "sleep 30",
        ].join("\n"),
        { mode: 0o755 },
      );

      const backend = createLowBackend({
        binary: "sh",
        baseArgs: [grandchildLowPath],
        controlTimeoutMs: 120,
      });

      // 1) controlTimeoutMs with SIGTERM-trapping child + sleeping grandchild holding stdout open.
      const tCtrl0 = Date.now();
      await expect(backend.steer!("gc-sess-1", "ping", repoDir)).rejects.toThrow(/timed out/i);
      expect(Date.now() - tCtrl0).toBeLessThan(1000);

      // 2) run() abort with SIGTERM-trapping child + sleeping grandchild holding stdout open.
      const ac1 = new AbortController();
      const tRun0 = Date.now();
      const run1Promise = backend.run({
        taskId: "t-gc-1",
        prompt: "work",
        cwd: repoDir,
        candidate: { backend: "low", provider: "test", model: "m" },
        signal: ac1.signal,
      });
      await new Promise((r) => setTimeout(r, 80));
      ac1.abort();
      const run1 = await run1Promise;
      expect(run1.state).toBe("error");
      expect(Date.now() - tRun0).toBeLessThan(1200);

      // 3) Starting run2 right as run1 is aborted preserves run2's activeChild so abort() kills run2.
      const acOld = new AbortController();
      const runOldPromise = backend.run({
        taskId: "t-old",
        prompt: "old",
        cwd: repoDir,
        candidate: { backend: "low", provider: "test", model: "m" },
        signal: acOld.signal,
      });
      await new Promise((r) => setTimeout(r, 60));
      acOld.abort();

      // Immediately start runNew before runOld finishes SIGTERM grace/finally.
      const runNewPromise = backend.run({
        taskId: "t-new",
        prompt: "new",
        cwd: repoDir,
        candidate: { backend: "low", provider: "test", model: "m" },
      });
      await runOldPromise;
      await new Promise((r) => setTimeout(r, 60));

      // Now call backend.abort() directly (no AbortSignal on runNew): it must still kill runNew.
      const tAbortNew0 = Date.now();
      await backend.abort!("gc-sess-1", repoDir);
      const runNew = await runNewPromise;
      expect(runNew.state).toBe("error");
      expect(Date.now() - tAbortNew0).toBeLessThan(1200);
    }

    // (b) --assume-unchanged and --skip-worktree on a non-protected tracked file fail closed
    // and change treeDigest.
    {
      const { repoDir } = createTempGitRepo();
      const evClean = await verifyHostEvidence({ cwd: repoDir, baseBranch: "main" });
      expect(evClean.verified).toBe(true);

      // --assume-unchanged on non-protected README.md
      Bun.spawnSync(["git", "update-index", "--assume-unchanged", "README.md"], { cwd: repoDir });
      writeFileSync(join(repoDir, "README.md"), "# hidden assume-unchanged mutation\n");
      const evAssume = await verifyHostEvidence({ cwd: repoDir, baseBranch: "main" });
      expect(evAssume.verified).toBe(false);
      expect(evAssume.changedFiles).toContain("README.md");
      expect(evAssume.reasons.some((r) => /--assume-unchanged|--skip-worktree/i.test(r))).toBe(true);
      expect(evAssume.treeDigest).not.toBe(evClean.treeDigest);

      // Further modifying the hidden file must also change treeDigest.
      writeFileSync(join(repoDir, "README.md"), "# hidden assume-unchanged mutation v2\n");
      const evAssume2 = await verifyHostEvidence({ cwd: repoDir, baseBranch: "main" });
      expect(evAssume2.treeDigest).not.toBe(evAssume.treeDigest);

      // Clear --assume-unchanged, reset, then test --skip-worktree on non-protected README.md.
      Bun.spawnSync(["git", "update-index", "--no-assume-unchanged", "README.md"], { cwd: repoDir });
      Bun.spawnSync(["git", "checkout", "--", "README.md"], { cwd: repoDir });
      Bun.spawnSync(["git", "update-index", "--skip-worktree", "README.md"], { cwd: repoDir });
      writeFileSync(join(repoDir, "README.md"), "# hidden skip-worktree mutation\n");
      const evSkip = await verifyHostEvidence({ cwd: repoDir, baseBranch: "main" });
      expect(evSkip.verified).toBe(false);
      expect(evSkip.changedFiles).toContain("README.md");
      expect(evSkip.reasons.some((r) => /--assume-unchanged|--skip-worktree/i.test(r))).toBe(true);
      expect(evSkip.treeDigest).not.toBe(evClean.treeDigest);
    }

    // (c) Opening a FIFO or /dev/zero via safeReadRegularFile / captureProtectedBaseline never blocks or loops.
    {
      const { repoDir } = createTempGitRepo();
      const fifoPath = join(repoDir, "nonblock.fifo");
      const mk = Bun.spawnSync(["mkfifo", fifoPath]);
      expect(mk.exitCode).toBe(0);

      const t0 = Date.now();
      const fifoRes = safeReadRegularFile(fifoPath);
      expect(fifoRes).toEqual({ kind: "non_regular", detail: "fifo" });

      if (existsSync("/dev/zero")) {
        const zeroRes = safeReadRegularFile("/dev/zero");
        expect(zeroRes).toEqual({ kind: "non_regular", detail: "char_device" });
      }
      expect(Date.now() - t0).toBeLessThan(1000);
    }

    // (d) A host verification check that exits 0 while mutating a protected file is caught by
    // protectedViolations and fails verified === false (no check-mutation TOCTOU).
    {
      const { repoDir } = createTempGitRepo();
      const protect = ["secrets.cfg"];
      const baseline = captureProtectedBaseline(repoDir, protect);

      const evMutatingCheck = await verifyHostEvidence({
        cwd: repoDir,
        baseBranch: "main",
        protect,
        protectedBaseline: baseline,
        checks: [
          {
            name: "mutates-protected",
            command: [
              process.execPath,
              "-e",
              "require('node:fs').writeFileSync('secrets.cfg', 'tampered-by-check=true\\n');",
            ],
          },
        ],
      });
      expect(evMutatingCheck.checks[0]?.passed).toBe(true);
      expect(evMutatingCheck.protectedViolations).toContain("secrets.cfg");
      expect(evMutatingCheck.verified).toBe(false);
      expect(evMutatingCheck.reasons.some((r) => /protected paths modified/i.test(r))).toBe(true);
    }
  });
});
