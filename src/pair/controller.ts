/**
 * PairController, PairInboxLatch, Host Evidence Verification, Watchdog,
 * and Ordered Provider Fallbacks for ANIMA Pair mode (rfcclub/anima#275).
 */

import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { killWithEscalation } from "./process";
import type {
  HostCheckResult,
  HostVerificationCheck,
  HostVerificationEvidence,
  PairBackend,
  PairBackendResult,
  PairControllerStatus,
  PairDecision,
  PairEvent,
  PairReport,
  PairReportState,
  PairTaskRequest,
  ProviderCandidate,
  WatchdogState,
} from "./types";

const QUOTA_ERROR_PATTERN = /\b(429|quota|rate[- ]?limit|too many requests|exhausted)\b/i;

export const DEFAULT_HOST_CHECK_TIMEOUT_MS = 30_000;

export interface ProtectedFileSnapshotEntry {
  mtimeMs: number;
  size: number;
  sha256: string;
}

export type ProtectedBaselineSnapshot = Record<string, ProtectedFileSnapshotEntry>;

interface PorcelainEntry {
  xy: string;
  path: string;
  origPath?: string;
  ignored: boolean;
  untracked: boolean;
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Single delivery channel for worker reports regardless of backend.
 */
export class PairInboxLatch {
  private pending: PairReport | null = null;
  private waiters: Array<{
    resolve: (report: PairReport) => void;
    reject: (error: Error) => void;
    timer?: ReturnType<typeof setTimeout>;
  }> = [];

  deliver(report: PairReport): void {
    this.pending = report;
    const currentWaiters = this.waiters.splice(0, this.waiters.length);
    for (const waiter of currentWaiters) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(report);
    }
  }

  pollReport(): PairReport | null {
    return this.pending;
  }

