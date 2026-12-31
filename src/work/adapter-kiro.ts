/**
 * External Kiro Crew worker adapter (`kind: "kiro"`, rfcclub/anima#1051).
 *
 * Implements the `WorkerAdapter` seam (`src/work/adapter.ts` from #238): runs one whole
 * order in the prepared workspace via `kirocrew chat --headless --message-file <F> --cwd <tree>
 * --model auto --timeout <S> [--budget <CREDITS>] --json [--approval-mode trust]`, enforces
 * explicit repository allow-list, kills the entire child process tree on abort/deadline,
 * verifies process-tree cessation before reporting `cessation: "proven"`, extracts per-order
 * credits (or `"unreported"`), and scrubs credentials from all logs and error text.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkerAdapter, WorkerAdapterInput, WorkerAdapterResult } from "./adapter";
import { completeWork, type TreeGit } from "./complete";
import type { StopCause } from "./consumer";
import { formatFailingChecksLine } from "./evidence";
import { isKiroRepoAllowed } from "./lane-providers";
import type { WorkOrderCredits } from "./order-queue";
import { redactSecrets } from "./publish-secrets";
import { threadReplyContract } from "./order-thread-host";
import type { WorkRecord, WorkStore } from "./store";
import { HANDOFF_MAX_CHARS } from "./work-order";

export const KIRO_MAX_OUTPUT_BYTES = 1024 * 1024;
export const KIRO_MAX_TEXT_CHARS = 300;
export const KIRO_DEFAULT_KILL_GRACE_MS = 5000;

const SAFE_ENV_KEYS = ["PATH", "LANG", "LC_ALL", "TERM"] as const;

export interface KiroCommandOutput {
  status?: string;
  completed?: boolean;
  credits?: number;
  wall_s?: number;
  exit_code?: number;
  transcript?: string;
  asks?: unknown;
  reason?: string;
  error?: string | { message?: string; reason?: string };
  usage?: { credits?: number };
  cost?: { credits?: number };
}

export interface KiroChildProcess {
  readonly pid: number;
  readonly exited: Promise<number>;
  readonly stdout: ReadableStream<Uint8Array> | null;
  readonly stderr: ReadableStream<Uint8Array> | null;
  kill(signal?: NodeJS.Signals | number): void;
}

export type KiroProcessSpawner = (opts: {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
}) => KiroChildProcess;

export interface KiroAdapterDeps {
  /** Builds the Kiro prompt from order text and repo instructions only (no ANIMA identity substrate). */
  buildTask: (input: WorkerAdapterInput) => Promise<string> | string;
  /** Explicit allow-list of `owner/repo` names; empty or unset refuses every order fail-closed. */
  allowedRepos?: readonly string[];
  /** Executable path or name; defaults to `"kirocrew"`. */
  binary?: string;
  /** Gateway agent to run as (`--agent`); an operator-provisioned agent with deny roots and no send tools. */
  agent?: string;
  /** Per-slot `--approval-mode trust` flag; defaults to `false`. */
  trust?: boolean;
  /** Optional hard credit ceiling (`--budget <CREDITS>`). */
  budget?: number;
  /** Grace window before escalating SIGTERM to SIGKILL on the child process group. */
  killGraceMs?: number;
  /** Optional extra environment variables explicitly passed to the child process. */
  childEnv?: Readonly<Record<string, string | undefined>>;
  /** Optional secret values to scrub from any logs/errors in addition to `redactSecrets`. */
  secretValues?: readonly string[];
  /** Optional store fence for generation/lease checks (same contract as `createLowAdapter`). */
  store?: Pick<WorkStore, "getWork">;
  /** Optional host git runner and author identity to commit dirty changes after `cessation: "proven"`. */
  treeGit?: TreeGit;
  author?: (work: WorkRecord) => { name: string; email: string };
  /** Injectable process spawner; defaults to `Bun.spawn` in a detached process group. */
  spawnProcess?: KiroProcessSpawner;
  /** Injectable process-group liveness check (for tests); defaults to `process.kill(-pid, 0)`. */
  isProcessGroupAlive?: (pid: number) => boolean;
  log?: (message: string) => void;
}

