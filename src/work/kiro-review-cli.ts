/**
 * Text-only Kiro review through the plain `kiro-cli` (#1466).
 *
 * The pull request text and diff are untrusted, so the session runs with an operator-installed agent that has no
 * tools, in an empty directory the host owns, with workspace trust off and no tool trusted. The host checks the
 * effective agent spec before every run, passes the bounded diff in the prompt, reads the final answer from the
 * JSON event stream and posts it. A tool call, a permission request, a missing final answer or a malformed stream
 * is never a verdict.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { WorkOrderCredits } from "./order-queue";
import {
  defaultIsProcessGroupAlive,
  defaultSpawnProcess,
  ensureProcessTreeDead,
  KIRO_DEFAULT_KILL_GRACE_MS,
  KIRO_MAX_OUTPUT_BYTES,
  readBoundedStream,
  scrubKiroText,
  type KiroChildProcess,
  type KiroProcessSpawner,
} from "./adapter-kiro";

export const KIRO_REVIEW_MAX_ANSWER_CHARS = 64 * 1024;
const AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SAFE_ENV_KEYS = ["PATH", "LANG", "LC_ALL", "TERM"] as const;

export type AgentCheck = { ok: true } | { ok: false; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function emptyOrAbsent(spec: Record<string, unknown>, key: string): boolean {
  const value = spec[key];
  if (value === undefined) return true;
  if (Array.isArray(value)) return value.length === 0;
  return isRecord(value) && Object.keys(value).length === 0;
}

/**
 * Checks the effective agent spec: a global agent file with no tools, no MCP servers, hooks, resources or powers,
 * that no agent file of the same name in the (empty) working directory shadows. Anything else is refused.
 */
export function verifyTextOnlyAgent(
  agent: string,
  opts: { home?: string; cwd: string },
): AgentCheck {
  if (!AGENT_NAME.test(agent)) return { ok: false, reason: "kiro review agent name is not valid" };
  const home = opts.home ?? (process.env.HOME || homedir());
  const file = join(home, ".kiro", "agents", `${agent}.json`);
  let spec: unknown;
  try {
    spec = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { ok: false, reason: "kiro review agent spec is missing or unreadable" };
  }
  if (!isRecord(spec)) return { ok: false, reason: "kiro review agent spec is not an object" };
  if (typeof spec.name === "string" && spec.name !== agent) {
    return { ok: false, reason: "kiro review agent spec names a different agent" };
  }
  if (!Array.isArray(spec.tools) || spec.tools.length !== 0) {
    return { ok: false, reason: "kiro review agent has tools" };
  }
  for (const key of ["allowedTools", "mcpServers", "hooks", "toolsSettings", "resources", "toolAliases"]) {
    if (!emptyOrAbsent(spec, key)) return { ok: false, reason: `kiro review agent sets ${key}` };
  }
  if (spec.includeMcpJson !== false) return { ok: false, reason: "kiro review agent must set includeMcpJson to false" };
  if (spec.includePowers !== false) return { ok: false, reason: "kiro review agent must set includePowers to false" };
  // The working directory is empty and host-owned: nothing in it can shadow the agent or add configuration.
  try {
    if (readdirSync(opts.cwd).length !== 0) return { ok: false, reason: "kiro review directory is not empty" };
  } catch {
    return { ok: false, reason: "kiro review directory is unreadable" };
  }
  if (existsSync(join(opts.cwd, ".kiro"))) return { ok: false, reason: "kiro review agent is shadowed" };
  return { ok: true };
}

function creditNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Credits the end-of-turn event reports (`credits`, `usage.credits` or `cost.credits`), or "unreported". */
function reportedCredits(data: Record<string, unknown>): WorkOrderCredits {
  for (const source of [data, data.usage, data.cost]) {
    if (!isRecord(source)) continue;
    const credits = creditNumber(source.credits);
    if (credits !== null) return credits;
  }
  return "unreported";
}

export type ReviewStream =
  | { ok: true; answer: string; credits: WorkOrderCredits }
  | { ok: false; kind: "tool" | "ask" | "agent" | "malformed" | "missing"; reason: string };

