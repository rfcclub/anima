/**
 * Read-only live launchd and TCP listening port probes for the DR watchdog (rfcclub/anima#371).
 *
 * Operational prerequisite:
 * `lsof` must run under an account that has visibility into the target listening processes.
 * On macOS/Unix, unprivileged `lsof` restricts socket visibility by UID, so a quiet empty
 * output alone is not proof of system-wide visibility; callers must ensure the probe account
 * can see every expected listener.
 *
 * Distinguishing lsof no-match from failure:
 * `lsof -nP -iTCP:<port> -sTCP:LISTEN -F pfn` exits with code 1 both when no matching
 * listener exists and on errors (e.g. permission denied or invalid flags). A clean no-match
 * is accepted ONLY when the expected owner's launchd PID is uniquely known AND exitCode is
 * 1 or 0 with empty stdout, empty stderr, and no timeout, truncation, or stream/exec error.
 *
 * launchctl print format note:
 * Top-level service fields (`\tpid = N`, `\tstate = ...`) appear at exactly one leading tab
 * while nested blocks are indented at two or more tabs (`\t\t...`). This format was observed
 * on live macOS `launchctl print` output for running jobs; nested lines are stripped before
 * PID parsing and before handing output to `checkLaunchd`/`checkCrashLoop`.
 */

import type { LaunchdProbe, PortProbe } from "./checks.ts";
import type { Config } from "./config.ts";

export interface CommandRequest {
  command: string;
  args: string[];
  timeoutMs: number;
  maxOutputBytes: number;
}

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  exitedBeforeTimeout?: boolean;
  truncated?: boolean;
  failed?: boolean;
  error?: string;
}

export type CommandRunner = (req: CommandRequest) => Promise<CommandResult> | CommandResult;

export type PortObservation =
  | { status: "complete"; probe: PortProbe }
  | { status: "unknown"; port: number; reason: string };

export interface LiveProbeOptions {
  run?: CommandRunner;
  uid?: number;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface LiveProbeSnapshot {
  launchd: LaunchdProbe[];
  ports: PortObservation[];
}

export interface BoundedStreamResult {
  text: string;
  truncated: boolean;
  failed: boolean;
}

interface SpawnedProcess {
  stdout: ReadableStream<Uint8Array> | number | null | undefined;
  stderr: ReadableStream<Uint8Array> | number | null | undefined;
  exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}

export type ProcessSpawner = (cmd: string[], opts: { stdin: "ignore"; stdout: "pipe"; stderr: "pipe" }) => SpawnedProcess;

const DEFAULT_TIMEOUT_MS = 5_000;
const KILL_GRACE_MS = 200;
const SIGKILL_SETTLE_MS = 100;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const VALID_LABEL_RE = /^[A-Za-z0-9._-]{1,255}$/;
const VALID_PORT_RE = /^\d+$/;
const LAUNCHD_TOP_LEVEL_LINE_RE = /^\t(?!\s).+$/;
const LAUNCHD_TOP_LEVEL_PID_RE = /^\tpid\s*=\s*(\d+)\s*$/;
const KNOWN_LSOF_FIELDS = new Set(["c", "t", "P", "T"]);
const IPV4_ENDPOINT_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d+)$/;
const IPV6_ENDPOINT_RE = /^\[([0-9a-fA-F:]+)\]:(\d+)$/;
const WILDCARD_ENDPOINT_RE = /^\*:(\d+)$/;

function isValidLabel(label: string): boolean {
  return VALID_LABEL_RE.test(label) && !label.includes("..");
}

