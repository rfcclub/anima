/**
 * Text-only Kiro review through the plain `kiro-cli` (#1466).
 *
 * The pull request text and diff are untrusted, so the session runs with an operator-installed agent that has no
 * tools, in an empty directory the host owns, with workspace trust off and no tool trusted. The host checks the
 * effective agent spec before every run, passes the bounded diff in the prompt, reads the final answer from the
 * JSON event stream and posts it. A tool call, a permission request, a missing final answer or a malformed stream
 * is never a verdict.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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

export type ReviewStream =
  | { ok: true; answer: string }
  | { ok: false; kind: "tool" | "ask" | "malformed" | "missing"; reason: string };

const TOOL_UPDATES = new Set(["tool_call", "tool_call_update"]);

/**
 * Reads the ACP events of `--output-format stream-json`: one JSON object per line. The answer is the agent message
 * text, line breaks kept. A tool call or a permission request ends the parse with no verdict; so does a line that
 * is not a JSON object, an answer that is empty or too long, and a stream without a normal end of turn.
 */
export function parseKiroReviewStream(stdout: string, maxChars = KIRO_REVIEW_MAX_ANSWER_CHARS): ReviewStream {
  let answer = "";
  let ended = false;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return { ok: false, kind: "malformed", reason: "kiro stream holds a line that is not JSON" };
    }
    if (!isRecord(event)) return { ok: false, kind: "malformed", reason: "kiro stream holds a line that is not an object" };
    const method = typeof event.method === "string" ? event.method : "";
    if (/request_permission|permission/i.test(method)) {
      return { ok: false, kind: "ask", reason: "kiro asked for permission" };
    }
    const params = isRecord(event.params) ? event.params : undefined;
    const update = isRecord(params?.update) ? params.update : isRecord(event.update) ? event.update : undefined;
    const kind = typeof update?.sessionUpdate === "string" ? update.sessionUpdate : "";
    if (TOOL_UPDATES.has(kind) || /^tool/i.test(kind)) {
      return { ok: false, kind: "tool", reason: "kiro called a tool" };
    }
    if (kind === "agent_message_chunk" && isRecord(update?.content)) {
      const content = update.content;
      if (content.type === "text" && typeof content.text === "string") answer += content.text;
    }
    const result = isRecord(event.result) ? event.result : undefined;
    if (typeof result?.stopReason === "string") {
      if (result.stopReason !== "end_turn") {
        return { ok: false, kind: "missing", reason: `kiro stopped with ${result.stopReason.slice(0, 40)}` };
      }
      ended = true;
    }
    if (event.error !== undefined && event.error !== null) {
      return { ok: false, kind: "missing", reason: "kiro stream reported an error" };
    }
    if (answer.length > maxChars) return { ok: false, kind: "malformed", reason: "kiro answer is too long" };
  }
  if (!ended) return { ok: false, kind: "missing", reason: "kiro stream has no end of turn" };
  if (answer.trim() === "") return { ok: false, kind: "missing", reason: "kiro gave no final answer" };
  return { ok: true, answer };
}

export type KiroReviewRun =
  | { kind: "answer"; text: string }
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
 * Runs one text-only review. `dir` is an empty directory the host owns. The tree of the child is known to have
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
  const home = input.home ?? (process.env.HOME || homedir());
  const checked = verifyTextOnlyAgent(input.agent, { home, cwd: input.dir });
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
  try {
    try {
      child = spawn({
        argv: kiroReviewArgv(input.binary, input.agent, input.prompt),
        cwd: input.dir,
        env: kiroReviewEnv(process.env, home, input.dir),
      });
    } catch (error) {
      return { kind: "no-verdict", reason: scrubKiroText(error instanceof Error ? error.message : String(error)).slice(0, 300), unsafe: false };
    }
    const stdoutP = readBoundedStream(child.stdout, KIRO_MAX_OUTPUT_BYTES);
    const stderrP = readBoundedStream(child.stderr, 4096);
    const first = await Promise.race([
      child.exited.then((code) => ({ kind: "exited" as const, code })),
      stop.then((cause) => ({ kind: "stopped" as const, cause })),
    ]);
    if (first.kind === "stopped") {
      const dead = await ensureProcessTreeDead(child, isAlive, grace, true);
      await Promise.allSettled([stdoutP, stderrP]);
      if (!dead) return { kind: "unproven", reason: "kiro-process-tree-alive" };
      return { kind: first.cause };
    }
    const dead = await ensureProcessTreeDead(child, isAlive, grace, false);
    const [stdout, stderr] = await Promise.all([stdoutP, stderrP]);
    if (!dead) return { kind: "unproven", reason: "kiro child process tree remained alive after exit" };
    const parsed = parseKiroReviewStream(stdout);
    if (!parsed.ok) {
      const tail = scrubKiroText(stderr.trim()).slice(0, 200);
      return {
        kind: "no-verdict",
        reason: tail && parsed.kind === "missing" ? `${parsed.reason}: ${tail}` : parsed.reason,
        unsafe: parsed.kind === "tool" || parsed.kind === "ask",
      };
    }
    if (first.code !== 0) return { kind: "no-verdict", reason: `kiro exited with code ${first.code}`, unsafe: false };
    return { kind: "answer", text: parsed.answer };
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) input.signal.removeEventListener("abort", onAbort);
  }
}
