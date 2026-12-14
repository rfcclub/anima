/**
 * First-class `low` CLI backend for ANIMA Pair mode (rfcclub/anima#275).
 *
 * Wraps `low --serve -m <provider>:<model> --effort <level>` with `--send --json`,
 * `--session <id>` continuity, `--protect <path>...` enforcement, control commands
 * (`/steer`, `/abort`, `/status`), and strict secret env isolation via `sanitizedEnv`.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sanitizedEnv } from "../work/sandbox";
import { killWithEscalation } from "./process";
import type {
  PairBackend,
  PairBackendResult,
  PairBackendRunOptions,
  PairReportState,
} from "./types";

const LOW_EXIT_MAP: Record<number, PairReportState> = {
  0: "done",
  1: "not_verified",
  3: "error",
  4: "question",
  5: "stopped_short",
};

const QUOTA_PATTERN = /\b(429|quota|rate[- ]?limit|too many requests|exhausted)\b/i;

export function mapLowExitCode(code: number | null | undefined): PairReportState {
  if (typeof code !== "number") return "error";
  return LOW_EXIT_MAP[code] ?? "error";
}

export interface LowBackendConfig {
  /** Path or name of the `low` executable. Defaults to `"low"`. */
  binary?: string;
  /** Optional prefix arguments inserted right after `binary` (useful for script runners). */
  baseArgs?: string[];
  /** Parent environment keys explicitly allowed through `sanitizedEnv`. */
  defaultAllowEnv?: string[];
  /** Explicit key/value pairs always injected into the worker environment. */
  defaultEnv?: Record<string, string>;
  /** Parent environment source (defaults to `process.env`). */
  parentEnv?: Record<string, string | undefined>;
  /** Maximum time in ms to wait for control commands (`/steer`, `/abort`, `/status`). Defaults to 5000. */
  controlTimeoutMs?: number;
  /** Injectable clock for activity timestamps. */
  now?: () => number;
}

interface ParsedLowOutput {
  sessionId?: string;
  summary?: string;
  question?: string;
  error?: string;
  quotaOrRateLimited?: boolean;
  claimedVerified?: boolean;
}

export function buildLowEnv(
  parentEnv: Record<string, string | undefined>,
  paths: { home: string; tmp: string },
  allowEnv: string[] = [],
  explicitEnv: Record<string, string> = {},
): Record<string, string> {
  const env = sanitizedEnv(parentEnv, paths);
  for (const key of allowEnv) {
    const value = parentEnv[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(explicitEnv)) {
    env[key] = value;
  }
  return env;
}

function extractSessionIdFromLine(line: string): string | undefined {
  const text = line.trim();
  if (!text.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (typeof parsed.sessionId === "string" && parsed.sessionId) return parsed.sessionId;
    if (typeof parsed.session_id === "string" && parsed.session_id) return parsed.session_id;
  } catch {
    // Incomplete or non-JSON line.
  }
  return undefined;
}

function parseLowJsonOutput(stdout: string): ParsedLowOutput {
  const trimmed = stdout.trim();
  if (!trimmed) return {};
  const candidates = [trimmed, ...trimmed.split("\n").map((l) => l.trim()).reverse()];
  for (const text of candidates) {
    if (!text.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const sessionId =
        typeof parsed.sessionId === "string"
          ? parsed.sessionId
          : typeof parsed.session_id === "string"
            ? parsed.session_id
            : undefined;
      const summary =
        typeof parsed.summary === "string"
          ? parsed.summary
          : typeof parsed.message === "string"
            ? parsed.message
            : undefined;
      const question = typeof parsed.question === "string" ? parsed.question : undefined;
      const error = typeof parsed.error === "string" ? parsed.error : undefined;
      const quotaOrRateLimited =
        typeof parsed.quotaOrRateLimited === "boolean"
          ? parsed.quotaOrRateLimited
          : typeof parsed.rateLimited === "boolean"
            ? parsed.rateLimited
            : undefined;
      const claimedVerified =
        typeof parsed.claimedVerified === "boolean"
          ? parsed.claimedVerified
          : typeof parsed.verified === "boolean"
            ? parsed.verified
            : undefined;
      return { sessionId, summary, question, error, quotaOrRateLimited, claimedVerified };
    } catch {
      // Try earlier lines if trailing text was not JSON.
    }
  }
  return {};
}

async function readStreamWithActivity(
  stream: ReadableStream<Uint8Array> | null,
  onChunk?: (text: string) => void,
): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let output = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      output += text;
      if (text.length > 0) onChunk?.(text);
    }
    output += decoder.decode();
  } catch {
    // Stream closed on abort/kill.
  } finally {
    reader.releaseLock();
  }
  return output;
}