/** The agent kiro says is selected, when the event is a config update that names it. */
function selectedMode(update: Record<string, unknown>): string | undefined {
  if (update.sessionUpdate !== "config_option_update" || !Array.isArray(update.configOptions)) return undefined;
  for (const option of update.configOptions) {
    if (isRecord(option) && option.id === "mode" && typeof option.currentValue === "string") return option.currentValue;
  }
  return undefined;
}

/**
 * Reads the events of `kiro-cli chat --v3 --output-format stream-json`: one `{ type, data }` object per line, as
 * captured from kiro-cli 3.11.1. The answer is the agent message text of `sessionUpdate` events, line breaks kept,
 * and it counts only while the selected mode is the verified agent: the default mode has tools and reads files even
 * with `--trust-tools=`. A tool call, a permission request, another agent, a run error, a line that is not a JSON
 * event, an empty or too long answer and a stream without a successful end of turn are never a verdict.
 */
export function parseKiroReviewStream(stdout: string, agent: string, maxChars = KIRO_REVIEW_MAX_ANSWER_CHARS): ReviewStream {
  let answer = "";
  let ended = false;
  let mode: string | undefined;
  let credits: WorkOrderCredits = "unreported";
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return { ok: false, kind: "malformed", reason: "kiro stream holds a line that is not JSON" };
    }
    if (!isRecord(event) || typeof event.type !== "string") {
      return { ok: false, kind: "malformed", reason: "kiro stream holds a line that is not an event" };
    }
    const data = isRecord(event.data) ? event.data : {};
    const update = isRecord(data.update) ? data.update : undefined;
    const kind = typeof update?.sessionUpdate === "string" ? update.sessionUpdate : "";
    if (/permission/i.test(event.type) || /permission/i.test(kind)) {
      return { ok: false, kind: "ask", reason: "kiro asked for permission" };
    }
    if (/tool/i.test(event.type) || /tool/i.test(kind)) {
      return { ok: false, kind: "tool", reason: "kiro called a tool" };
    }
    if (event.type === "runError") {
      const message = typeof data.message === "string" ? scrubKiroText(data.message).slice(0, 160) : "";
      return { ok: false, kind: "missing", reason: `kiro run failed${message ? `: ${message}` : ""}` };
    }
    if (update) mode = selectedMode(update) ?? mode;
    if (kind === "agent_message_chunk" && isRecord(update?.content)) {
      const content = update.content;
      if (content.type === "text" && typeof content.text === "string") {
        if (mode !== agent) return { ok: false, kind: "agent", reason: "kiro did not answer as the verified agent" };
        answer += content.text;
      }
    }
    if (event.type === "runFinished") {
      credits = reportedCredits(data);
      if (data.status !== "success" || data.stopReason !== "end_turn") {
        return { ok: false, kind: "missing", reason: `kiro stopped with ${String(data.stopReason ?? data.status).slice(0, 40)}` };
      }
      ended = true;
    }
    if (answer.length > maxChars) return { ok: false, kind: "malformed", reason: "kiro answer is too long" };
  }
  if (!ended) return { ok: false, kind: "missing", reason: "kiro stream has no end of turn" };
  if (answer.trim() === "") return { ok: false, kind: "missing", reason: "kiro gave no final answer" };
  return { ok: true, answer, credits };
}

export type KiroReviewRun =
  | { kind: "answer"; text: string; credits: WorkOrderCredits }
  | { kind: "deadline" }
  | { kind: "interrupted" }
  | { kind: "no-verdict"; reason: string; unsafe: boolean }
  | { kind: "unproven"; reason: string };

/** The environment of the child: no token of any kind, the real home so the global agent and sign-in are found. */
export function kiroReviewEnv(parent: Readonly<Record<string, string | undefined>>, home: string, tmp: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_ENV_KEYS) {
    const value = parent[key];
    if (value !== undefined) env[key] = value;
  }
  env.HOME = home;
  env.TMPDIR = tmp;
  return env;
}

/** The argument list of the run; the prompt is the last argument. */
export function kiroReviewArgv(binary: string, agent: string, prompt: string): string[] {
  return [
    binary, "chat", "--v3", "--workspace-trust=untrusted", "--agent", agent, "--trust-tools=",
    "--output-format", "stream-json", prompt,
  ];
}

