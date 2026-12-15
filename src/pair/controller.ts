/**
 * PairController, PairInboxLatch, Host Evidence Verification, Watchdog,
 * and Ordered Provider Fallbacks for ANIMA Pair mode (rfcclub/anima#275).
 */

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  rmSync,
  type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executableGitConfig } from "../work/git-config";
import { sanitizedEnv } from "../work/sandbox";
import { USE_PROCESS_GROUP, awaitBoundedProcess } from "./process";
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
const GIT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_FILE_READ_BYTES = 1024 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;
const SAFE_OPEN_FLAGS =
  fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

const BASE_NEUTRAL_GIT_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "core.quotePath=false",
] as const;

const DIFF_NEUTRAL_GIT_ARGS = ["-c", "diff.external=false"] as const;

export interface ProtectedFileSnapshotEntry {
  mtimeMs: number;
  size: number;
  sha256: string;
}

export type ProtectedBaselineSnapshot = Record<string, ProtectedFileSnapshotEntry>;

export type SafeReadResult =
  | { kind: "ok"; data: Buffer; size: number; mtimeMs: number }
  | { kind: "too_large"; data: Buffer; size: number; mtimeMs: number }
  | { kind: "non_regular"; detail: string }
  | { kind: "missing" };

interface PorcelainEntry {
  xy: string;
  path: string;
  origPath?: string;
  ignored: boolean;
  untracked: boolean;
}

function sha256Hex(data: string | Uint8Array | Iterable<Uint8Array>): string {
  const hash = createHash("sha256");
  if (typeof data === "string" || data instanceof Uint8Array) {
    hash.update(data);
  } else {
    for (const chunk of data) {
      hash.update(chunk);
    }
  }
  return hash.digest("hex");
}

function describeNonRegularStat(stat: Stats): string {
  return stat.isFIFO()
    ? "fifo"
    : stat.isSymbolicLink()
      ? "symlink"
      : stat.isSocket()
        ? "socket"
        : stat.isDirectory()
          ? "directory"
          : stat.isCharacterDevice()
            ? "char_device"
            : stat.isBlockDevice()
              ? "block_device"
              : "non_regular";
}

function* iterRegularFileChunks(
  fd: number,
  chunkSize = HASH_CHUNK_BYTES,
): Generator<Buffer> {
  const buf = Buffer.allocUnsafe(chunkSize);
  while (true) {
    const bytesRead = readSync(fd, buf, 0, chunkSize, null);
    if (bytesRead <= 0) break;
    yield buf.subarray(0, bytesRead);
  }
}

/**
 * Safely reads a regular file after checking `lstatSync` first, opening with
 * `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, and re-verifying `fstatSync(fd).isFile()`
 * so non-regular files (FIFOs, symlinks, sockets, devices, directories) never
 * block or loop and oversized files are bounded to `maxBytes`.
 */
export function safeReadRegularFile(
  fullPath: string,
  maxBytes = DEFAULT_MAX_FILE_READ_BYTES,
): SafeReadResult {
  let stat: Stats;
  try {
    stat = lstatSync(fullPath);
  } catch {
    return { kind: "missing" };
  }

  if (!stat.isFile()) {
    return { kind: "non_regular", detail: describeNonRegularStat(stat) };
  }

  let fd: number | undefined;
  try {
    fd = openSync(fullPath, SAFE_OPEN_FLAGS);
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      return { kind: "non_regular", detail: describeNonRegularStat(fdStat) };
    }

    if (fdStat.size > maxBytes) {
      const buf = Buffer.alloc(maxBytes);
      const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
      return {
        kind: "too_large",
        data: buf.subarray(0, bytesRead),
        size: fdStat.size,
        mtimeMs: fdStat.mtimeMs,
      };
    }

    const parts: Buffer[] = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, Math.max(1, maxBytes)));
    while (true) {
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        const probe = Buffer.allocUnsafe(1);
        const extra = readSync(fd, probe, 0, 1, null);
        if (extra > 0) {
          return {
            kind: "too_large",
            data: Buffer.concat(parts, total),
            size: Math.max(fdStat.size, total + extra),
            mtimeMs: fdStat.mtimeMs,
          };
        }
        break;
      }
      const bytesRead = readSync(fd, chunkBuf, 0, Math.min(chunkBuf.length, remaining), null);
      if (bytesRead <= 0) break;
      parts.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
      total += bytesRead;
    }

    return {
      kind: "ok",
      data: Buffer.concat(parts, total),
      size: total,
      mtimeMs: fdStat.mtimeMs,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ELOOP") {
      return { kind: "non_regular", detail: "symlink" };
    }
    return { kind: "missing" };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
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

