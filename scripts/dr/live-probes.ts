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
  truncated?: boolean;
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

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const VALID_LABEL_RE = /^[A-Za-z0-9._-]{1,255}$/;
const VALID_PORT_RE = /^\d+$/;
const LAUNCHD_PID_RE = /^\s*pid\s*=\s*(\d+)\s*$/m;
const KNOWN_LSOF_FIELDS = new Set(["c", "f", "t", "P", "T"]);

function isValidLabel(label: string): boolean {
  return VALID_LABEL_RE.test(label) && !label.includes("..");
}

function parseValidPort(raw: string): number | null {
  if (!VALID_PORT_RE.test(raw)) return null;
  const port = Number(raw);
  return Number.isSafeInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function parseLaunchdPid(output: string): number | null {
  const match = LAUNCHD_PID_RE.exec(output);
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

async function readBoundedStream(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  onOverflow: () => void,
): Promise<{ text: string; truncated: boolean }> {
  if (!stream) return { text: "", truncated: false };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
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
    // Process killed on timeout or overflow; caller inspects flags.
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(merged), truncated };
}

/** Read-only Bun subprocess runner (no shell, enforced deadline and output byte cap). */
export function createBunCommandRunner(): CommandRunner {
  return async (req: CommandRequest): Promise<CommandResult> => {
    let timedOut = false;
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn([req.command, ...req.args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    } catch {
      return { exitCode: null, stdout: "", stderr: "", error: "spawn failed" };
    }
    const kill = () => {
      try { proc.kill(); } catch { /* already exited */ }
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, req.timeoutMs);
    try {
      const [out, err, exitCode] = await Promise.all([
        readBoundedStream(proc.stdout as ReadableStream<Uint8Array> | null, req.maxOutputBytes, kill),
        readBoundedStream(proc.stderr as ReadableStream<Uint8Array> | null, req.maxOutputBytes, kill),
        proc.exited,
      ]);
      return {
        exitCode: timedOut ? null : exitCode,
        stdout: out.text,
        stderr: err.text,
        timedOut,
        truncated: out.truncated || err.truncated,
      };
    } finally {
      clearTimeout(timer);
    }
  };
}

interface ParsedListener {
  pid: number;
  socket: string;
}

function parseLsofFields(stdout: string): ParsedListener[] | null {
  const lines = stdout.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length === 0) return [];
  const records: ParsedListener[] = [];
  let currentPid: number | null = null;
  let currentHasSocket = false;

  for (const line of lines) {
    const tag = line[0]!;
    const value = line.slice(1);
    if (tag === "p") {
      if (currentPid !== null && !currentHasSocket) return null;
      if (!/^\d+$/.test(value)) return null;
      const pid = Number(value);
      if (!Number.isSafeInteger(pid) || pid <= 0) return null;
      currentPid = pid;
      currentHasSocket = false;
    } else if (tag === "n") {
      if (currentPid === null || value.length === 0 || !value.includes(":")) return null;
      records.push({ pid: currentPid, socket: value });
      currentHasSocket = true;
    } else if (KNOWN_LSOF_FIELDS.has(tag)) {
      if (currentPid === null || value.length === 0) return null;
    } else {
      return null;
    }
  }
  if (currentPid !== null && !currentHasSocket) return null;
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

/**
 * Collect read-only launchd and TCP listening port observations for configured jobs and ports.
 *
 * Distinguishing lsof no-match from failure:
 * On macOS/Unix, `lsof -nP -iTCP:<port> -sTCP:LISTEN -F pcn` exits with code 1 both when no
 * matching listener exists and on errors (e.g. permission denied or invalid flags). A clean
 * no-match is accepted ONLY when exitCode is 1 (or 0) with empty stdout, empty stderr, and no
 * timeout, truncation, or execution error. Any stderr, other exit code, timeout, truncation,
 * or unparseable output yields `unknown` with a bounded non-sensitive reason.
 */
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
      const valid = !res.error && !res.timedOut && !res.truncated
        && res.exitCode === 0 && withinByteLimit(res, maxOutputBytes);
      launchdCache.set(label, valid ? res.stdout : null);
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

    const res = await safeRun(run, {
      command: "lsof",
      args: ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-F", "pcn"],
      timeoutMs,
      maxOutputBytes,
    });
    if (res.timedOut) { ports.push({ status: "unknown", port, reason: "lsof timed out" }); continue; }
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

    const parsed = parseLsofFields(res.stdout);
    if (!parsed) {
      ports.push({ status: "unknown", port, reason: "malformed lsof output" });
      continue;
    }

    const ownerPid = pidByLabel.get(ownerLabel);
    if (ownerPid === undefined) {
      ports.push({ status: "unknown", port, reason: "owner launchd pid missing" });
      continue;
    }
    if ((labelsByPid.get(ownerPid)?.size ?? 0) > 1) {
      ports.push({ status: "unknown", port, reason: "ambiguous owner pid" });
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