/**
 * Runs one text-only review. `dir` is a directory the host owns; each run gets a new empty working directory and a
 * separate temporary directory under it, because kiro writes logs into its temporary directory. The tree of the child is known to have
 * stopped before this returns, except for the `unproven` result.
 */
export async function runKiroReview(input: {
  binary: string;
  agent: string;
  prompt: string;
  dir: string;
  home?: string;
  deadlineMs: number;
  signal: AbortSignal;
  spawnProcess?: KiroProcessSpawner;
  isProcessGroupAlive?: (pid: number) => boolean;
  killGraceMs?: number;
}): Promise<KiroReviewRun> {
  mkdirSync(input.dir, { recursive: true, mode: 0o700 });
  const runDir = mkdtempSync(join(input.dir, "run-"));
  const cwd = join(runDir, "cwd");
  const tmp = join(runDir, "tmp");
  mkdirSync(cwd, { mode: 0o700 });
  mkdirSync(tmp, { mode: 0o700 });
  const home = input.home ?? (process.env.HOME || homedir());
  const checked = verifyTextOnlyAgent(input.agent, { home, cwd });
  if (!checked.ok) return { kind: "no-verdict", reason: checked.reason, unsafe: true };
  if (input.signal.aborted) return { kind: "interrupted" };

  const spawn = input.spawnProcess ?? defaultSpawnProcess;
  const isAlive = input.isProcessGroupAlive ?? defaultIsProcessGroupAlive;
  const grace = input.killGraceMs ?? KIRO_DEFAULT_KILL_GRACE_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stop = new Promise<"interrupted" | "deadline">((resolve) => {
    onAbort = () => resolve("interrupted");
    input.signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => resolve("deadline"), Math.max(1, input.deadlineMs));
  });
  let child: KiroChildProcess | undefined;
  // The run directory is removed only once no child can still be writing to it.
  let stopped = true;
  try {
    try {
      child = spawn({
        argv: kiroReviewArgv(input.binary, input.agent, input.prompt),
        cwd,
        env: kiroReviewEnv(process.env, home, tmp),
      });
    } catch (error) {
      return { kind: "no-verdict", reason: scrubKiroText(error instanceof Error ? error.message : String(error)).slice(0, 300), unsafe: false };
    }
    stopped = false;
    const stdoutP = readBoundedStream(child.stdout, KIRO_MAX_OUTPUT_BYTES);
    const stderrP = readBoundedStream(child.stderr, 4096);
    const first = await Promise.race([
      child.exited.then((code) => ({ kind: "exited" as const, code })),
      stop.then((cause) => ({ kind: "stopped" as const, cause })),
    ]);
    if (first.kind === "stopped") {
      const dead = await ensureProcessTreeDead(child, isAlive, grace, true);
      await Promise.allSettled([stdoutP, stderrP]);
      stopped = dead;
      if (!dead) return { kind: "unproven", reason: "kiro-process-tree-alive" };
      return { kind: first.cause };
    }
    const dead = await ensureProcessTreeDead(child, isAlive, grace, false);
    const [stdout, stderr] = await Promise.all([stdoutP, stderrP]);
    stopped = dead;
    if (!dead) return { kind: "unproven", reason: "kiro child process tree remained alive after exit" };
    const parsed = parseKiroReviewStream(stdout, input.agent);
    if (!parsed.ok) {
      const tail = scrubKiroText(stderr.trim()).slice(0, 200);
      return {
        kind: "no-verdict",
        reason: tail && parsed.kind === "missing" ? `${parsed.reason}: ${tail}` : parsed.reason,
        unsafe: parsed.kind === "tool" || parsed.kind === "ask" || parsed.kind === "agent",
      };
    }
    if (first.code !== 0) return { kind: "no-verdict", reason: `kiro exited with code ${first.code}`, unsafe: false };
    return { kind: "answer", text: parsed.answer, credits: parsed.credits };
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) input.signal.removeEventListener("abort", onAbort);
    if (stopped) rmSync(runDir, { recursive: true, force: true });
  }
}