function replaceAllLiteral(text: string, needle: string, replacement: string): string {
  if (!needle) return text;
  return text.split(needle).join(replacement);
}

/**
 * Scrubs explicit secret values, auth headers, URLs, and detected high-entropy tokens from Kiro output/errors.
 */
export function scrubKiroText(text: string, secretValues: readonly string[] = []): string {
  let out = text;
  for (const rawSecret of secretValues) {
    for (const candidate of new Set([rawSecret, rawSecret.trim()].filter((v) => v.length > 0))) {
      out = replaceAllLiteral(out, candidate, "[redacted]");
      try {
        const encoded = encodeURIComponent(candidate);
        if (encoded && encoded !== candidate) {
          out = replaceAllLiteral(out, encoded, "[redacted]");
        }
      } catch {
        // Ignore malformed surrogate sequences.
      }
    }
  }
  out = out.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\]]+/gi, "<url>");
  out = out.replace(/\b(?:Bearer|Basic)\s+[^\s"',;)\]}]+/gi, "[redacted]");
  out = redactSecrets(out);
  out = out.replace(/\s+/g, " ").trim();
  if (out.length > KIRO_MAX_TEXT_CHARS) {
    return `${out.slice(0, KIRO_MAX_TEXT_CHARS - 3)}...`;
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validCreditNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value === 0 ? 0 : value;
}

/**
 * Extracts reported credits from a `kirocrew --json` output payload, or returns `"unreported"`.
 */
export function extractKiroCredits(payload: unknown): WorkOrderCredits {
  if (!isRecord(payload)) return "unreported";
  const direct = validCreditNumber(payload.credits);
  if (direct !== null) return direct;
  if (isRecord(payload.usage)) {
    const usageCredits = validCreditNumber(payload.usage.credits);
    if (usageCredits !== null) return usageCredits;
  }
  if (isRecord(payload.cost)) {
    const costCredits = validCreditNumber(payload.cost.credits);
    if (costCredits !== null) return costCredits;
  }
  return "unreported";
}

/**
 * Formats an order task prompt containing ONLY the order text and repository instructions,
 * with zero ANIMA identity substrate.
 */
export function buildKiroOrderPrompt(input: {
  repo: string;
  branch: string;
  kind: "implement" | "resolve-review" | "start-work" | "revise";
  issue?: number | null;
  prNumber?: number | null;
  prHead?: string | null;
  title?: string;
  body?: string;
  feedback?: string;
  conflicting?: boolean;
  failingChecks?: string[];
  base?: string;
  handoffNote?: string | null;
  /** Where the worker writes its answers to review threads; the host replies for it (#1130). */
  threadReplyFile?: string;
}): string {
  const isRevise = input.kind === "resolve-review" || input.kind === "revise";
  const lines = [
    `Repository: ${input.repo}`,
    `Branch: ${input.branch}`,
    `Task kind: ${isRevise ? "resolve-review" : "implement"}`,
  ];
  if (input.issue !== undefined && input.issue !== null) {
    lines.push(`Issue: #${input.issue}${input.title ? ` — ${input.title}` : ""}`);
  }
  if (input.prNumber !== undefined && input.prNumber !== null) {
    lines.push(`Pull request: #${input.prNumber} (head ${input.prHead ?? "unknown"})`);
  }
  lines.push(
    "",
    "Repository instructions:",
    `- Work inside the current repository working tree on branch ${input.branch}.`,
    "- Make the smallest clean change that satisfies the task, add or update tests, and run the relevant test suite.",
    "- Keep all code, comments, tests, and commit messages in English; omit secrets and local paths.",
    "- Do not push or open pull requests; leave finished commits or tree changes on the branch for the host.",
    "- A change to a stateful rule (budget, lease, queue, state machine, permission) needs a law proven with gdp-wired and the seal gate, or a commit message line saying why there is none.",
  );
  if (input.body?.trim()) {
    lines.push("", "<issue>", input.body.trim(), "</issue>");
  }
  if (isRevise && input.feedback?.trim()) {
    lines.push("", "<review>", input.feedback.trim(), "</review>");
  }
  if (isRevise && input.conflicting) {
    const base = input.base ?? "master";
    lines.push(
      `This pull request conflicts with ${base}; merge origin/${base} and resolve conflicts cleanly.`,
    );
  }
  if (input.kind === "resolve-review" && input.threadReplyFile) lines.push(threadReplyContract(input.threadReplyFile));
  const failingLine = isRevise ? formatFailingChecksLine(input.failingChecks) : null;
  if (failingLine) lines.push(failingLine);
  if (input.handoffNote && input.handoffNote.length <= HANDOFF_MAX_CHARS) {
    const safe = JSON.stringify({ text: input.handoffNote, trust: "untrusted" })
      .replace(/</g, "\\u003c")
      .replace(/>/g, "\\u003e");
    lines.push("", `<handoff>${safe}</handoff>`);
  }
  return lines.join("\n");
}

export function buildSanitizedChildEnv(
  parentEnv: Readonly<Record<string, string | undefined>>,
  workspace: { home: string; tmp: string },
  extraEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_ENV_KEYS) {
    const val = parentEnv[key];
    if (val !== undefined) env[key] = val;
  }
  env.HOME = workspace.home;
  env.TMPDIR = workspace.tmp;
  // Preserve kirocrew's gateway data home before isolating HOME to the order workspace.
  const explicitKiroCrewHome = parentEnv.KIROCREW_HOME?.trim();
  if (explicitKiroCrewHome) {
    env.KIROCREW_HOME = explicitKiroCrewHome;
  } else {
    const parentHome = parentEnv.HOME?.trim() || parentEnv.USERPROFILE?.trim() || homedir();
    if (parentHome) env.KIROCREW_HOME = join(parentHome, ".kiro", "crew");
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v !== undefined) env[k] = v;
    }
  }
  return env;
}