function runGitRaw(
  cwd: string,
  args: string[],
  options: { includeDiffNeutral?: boolean } = {},
): { ok: boolean; stdout: string; raw: Buffer } {
  const root = mkdtempSync(join(tmpdir(), "anima-pair-git-"));
  const home = join(root, "home");
  const tmp = join(root, "tmp");
  try {
    mkdirSync(home, { recursive: true });
    mkdirSync(tmp, { recursive: true });
    const env = {
      ...sanitizedEnv(process.env, { home, tmp }),
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ALLOW_PROTOCOL: "https:ssh:file",
    };
    const neutralArgs =
      options.includeDiffNeutral === false
        ? [...BASE_NEUTRAL_GIT_ARGS]
        : [...BASE_NEUTRAL_GIT_ARGS, ...DIFF_NEUTRAL_GIT_ARGS];
    const proc = Bun.spawnSync(["git", ...neutralArgs, ...args], {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: GIT_TIMEOUT_MS,
    });
    const raw = Buffer.from(proc.stdout);
    return {
      ok: proc.exitCode === 0,
      stdout: raw.toString("utf8"),
      raw,
    };
  } catch {
    return { ok: false, stdout: "", raw: Buffer.alloc(0) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string } {
  const res = runGitRaw(cwd, args);
  return { ok: res.ok, stdout: res.stdout.trim() };
}

function checkExecutableGitConfig(
  cwd: string,
): { risk: "filter" | "command" | null; ok: boolean } {
  const res = runGitRaw(cwd, ["config", "--list", "--null"], { includeDiffNeutral: false });
  if (!res.ok) return { risk: null, ok: false };
  return { risk: executableGitConfig(res.stdout), ok: true };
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

function shouldDescendForProtect(dirRel: string, protect: string[]): boolean {
  const dir = normalizeRepoPath(dirRel);
  if (!dir) return true;
  return protect.some((raw) => {
    const pattern = normalizeRepoPath(raw);
    if (!pattern) return false;
    return dir === pattern || dir.startsWith(`${pattern}/`) || pattern.startsWith(`${dir}/`);
  });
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

function parseDiffNameStatusZ(output: string): string[] {
  if (!output) return [];
  const tokens = output.split("\0");
  const paths: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i++];
    if (!status) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (oldPath) paths.push(normalizeRepoPath(oldPath));
      if (newPath) paths.push(normalizeRepoPath(newPath));
    } else {
      const filePath = tokens[i++];
      if (filePath) paths.push(normalizeRepoPath(filePath));
    }
  }
  return paths;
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
        if (entry.name === ".git") continue;
        const childRel = normalizeRepoPath(`${current}/${entry.name}`);
        let childStat;
        try {
          childStat = lstatSync(join(cwd, childRel));
        } catch {
          continue;
        }
        if (childStat.isDirectory()) {
          stack.push(childRel);
        } else {
          collected.push(childRel);
        }
      }
    }
    return collected;
  } catch {
    return [repoPath];
  }
}

function inspectIndexVisibilityFlags(cwd: string): { ok: boolean; hiddenPaths: string[] } {
  const res = runGitRaw(cwd, ["ls-files", "-v", "-z"]);
  if (!res.ok) return { ok: false, hiddenPaths: [] };
  const hidden = new Set<string>();
  if (res.stdout) {
    for (const record of res.stdout.split("\0")) {
      if (record.length < 3 || record[1] !== " ") continue;
      const flag = record[0]!;
      if (flag === "S" || (flag >= "a" && flag <= "z")) {
        const path = normalizeRepoPath(record.slice(2));
        if (path) hidden.add(path);
      }
    }
  }
  return { ok: true, hiddenPaths: [...hidden].sort() };
}