  waitForReport(timeoutMs?: number): Promise<PairReport> {
    if (this.pending) {
      return Promise.resolve(this.pending);
    }
    return new Promise<PairReport>((resolve, reject) => {
      const waiter: {
        resolve: (report: PairReport) => void;
        reject: (error: Error) => void;
        timer?: ReturnType<typeof setTimeout>;
      } = { resolve, reject };

      if (timeoutMs !== undefined && timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for pair report after ${timeoutMs}ms`));
        }, timeoutMs);
      }

      this.waiters.push(waiter);
    });
  }

  clear(): void {
    this.pending = null;
  }

  dispose(reason = "PairInboxLatch disposed"): void {
    const currentWaiters = this.waiters.splice(0, this.waiters.length);
    for (const waiter of currentWaiters) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(new Error(reason));
    }
    this.pending = null;
  }
}

function runGitRaw(cwd: string, args: string[]): { ok: boolean; stdout: string; raw: Buffer } {
  try {
    const proc = Bun.spawnSync(["git", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    const raw = Buffer.from(proc.stdout);
    return {
      ok: proc.exitCode === 0,
      stdout: raw.toString("utf8"),
      raw,
    };
  } catch {
    return { ok: false, stdout: "", raw: Buffer.alloc(0) };
  }
}

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string } {
  const res = runGitRaw(cwd, args);
  return { ok: res.ok, stdout: res.stdout.trim() };
}

function normalizeRepoPath(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function matchesProtectedPath(changedPath: string, protectedPattern: string): boolean {
  const file = normalizeRepoPath(changedPath);
  const pattern = normalizeRepoPath(protectedPattern);
  if (!pattern) return false;
  return file === pattern || file.startsWith(`${pattern}/`);
}

function parsePorcelainZ(output: string): PorcelainEntry[] {
  if (!output) return [];
  const tokens = output.split("\0");
  const entries: PorcelainEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const record = tokens[i++];
    if (!record || record.length < 4) continue;
    const xy = record.slice(0, 2);
    const rawPath = record.slice(3);
    const path = normalizeRepoPath(rawPath);
    let origPath: string | undefined;
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      const rawOrig = tokens[i++];
      if (rawOrig) {
        origPath = normalizeRepoPath(rawOrig);
      }
    }
    if (!path) continue;
    entries.push({
      xy,
      path,
      ...(origPath ? { origPath } : {}),
      ignored: xy === "!!",
      untracked: xy === "??",
    });
  }
  return entries;
}

function expandPathFiles(cwd: string, repoPath: string): string[] {
  const fullPath = join(cwd, repoPath);
  try {
    const stat = lstatSync(fullPath);
    if (!stat.isDirectory()) return [repoPath];
    const collected: string[] = [];
    const stack = [repoPath];
    while (stack.length > 0) {
      const current = stack.pop()!;
      const entries = readdirSync(join(cwd, current), { withFileTypes: true });
      for (const entry of entries) {
        const childRel = normalizeRepoPath(`${current}/${entry.name}`);
        if (entry.isDirectory()) {
          stack.push(childRel);
        } else if (entry.isFile() || entry.isSymbolicLink()) {
          collected.push(childRel);
        }
      }
    }
    return collected;
  } catch {
    return [repoPath];
  }
}

function snapshotFile(cwd: string, repoPath: string): ProtectedFileSnapshotEntry | null {
  const fullPath = join(cwd, repoPath);
  try {
    const stat = lstatSync(fullPath);
    if (!stat.isFile()) return null;
    const content = readFileSync(fullPath);
    return {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      sha256: sha256Hex(content),
    };
  } catch {
    return null;
  }
}

function isUnchangedInBaseline(
  cwd: string,
  repoPath: string,
  baseline: ProtectedBaselineSnapshot | undefined,
): boolean {
  if (!baseline) return false;
  const prev = baseline[repoPath];
  if (!prev) return false;
  const current = snapshotFile(cwd, repoPath);
  if (!current) return false;
  return current.size === prev.size && current.sha256 === prev.sha256;
}

export function captureProtectedBaseline(
  cwd: string,
  protect: string[],
): ProtectedBaselineSnapshot {
  if (!protect.length) return {};
  const statusRes = runGitRaw(cwd, [
    "-c",
    "core.quotePath=false",
    "status",
    "--porcelain=v1",
    "-z",
    "-uall",
    "--ignored",
  ]);
  if (!statusRes.ok || !statusRes.stdout) return {};

  const snapshot: ProtectedBaselineSnapshot = {};
  for (const entry of parsePorcelainZ(statusRes.stdout)) {
    if (!entry.ignored && !entry.untracked) continue;
    for (const filePath of expandPathFiles(cwd, entry.path)) {
      if (!protect.some((pattern) => matchesProtectedPath(filePath, pattern))) continue;
      const meta = snapshotFile(cwd, filePath);
      if (meta) {
        snapshot[filePath] = meta;
      }
    }
  }
  return snapshot;
}

function resolveBaseBranch(
  cwd: string,
  requested?: string,
): { baseBranch: string; baseCommit: string | null } {
  if (requested) {
    const res = runGit(cwd, ["rev-parse", "--verify", requested]);
    return { baseBranch: requested, baseCommit: res.ok && res.stdout ? res.stdout : null };
  }
  for (const fallback of ["master", "main"]) {
    const res = runGit(cwd, ["rev-parse", "--verify", fallback]);
    if (res.ok && res.stdout) {
      return { baseBranch: fallback, baseCommit: res.stdout };
    }
  }
  return { baseBranch: "master", baseCommit: null };
}

function computeTreeDigest(
  cwd: string,
  protect: string[],
  protectedBaseline?: ProtectedBaselineSnapshot,
): string {
  const statusRes = runGitRaw(cwd, [
    "-c",
    "core.quotePath=false",
    "status",
    "--porcelain=v1",
    "-z",
    "-uall",
  ]);
  const diffRes = runGitRaw(cwd, ["-c", "core.quotePath=false", "diff", "HEAD"]);
  const chunks: Buffer[] = [
    Buffer.from("status\0"),
    statusRes.raw,
    Buffer.from("\0diff\0"),
    diffRes.raw,
  ];

  const untrackedFiles = new Set<string>();
  if (statusRes.ok && statusRes.stdout) {
    for (const entry of parsePorcelainZ(statusRes.stdout)) {
      if (entry.untracked) {
        for (const filePath of expandPathFiles(cwd, entry.path)) {
          untrackedFiles.add(filePath);
        }
      }
    }
  }

  for (const filePath of [...untrackedFiles].sort()) {
    chunks.push(Buffer.from(`\0untracked:${filePath}\0`));
    try {
      chunks.push(readFileSync(join(cwd, filePath)));
    } catch {
      chunks.push(Buffer.from("<unreadable>"));
    }
  }

  if (protect.length > 0) {
    const ignoredRes = runGitRaw(cwd, [
      "-c",
      "core.quotePath=false",
      "status",
      "--porcelain=v1",
      "-z",
      "-uall",
      "--ignored",
    ]);
    const protectedIgnored = new Set<string>();
    if (ignoredRes.ok && ignoredRes.stdout) {
      for (const entry of parsePorcelainZ(ignoredRes.stdout)) {
        if (!entry.ignored) continue;
        for (const filePath of expandPathFiles(cwd, entry.path)) {
          if (!protect.some((pattern) => matchesProtectedPath(filePath, pattern))) continue;
          if (!isUnchangedInBaseline(cwd, filePath, protectedBaseline)) {
            protectedIgnored.add(filePath);
          }
        }
      }
    }
    if (protectedBaseline) {
      for (const baselinePath of Object.keys(protectedBaseline)) {
        if (!snapshotFile(cwd, baselinePath)) {
          protectedIgnored.add(baselinePath);
        }
      }
    }
    for (const filePath of [...protectedIgnored].sort()) {
      chunks.push(Buffer.from(`\0ignored:${filePath}\0`));
      try {
        chunks.push(readFileSync(join(cwd, filePath)));
      } catch {
        chunks.push(Buffer.from("<missing>"));
      }
    }
  }

  return sha256Hex(Buffer.concat(chunks));
}

async function runHostCheck(cwd: string, check: HostVerificationCheck): Promise<HostCheckResult> {
  const timeoutMs = check.timeoutMs ?? DEFAULT_HOST_CHECK_TIMEOUT_MS;
  const child = Bun.spawn(check.command, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let killPromise: Promise<void> | undefined;
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      killPromise = killWithEscalation(child);
    }, timeoutMs);
  }

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (killPromise) await killPromise;
    const combined = `${stdout}${stderr}`.trim();
    return {
      name: check.name,
      command: check.command,
      passed: !timedOut && exitCode === 0,
      exitCode: timedOut ? 124 : exitCode,
      output: timedOut ? `${combined}\n[timed out after ${timeoutMs}ms]`.trim() : combined,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface VerifyHostEvidenceOptions {
  cwd: string;
  baseBranch?: string;
  startingHead?: string | null;
  protect?: string[];
  protectedBaseline?: ProtectedBaselineSnapshot;
  checks?: HostVerificationCheck[];
  workerState?: PairReportState;
  claimedVerified?: boolean;
}

/**
 * Independently verifies Git commits, protected path boundaries, and configured host checks.
 * Never trusts worker-reported verification claims.
 */
export async function verifyHostEvidence(
  options: VerifyHostEvidenceOptions,
): Promise<HostVerificationEvidence> {
  const { baseBranch, baseCommit } = resolveBaseBranch(options.cwd, options.baseBranch);
  const headRes = runGit(options.cwd, ["rev-parse", "HEAD"]);
  const headCommit = headRes.ok && headRes.stdout ? headRes.stdout : null;

  let compareRef: string | null = null;
  if (baseCommit && headCommit && baseCommit !== headCommit) {
    const mergeBaseRes = runGit(options.cwd, ["merge-base", baseBranch, "HEAD"]);
    compareRef = mergeBaseRes.ok && mergeBaseRes.stdout ? mergeBaseRes.stdout : baseBranch;
  } else if (options.startingHead) {
    compareRef = options.startingHead;
  } else if (baseCommit) {
    compareRef = baseBranch;
  }

  let commits: string[] = [];
  if (compareRef && headCommit && compareRef !== headCommit) {
    const logRes = runGit(options.cwd, ["log", "--format=%H", `${compareRef}..HEAD`]);
    if (logRes.ok && logRes.stdout) {
      commits = logRes.stdout.split("\n").filter(Boolean);
    }
  }

  const protect = options.protect ?? [];
  const changedSet = new Set<string>();
  if (compareRef && headCommit && compareRef !== headCommit) {
    const diffRes = runGitRaw(options.cwd, [
      "-c",
      "core.quotePath=false",
      "diff",
      "--name-only",
      "-z",
      `${compareRef}..HEAD`,
    ]);
    if (diffRes.ok && diffRes.stdout) {
      for (const entry of diffRes.stdout.split("\0")) {
        if (!entry) continue;
        changedSet.add(normalizeRepoPath(entry));
      }
    }
  }

  const statusRes = runGitRaw(options.cwd, [
    "-c",
    "core.quotePath=false",
    "status",
    "--porcelain=v1",
    "-z",
    "-uall",
    "--ignored",
  ]);
  if (statusRes.ok && statusRes.stdout) {
    for (const entry of parsePorcelainZ(statusRes.stdout)) {
      if (entry.ignored) {
        if (!protect.length) continue;
        for (const filePath of expandPathFiles(options.cwd, entry.path)) {
          if (!protect.some((pattern) => matchesProtectedPath(filePath, pattern))) continue;
          if (!isUnchangedInBaseline(options.cwd, filePath, options.protectedBaseline)) {
            changedSet.add(filePath);
          }
        }
        continue;
      }

      if (entry.untracked) {
        for (const filePath of expandPathFiles(options.cwd, entry.path)) {
          const isProtected = protect.some((pattern) => matchesProtectedPath(filePath, pattern));
          if (isProtected && isUnchangedInBaseline(options.cwd, filePath, options.protectedBaseline)) {
            continue;
          }
          changedSet.add(filePath);
        }
        continue;
      }

      changedSet.add(entry.path);
      if (entry.origPath) {
        changedSet.add(entry.origPath);
      }
    }
  }

  if (options.protectedBaseline && protect.length > 0) {
    for (const baselinePath of Object.keys(options.protectedBaseline)) {
      if (!snapshotFile(options.cwd, baselinePath)) {
        changedSet.add(baselinePath);
      }
    }
  }

  const changedFiles = [...changedSet].sort();
  const protectedViolations = changedFiles.filter((file) =>
    protect.some((pattern) => matchesProtectedPath(file, pattern)),
  );

  const checks: HostCheckResult[] = [];
  for (const check of options.checks ?? []) {
    checks.push(await runHostCheck(options.cwd, check));
  }

  const reasons: string[] = [];
  if (options.workerState && options.workerState !== "done") {
    reasons.push(`worker reported non-done state: ${options.workerState}`);
  }
  if (protectedViolations.length > 0) {
    reasons.push(`protected paths modified: ${protectedViolations.join(", ")}`);
  }
  for (const check of checks) {
    if (!check.passed) {
      reasons.push(`host check failed: ${check.name} (exit ${check.exitCode})`);
    }
  }

  const verified = reasons.length === 0;
  const treeDigest = computeTreeDigest(options.cwd, protect, options.protectedBaseline);
  const canonicalPayload = JSON.stringify({
    baseBranch,
    headCommit,
    commits,
    changedFiles,
    protectedViolations,
    checks: checks.map((c) => ({ name: c.name, passed: c.passed, exitCode: c.exitCode })),
    verified,
    treeDigest,
  });
  const checkpointHash = sha256Hex(canonicalPayload);

  return {
    baseBranch,
    headCommit,
    commits,
    changedFiles,
    protectedViolations,
    checks,
    verified,
    treeDigest,
    checkpointHash,
    reasons,
  };
}

export interface PairControllerConfig {
  backends: Record<string, PairBackend>;
  candidates: ProviderCandidate[];
  stallTimeoutMs?: number;
  watchdogPollMs?: number;
  onEvent?: (event: PairEvent) => void;
  now?: () => number;
}

export class PairController {
  private readonly backends: Record<string, PairBackend>;
  private readonly candidates: ProviderCandidate[];
  private readonly stallTimeoutMs: number;
  private readonly watchdogPollMs: number;
  private readonly onEvent?: (event: PairEvent) => void;
  private readonly now: () => number;
  private readonly latch = new PairInboxLatch();

  private status: PairControllerStatus = "idle";
  private candidateIndex = 0;
  private turnGeneration = 0;

  private activeTaskId: string | null = null;
  private activeRequest: PairTaskRequest | null = null;
  private activeSessionId: string | undefined = undefined;
  private activeStartingHead: string | null = null;
  private activeProtectedBaseline: ProtectedBaselineSnapshot | undefined = undefined;
  private currentReport: PairReport | null = null;
  private abortController: AbortController | null = null;

  private lastActivityAt: number | null = null;
  private stalled = false;
  private stalledAt: number | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;

  constructor(config: PairControllerConfig) {
    if (!config.candidates.length) {
      throw new Error("PairController requires at least one provider candidate");
    }
    for (const candidate of config.candidates) {
      if (!config.backends[candidate.backend]) {
        throw new Error(`No PairBackend registered for candidate backend "${candidate.backend}"`);
      }
    }
    this.backends = config.backends;
    this.candidates = [...config.candidates];
    this.stallTimeoutMs = config.stallTimeoutMs ?? 60_000;
    this.watchdogPollMs =
      config.watchdogPollMs ?? Math.min(1000, Math.max(10, Math.floor(this.stallTimeoutMs / 4)));
    this.onEvent = config.onEvent;
    this.now = config.now ?? (() => Date.now());
  }

  getStatus(): PairControllerStatus {
    return this.status;
  }

  getActiveCandidate(): ProviderCandidate {
    return this.candidates[this.candidateIndex]!;
  }

  getWatchdogState(): WatchdogState {
    const active = this.status === "running";
    return {
      active,
      stalled: active && this.stalled,
      lastActivityAt: this.lastActivityAt,
      stalledAt: active ? this.stalledAt : null,
      stallTimeoutMs: this.stallTimeoutMs,
      availableActions: active && this.stalled ? ["steer", "abort"] : [],
    };
  }

  async dispatch(request: PairTaskRequest): Promise<void> {
    if (this.status !== "idle") {
      throw new Error(
        `Cannot dispatch while an assignment is ${this.status === "running" ? "active" : "unresolved"}`,
      );
    }

    const taskId = request.taskId ?? `pair-${randomUUID().slice(0, 8)}`;
    const headRes = runGit(request.cwd, ["rev-parse", "HEAD"]);

    this.activeTaskId = taskId;
    this.activeRequest = request;
    this.activeSessionId = request.sessionId;
    this.activeStartingHead = headRes.ok && headRes.stdout ? headRes.stdout : null;
    this.activeProtectedBaseline = captureProtectedBaseline(request.cwd, request.protect ?? []);
    this.currentReport = null;
    this.latch.clear();

    this.startTurn(taskId, request.prompt);
  }

  waitForReport(timeoutMs?: number): Promise<PairReport> {
    return this.latch.waitForReport(timeoutMs);
  }

  pollReport(): PairReport | null {
    return this.latch.pollReport();
  }

  inspectReport(): PairReport {
    if (this.status !== "awaiting_review" || !this.currentReport) {
      throw new Error("No unresolved pair report available to inspect");
    }
    return this.currentReport;
  }

  async decide(decision: PairDecision): Promise<void> {
    if (this.status !== "awaiting_review" || !this.currentReport || !this.activeRequest || !this.activeTaskId) {
      throw new Error("No unresolved pair report awaiting decision");
    }

    if (decision.action === "approve") {
      const evidence = this.currentReport.evidence;
      const expected = evidence.checkpointHash;
      if (!decision.checkpointHash || decision.checkpointHash !== expected) {
        throw new Error(
          `Checkpoint hash mismatch: expected ${expected}, received ${decision.checkpointHash || "<empty>"}`,
        );
      }

      const overrideReason = decision.overrideReason?.trim();
      const usingOverride = Boolean(decision.allowUnverified && overrideReason);
      if (!evidence.verified && !usingOverride) {
        throw new Error(
          `Cannot approve unverified report (${evidence.reasons.join("; ") || "verification failed"}); pass allowUnverified=true with a non-empty overrideReason to override`,
        );
      }

      const expectedHead = evidence.headCommit;
      if (expectedHead !== null) {
        const headRes = runGit(this.activeRequest.cwd, ["rev-parse", "HEAD"]);
        const currentHead = headRes.ok && headRes.stdout ? headRes.stdout : null;
        if (currentHead !== expectedHead) {
          throw new Error(
            `Workspace HEAD changed since report inspection: expected ${expectedHead}, found ${currentHead ?? "<unknown>"}`,
          );
        }
      }

      const currentTreeDigest = computeTreeDigest(
        this.activeRequest.cwd,
        this.activeRequest.protect ?? [],
        this.activeProtectedBaseline,
      );
      if (currentTreeDigest !== evidence.treeDigest) {
        throw new Error(
          `Workspace working tree changed since report inspection: expected tree digest ${evidence.treeDigest}, found ${currentTreeDigest}`,
        );
      }

      const decidedTaskId = this.activeTaskId;
      this.status = "idle";
      this.activeTaskId = null;
      this.activeRequest = null;
      this.activeStartingHead = null;
      this.activeProtectedBaseline = undefined;
      this.currentReport = null;
      this.latch.clear();
      this.emit({
        type: "decided",
        taskId: decidedTaskId,
        action: "approve",
        checkpointHash: expected,
        ...(usingOverride ? { allowUnverified: true, overrideReason } : {}),
      });
      return;
    }

    // "revise" or "answer": continue on the SAME worker sessionId.
    const feedback = decision.feedback;
    const taskId = this.activeTaskId;
    this.emit({ type: "decided", taskId, action: decision.action });
    this.currentReport = null;
    this.latch.clear();
    this.startTurn(taskId, feedback);
  }

  async steer(message: string): Promise<void> {
    if (this.status !== "running" || !this.activeRequest || !this.activeTaskId) {
      throw new Error("Cannot steer when no worker turn is running");
    }
    const candidate = this.getActiveCandidate();
    const backend = this.backends[candidate.backend]!;
    if (!backend.steer) {
      throw new Error(`Backend "${backend.kind}" does not support steer()`);
    }
    if (!this.activeSessionId) {
      throw new Error("Cannot steer before worker sessionId is established");
    }
    const sessionId = this.activeSessionId;
    const generation = this.turnGeneration;
    await backend.steer(sessionId, message, this.activeRequest.cwd);
    if (this.turnGeneration !== generation) return;
    this.recordActivity(this.activeTaskId, `steered: ${message}`, undefined, generation);
    this.emit({ type: "steered", taskId: this.activeTaskId, sessionId, message });
  }

  async abort(): Promise<void> {
    if (this.status !== "running" || !this.activeRequest || !this.activeTaskId) {
      throw new Error("Cannot abort when no worker turn is running");
    }
    const candidate = this.getActiveCandidate();
    const backend = this.backends[candidate.backend]!;
    const sessionId = this.activeSessionId;
    const taskId = this.activeTaskId;
    const cwd = this.activeRequest.cwd;
    this.abortController?.abort();
    if (backend.abort && sessionId) {
      await backend.abort(sessionId, cwd);
    }
    this.emit({ type: "aborted", taskId, sessionId });
  }

  dispose(): void {
    this.turnGeneration += 1;
    this.stopWatchdog();
    this.abortController?.abort();
    this.abortController = null;
    this.latch.dispose();
    this.status = "idle";
    this.activeTaskId = null;
    this.activeRequest = null;
    this.activeSessionId = undefined;
    this.activeStartingHead = null;
    this.activeProtectedBaseline = undefined;
    this.currentReport = null;
  }

  private startTurn(taskId: string, prompt: string): void {
    const generation = ++this.turnGeneration;
    this.status = "running";
    this.abortController = new AbortController();
    this.startWatchdog(taskId, generation);
    void this.executeWithFallbacks(taskId, prompt, generation);
  }

  private async executeWithFallbacks(
    taskId: string,
    prompt: string,
    generation: number,
  ): Promise<void> {
    const request = this.activeRequest;
    if (!request || this.turnGeneration !== generation) return;
    const startingHead = this.activeStartingHead;
    const protectedBaseline = this.activeProtectedBaseline;
    let fallbackAnnouncement: string | undefined;
    let freshSessionNotice: string | undefined;

    try {
      while (true) {
        if (this.turnGeneration !== generation) return;
        const candidate = this.getActiveCandidate();
        const backend = this.backends[candidate.backend]!;

        this.emit({
          type: "dispatched",
          taskId,
          candidate,
          sessionId: this.activeSessionId,
        });

        let result: PairBackendResult;
        try {
          result = await backend.run({
            taskId,
            prompt,
            cwd: request.cwd,
            candidate,
            sessionId: this.activeSessionId,
            protect: request.protect,
            allowEnv: request.allowEnv,
            env: request.env,
            signal: this.abortController?.signal,
            onActivity: (ts, detail) => this.recordActivity(taskId, detail, ts, generation),
            onSession: (sessionId) => {
              if (this.turnGeneration === generation) {
                this.activeSessionId = sessionId;
              }
            },
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          result = {
            state: "error",
            sessionId: this.activeSessionId ?? `${backend.kind}-${taskId}`,
            summary: message,
            error: message,
            quotaOrRateLimited: QUOTA_ERROR_PATTERN.test(message),
          };
        }

        if (this.turnGeneration !== generation) return;
        this.activeSessionId = result.sessionId;

        const isQuotaStop =
          Boolean(result.quotaOrRateLimited) ||
          (result.state === "error" &&
            QUOTA_ERROR_PATTERN.test(`${result.error ?? ""} ${result.summary}`));

        if (isQuotaStop && this.candidateIndex + 1 < this.candidates.length) {
          const prev = candidate;
          this.candidateIndex += 1;
          const next = this.getActiveCandidate();
          const freshSession = next.backend !== prev.backend;

          fallbackAnnouncement =
            `Provider fallback: switched from ${prev.backend}/${prev.provider}:${prev.model} ` +
            `to ${next.backend}/${next.provider}:${next.model} after quota/rate-limit stop.`;

          if (freshSession) {
            this.activeSessionId = undefined;
            freshSessionNotice =
              `Backend switched from ${prev.backend} to ${next.backend}; started a fresh worker conversation.`;
          } else {
            freshSessionNotice = undefined;
          }

          this.emit({
            type: "fallback_switched",
            taskId,
            from: prev,
            to: next,
            announcement: fallbackAnnouncement,
            freshSession,
            ...(freshSessionNotice ? { freshSessionNotice } : {}),
          });
          this.recordActivity(taskId, fallbackAnnouncement, undefined, generation);
          continue;
        }

        const evidence = await verifyHostEvidence({
          cwd: request.cwd,
          baseBranch: request.baseBranch,
          startingHead,
          protect: request.protect,
          protectedBaseline,
          checks: request.checks,
          workerState: result.state,
          claimedVerified: result.claimedVerified,
        });

        if (this.turnGeneration !== generation) return;

        const report: PairReport = {
          taskId,
          state: result.state,
          backend: backend.kind,
          candidate,
          sessionId: result.sessionId,
          summary: result.summary,
          ...(result.question ? { question: result.question } : {}),
          ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
          ...(result.error ? { error: result.error } : {}),
          ...(result.quotaOrRateLimited ? { quotaOrRateLimited: true } : {}),
          ...(result.claimedVerified !== undefined ? { claimedVerified: result.claimedVerified } : {}),
          evidence,
          ...(fallbackAnnouncement ? { fallbackAnnouncement } : {}),
          ...(freshSessionNotice ? { freshSessionNotice } : {}),
          completedAt: this.now(),
        };

        this.stopWatchdog();
        this.currentReport = report;
        this.status = "awaiting_review";
        this.latch.deliver(report);
        this.emit({ type: "report_ready", report });
        return;
      }
    } catch (err) {
      if (this.turnGeneration !== generation) return;
      const message = err instanceof Error ? err.message : String(err);
      const candidate = this.getActiveCandidate();
      const treeDigest = computeTreeDigest(request.cwd, request.protect ?? [], protectedBaseline);
      const fallbackEvidence: HostVerificationEvidence = {
        baseBranch: resolveBaseBranch(request.cwd, request.baseBranch).baseBranch,
        headCommit: null,
        commits: [],
        changedFiles: [],
        protectedViolations: [],
        checks: [],
        verified: false,
        treeDigest,
        checkpointHash: sha256Hex(
          JSON.stringify({ taskId, error: message, verified: false, treeDigest }),
        ),
        reasons: [`host verification error: ${message}`],
      };
      const errorReport: PairReport = {
        taskId,
        state: "error",
        backend: candidate.backend,
        candidate,
        sessionId: this.activeSessionId ?? `${candidate.backend}-${taskId}`,
        summary: `Host verification failed unexpectedly: ${message}`,
        error: message,
        evidence: fallbackEvidence,
        ...(fallbackAnnouncement ? { fallbackAnnouncement } : {}),
        ...(freshSessionNotice ? { freshSessionNotice } : {}),
        completedAt: this.now(),
      };
      this.stopWatchdog();
      this.currentReport = errorReport;
      this.status = "awaiting_review";
      this.latch.deliver(errorReport);
      this.emit({ type: "report_ready", report: errorReport });
    } finally {
      if (this.turnGeneration === generation) {
        this.stopWatchdog();
        this.abortController = null;
      }
    }
  }

  private startWatchdog(taskId: string, generation: number): void {
    this.stopWatchdog();
    this.lastActivityAt = this.now();
    this.stalled = false;
    this.stalledAt = null;

    this.watchdogTimer = setInterval(() => {
      if (
        this.turnGeneration !== generation ||
        this.status !== "running" ||
        this.lastActivityAt === null ||
        this.stalled
      ) {
        return;
      }
      const elapsed = this.now() - this.lastActivityAt;
      if (elapsed >= this.stallTimeoutMs) {
        this.stalled = true;
        this.stalledAt = this.now();
        this.emit({
          type: "watchdog_stalled",
          taskId,
          watchdog: this.getWatchdogState(),
        });
      }
    }, this.watchdogPollMs);
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private recordActivity(
    taskId: string,
    detail?: string,
    timestamp?: number,
    generation?: number,
  ): void {
    if (generation !== undefined && this.turnGeneration !== generation) return;
    const ts = timestamp ?? this.now();
    this.lastActivityAt = ts;
    this.stalled = false;
    this.stalledAt = null;
    this.emit({ type: "activity", taskId, timestamp: ts, detail });
  }

  private emit(event: PairEvent): void {
    this.onEvent?.(event);
  }
}