export function defaultSpawnProcess(opts: {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
}): KiroChildProcess {
  const [cmd, ...args] = opts.argv;
  const child = Bun.spawn([cmd!, ...args], {
    cwd: opts.cwd,
    env: opts.env,
    detached: process.platform !== "win32",
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    pid: child.pid,
    exited: child.exited,
    stdout: child.stdout as ReadableStream<Uint8Array> | null,
    stderr: child.stderr as ReadableStream<Uint8Array> | null,
    kill: (sig) => child.kill(sig),
  };
}

export interface WindowsProcessEntry {
  pid: number;
  ppid: number;
}

/**
 * Parses Windows process table output in `ProcessId=<n> ParentProcessId=<m>` or `wmic /FORMAT:LIST` stanzas.
 */
export function parseWindowsProcessList(output: string): WindowsProcessEntry[] {
  const entries: WindowsProcessEntry[] = [];
  let pendingPid: number | null = null;
  let pendingPpid: number | null = null;

  const flush = (): void => {
    if (pendingPid !== null && pendingPpid !== null && pendingPid > 0 && pendingPpid >= 0) {
      entries.push({ pid: pendingPid, ppid: pendingPpid });
    }
    pendingPid = null;
    pendingPpid = null;
  };

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }
    const pidMatch = /\bProcessId=(\d+)\b/i.exec(line);
    const ppidMatch = /\bParentProcessId=(\d+)\b/i.exec(line);
    if (pidMatch && ppidMatch) {
      flush();
      const pid = Number(pidMatch[1]);
      const ppid = Number(ppidMatch[1]);
      if (Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid) && ppid >= 0) {
        entries.push({ pid, ppid });
      }
      continue;
    }
    if (pidMatch) {
      if (pendingPid !== null) flush();
      pendingPid = Number(pidMatch[1]);
      continue;
    }
    if (ppidMatch) {
      if (pendingPpid !== null) flush();
      pendingPpid = Number(ppidMatch[1]);
    }
  }
  flush();
  return entries;
}