function parseValidPort(raw: string): number | null {
  if (!VALID_PORT_RE.test(raw)) return null;
  const port = Number(raw);
  return Number.isSafeInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function extractLaunchdTopLevel(output: string): string {
  const lines = output.split(/\r?\n/).filter((line) => LAUNCHD_TOP_LEVEL_LINE_RE.test(line));
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function parseLaunchdPid(topLevelOutput: string): number | null {
  let found: number | null = null;
  for (const line of topLevelOutput.split(/\r?\n/)) {
    const match = LAUNCHD_TOP_LEVEL_PID_RE.exec(line);
    if (!match) continue;
    if (found !== null) return null;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    found = pid;
  }
  return found;
}

/**
 * Read a byte stream up to `maxBytes`. Distinguishes clean EOF (`failed: false, truncated: false`),
 * byte-cap overflow (`truncated: true`), and pipe read failure (`failed: true`).
 */
export async function readBoundedStream(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  onOverflow: () => void,
  signal?: AbortSignal,
): Promise<BoundedStreamResult> {
  if (!stream) return { text: "", truncated: false, failed: false };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  let failed = false;
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        truncated = true;
        onOverflow();
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    if (!truncated && !signal?.aborted) failed = true;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(merged), truncated, failed };
}

/** Read-only Bun subprocess runner (no shell, enforced deadline with SIGKILL escalation, output cap, and pipe-error detection). */
export function createBunCommandRunner(spawnFn?: ProcessSpawner): CommandRunner {
  const spawn: ProcessSpawner = spawnFn
    ?? ((cmd, opts) => Bun.spawn(cmd, opts) as unknown as SpawnedProcess);
  return async (req: CommandRequest): Promise<CommandResult> => {
    let timedOut = false;
    let exitedResolved = false;
    let exitedBeforeTimeout = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let proc: SpawnedProcess;
    try {
      proc = spawn([req.command, ...req.args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    } catch {
      return { exitCode: null, stdout: "", stderr: "", error: "spawn failed" };
    }
    const controller = new AbortController();
    let releaseExitWait: ((code: number | null) => void) | null = null;
    const boundedExitGate = new Promise<number | null>((resolve) => { releaseExitWait = resolve; });
    const exitedDone = proc.exited.then(
      (code) => { exitedResolved = true; return code; },
      () => { exitedResolved = true; return null; },
    );
    const kill = (signal?: number | NodeJS.Signals) => {
      try { proc.kill(signal); } catch { /* already exited */ }
    };
    const timer = setTimeout(() => {
      exitedBeforeTimeout = exitedResolved;
      timedOut = true;
      kill();
      controller.abort();
      if (exitedResolved) {
        releaseExitWait?.(null);
        return;
      }
      graceTimer = setTimeout(() => {
        if (!exitedResolved) {
          kill("SIGKILL");
          settleTimer = setTimeout(() => releaseExitWait?.(null), SIGKILL_SETTLE_MS);
        } else {
          releaseExitWait?.(null);
        }
      }, KILL_GRACE_MS);
    }, req.timeoutMs);
    try {
      const stdoutStream = proc.stdout && typeof proc.stdout !== "number" ? proc.stdout : null;
      const stderrStream = proc.stderr && typeof proc.stderr !== "number" ? proc.stderr : null;
      const [out, err, exitCode] = await Promise.all([
        readBoundedStream(stdoutStream, req.maxOutputBytes, () => kill(), controller.signal),
        readBoundedStream(stderrStream, req.maxOutputBytes, () => kill(), controller.signal),
        Promise.race([exitedDone, boundedExitGate]),
      ]);
      const truncated = out.truncated || err.truncated;
      const failed = !timedOut && !truncated && (out.failed || err.failed);
      return {
        exitCode: timedOut || failed ? null : exitCode,
        stdout: out.text,
        stderr: err.text,
        timedOut,
        ...(timedOut ? { exitedBeforeTimeout } : {}),
        truncated,
        failed,
        ...(failed ? { error: "stream read failed" } : {}),
      };
    } finally {
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (settleTimer) clearTimeout(settleTimer);
    }
  };
}

interface ParsedListener {
  pid: number;
  socket: string;
}

function matchesListeningPort(endpoint: string, expectedPort: number): boolean {
  const v4 = IPV4_ENDPOINT_RE.exec(endpoint);
  if (v4) {
    for (let i = 1; i <= 4; i++) {
      if (Number(v4[i]) > 255) return false;
    }
    return Number(v4[5]) === expectedPort;
  }
  const v6 = IPV6_ENDPOINT_RE.exec(endpoint);
  if (v6) {
    return v6[1]!.includes(":") && Number(v6[2]) === expectedPort;
  }
  const wild = WILDCARD_ENDPOINT_RE.exec(endpoint);
  if (wild) {
    return Number(wild[1]) === expectedPort;
  }
  return false;
}

/**
 * Parse `lsof -F pfn` output strictly: every `n` endpoint must follow its own `f` file
 * record under a valid `p` PID, must match `expectedPort` (IPv4, IPv6, or wildcard),
 * and no partial `p` or `f` tail is accepted.
 */
function parseLsofFields(stdout: string, expectedPort: number): ParsedListener[] | null {
  const lines = stdout.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length === 0) return [];
  const records: ParsedListener[] = [];
  let currentPid: number | null = null;
  let pidHasRecord = false;
  let awaitingName = false;

  for (const line of lines) {
    const tag = line[0]!;
    const value = line.slice(1);
    if (tag === "p") {
      if (awaitingName || (currentPid !== null && !pidHasRecord)) return null;
      if (!/^\d+$/.test(value)) return null;
      const pid = Number(value);
      if (!Number.isSafeInteger(pid) || pid <= 0) return null;
      currentPid = pid;
      pidHasRecord = false;
      awaitingName = false;
    } else if (tag === "f") {
      if (currentPid === null || awaitingName || value.length === 0) return null;
      awaitingName = true;
    } else if (tag === "n") {
      if (currentPid === null || !awaitingName || !matchesListeningPort(value, expectedPort)) return null;
      records.push({ pid: currentPid, socket: value });
      awaitingName = false;
      pidHasRecord = true;
    } else if (KNOWN_LSOF_FIELDS.has(tag)) {
      if (currentPid === null || value.length === 0) return null;
    } else {
      return null;
    }
  }
  if (awaitingName || (currentPid !== null && !pidHasRecord)) return null;
  return records.length > 0 ? records : null;
}

function formatProtocolTag(socket: string): string {
  if (socket.startsWith("[")) return " (IPv6)";
  if (/^\d+\.\d+\.\d+\.\d+:/.test(socket)) return " (IPv4)";
  return "";
}

function withinByteLimit(result: CommandResult, maxOutputBytes: number): boolean {
  return Buffer.byteLength(result.stdout, "utf8") <= maxOutputBytes
    && Buffer.byteLength(result.stderr, "utf8") <= maxOutputBytes;
}

async function safeRun(run: CommandRunner, req: CommandRequest): Promise<CommandResult> {
  try {
    return await run(req);
  } catch {
    return { exitCode: null, stdout: "", stderr: "", error: "command execution failed" };
  }
}

export async function collectLiveProbes(
  config: Pick<Config, "owned" | "ports">,
  options: LiveProbeOptions = {},
): Promise<LiveProbeSnapshot> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("timeoutMs must be a positive integer");
  }
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) {
    throw new RangeError("maxOutputBytes must be a positive integer");
  }
  const run = options.run ?? createBunCommandRunner();
  const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : -1);
  const validUid = Number.isSafeInteger(uid) && uid >= 0;

  // 1. Probe configured owned launchd labels once per unique valid label.
  const launchdCache = new Map<string, string | null>();
  const launchd: LaunchdProbe[] = [];
  for (const label of config.owned) {
    if (!isValidLabel(label) || !validUid) {
      launchd.push({ label, output: null });
      continue;
    }
    if (!launchdCache.has(label)) {
      const res = await safeRun(run, {
        command: "launchctl",
        args: ["print", `gui/${uid}/${label}`],
        timeoutMs,
        maxOutputBytes,
      });
      const valid = !res.error && !res.failed && !res.timedOut && !res.truncated
        && res.exitCode === 0 && withinByteLimit(res, maxOutputBytes);
      launchdCache.set(label, valid ? extractLaunchdTopLevel(res.stdout) : null);
    }
    launchd.push({ label, output: launchdCache.get(label) ?? null });
  }

  // 2. Build exact label <-> PID ownership maps from the same launchd collection.
  const pidByLabel = new Map<string, number>();
  const labelsByPid = new Map<number, Set<string>>();
  for (const [label, output] of launchdCache) {
    if (output === null) continue;
    const pid = parseLaunchdPid(output);
    if (pid === null) continue;
    pidByLabel.set(label, pid);
    let set = labelsByPid.get(pid);
    if (!set) {
      set = new Set<string>();
      labelsByPid.set(pid, set);
    }
    set.add(label);
  }

  // 3. Probe configured TCP listening ports via read-only lsof and map ownership strictly by PID.
  const ports: PortObservation[] = [];
  for (const [rawPort, ownerLabel] of Object.entries(config.ports)) {
    const port = parseValidPort(rawPort);
    if (port === null) {
      ports.push({ status: "unknown", port: 0, reason: "invalid port" });
      continue;
    }
    if (!isValidLabel(ownerLabel)) {
      ports.push({ status: "unknown", port, reason: "invalid owner label" });
      continue;
    }
    if (launchdCache.get(ownerLabel) === undefined || launchdCache.get(ownerLabel) === null) {
      ports.push({ status: "unknown", port, reason: "owner launchd probe unavailable" });
      continue;
    }

    // Verify the expected owner's PID is uniquely established before accepting any lsof
    // outcome (including an empty no-match), so missing/shared PIDs always remain unknown.
    const ownerPid = pidByLabel.get(ownerLabel);
    if (ownerPid === undefined) {
      ports.push({ status: "unknown", port, reason: "owner launchd pid missing" });
      continue;
    }
    if ((labelsByPid.get(ownerPid)?.size ?? 0) > 1) {
      ports.push({ status: "unknown", port, reason: "ambiguous owner pid" });
      continue;
    }

    const res = await safeRun(run, {
      command: "lsof",
      args: ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-F", "pfn"],
      timeoutMs,
      maxOutputBytes,
    });
    if (res.timedOut) {
      ports.push({
        status: "unknown",
        port,
        reason: res.exitedBeforeTimeout ? "lsof exited but its output pipe stayed open" : "lsof timed out",
      });
      continue;
    }
    if (res.failed) { ports.push({ status: "unknown", port, reason: "lsof stream read failed" }); continue; }
    if (res.error) { ports.push({ status: "unknown", port, reason: "lsof execution failed" }); continue; }
    if (res.truncated || !withinByteLimit(res, maxOutputBytes)) {
      ports.push({ status: "unknown", port, reason: "lsof output exceeded limit" });
      continue;
    }
    if (res.stderr.trim().length > 0) {
      ports.push({ status: "unknown", port, reason: "lsof reported error" });
      continue;
    }
    if (res.exitCode === 1 && res.stdout.trim().length === 0) {
      ports.push({ status: "complete", probe: { port, listeners: [] } });
      continue;
    }
    if (res.exitCode !== 0) {
      ports.push({ status: "unknown", port, reason: `lsof exited ${res.exitCode ?? "null"}` });
      continue;
    }
    if (res.stdout.trim().length === 0) {
      ports.push({ status: "complete", probe: { port, listeners: [] } });
      continue;
    }

    const parsed = parseLsofFields(res.stdout, port);
    if (!parsed) {
      ports.push({ status: "unknown", port, reason: "malformed lsof output" });
      continue;
    }

    const listeners: string[] = [];
    let ambiguous = false;
    for (const { pid, socket } of parsed) {
      const owners = labelsByPid.get(pid);
      if (owners && owners.size > 1) {
        ambiguous = true;
        break;
      }
      const proto = formatProtocolTag(socket);
      if (owners && owners.size === 1) {
        const [matched] = owners;
        listeners.push(`${matched} pid=${pid}${proto}`);
      } else {
        listeners.push(`pid=${pid}${proto}`);
      }
    }
    if (ambiguous) {
      ports.push({ status: "unknown", port, reason: "ambiguous listener pid" });
      continue;
    }
    ports.push({ status: "complete", probe: { port, listeners } });
  }

  return { launchd, ports };
}