function snapshotFile(cwd: string, repoPath: string): ProtectedFileSnapshotEntry | null {
  const fullPath = join(cwd, repoPath);
  let stat: Stats;
  try {
    stat = lstatSync(fullPath);
  } catch {
    return null;
  }

  if (stat.isSymbolicLink()) {
    let target: string;
    try {
      target = readlinkSync(fullPath);
    } catch {
      return null;
    }
    return {
      mtimeMs: stat.mtimeMs,
      size: -1,
      sha256: sha256Hex(`symlink:${target}`),
    };
  }

  if (!stat.isFile()) {
    return {
      mtimeMs: 0,
      size: -1,
      sha256: sha256Hex(`non_regular:${describeNonRegularStat(stat)}`),
    };
  }

  let fd: number | undefined;
  try {
    fd = openSync(fullPath, SAFE_OPEN_FLAGS);
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      return {
        mtimeMs: 0,
        size: -1,
        sha256: sha256Hex(`non_regular:${describeNonRegularStat(fdStat)}`),
      };
    }
    return {
      mtimeMs: fdStat.mtimeMs,
      size: fdStat.size,
      sha256: sha256Hex(iterRegularFileChunks(fd)),
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ELOOP") {
      try {
        const target = readlinkSync(fullPath);
        return {
          mtimeMs: 0,
          size: -1,
          sha256: sha256Hex(`symlink:${target}`),
        };
      } catch {
        return {
          mtimeMs: 0,
          size: -1,
          sha256: sha256Hex("non_regular:symlink"),
        };
      }
    }
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function scanProtectedFilesOnDisk(cwd: string, protect: string[]): ProtectedBaselineSnapshot {
  if (!protect.length) return {};
  const snapshot: ProtectedBaselineSnapshot = {};
  const stack = [""];

  while (stack.length > 0) {
    const current = stack.pop()!;
    const fullDir = current ? join(cwd, current) : cwd;
    let entries;
    try {
      entries = readdirSync(fullDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const childRel = normalizeRepoPath(current ? `${current}/${entry.name}` : entry.name);
      let stat;
      try {
        stat = lstatSync(join(cwd, childRel));
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (shouldDescendForProtect(childRel, protect)) {
          stack.push(childRel);
        }
        continue;
      }
      if (!protect.some((pattern) => matchesProtectedPath(childRel, pattern))) continue;
      const meta = snapshotFile(cwd, childRel);
      if (meta) {
        snapshot[childRel] = meta;
      }
    }
  }

  return snapshot;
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
  return scanProtectedFilesOnDisk(cwd, protect);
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

function appendSafeFileDigest(chunks: Buffer[], prefix: string, cwd: string, filePath: string): void {
  const meta = snapshotFile(cwd, filePath);
  if (!meta) {
    chunks.push(Buffer.from(`\0${prefix}:${filePath}\0<missing>`));
    return;
  }
  chunks.push(Buffer.from(`\0${prefix}:${filePath}\0${meta.size}:${meta.sha256}`));
}

function computeTreeDigest(
  cwd: string,
  protect: string[],
  protectedBaseline?: ProtectedBaselineSnapshot,
): string {
  const chunks: Buffer[] = [];
  const gitDirRes = runGit(cwd, ["rev-parse", "--git-dir"]);

  if (!gitDirRes.ok) {
    chunks.push(Buffer.from("git-dir-failed\0"));
  } else {
    const gitConfigCheck = checkExecutableGitConfig(cwd);
    if (!gitConfigCheck.ok) {
      chunks.push(Buffer.from("git-config-probe-failed\0"));
    } else if (gitConfigCheck.risk) {
      chunks.push(Buffer.from(`executable-git-config:${gitConfigCheck.risk}\0`));
    } else {
      const statusRes = runGitRaw(cwd, ["status", "--porcelain=v1", "-z", "-uall"]);
      const diffIndexRes = runGitRaw(cwd, ["diff-index", "--raw", "-z", "HEAD"]);
      const indexFlags = inspectIndexVisibilityFlags(cwd);
      chunks.push(
        Buffer.from(`status:${statusRes.ok ? 1 : 0}\0`),
        statusRes.raw,
        Buffer.from(`\0diff-index:${diffIndexRes.ok ? 1 : 0}\0`),
        diffIndexRes.raw,
        Buffer.from(`\0ls-files:${indexFlags.ok ? 1 : 0}\0`),
      );

      const filesToHash = new Set<string>();
      if (indexFlags.hiddenPaths.length > 0) {
        chunks.push(Buffer.from(`hidden-index:${indexFlags.hiddenPaths.join("\0")}\0`));
        for (const filePath of indexFlags.hiddenPaths) {
          filesToHash.add(filePath);
        }
      }
      if (statusRes.ok && statusRes.stdout) {
        for (const entry of parsePorcelainZ(statusRes.stdout)) {
          if (entry.ignored) continue;
          if (entry.untracked) {
            for (const filePath of expandPathFiles(cwd, entry.path)) {
              filesToHash.add(filePath);
            }
          } else {
            filesToHash.add(entry.path);
            if (entry.origPath) filesToHash.add(entry.origPath);
          }
        }
      }

      for (const filePath of [...filesToHash].sort()) {
        appendSafeFileDigest(chunks, "tree", cwd, filePath);
      }
    }
  }

  if (protect.length > 0) {
    const currentProtected = scanProtectedFilesOnDisk(cwd, protect);
    const protectedKeys = new Set<string>([
      ...Object.keys(currentProtected),
      ...Object.keys(protectedBaseline ?? {}),
    ]);
    for (const filePath of [...protectedKeys].sort()) {
      const cur = currentProtected[filePath];
      const prev = protectedBaseline?.[filePath];
      if (!cur) {
        chunks.push(Buffer.from(`\0protected-missing:${filePath}\0`));
      } else if (!prev || cur.size !== prev.size || cur.sha256 !== prev.sha256) {
        chunks.push(Buffer.from(`\0protected:${filePath}:${cur.size}:${cur.sha256}\0`));
      }
    }
  }

  return sha256Hex(Buffer.concat(chunks));
}

async function runHostCheck(
  cwd: string,
  check: HostVerificationCheck,
  parentEnv: Record<string, string | undefined> = process.env,
): Promise<HostCheckResult> {
  const timeoutMs = check.timeoutMs ?? DEFAULT_HOST_CHECK_TIMEOUT_MS;
  const root = mkdtempSync(join(tmpdir(), "anima-pair-check-"));
  const home = join(root, "home");
  const tmp = join(root, "tmp");

  try {
    mkdirSync(home, { recursive: true });
    mkdirSync(tmp, { recursive: true });

    const env = sanitizedEnv(parentEnv, { home, tmp });
    for (const key of check.allowEnv ?? []) {
      const value = parentEnv[key];
      if (value !== undefined) {
        env[key] = value;
      }
    }
    for (const [key, value] of Object.entries(check.env ?? {})) {
      env[key] = value;
    }

    const child = Bun.spawn(check.command, {
      cwd,
      env,
      detached: USE_PROCESS_GROUP,
      stdout: "pipe",
      stderr: "pipe",
    });

    const result = await awaitBoundedProcess({
      child,
      timeoutMs,
      processGroup: USE_PROCESS_GROUP,
    });

    const combined = `${result.stdout}${result.stderr}`.trim();
    return {
      name: check.name,
      command: check.command,
      passed: !result.timedOut && result.completed && result.exitCode === 0,
      exitCode: result.timedOut ? 124 : result.exitCode,
      output: result.timedOut ? `${combined}\n[timed out after ${timeoutMs}ms]`.trim() : combined,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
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
  /** Parent environment source used with `sanitizedEnv` for host checks (defaults to `process.env`). */
  parentEnv?: Record<string, string | undefined>;
}

/**
 * Independently verifies Git commits, protected path boundaries, and configured host checks.
 * Never trusts worker-reported verification claims.
 */
export async function verifyHostEvidence(
  options: VerifyHostEvidenceOptions,
): Promise<HostVerificationEvidence> {
  const protect = options.protect ?? [];
  const reasons: string[] = [];

  // Run host checks BEFORE inspecting git state, protected paths, and treeDigest
  // so any workspace mutations performed by a check are captured consistently.
  const checks: HostCheckResult[] = [];
  const parentEnv = options.parentEnv ?? process.env;
  for (const check of options.checks ?? []) {
    checks.push(await runHostCheck(options.cwd, check, parentEnv));
  }

  const { baseBranch, baseCommit } = resolveBaseBranch(options.cwd, options.baseBranch);
  const gitDirRes = runGit(options.cwd, ["rev-parse", "--git-dir"]);
  let headCommit: string | null = null;
  const commitSet = new Set<string>();
  const changedSet = new Set<string>();

  if (!gitDirRes.ok) {
    reasons.push("git repository check failed: rev-parse --git-dir failed");
  } else {
    const gitConfigCheck = checkExecutableGitConfig(options.cwd);
    if (!gitConfigCheck.ok) {
      reasons.push("git config probe failed: unable to inspect executable git config");
    } else if (gitConfigCheck.risk) {
      reasons.push(
        `executable git config detected (${gitConfigCheck.risk}): refusing working-tree diff`,
      );
    }

    const headRes = runGit(options.cwd, ["rev-parse", "HEAD"]);
    headCommit = headRes.ok && headRes.stdout ? headRes.stdout : null;
    if (!headRes.ok) {
      const symRefRes = runGit(options.cwd, ["symbolic-ref", "--quiet", "HEAD"]);
      const showRefRes = runGit(options.cwd, ["show-ref"]);
      const isUnbornEmptyRepo = symRefRes.ok && !showRefRes.ok && showRefRes.stdout === "";
      if (!isUnbornEmptyRepo) {
        reasons.push("git HEAD check failed: rev-parse HEAD failed");
      }
    }

    const compareRefs: string[] = [];
    if (baseCommit && headCommit && baseCommit !== headCommit) {
      const mergeBaseRes = runGit(options.cwd, ["merge-base", baseBranch, "HEAD"]);
      compareRefs.push(mergeBaseRes.ok && mergeBaseRes.stdout ? mergeBaseRes.stdout : baseBranch);
    }
    if (
      options.startingHead &&
      headCommit &&
      options.startingHead !== headCommit &&
      !compareRefs.includes(options.startingHead)
    ) {
      compareRefs.push(options.startingHead);
    }

    if (gitConfigCheck.ok && !gitConfigCheck.risk) {
      for (const compareRef of compareRefs) {
        if (!headCommit || compareRef === headCommit) continue;
        const logRes = runGit(options.cwd, ["log", "--format=%H", `${compareRef}..HEAD`]);
        if (!logRes.ok) {
          reasons.push(`git log failed for ${compareRef}..HEAD`);
        } else if (logRes.stdout) {
          for (const sha of logRes.stdout.split("\n").filter(Boolean)) {
            commitSet.add(sha);
          }
        }

        const diffRes = runGitRaw(options.cwd, [
          "diff",
          "--name-status",
          "-z",
          "-M",
          "-C",
          "--no-ext-diff",
          "--no-textconv",
          `${compareRef}..HEAD`,
        ]);
        if (!diffRes.ok) {
          reasons.push(`git diff failed for ${compareRef}..HEAD`);
        } else if (diffRes.stdout) {
          for (const p of parseDiffNameStatusZ(diffRes.stdout)) {
            changedSet.add(p);
          }
        }
      }

      const indexFlags = inspectIndexVisibilityFlags(options.cwd);
      if (!indexFlags.ok) {
        reasons.push("git ls-files -v failed");
      } else if (indexFlags.hiddenPaths.length > 0) {
        for (const p of indexFlags.hiddenPaths) {
          changedSet.add(p);
        }
        reasons.push(
          `git index hides tracked paths (--assume-unchanged/--skip-worktree): ${indexFlags.hiddenPaths.join(", ")}`,
        );
      }

      const statusRes = runGitRaw(options.cwd, [
        "status",
        "--porcelain=v1",
        "-z",
        "-uall",
        "--ignored",
      ]);
      if (!statusRes.ok) {
        reasons.push("git status failed");
      } else if (statusRes.stdout) {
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
              if (
                isProtected &&
                isUnchangedInBaseline(options.cwd, filePath, options.protectedBaseline)
              ) {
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
    }
  }

  // Direct disk scan of protected paths catches --assume-unchanged / --skip-worktree
  // tampering and ignored/untracked creations or deletions independent of git index flags.
  if (protect.length > 0 && options.protectedBaseline) {
    const currentProtected = scanProtectedFilesOnDisk(options.cwd, protect);
    for (const [filePath, cur] of Object.entries(currentProtected)) {
      const prev = options.protectedBaseline[filePath];
      if (!prev || prev.size !== cur.size || prev.sha256 !== cur.sha256) {
        changedSet.add(filePath);
      }
    }
    for (const baselinePath of Object.keys(options.protectedBaseline)) {
      if (!(baselinePath in currentProtected)) {
        changedSet.add(baselinePath);
      }
    }
  }

  const commits = [...commitSet];
  const changedFiles = [...changedSet].sort();
  const protectedViolations = changedFiles.filter((file) =>
    protect.some((pattern) => matchesProtectedPath(file, pattern)),
  );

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
  /** Parent environment source used with `sanitizedEnv` for host verification checks (defaults to `process.env`). */
  parentEnv?: Record<string, string | undefined>;
}

export class PairController {
  private readonly backends: Record<string, PairBackend>;
  private readonly candidates: ProviderCandidate[];
  private readonly stallTimeoutMs: number;
  private readonly watchdogPollMs: number;
  private readonly onEvent?: (event: PairEvent) => void;
  private readonly now: () => number;
  private readonly parentEnv?: Record<string, string | undefined>;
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
    this.parentEnv = config.parentEnv;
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
      const headRes = runGit(this.activeRequest.cwd, ["rev-parse", "HEAD"]);
      const currentHead = headRes.ok && headRes.stdout ? headRes.stdout : null;
      if (currentHead !== expectedHead) {
        throw new Error(
          `Workspace HEAD changed since report inspection: expected ${expectedHead ?? "<none>"}, found ${currentHead ?? "<none>"}`,
        );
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
          parentEnv: this.parentEnv,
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