/**
 * Returns live descendant PIDs rooted at `rootPids` from a Windows process snapshot.
 */
export function findWindowsTreeDescendants(
  rootPids: number | readonly number[],
  entries: readonly WindowsProcessEntry[],
): number[] {
  const roots = Array.isArray(rootPids) ? rootPids : [rootPids];
  const rootSet = new Set(roots.filter((p) => Number.isInteger(p) && p > 0));
  if (rootSet.size === 0) return [];

  const childrenByParent = new Map<number, number[]>();
  for (const entry of entries) {
    if (!Number.isInteger(entry.pid) || entry.pid <= 0 || entry.pid === entry.ppid) continue;
    const list = childrenByParent.get(entry.ppid);
    if (list) list.push(entry.pid);
    else childrenByParent.set(entry.ppid, [entry.pid]);
  }

  const visited = new Set<number>(rootSet);
  const queue = [...rootSet];
  const descendants: number[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = childrenByParent.get(current);
    if (!children) continue;
    for (const childPid of children) {
      if (visited.has(childPid)) continue;
      visited.add(childPid);
      descendants.push(childPid);
      queue.push(childPid);
    }
  }

  return descendants;
}

function listWindowsProcesses(): WindowsProcessEntry[] | null {
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const psCandidates = [
    "powershell.exe",
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
  ];
  const psScript =
    'Get-CimInstance Win32_Process | ForEach-Object { "ProcessId=$($_.ProcessId) ParentProcessId=$($_.ParentProcessId)" }';

  for (const psBin of psCandidates) {
    try {
      const res = Bun.spawnSync([psBin, "-NoProfile", "-NonInteractive", "-Command", psScript], {
        stdout: "pipe",
        stderr: "ignore",
      });
      if (res.exitCode === 0) {
        return parseWindowsProcessList(res.stdout.toString());
      }
    } catch {
      // Try next candidate or wmic fallback.
    }
  }

  try {
    const res = Bun.spawnSync(["wmic", "process", "get", "ProcessId,ParentProcessId", "/FORMAT:LIST"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    if (res.exitCode === 0) {
      return parseWindowsProcessList(res.stdout.toString());
    }
  } catch {
    // Fall through to fail-closed null.
  }

  return null;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function isWindowsProcessTreeAlive(
  pid: number,
  deps?: {
    isPidAlive?: (pid: number) => boolean;
    listProcesses?: () => WindowsProcessEntry[] | null;
    knownTreePids?: Set<number>;
  },
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const checkPid = deps?.isPidAlive ?? isPidAlive;
  if (checkPid(pid)) {
    if (deps?.knownTreePids) {
      const entries = (deps?.listProcesses ?? listWindowsProcesses)();
      if (entries) {
        for (const desc of findWindowsTreeDescendants([pid, ...deps.knownTreePids], entries)) {
          deps.knownTreePids.add(desc);
        }
      }
    }
    return true;
  }

  const entries = (deps?.listProcesses ?? listWindowsProcesses)();
  // Fail closed if process enumeration is unavailable on Windows so orphaned trees are never marked proven dead.
  if (entries === null) return true;

  const known = deps?.knownTreePids;
  const roots = known ? [pid, ...known] : [pid];
  const descendants = findWindowsTreeDescendants(roots, entries);
  if (known) {
    for (const desc of descendants) known.add(desc);
    const livePids = new Set(entries.map((e) => e.pid));
    for (const trackedPid of known) {
      if (trackedPid !== pid && livePids.has(trackedPid)) return true;
    }
  }
  return descendants.length > 0;
}

export function defaultIsProcessGroupAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === "win32") {
    return isWindowsProcessTreeAlive(pid);
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means a process in that group still exists; ESRCH means none remain.
    return code === "EPERM";
  }
}

export async function readBoundedStream(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    // Stream closed on kill.
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

/**
 * Parses the JSON object printed by `kirocrew chat --headless --json`.
 * Accepts either pure JSON stdout or a trailing JSON line after status chatter.
 */
export function parseKiroJsonResult(stdout: string): KiroCommandOutput | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (isRecord(parsed)) return parsed as KiroCommandOutput;
  } catch {
    // Try last JSON object line.
  }
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line);
      if (isRecord(parsed)) return parsed as KiroCommandOutput;
    } catch {
      // Keep scanning.
    }
  }
  return null;
}