function createIsolatedRunDirs(): { root: string; home: string; tmp: string } {
  const root = mkdtempSync(join(tmpdir(), "anima-pair-low-"));
  const home = join(root, "home");
  const tmp = join(root, "tmp");
  mkdirSync(home, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  return { root, home, tmp };
}

export function createLowBackend(config: LowBackendConfig = {}): PairBackend {
  const binary = config.binary ?? "low";
  const baseArgs = config.baseArgs ?? [];
  const defaultAllowEnv = config.defaultAllowEnv ?? [];
  const defaultEnv = config.defaultEnv ?? {};
  const controlTimeoutMs = config.controlTimeoutMs ?? 5_000;
  const now = config.now ?? (() => Date.now());

  let activeChild: ReturnType<typeof Bun.spawn> | null = null;

  function buildControlArgs(sessionId: string, command: string): string[] {
    const args = [binary, ...baseArgs];
    if (sessionId) {
      args.push("--session", sessionId);
    }
    args.push("--send", "--json", command);
    return args;
  }

  async function runControlCommand(sessionId: string, command: string, cwd: string): Promise<string> {
    const dirs = createIsolatedRunDirs();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killPromise: Promise<void> | undefined;
    try {
      const env = buildLowEnv(
        config.parentEnv ?? process.env,
        { home: dirs.home, tmp: dirs.tmp },
        defaultAllowEnv,
        defaultEnv,
      );
      const child = Bun.spawn(buildControlArgs(sessionId, command), {
        cwd,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      let timedOut = false;
      if (controlTimeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          killPromise = killWithEscalation(child);
        }, controlTimeoutMs);
      }
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (killPromise) await killPromise;
      if (timedOut) {
        throw new Error(`low control command "${command}" timed out after ${controlTimeoutMs}ms`);
      }
      if (exitCode !== 0) {
        const detail = stderr.trim() || stdout.trim();
        throw new Error(
          `low control command "${command}" failed with exit code ${exitCode}${detail ? `: ${detail}` : ""}`,
        );
      }
      return stdout.trim();
    } finally {
      if (timer) clearTimeout(timer);
      rmSync(dirs.root, { recursive: true, force: true });
    }
  }

  return {
    kind: "low",

    async run(options: PairBackendRunOptions): Promise<PairBackendResult> {
      const dirs = createIsolatedRunDirs();
      const allowEnv = [...defaultAllowEnv, ...(options.allowEnv ?? [])];
      const explicitEnv = { ...defaultEnv, ...(options.env ?? {}) };
      const env = buildLowEnv(
        config.parentEnv ?? process.env,
        { home: dirs.home, tmp: dirs.tmp },
        allowEnv,
        explicitEnv,
      );

      const argv = [
        binary,
        ...baseArgs,
        "--serve",
        "-m",
        `${options.candidate.provider}:${options.candidate.model}`,
      ];
      if (options.candidate.effort) {
        argv.push("--effort", options.candidate.effort);
      }
      if (options.sessionId) {
        argv.push("--session", options.sessionId);
      }
      for (const protectedPath of options.protect ?? []) {
        argv.push("--protect", protectedPath);
      }
      argv.push("--send", "--json", options.prompt);

      let aborted = false;
      let abortKillPromise: Promise<void> | undefined;
      const onAbort = () => {
        aborted = true;
        if (activeChild) {
          abortKillPromise = killWithEscalation(activeChild);
        }
      };

      let reportedSessionId: string | undefined;
      const reportSession = (id: string | undefined) => {
        if (id && id !== reportedSessionId) {
          reportedSessionId = id;
          options.onSession?.(id);
        }
      };

      try {
        if (options.signal?.aborted) {
          return {
            state: "error",
            sessionId: options.sessionId ?? `low-${options.taskId}`,
            summary: "Worker aborted before start",
            error: "aborted",
          };
        }

        if (options.sessionId) {
          reportSession(options.sessionId);
        }

        const child = Bun.spawn(argv, {
          cwd: options.cwd,
          env,
          stdout: "pipe",
          stderr: "pipe",
        });
        activeChild = child;
        options.onActivity?.(now(), "spawned");

        if (options.signal) {
          options.signal.addEventListener("abort", onAbort, { once: true });
        }

        let stdoutLineBuf = "";
        const [stdout, stderr, exitCode] = await Promise.all([
          readStreamWithActivity(child.stdout as ReadableStream<Uint8Array> | null, (chunk) => {
            options.onActivity?.(now(), chunk.slice(0, 120));
            stdoutLineBuf += chunk;
            let nl = stdoutLineBuf.indexOf("\n");
            while (nl >= 0) {
              const line = stdoutLineBuf.slice(0, nl);
              stdoutLineBuf = stdoutLineBuf.slice(nl + 1);
              reportSession(extractSessionIdFromLine(line));
              nl = stdoutLineBuf.indexOf("\n");
            }
          }),
          readStreamWithActivity(child.stderr as ReadableStream<Uint8Array> | null, (chunk) => {
            options.onActivity?.(now(), chunk.slice(0, 120));
          }),
          child.exited,
        ]);
        if (abortKillPromise) await abortKillPromise;
        if (stdoutLineBuf.trim()) {
          reportSession(extractSessionIdFromLine(stdoutLineBuf));
        }

        const parsed = parseLowJsonOutput(stdout);
        const state: PairReportState = aborted ? "error" : mapLowExitCode(exitCode);
        const sessionId = parsed.sessionId ?? reportedSessionId ?? options.sessionId ?? `low-${options.taskId}`;
        reportSession(sessionId);
        const summary =
          parsed.summary ??
          (aborted
            ? "Worker aborted"
            : stdout.trim() || stderr.trim() || `low exited with code ${exitCode}`);
        const errorText = parsed.error ?? (state === "error" ? (aborted ? "aborted" : stderr.trim() || summary) : undefined);
        const quotaOrRateLimited =
          parsed.quotaOrRateLimited ??
          (state === "error" && QUOTA_PATTERN.test(`${errorText ?? ""} ${summary} ${stderr}`));

        return {
          state,
          sessionId,
          summary,
          ...(parsed.question ? { question: parsed.question } : {}),
          exitCode,
          ...(errorText ? { error: errorText } : {}),
          ...(quotaOrRateLimited ? { quotaOrRateLimited } : {}),
          ...(parsed.claimedVerified !== undefined ? { claimedVerified: parsed.claimedVerified } : {}),
          rawOutput: stdout,
        };
      } finally {
        if (options.signal) {
          options.signal.removeEventListener("abort", onAbort);
        }
        activeChild = null;
        rmSync(dirs.root, { recursive: true, force: true });
      }
    },

    async steer(sessionId: string, message: string, cwd: string): Promise<void> {
      await runControlCommand(sessionId, `/steer ${message}`, cwd);
    },

    async abort(sessionId: string, cwd: string): Promise<void> {
      const target = activeChild;
      try {
        await runControlCommand(sessionId, "/abort", cwd);
      } catch {
        // Control command failed or timed out; still escalate kill on activeChild.
      } finally {
        if (target) {
          await killWithEscalation(target);
        }
      }
    },

    async status(sessionId: string, cwd: string): Promise<string> {
      return await runControlCommand(sessionId, "/status", cwd);
    },
  };
}