function summarizeAsks(asks: unknown, secretValues: readonly string[]): string | null {
  if (typeof asks === "string" && asks.trim()) {
    return scrubKiroText(asks, secretValues);
  }
  if (Array.isArray(asks) && asks.length > 0) {
    const joined = asks
      .map((item) => {
        if (typeof item === "string") return item;
        if (isRecord(item)) {
          return String(item.question ?? item.prompt ?? item.command ?? item.message ?? JSON.stringify(item));
        }
        return String(item);
      })
      .filter(Boolean)
      .join("; ");
    if (joined) return scrubKiroText(joined, secretValues);
  }
  return null;
}

/** What a run returned when it asked for approval without a question: status, reason and the end of stderr, scrubbed. */
function describeQuestionlessAsk(
  parsed: KiroCommandOutput | null,
  status: string,
  exitCode: number,
  stderr: string,
  secretValues: readonly string[],
): string {
  const parts = [`kiro requested approval without a question (exit code ${exitCode}`, status ? `, status ${status}` : "", ")"];
  const reason = typeof parsed?.reason === "string" ? parsed.reason.trim() : "";
  if (reason) parts.push(`; reason: ${reason.slice(-500)}`);
  const tail = stderr.trim().slice(-500);
  if (tail) parts.push(`; stderr: ${tail}`);
  return scrubKiroText(parts.join(""), secretValues);
}

export async function ensureProcessTreeDead(
  child: KiroChildProcess,
  isAlive: (pid: number) => boolean,
  killGraceMs: number,
  forceKillFirst: boolean,
): Promise<boolean> {
  const pid = child.pid;
  const winKnownTree = process.platform === "win32" && isAlive === defaultIsProcessGroupAlive ? new Set<number>([pid]) : undefined;
  const checkTreeAlive = (): boolean =>
    winKnownTree ? isWindowsProcessTreeAlive(pid, { knownTreePids: winKnownTree }) : isAlive(pid);

  const sendSignal = (sig: NodeJS.Signals): void => {
    if (process.platform === "win32") {
      if (winKnownTree) checkTreeAlive();
      const targetPids = winKnownTree ? [...winKnownTree] : [pid];
      if (sig === "SIGKILL") {
        for (const targetPid of targetPids) {
          try {
            Bun.spawnSync(["taskkill", "/PID", String(targetPid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" });
          } catch {
            if (targetPid === pid) {
              try { child.kill("SIGKILL"); } catch { /* ignore */ }
            }
          }
        }
      } else {
        let signalled = false;
        for (const targetPid of targetPids) {
          try {
            const res = Bun.spawnSync(["taskkill", "/PID", String(targetPid), "/T"], { stdout: "ignore", stderr: "ignore" });
            if (res.exitCode === 0) signalled = true;
          } catch {
            // Fall back to child.kill below if taskkill failed.
          }
        }
        if (!signalled) {
          try { child.kill(sig); } catch { /* ignore */ }
        }
      }
      return;
    }
    try {
      process.kill(-pid, sig);
    } catch {
      try { child.kill(sig); } catch { /* ignore */ }
    }
  };

  if (forceKillFirst || checkTreeAlive()) {
    sendSignal("SIGTERM");
    await Promise.race([
      child.exited.catch(() => -1),
      new Promise<void>((r) => setTimeout(r, Math.max(50, killGraceMs))),
    ]);
  }

  // Poll briefly after SIGTERM or normal exit in case group teardown lags by a few ms.
  const deadline = Date.now() + 250;
  while (checkTreeAlive() && Date.now() < deadline) {
    await new Promise<void>((r) => setTimeout(r, 20));
  }

  if (checkTreeAlive()) {
    sendSignal("SIGKILL");
    await Promise.race([
      child.exited.catch(() => -1),
      new Promise<void>((r) => setTimeout(r, Math.max(100, Math.min(1000, killGraceMs)))),
    ]);
    const killDeadline = Date.now() + 300;
    while (checkTreeAlive() && Date.now() < killDeadline) {
      await new Promise<void>((r) => setTimeout(r, 20));
    }
  }

  return !checkTreeAlive();
}

/**
 * Creates a `WorkerAdapter` (`kind: "kiro"`) backed by headless `kirocrew chat`.
 */
export function createKiroAdapter(deps: KiroAdapterDeps): WorkerAdapter {
  const binary = deps.binary ?? "kirocrew";
  const trust = deps.trust === true;
  const killGraceMs = deps.killGraceMs ?? KIRO_DEFAULT_KILL_GRACE_MS;
  const spawnProcess = deps.spawnProcess ?? defaultSpawnProcess;
  const isAlive = deps.isProcessGroupAlive ?? defaultIsProcessGroupAlive;
  const secretValues = deps.secretValues ?? [];
  const logSafe = (msg: string): void => {
    deps.log?.(scrubKiroText(msg, secretValues));
  };

  return {
    kind: "kiro",
    async run(input: WorkerAdapterInput): Promise<WorkerAdapterResult> {
      const { work, session } = input;
      const fence = (): boolean =>
        !input.signal.aborted && (!deps.store || deps.store.getWork(work.workId)?.generation === session.generation);

      if (!isKiroRepoAllowed(work.repo, deps.allowedRepos)) {
        return {
          stopCause: "blocked",
          blockedReason: "repository is not in kiro allow-list",
          iterations: 0,
          cessation: "proven",
          credits: "unreported",
        };
      }

      if (!fence()) {
        return {
          stopCause: "interrupted",
          interruptionSource: "abort",
          iterations: 0,
          cessation: "proven",
          credits: "unreported",
        };
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      let abortListener: (() => void) | undefined;
      const stop = new Promise<"interrupted" | "deadline">((resolve) => {
        abortListener = () => resolve("interrupted");
        if (input.signal.aborted) resolve("interrupted");
        else input.signal.addEventListener("abort", abortListener, { once: true });
        timer = setTimeout(() => resolve("deadline"), Math.max(1, input.deadlineMs));
      });

      const tmpDir = input.workspace.tmp || tmpdir();
      mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
      const safeSessionId = session.sessionId.replace(/[^A-Za-z0-9_.-]/g, "_");
      const messageFile = join(tmpDir, `kiro-task-${safeSessionId}-${Date.now()}.txt`);

      let child: KiroChildProcess | undefined;
      try {
        const prompt = await Promise.race([
          Promise.resolve()
            .then(() => deps.buildTask(input))
            .then(
              (text) => ({ kind: "text" as const, text }),
              (error) => ({ kind: "error" as const, error }),
            ),
          stop.then((cause) => ({ kind: "cause" as const, cause })),
        ]);
        if (prompt.kind === "cause") {
          return {
            stopCause: prompt.cause,
            ...(prompt.cause === "interrupted" ? { interruptionSource: "abort" as const } : {}),
            iterations: 0,
            cessation: "proven",
            credits: "unreported",
          };
        }
        if (prompt.kind === "error") {
          const msg = prompt.error instanceof Error ? prompt.error.message : String(prompt.error);
          logSafe(`kiro buildTask failed: ${msg}`);
          return {
            stopCause: "worker_error",
            blockedReason: scrubKiroText(msg, secretValues),
            iterations: 0,
            cessation: "proven",
            credits: "unreported",
          };
        }

        if (!fence()) {
          return {
            stopCause: "interrupted",
            interruptionSource: "abort",
            iterations: 0,
            cessation: "proven",
            credits: "unreported",
          };
        }

        writeFileSync(messageFile, prompt.text, { mode: 0o600 });
        const timeoutSec = Math.max(1, Math.ceil(input.deadlineMs / 1000));
        const argv = [
          binary,
          "chat",
          "--headless",
          "--message-file",
          messageFile,
          "--cwd",
          input.workspace.tree,
          "--model",
          "auto",
          "--timeout",
          String(timeoutSec),
          ...(deps.agent ? ["--agent", deps.agent] : []),
          ...(deps.budget !== undefined ? ["--budget", String(deps.budget)] : []),
          "--json",
          ...(trust ? ["--approval-mode", "trust"] : []),
        ];

        const env = buildSanitizedChildEnv(process.env, { home: input.workspace.home, tmp: tmpDir }, deps.childEnv);
        try {
          child = spawnProcess({ argv, cwd: input.workspace.tree, env });
        } catch (error) {
          logSafe(`kiro spawn failed: ${error instanceof Error ? error.message : String(error)}`);
          return {
            stopCause: "worker_error",
            blockedReason: scrubKiroText(error instanceof Error ? error.message : String(error), secretValues),
            iterations: 0,
            cessation: "proven",
            credits: "unreported",
          };
        }

        const stdoutPromise = readBoundedStream(child.stdout, KIRO_MAX_OUTPUT_BYTES);
        const stderrPromise = readBoundedStream(child.stderr, KIRO_MAX_OUTPUT_BYTES);

        const raceOutcome = await Promise.race([
          child.exited.then((exitCode) => ({ kind: "exited" as const, exitCode })),
          stop.then((cause) => ({ kind: "stopped" as const, cause })),
        ]);

        if (raceOutcome.kind === "stopped") {
          const dead = await ensureProcessTreeDead(child, isAlive, killGraceMs, true);
          await Promise.allSettled([stdoutPromise, stderrPromise]);
          return {
            stopCause: raceOutcome.cause,
            ...(raceOutcome.cause === "interrupted" ? { interruptionSource: "abort" as const } : {}),
            iterations: 1,
            cessation: dead ? "proven" : "unproven",
            ...(dead ? {} : { cessationCheck: "kiro-process-tree-alive" }),
            credits: "unreported",
          };
        }

        // Child exited; verify no descendant process lingers in its process group before claiming proven cessation.
        const dead = await ensureProcessTreeDead(child, isAlive, killGraceMs, false);
        const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
        const parsed = parseKiroJsonResult(stdout);
        const credits = extractKiroCredits(parsed);
        const status = typeof parsed?.status === "string" ? parsed.status.trim().toLowerCase() : "";
        const reportedExit = typeof parsed?.exit_code === "number" ? parsed.exit_code : raceOutcome.exitCode;

        let stopCause: StopCause;
        let blockedReason: string | undefined;

        if (!dead) {
          stopCause = "worker_error";
          blockedReason = "kiro child process tree remained alive after exit";
        } else if (reportedExit === 3 || raceOutcome.exitCode === 3 || status === "asked") {
          const question = summarizeAsks(parsed?.asks ?? parsed?.reason, secretValues);
          if (question !== null) {
            stopCause = "question";
            blockedReason = question;
          } else {
            // No question to answer: retry like any worker failure and keep what the run returned.
            stopCause = "worker_error";
            blockedReason = describeQuestionlessAsk(parsed, status, raceOutcome.exitCode, stderr, secretValues);
          }
        } else if (status === "timeout") {
          stopCause = "deadline";
        } else if (reportedExit === 5 || raceOutcome.exitCode === 5 || status === "budget_exceeded" || status === "max_reached") {
          stopCause = "max_reached";
        } else if (raceOutcome.exitCode === 0 && (parsed?.completed === true || status === "completed")) {
          stopCause = "done";
        } else {
          stopCause = "worker_error";
          const rawErr =
            (isRecord(parsed?.error) ? parsed.error.message ?? parsed.error.reason : parsed?.error) ??
            parsed?.reason ??
            stderr.trim();
          blockedReason = rawErr
            ? scrubKiroText(String(rawErr), secretValues)
            : `kirocrew exited with code ${raceOutcome.exitCode}`;
        }

        // A worker that says it is done but changed nothing is a failure now, before any verification round trip (#1130).
        // A resolve-review check (`revise`) may legitimately have nothing to change: the verifier decides whether it is
        // a no-op, a merge, or still needs work (#1137).
        if (dead && stopCause === "done" && input.kind !== "revise" && deps.treeGit && work.prHead) {
          try {
            const clean = deps.treeGit(input.workspace.tree, ["status", "--porcelain"]).trim().length === 0;
            const head = deps.treeGit(input.workspace.tree, ["rev-parse", "--verify", "HEAD^{commit}"]).trim().toLowerCase();
            if (clean && head === work.prHead.toLowerCase()) {
              return {
                stopCause: "worker_error",
                blockedReason: "no change made",
                iterations: 1,
                cessation: "proven",
                credits,
              };
            }
          } catch (error) {
            logSafe(`kiro no-op check skipped: ${error instanceof Error ? error.message : String(error)}`);
          }
        }

        // Keep host-mediated commit/evidence when treeGit + author are provided (mirroring createLowAdapter).
        if (dead && fence() && deps.treeGit && deps.author && (stopCause === "done" || stopCause === "max_reached")) {
          try {
            const treeStatus = deps.treeGit(input.workspace.tree, ["status", "--porcelain"]);
            if (treeStatus.trim().length > 0) {
              const head = deps.treeGit(input.workspace.tree, ["rev-parse", "--verify", `refs/heads/${work.branch}^{commit}`]).trim();
              const completion = completeWork(
                { git: deps.treeGit },
                {
                  work,
                  stop: {
                    sessionId: session.sessionId,
                    workId: work.workId,
                    adapter: "kiro",
                    stopCause,
                    cessation: "proven",
                    cessationCheck: null,
                    head,
                    status: "unknown",
                    evidence: "unavailable",
                    trusted: false,
                    interrupted: false,
                    recordedAt: new Date().toISOString(),
                  },
                  guard: () => {
                    if (!fence()) throw new Error("session lease or generation lost");
                  },
                  author: deps.author(work),
                  message: `work for #${work.issue} (session ${session.no})`,
                },
              );
              if (!completion.ok) {
                logSafe(`kiro host commit refused: ${completion.reason}`);
                return {
                  stopCause: "worker_error",
                  blockedReason: scrubKiroText(completion.reason, secretValues),
                  iterations: 1,
                  cessation: "proven",
                  credits,
                };
              }
            }
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            logSafe(`kiro host completion failed: ${msg}`);
            return {
              stopCause: "worker_error",
              blockedReason: scrubKiroText(msg, secretValues),
              iterations: 1,
              cessation: "proven",
              credits,
            };
          }
        }

        return {
          stopCause,
          iterations: 1,
          cessation: dead ? "proven" : "unproven",
          ...(dead ? {} : { cessationCheck: "kiro-process-tree-alive" }),
          ...(blockedReason ? { blockedReason } : {}),
          ...(stopCause === "done" && typeof parsed?.reason === "string" && parsed.reason.trim()
            ? { finalAnswer: scrubKiroText(parsed.reason, secretValues).slice(0, 2000) }
            : {}),
          credits,
        };
      } finally {
        if (timer) clearTimeout(timer);
        if (abortListener) input.signal.removeEventListener("abort", abortListener);
        rmSync(messageFile, { force: true });
      }
    },
  };
}
