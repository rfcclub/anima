import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { animaPaths } from "../core/paths";
import { promises as dns } from "node:dns";
import type { ProviderToolCall } from "../providers/interface";
import { runMeshTool } from "../mesh-a2a/agent-tools";
import type { AgentMemoryStore, MemoryScope } from "../memory/contract";
import { isMemoryScope } from "../memory/scope";
import type { AnimaEntityStore } from "../memory/anima-entity-store";
import {
  guardAgentWrites,
  InvalidMemoryScopeError,
  lockedScopeFor,
  lockedScopeOf,
  MemoryScopeViolationError,
  ScopedMemoryStore,
  type ScopeReadable,
} from "../memory/scoped-store";
import type { ContextEngine } from "@anima/context-engine";
import { DEFAULT_POLICY_ENFORCE, type ToolPolicy } from "../config/types";
import { activateSkill, ACTIVATE_TOOL, type SkillCatalog } from "../skills/activation";
import { checkBroadScan, checkKillByName, checkPolicy, checkSecretsPath, type PolicyRule } from "./policy-enforcer";
import { handleWebChatTool } from "../web-chat/tool";
import type { WebChatClient } from "../web-chat/client";
import { currentToolBoundary, sandboxToolCommand } from "../web-chat/tool-boundary";
import { agentShellEnvironment, isolatedShellEnvironment } from "./agent-shell-env";
import { handleGithubTool } from "./github-app";
import { redactSecrets } from "../work/publish-secrets";
import { codeModeCall } from "./code-mode";
import { prepareBashSandbox } from "./bash-sandbox";

/** Default cap on one tool result; `ANIMA_TOOL_RESULT_MAX_CHARS` overrides it. */
export const DEFAULT_MAX_OUTPUT_CHARS = 16_000;
/** Room kept for the cut note inside the cap. */
const CUT_NOTE_RESERVE = 400;
/** Default limit for a bash or grep tool call; `ANIMA_TOOL_COMMAND_TIMEOUT_MS` overrides it. */
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
/** Time between SIGTERM and SIGKILL when a command is stopped at its limit. */
const KILL_GRACE_MS = 2_000;

export interface PolicyViolationRecord {
  event: "policy_violation";
  agent: string | undefined;
  tool: string;
  target: string;
  rule: PolicyRule;
  reason: string;
  mode: "warn" | "block";
}

/** One line per bash call, so a log reader can tell which agent ran which command. */
export interface ToolCommandRecord {
  event: "tool_command";
  agent: string | undefined;
  tool: "bash";
  cwd: string | undefined;
  /** The command with inline credentials masked, cut to MAX_LOGGED_COMMAND_CHARS. */
  command: string;
}

const MAX_LOGGED_COMMAND_CHARS = 500;

export interface BashProcessHandle {
  promise: Promise<{ output: string; timedOut: boolean; failed: boolean }>;
  kill: () => Promise<void>;
}

export interface BackgroundJobHooks {
  /** Run a bash command under chat background supervision; invokes onBackgroundStarted once if promoted. */
  runBash(input: {
    command: string;
    start: () => BashProcessHandle | { error: string };
    onBackgroundStarted?: () => void;
  }): Promise<string>;
  /** List active background jobs for this chat. */
  list(): string;
  /** Cancel a running background job by ID for this chat. */
  cancel(jobId: string): Promise<string>;
  /**
   * Take over a bash process another owner started (asynchronous tool calls, #1469). Returns the job id, or undefined when
   * the chat has no room or already runs that command.
   */
  adopt?(input: { command: string; handle: BashProcessHandle; startedAt: number }): string | undefined;
}

export interface ExecuteToolOptions {
  cwd?: string;
  sessionId?: string;
  signal?: AbortSignal;
  /** Trusted host injection; never a model argument. */
  webChatClient?: WebChatClient;
  agentName?: string;
  memoryStore?: AgentMemoryStore;
  contextEngine?: ContextEngine;
  /** The caller's tool policy. `null` is an explicit "no policy here" (e.g. ScopedExecutor has its own scope).
   *  Required so a new call site cannot silently skip enforcement. */
  policy: ToolPolicy | null;
  /** Receives one record per violation. Defaults to a single JSON line on console.warn. */
  logViolation?: (record: PolicyViolationRecord) => void;
  /** Receives one record per bash call. Defaults to a single JSON line on console.info. */
  logCommand?: (record: ToolCommandRecord) => void;
  /** Limit for a bash or grep call, after which the command and everything it started are stopped. */
  commandTimeoutMs?: number;
  /** The skills this turn served as catalog lines; only these can be activated. */
  skillCatalog?: SkillCatalog;
  /** Host-gated background job hooks; omitted when the surface keeps bash strictly foreground. */
  backgroundJobs?: BackgroundJobHooks;
  /** Invoked once when a bash call outlives the background threshold and yields the turn. */
  onBackgroundStarted?: () => void;
}

/** Option, then `ANIMA_TOOL_COMMAND_TIMEOUT_MS`, then the default; only a finite positive value counts. */
function commandTimeout(option: number | undefined): number {
  for (const value of [option, Number(process.env.ANIMA_TOOL_COMMAND_TIMEOUT_MS)]) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  }
  return DEFAULT_COMMAND_TIMEOUT_MS;
}

export function defaultLogViolation(record: PolicyViolationRecord): void {
  console.warn(JSON.stringify(record));
}

/** Words that mark a field, header or variable name as holding a credential. */
const CREDENTIAL_WORDS = new Set(["key", "apikey", "token", "secret", "password", "passwd", "pass", "pwd", "pw", "pin", "cookie", "credential", "credentials", "auth", "authorization", "bearer"]);

/** True when a name such as GITHUB_TOKEN, apiKey, x-auth-token or "password" holds a credential.
 *  Whole words only, so author, monkey, keyboard_layout or tokenizer stay readable. */
function isCredentialName(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/);
  // concatenated names (PGPASSWORD, DBPASSWORD, MYTOKEN) end with an unambiguous credential word
  return words.some((w) => CREDENTIAL_WORDS.has(w) || /(?:password|passwd|pass|pwd|token|secret|apikey)$/.test(w));
}

/** Mask credentials a command may carry inline before it reaches a log line. Common shapes only, not a guarantee. */
export function redactCommand(command: string): string {
  const masked = command
    // a JSON field ({"password":"..."}, {\"token\":\"...\"}, {"pin":1234})
    // values: a backslash-escaped string (inside a double-quoted shell word), a JSON string with escapes, or a bare scalar
    .replace(/(\\?"([A-Za-z0-9_-]+)\\?"\s*:\s*)(\\"(?:[^"\\]|\\\\\\"|\\[^"])*\\"|"(?:[^"\\]|\\.)*"|[^,}\s"'\\]+)/g, (m, head: string, name: string) =>
      isCredentialName(name) ? head + '"[redacted]"' : m)
    // a quoted header, masked up to its closing quote (Cookie: a=1; b=2)
    .replace(/(["'])([A-Za-z0-9_-]+)(\s*:\s*)[^"']*\1/g, (m, q: string, name: string, sep: string) =>
      isCredentialName(name) ? q + name + sep + "[redacted]" + q : m)
    // an unquoted header or key: value
    .replace(/(^|[\s"'])([A-Za-z0-9_-]+)(\s*:\s*)("[^"]*"|'[^']*'|(?:(?:bearer|basic|token)\s+)?[^\s"']+)/gi, (m, pre: string, name: string, sep: string) =>
      isCredentialName(name) ? pre + name + sep + "[redacted]" : m)
    // an environment assignment (GITHUB_TOKEN=..., PASSWORD=...)
    // an assignment or a form field (GITHUB_TOKEN=..., a=1&password=...): the value stops at & or ;
    // (an option such as --cookie=file is left to the option rules below)
    .replace(/(^|[^-A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_.-]*)=("[^"]*"|'[^']*'|[^\s&;"']+)/g, (m, pre: string, name: string) =>
      isCredentialName(name) ? pre + name + "=[redacted]" : m)
    .replace(/\b(bearer|token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [redacted]")
    .replace(/(--(?:password|passwd|pass|token|api-key|apikey|secret|auth)[= ])("[^"]*"|'[^']*'|\S+)/gi, "$1[redacted]")
    .replace(/(\bredis-cli\b[^\n;|&]*?\s-a\s+)("[^"]*"|'[^']*'|\S+)/g, "$1[redacted]")
    .replace(/(\b(?:docker|podman|helm|nerdctl)\b[^\n;|&]*?\blogin\b[^\n;|&]*?\s(?:-p|--password)[= ]?)("[^"]*"|'[^']*'|\S+)/g, "$1[redacted]")
    .replace(/(\s--password[= ])("[^"]*"|'[^']*'|\S+)/g, "$1[redacted]")
    // curl -b with a cookie string (name=value); a cookie file name stays readable
    // every curl -b/--cookie with a cookie string (name=value, escaped spaces included); a cookie file name stays readable
    // curl cookie strings (-b, clustered as in -sSb, or --cookie), searched within each curl command only
    .replace(/\bcurl\b(?:"[^"]*"|'[^']*'|\\.|[^\n;&|"'\\])*/g, (curl) =>
      curl.replace(/(\s(?:-[A-Za-z]*b|--cookie)[= ]?)("[^"]*=[^"]*"|'[^']*=[^']*'|(?:[^\s"'\\=]|\\.)+=(?:[^\s"'\\]|\\.)*)/g, "$1[redacted]"))
    // SQL that sets a password (ALTER USER x PASSWORD '...', IDENTIFIED BY '...')
    .replace(/(\b(?:PASSWORD|IDENTIFIED\s+BY)\s+)('[^']*'|\\?"[^"\\]*\\?")/gi, "$1'[redacted]'")
    // a credential set by name and value (aws configure set aws_secret_access_key VALUE, git config ... token VALUE)
    .replace(/(\b(?:set|config)\s+)([A-Za-z0-9_.-]+)(\s+)("[^"]*"|'[^']*'|\S+)/g, (m, pre: string, name: string, sp: string) =>
      isCredentialName(name) ? pre + name + sp + "[redacted]" : m)
    .replace(/(\b(?:mysql|mysqldump|mariadb)\b[^\n;|&]*?\s-p)(\S+)/g, "$1[redacted]")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[redacted]@")
    // an https URL with a bare userinfo is usually a token (https://<token>@host)
    .replace(/(\bhttps?:\/\/)[^\s/@:]+@/gi, "$1[redacted]@")
    .replace(/((?:^|\s)(?:-u|--user)[= ]?)("[^"]*"|'[^']*'|[^\s:'"]+:\S+)/g, "$1[redacted]")
    .replace(/(\bsshpass\s+-p\s*)("[^"]*"|'[^']*'|\S+)/g, "$1[redacted]");
  return redactSecrets(masked);
}

export function defaultLogCommand(record: ToolCommandRecord): void {
  console.info(JSON.stringify(record));
}

/** The log record of one bash call: the command masked and cut to MAX_LOGGED_COMMAND_CHARS. */
export function bashCommandRecord(agent: string | undefined, cwd: string | undefined, command: string): ToolCommandRecord {
  return { event: "tool_command", agent, tool: "bash", cwd, command: redactCommand(command).slice(0, MAX_LOGGED_COMMAND_CHARS) };
}

/** Redact secret-shaped values from tool output before returning it to the model, preserving hex commit IDs. */
export function redactToolOutput(text: string): string {
  const masked = text
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/\b(Bearer[ \t]+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]");
  return redactSecrets(masked, { allowHexIds: true, allowFilePaths: true });
}

/** Execute a single tool call and return its string result. */
export async function executeTool(call: ProviderToolCall, opts: ExecuteToolOptions): Promise<string> {
  const { cwd, agentName, memoryStore, contextEngine, policy } = opts;
  const timeoutMs = commandTimeout(opts.commandTimeoutMs);
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(call.arguments);
  } catch {
    return redactToolOutput(`Error: could not parse tool arguments: ${call.arguments}`);
  }

  if (opts.signal?.aborted) return "Error: the call was aborted before it started.";

  const boundary = currentToolBoundary();
  if (boundary && ["read", "write", "edit", "grep", "glob"].includes(call.name)) {
    const path = resolvePath(String((call.name === "glob" ? args.cwd : args.path) ?? cwd ?? process.cwd()), cwd);
    if (!boundary.fileAllowed(path, call.name === "write" || call.name === "edit")) {
      return "Error: private bridge/source path denied";
    }
  }

  if (call.name === "bash") {
    (opts.logCommand ?? defaultLogCommand)(bashCommandRecord(agentName, cwd, String(args.command ?? "")));
  }

  // Hard rules: agent tools never reach the GitHub App keys, never scan the whole home directory and never
  // stop processes by name, whatever the room's enforce mode.
  const secretsDecision = checkSecretsPath({ tool: call.name, args, cwd });
  const scanDecision = secretsDecision.allowed ? checkBroadScan({ tool: call.name, args, cwd }) : secretsDecision;
  const secrets = scanDecision.allowed ? checkKillByName({ tool: call.name, args }) : scanDecision;
  if (!secrets.allowed) {
    (opts.logViolation ?? defaultLogViolation)({
      event: "policy_violation",
      agent: agentName,
      tool: call.name,
      target: call.name === "bash" && secrets.rule !== "broad-scan" ? redactCommand(secrets.target) : secrets.target,
      rule: secrets.rule,
      reason: secrets.reason,
      mode: "block",
    });
    return `Error: policy violation (${secrets.rule}): ${secrets.reason}`;
  }

  const mode = policy?.enforce ?? DEFAULT_POLICY_ENFORCE;
  if (policy && mode !== "off") {
    const decision = checkPolicy({ tool: call.name, args, policy, cwd });
    if (!decision.allowed) {
      (opts.logViolation ?? defaultLogViolation)({
        event: "policy_violation",
        agent: agentName,
        tool: call.name,
        target: call.name === "bash" ? redactCommand(decision.target) : decision.target,
        rule: decision.rule,
        reason: decision.reason,
        mode,
      });
      if (mode === "block") return `Error: policy violation (${decision.rule}): ${decision.reason}`;
    }
  }

  try {
    const result = await (async (): Promise<string> => {
      switch (call.name) {
      case ACTIVATE_TOOL:
        return await activateSkill(opts.skillCatalog, args);
      case "anima_web_chat":
        return await handleWebChatTool(args, opts);
      case "anima_exec":
        // Code Mode (rfcclub/anima#70): one bounded program, every step through this same executor.
        return await codeModeCall(call, opts);
      case "bash": {
        const command = String(args.command ?? "");
        const env = await agentShellEnvironment(agentName);
        if (opts.backgroundJobs?.runBash) {
          return await opts.backgroundJobs.runBash({
            command,
            start: () => spawnBashProcess(command, timeoutMs, cwd, policy, env),
            onBackgroundStarted: opts.onBackgroundStarted,
          });
        }
        return await runBash(command, timeoutMs, cwd, policy, env, opts.signal);
      }
      case "background_jobs_list":
        if (!opts.backgroundJobs) return `Error: unknown tool: ${call.name}`;
        return opts.backgroundJobs.list();
      case "background_jobs_cancel":
        if (!opts.backgroundJobs) return `Error: unknown tool: ${call.name}`;
        return await opts.backgroundJobs.cancel(String(args.job_id ?? ""));
      case "read":
        return await runRead(String(args.path ?? ""), args.offset as number | undefined, args.limit as number | undefined, cwd, opts.signal);
      case "grep":
        return await runGrep(String(args.pattern ?? ""), String(args.path ?? ""), String(args.flags ?? ""), timeoutMs, cwd, opts.signal);
      case "glob":
        return await runGlob(String(args.pattern ?? ""), args.cwd ? String(args.cwd) : cwd, opts.signal);
      case "write":
        return await runWrite(String(args.path ?? ""), String(args.content ?? ""), cwd);
      case "edit":
        return await runEdit(String(args.path ?? ""), String(args.old_string ?? ""), String(args.new_string ?? ""), cwd);
      case "anima_github":
        return await handleGithubTool(args, { agentName, policy, cwd });
      case "mesh_send":
      case "mesh_agents":
        return await runMeshTool(call.name, args, agentName ?? "unknown");

      // ── Phase 3b: Memory tools ────────────────────────────────────────
      case "anima_remember":
      case "anima_recall":
      case "anima_forget":
      case "anima_bootstrap":
      case "anima_update":
      case "anima_list_all":
      case "anima_memory_list":
      case "anima_stats":
      case "anima_diagnose":
      case "anima_export":
      case "anima_import":
      case "anima_invalidate":
      case "anima_triple_add":
      case "anima_triple_query":
      case "anima_scratchpad_write":
      case "anima_scratchpad_read":
      case "anima_scratchpad_clear":
      case "anima_agent_status":
      case "anima_sleep":
      case "anima_tool_list":
        return await handleAnimaMemoryTool(call.name === "anima_list_all" ? "anima_memory_list" : call.name, args, memoryStore, agentName);

      case "anima_context_search":
      case "anima_context_describe":
      case "anima_context_expand":
        return handleAnimaContextTool(call.name, args, contextEngine);

      case "task":
        return await runTask(String(args.action ?? "list"), args, cwd);
      case "agent":
        return await runMeshTool("mesh_send", { to: args.to, content: args.body ?? args.content }, agentName ?? "unknown");

      case "web_search":
        return await runWebSearch(args, opts.signal);
      case "web_fetch":
        return await runWebFetch(args, opts.signal);

      case "lcm_grep":
      case "lcm_describe":
      case "lcm_expand":
        return await handleLcmTool(call.name, args, agentName);

      default:
        return `Error: unknown tool: ${call.name}`;
      }
    })();
    return redactToolOutput(result);
  } catch (err) {
    return redactToolOutput(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

interface RawCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  note: string;
}

/**
 * Spawns a command in its own process group. At the limit the whole group gets SIGTERM, then SIGKILL,
 * and the output so far is returned with a note, so one slow command cannot hold the agent's turn.
 */
function spawnCommandProcess(
  argv: string[],
  timeoutMs: number,
  cwd?: string,
  wrap?: (argv: string[]) => string[],
  tmpDir?: string,
  dispose?: () => void,
  shellEnv?: NodeJS.ProcessEnv,
): { promise: Promise<RawCommandResult>; kill: () => Promise<void> } {
  const env = { ...(shellEnv ?? isolatedShellEnvironment()) };
  if (tmpDir) env.TMPDIR = tmpDir;
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(wrap ? wrap(argv) : sandboxToolCommand(argv, cwd), { cwd: cwd ?? process.cwd(), env, stdout: "pipe", stderr: "pipe", detached: true });
  } catch (err) {
    dispose?.();
    throw err;
  }
  const signalGroup = (signal: NodeJS.Signals) => { try { process.kill(-proc.pid, signal); } catch { /* already gone */ } };
  let timedOut = false;
  let done = false;
  let killGraceTimer: ReturnType<typeof setTimeout> | undefined;
  let killPromise: Promise<void> | undefined;
  const limitTimer = setTimeout(() => {
    timedOut = true;
    signalGroup("SIGTERM");
    setTimeout(() => signalGroup("SIGKILL"), KILL_GRACE_MS);
  }, timeoutMs);
  const promise = (async (): Promise<RawCommandResult> => {
    try {
      const [stdout, stderr] = await Promise.all([new Response(proc.stdout as ReadableStream<Uint8Array>).text(), new Response(proc.stderr as ReadableStream<Uint8Array>).text()]);
      const exitCode = await proc.exited;
      return { stdout, stderr, exitCode, timedOut, note: timedOut ? `[stopped: timed out after ${timeoutMs / 1000} s]` : "" };
    } finally {
      done = true;
      // Once stopped, the limit-triggered SIGKILL still fires: a child that ignores SIGTERM can outlive the leader and the pipes.
      clearTimeout(limitTimer);
      if (killGraceTimer !== undefined) clearTimeout(killGraceTimer);
      dispose?.();
    }
  })();
  const kill = (): Promise<void> => {
    if (done) return promise.then(() => undefined, () => undefined);
    if (killPromise) return killPromise;
    killPromise = (async () => {
      clearTimeout(limitTimer);
      signalGroup("SIGTERM");
      killGraceTimer = setTimeout(() => signalGroup("SIGKILL"), KILL_GRACE_MS);
      await promise.catch(() => undefined);
    })();
    return killPromise;
  };
  return { promise, kill };
}

async function runCommand(
  argv: string[],
  timeoutMs: number,
  cwd?: string,
  wrap?: (argv: string[]) => string[],
  tmpDir?: string,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; note: string }> {
  const spawned = spawnCommandProcess(argv, timeoutMs, cwd, wrap, tmpDir);
  const stop = () => { void spawned.kill(); };
  if (signal?.aborted) stop(); else signal?.addEventListener("abort", stop, { once: true });
  const { stdout, stderr, note } = await spawned.promise.finally(() => signal?.removeEventListener("abort", stop));
  return { stdout, stderr, note };
}

function withNote(text: string, note: string): string {
  return [text, note].filter(Boolean).join("\n");
}

/**
 * Spawns bash under the exact same sandbox and timeout supervision as foreground bash.
 * Returns `{ error }` when `prepareBashSandbox` refuses to establish a sandbox.
 */
export function spawnBashProcess(
  command: string,
  timeoutMs: number,
  cwd?: string,
  policy?: ToolPolicy | null,
  env?: NodeJS.ProcessEnv,
): BashProcessHandle | { error: string } {
  let spawned: { promise: Promise<RawCommandResult>; kill: () => Promise<void> };
  // At enforce: block bash runs in a real sandbox, or not at all (#755). A web-chat boundary already is one.
  if (policy && (policy.enforce ?? DEFAULT_POLICY_ENFORCE) === "block" && !currentToolBoundary()) {
    const prepared = prepareBashSandbox(policy);
    if (!prepared.ok) return { error: `Error: bash refused: ${prepared.reason}` };
    spawned = spawnCommandProcess(
      ["bash", "-c", command],
      timeoutMs,
      cwd,
      prepared.sandbox.wrap,
      prepared.sandbox.tmpDir,
      () => prepared.sandbox.dispose(),
      env,
    );
  } else {
    spawned = spawnCommandProcess(["bash", "-c", command], timeoutMs, cwd, undefined, undefined, undefined, env);
  }
  const promise = spawned.promise.then(({ stdout, stderr, exitCode, timedOut, note }) => {
    const combined = [stdout, stderr].filter(Boolean).join("\n");
    // The note goes after the length cut, so a long output cannot push it out.
    const output = withNote(truncate(combined || (note ? "" : "(no output)")), note);
    return { output, timedOut, failed: !timedOut && exitCode !== 0 };
  });
  return { promise, kill: spawned.kill };
}

async function runBash(command: string, timeoutMs: number, cwd?: string, policy?: ToolPolicy | null, env?: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  const spawned = spawnBashProcess(command, timeoutMs, cwd, policy, env);
  if ("error" in spawned) return spawned.error;
  const stop = () => { void spawned.kill(); };
  if (signal?.aborted) stop(); else signal?.addEventListener("abort", stop, { once: true });
  const { output } = await spawned.promise.finally(() => signal?.removeEventListener("abort", stop));
  return output;
}

const FILE_TOOL_TIMEOUT_MS = 60_000;

/** Reads a file in chunks so an abort or the time limit stops the read between chunks. */
async function readTextAbortable(file: ReturnType<typeof Bun.file>, signal: AbortSignal): Promise<string> {
  const reader = file.stream().getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      if (signal.aborted) throw new Error("read stopped");
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function runRead(path: string, offset?: number, limit?: number, cwd?: string, signal?: AbortSignal): Promise<string> {
  const resolved = resolvePath(path, cwd);
  let text: string;
  try {
    text = await readTextAbortable(Bun.file(resolved), withAbort(AbortSignal.timeout(FILE_TOOL_TIMEOUT_MS), signal));
  } catch (error) {
    if (error instanceof Error && error.message === "read stopped") return "Error: read stopped (aborted or timed out).";
    throw error;
  }
  const lines = text.split("\n");
  const start = offset !== undefined ? Math.max(0, offset - 1) : 0;
  const end = limit !== undefined ? start + limit : lines.length;
  const slice = lines.slice(start, end).map((line, i) => `${start + i + 1}\t${line}`).join("\n");
  return truncate(slice);
}

async function runGrep(pattern: string, path: string, flags: string, timeoutMs: number, cwd?: string, signal?: AbortSignal): Promise<string> {
  const resolved = resolvePath(path, cwd);
  const args = ["grep", "-n", ...parseFlags(flags), "--", pattern, resolved];
  const { stdout, stderr, note } = await runCommand(args, timeoutMs, cwd, undefined, undefined, signal);
  const out = stdout.trim();
  return withNote(truncate(out || stderr.trim() || (note ? "" : "(no matches)")), note);
}

async function runGlob(pattern: string, cwd?: string, signal?: AbortSignal): Promise<string> {
  const base = cwd ?? process.cwd();
  const stop = withAbort(AbortSignal.timeout(FILE_TOOL_TIMEOUT_MS), signal);
  const glob = new Bun.Glob(pattern);
  const matches: string[] = [];
  for await (const file of glob.scan({ cwd: base, onlyFiles: false })) {
    if (stop.aborted) return "Error: glob stopped (aborted or timed out).";
    const boundary = currentToolBoundary();
    if (!boundary || boundary.fileAllowed(join(base, file))) matches.push(file);
  }
  return truncate(matches.sort().join("\n") || "(no matches)");
}

async function runWrite(path: string, content: string, cwd?: string): Promise<string> {
  const resolved = resolvePath(path, cwd);
  await Bun.write(resolved, content);
  return `Written ${content.length} chars to ${resolved}`;
}

async function runEdit(path: string, oldString: string, newString: string, cwd?: string): Promise<string> {
  const resolved = resolvePath(path, cwd);
  const original = await Bun.file(resolved).text();
  if (!original.includes(oldString)) {
    return `Error: old_string not found in ${resolved}`;
  }
  const updated = original.replace(oldString, newString);
  await Bun.write(resolved, updated);
  return `Edited ${resolved}: replaced ${oldString.length} chars`;
}

async function runTask(action: string, args: Record<string, unknown>, cwd?: string): Promise<string> {
  const taskFile = join(cwd ?? process.cwd(), "tasks.md");

  const readTasks = async (): Promise<string[]> => {
    const file = Bun.file(taskFile);
    if (!(await file.exists())) return [];
    const text = await file.text();
    return text.split("\n").filter(Boolean);
  };

  const writeTasks = async (lines: string[]): Promise<void> => {
    await Bun.write(taskFile, lines.join("\n") + (lines.length ? "\n" : ""));
  };

  switch (action) {
    case "list": {
      const lines = await readTasks();
      if (lines.length === 0) return "No tasks.";
      return lines.map((l, i) => `${i + 1}. ${l}`).join("\n");
    }
    case "create": {
      const title = String(args.title ?? "").trim();
      if (!title) return "Error: title required";
      const lines = await readTasks();
      lines.push(`[ ] ${title}`);
      await writeTasks(lines);
      return JSON.stringify({ status: "created", id: lines.length, title });
    }
    case "complete": {
      const id = Number(args.id);
      const lines = await readTasks();
      if (!id || id < 1 || id > lines.length) return `Error: invalid id ${args.id}`;
      lines[id - 1] = lines[id - 1]!.replace(/^\[ \]/, "[x]");
      await writeTasks(lines);
      return JSON.stringify({ status: "completed", id });
    }
    case "delete": {
      const id = Number(args.id);
      const lines = await readTasks();
      if (!id || id < 1 || id > lines.length) return `Error: invalid id ${args.id}`;
      lines.splice(id - 1, 1);
      await writeTasks(lines);
      return JSON.stringify({ status: "deleted", id });
    }
    default:
      return `Error: unknown action '${action}'. Use: create | list | complete | delete`;
  }
}

const WEB_SEARCH_TIMEOUT_MS = 15_000;

/** A time limit that also stops when the caller aborts. */
function withAbort(limit: AbortSignal, signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([limit, signal]) : limit;
}

async function runWebSearch(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  const query = String(args.query ?? "").trim();
  if (!query) return JSON.stringify({ results: [], note: "empty query" });

  const apiKey = process.env.BRAVE_API_KEY;
  if (!apiKey) return JSON.stringify({ status: "error", message: "BRAVE_API_KEY not set" });

  const count = Math.min(typeof args.count === "number" ? args.count : 10, 20);
  const offset = typeof args.offset === "number" ? args.offset : 0;

  try {
    const url = new URL("https://api.search.brave.com/res/v1/web/search");
    url.searchParams.set("q", query);
    url.searchParams.set("count", String(count));
    if (offset) url.searchParams.set("offset", String(offset));

    const res = await fetch(url.toString(), {
      headers: {
        "Accept": "application/json",
        "Accept-Encoding": "gzip",
        "X-Subscription-Token": apiKey,
      },
      signal: withAbort(AbortSignal.timeout(WEB_SEARCH_TIMEOUT_MS), signal),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return JSON.stringify({ status: "error", message: `Brave API: ${res.status} ${body.slice(0, 200)}` });
    }

    const data = await res.json() as Record<string, unknown>;
    const web = data.web as Record<string, unknown> | undefined;
    const results = (web?.results as Array<Record<string, unknown>> | undefined) ?? [];
    const output = results.map((r) => ({
      title: r.title ?? "",
      url: r.url ?? "",
      description: r.description ?? "",
    }));

    return JSON.stringify({ results: output, count: output.length });
  } catch (err) {
    return JSON.stringify({ status: "error", message: `web_search failed: ${err instanceof Error ? err.message : String(err)}` });
  }
}

async function runWebFetch(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  const rawUrl = String(args.url ?? "").trim();
  if (!rawUrl) return JSON.stringify({ status: "error", message: "empty url" });

  let url: URL;
  try { url = new URL(rawUrl); } catch {
    return JSON.stringify({ status: "error", message: `invalid url: ${rawUrl}` });
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return JSON.stringify({ status: "error", message: "only http/https urls allowed" });
  }

  // SSRF protection — reject internal/private hosts
  const hostBlocked = isPrivateHost(url.hostname);
  if (hostBlocked) {
    return JSON.stringify({ status: "error", message: hostBlocked });
  }
  // DNS-level check for hostnames that aren't raw IPs
  if (!isRawIP(url.hostname)) {
    const dnsBlocked = await isPrivateResolved(url.hostname);
    if (dnsBlocked) {
      return JSON.stringify({ status: "error", message: dnsBlocked });
    }
  }

  const maxChars = typeof args.max_chars === "number" ? Math.min(args.max_chars, 32000) : 8000;

  try {
    // Manual redirect handling — re-validate each target to prevent redirect-based SSRF
    let currentUrl = url;
    for (let redirects = 0; redirects < 5; redirects++) {
      const res = await fetch(currentUrl.toString(), {
        headers: { "User-Agent": "Anima/1.0 WebFetcher" },
        signal: withAbort(AbortSignal.timeout(15000), signal),
        redirect: "manual",
      });

      // Follow redirect manually — validate target before following
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) return JSON.stringify({ status: "error", message: `HTTP ${res.status} redirect without location` });
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          return JSON.stringify({ status: "error", message: `invalid redirect location: ${location}` });
        }
        if (nextUrl.protocol !== "https:" && nextUrl.protocol !== "http:") {
          return JSON.stringify({ status: "error", message: "redirect to non-http protocol blocked" });
        }
        const redirectBlocked = isPrivateHost(nextUrl.hostname);
        if (redirectBlocked) {
          return JSON.stringify({ status: "error", message: `redirect blocked: ${redirectBlocked}` });
        }
        if (!isRawIP(nextUrl.hostname)) {
          const dnsBlocked2 = await isPrivateResolved(nextUrl.hostname);
          if (dnsBlocked2) {
            return JSON.stringify({ status: "error", message: `redirect blocked: ${dnsBlocked2}` });
          }
        }
        currentUrl = nextUrl;
        continue;
      }

      if (!res.ok) {
        return JSON.stringify({ status: "error", message: `HTTP ${res.status}: ${res.statusText}` });
      }

      const contentType = res.headers.get("content-type") ?? "";
      if (!contentType.includes("text/html") && !contentType.includes("text/plain")) {
        return JSON.stringify({ status: "error", message: `unsupported content type: ${contentType} — only text/html and text/plain` });
      }

      const html = await res.text();
      // Strip HTML tags and decode entities
      const text = html
        .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&nbsp;/g, " ")
        .replace(/\s+/g, " ")
        .trim();

      return truncate(text.slice(0, maxChars));
    }
    return JSON.stringify({ status: "error", message: "too many redirects" });
  } catch (err) {
    return JSON.stringify({ status: "error", message: `web_fetch failed: ${err instanceof Error ? err.message : String(err)}` });
  }
}

function isRawIP(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower) || lower.includes(":");
}

function isPrivateHost(hostname: string): string | null {
  const lower = hostname.toLowerCase();

  // Block exact matches
  if (new Set(["localhost", "0.0.0.0", "[::1]", "::1"]).has(lower)) {
    return `url host not allowed: ${hostname}`;
  }

  // Block special-use TLDs
  if (lower.endsWith(".local") || lower.endsWith(".internal")) {
    return `url host not allowed: ${hostname}`;
  }

  // Check if hostname is a raw IPv4 in private/loopback/link-local ranges
  const v4 = lower.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [, a, b] = v4.map(Number);
    if (a === 127) return `url resolves to loopback: ${hostname}`;
    if (a === 10) return `url resolves to private address: ${hostname}`;
    if (a === 172 && b >= 16 && b <= 31) return `url resolves to private address: ${hostname}`;
    if (a === 192 && b === 168) return `url resolves to private address: ${hostname}`;
    if (a === 169 && b === 254) return `url resolves to link-local: ${hostname}`;
    if (a === 0) return `url host not allowed: ${hostname}`;
    return null; // public IPv4 — DNS resolution not needed
  }

  // Check if hostname is a raw IPv6 in private/loopback/link-local ranges
  const isIPv6 = lower.includes(":") || lower.startsWith("[");
  if (isIPv6) {
    const stripped = lower.replace(/^\[|\]$/g, ""); // unwrap brackets
    if (stripped === "::1") return `url host not allowed: ${hostname}`;
    if (stripped.startsWith("fe80:")) return `url resolves to link-local: ${hostname}`;
    if (stripped.startsWith("fc") || stripped.startsWith("fd")) return `url resolves to private address: ${hostname}`;
    // IPv4-mapped IPv6 (::ffff:x.x.x.x) — check the embedded IPv4
    const m4 = stripped.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i);
    if (m4) {
      return isPrivateHost(`${m4[1]}.${m4[2]}.${m4[3]}.${m4[4]}`);
    }
    // Other IPv6 — not an IP pattern we fully validate without DNS; let DNS handle it
  }

  // Not a raw IP — DNS-resolve-able hostname. Will be checked at resolve time.
  return null;
}

async function isPrivateResolved(hostname: string): Promise<string | null> {
  try {
    const records = await dns.resolve4(hostname).catch(() => []);
    for (const ip of records) {
      const blocked = isPrivateHost(ip);
      if (blocked) return blocked;
    }
    const v6 = await dns.resolve6(hostname).catch(() => []);
    for (const ip of v6) {
      const blocked = isPrivateHost(ip);
      if (blocked) return blocked;
    }
  } catch {
    // DNS failure — let fetch handle it
  }
  return null;
}

function resolvePath(path: string, cwd?: string): string {
  if (path.startsWith("~/")) {
    return join(process.env.HOME ?? "~", path.slice(2));
  }
  if (path.startsWith("/")) return path;
  return join(cwd ?? process.cwd(), path);
}

function parseFlags(flags: string): string[] {
  return flags.trim().split(/\s+/).filter(Boolean);
}

export function toolResultLimit(): number {
  const value = Number(process.env.ANIMA_TOOL_RESULT_MAX_CHARS);
  return Number.isInteger(value) && value >= 1_000 ? value : DEFAULT_MAX_OUTPUT_CHARS;
}

let spillCounter = 0;

/** Keeps the whole text in a file in the session scratch directory and returns its path, or undefined. */
function spillToScratch(text: string): string | undefined {
  try {
    const dir = join(process.env.ANIMA_TOOL_SCRATCH_DIR ?? process.env.KIROCREW_SCRATCH ?? tmpdir(), "anima-tool-results");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `result-${process.pid}-${Date.now()}-${spillCounter++}.txt`);
    writeFileSync(file, text, { mode: 0o600 });
    return file;
  } catch {
    return undefined;
  }
}

/** Cuts a result over the limit to its head and tail; the full text goes to a scratch file named in the note. */
function truncate(text: string): string {
  const limit = toolResultLimit();
  if (text.length <= limit) return text;
  const file = spillToScratch(text);
  const budget = Math.max(0, limit - CUT_NOTE_RESERVE);
  const headLen = Math.ceil(budget / 2);
  const tailLen = budget - headLen;
  const omitted = text.length - headLen - tailLen;
  const where = file
    ? `the full text is in ${file}; read it with the read tool using offset and limit (line numbers)`
    : "the full text could not be saved; rerun with a narrower command";
  return `${text.slice(0, headLen)}\n[cut: ${omitted} of ${text.length} chars omitted from the middle; ${where}]\n${text.slice(text.length - tailLen)}`;
}

// ── Phase 3b: Memory Tool Handlers ───────────────────────────────────────────

/**
 * The refusal a write to a locked scope must return.
 *
 * One predicate for every tool path that does not route through the store's own
 * write boundary, so the locked set is stated once instead of restated per
 * handler (#986). The message comes from `MemoryScopeViolationError` so this
 * refusal and `anima_remember`'s guard cannot drift into two copies of one
 * invariant.
 */
function lockedScopeRefusal(scope: MemoryScope | null): string | undefined {
  if (!scope) return undefined;
  return JSON.stringify({ status: "error", message: new MemoryScopeViolationError(scope).message });
}

/**
 * The store that actually holds the record for the write guard.
 *
 * `handleAnimaMemoryTool` receives whatever the caller passed: a raw backend
 * (CLI `talk`) or the `ScopedMemoryStore` a cartridge session builds. The guard
 * needs `getNeuron`, which is not on the contract, so it has to read underneath
 * the decorator (#986).
 */
function recordStore(store: AgentMemoryStore): AnimaEntityStore {
  const target = store instanceof ScopedMemoryStore ? store.underlying() : store;
  return target as unknown as AnimaEntityStore;
}

/** The locked scope one stored record belongs to, or `null` when agents may write it. */
function lockedRecordScope(target: AnimaEntityStore, id: string): MemoryScope | null {
  return lockedScopeFor(target as unknown as ScopeReadable, id);
}

async function handleAnimaMemoryTool(
  toolName: string,
  args: Record<string, unknown>,
  store?: AgentMemoryStore,
  agentName?: string,
): Promise<string> {
  if (!store) {
    return JSON.stringify({ status: "error", message: "memory store not available — add anima_* tools to agent config to enable" });
  }

  const entityStore = store as unknown as AnimaEntityStore;

  switch (toolName) {
    case "anima_remember": {
      // Providers that emit explicit nulls for omitted optional args must still
      // get the default scope, so only an absent/null value falls back to "fact".
      const scope = args.scope ?? "fact";
      if (!isMemoryScope(scope)) {
        return JSON.stringify({ status: "error", message: `unknown memory scope: ${String(scope)}` });
      }
      try {
        // The shared agent-write boundary: an already-guarded store keeps its
        // cartridge policy, a raw one (CLI `talk`) gets the default policy, so
        // locked scopes are refused on the tool write path here (the other
        // mutating `anima_*` handlers are covered separately — see #986).
        const entry = await guardAgentWrites(store).remember({
          content: String(args.content ?? ""),
          scope,
          confidence: typeof args.confidence === "number" ? args.confidence : 0.8,
          tags: Array.isArray(args.tags) ? args.tags as string[] : [],
          source: String(args.source ?? "agent-tool"),
          parentIds: Array.isArray(args.parent_ids) ? args.parent_ids as string[] : undefined,
          constraints: Array.isArray(args.constraints) ? args.constraints as string[] : undefined,
        });
        return JSON.stringify({ id: entry.id, createdAt: entry.createdAt });
      } catch (err) {
        if (err instanceof MemoryScopeViolationError || err instanceof InvalidMemoryScopeError) {
          return JSON.stringify({ status: "error", message: err.message });
        }
        throw err;
      }
    }
    case "anima_recall": {
      // A filter that cannot be honoured narrows nothing: reject it instead of
      // dropping the invalid values (an empty filter array would match everything).
      let scopes: MemoryScope[] | undefined;
      // An explicit null is a provider's way of saying "not supplied"; treat it
      // like an omitted filter rather than rejecting it as a malformed array.
      if (args.scopes != null) {
        if (!Array.isArray(args.scopes)) {
          return JSON.stringify({ status: "error", message: "scopes must be an array of memory scopes" });
        }
        const invalid = args.scopes.filter((scope) => !isMemoryScope(scope));
        if (invalid.length > 0) {
          return JSON.stringify({ status: "error", message: `unknown memory scope: ${invalid.map(String).join(", ")}` });
        }
        scopes = args.scopes as MemoryScope[];
        // An explicit empty list asks for nothing; it is not an omitted filter.
        if (scopes.length === 0) return JSON.stringify([]);
      }
      const entries = await store.recall(String(args.query ?? ""), {
        topK: typeof args.top_k === "number" ? args.top_k : 5,
        scopes,
        minConfidence: typeof args.min_confidence === "number" ? args.min_confidence : undefined,
      });
      return JSON.stringify(entries.map((e) => ({ id: e.id, content: e.content, scope: e.scope, confidence: e.confidence })));
    }
    case "anima_forget": {
      try {
        // Same write boundary `anima_remember` uses: a raw store gets the
        // default policy, so a locked record is refused on the deletion path too
        // and not only on the creation path (#986).
        await guardAgentWrites(store).forget(String(args.id ?? ""));
      } catch (err) {
        if (err instanceof MemoryScopeViolationError) {
          return JSON.stringify({ status: "error", message: err.message });
        }
        throw err;
      }
      return JSON.stringify({ status: "ok", message: "entry removed (or not found — nothing to remove)" });
    }
    case "anima_bootstrap": {
      const entries = await store.bootstrap({
        maxEntries: typeof args.max_entries === "number" ? args.max_entries : 10,
        currentPrompt: args.current_prompt ? String(args.current_prompt) : undefined,
      });
      return JSON.stringify(entries.map((e) => ({ id: e.id, content: e.content, scope: e.scope, confidence: e.confidence })));
    }
    case "anima_update": {
      if (!entityStore.updateNeuron) {
        return JSON.stringify({ status: "error", message: "update not supported by this store" });
      }
      const id = String(args.id ?? "");
      // Resolve the record through the backend, not the cast: under a cartridge
      // the cast points at a `ScopedMemoryStore`, which has no `getNeuron`, so
      // this guard would read `undefined` and let the write through (#986).
      const target = recordStore(store);
      if (!target.getNeuron?.(id)) return JSON.stringify({ status: "error", message: "entry not found" });
      // `updateNeuron` takes no scope, so the guard cannot live in the store
      // method: the record's own scope is the only thing that can tell a
      // writable entry from one the owner wrote (#986).
      const locked = lockedScopeRefusal(lockedRecordScope(target, id));
      if (locked) return locked;
      entityStore.updateNeuron(
        id,
        args.content !== undefined ? String(args.content) : undefined,
        undefined,
        typeof args.confidence === "number" ? args.confidence : undefined,
      );
      return JSON.stringify({ status: "ok", id });
    }
    case "anima_stats": {
      if (!entityStore.stats) return JSON.stringify({ status: "error", message: "stats not supported" });
      return JSON.stringify(entityStore.stats());
    }
    case "anima_diagnose": {
      if (!entityStore.diagnose) return JSON.stringify({ status: "error", message: "diagnose not supported" });
      return JSON.stringify(entityStore.diagnose());
    }
    case "anima_export": {
      if (!entityStore.exportAll) return JSON.stringify({ status: "error", message: "export not supported" });
      const scopes = Array.isArray(args.scopes) ? args.scopes as string[] : undefined;
      const data = entityStore.exportAll(scopes);
      // An unfiltered dump must be restorable through `anima_import`, which
      // refuses any snapshot carrying a locked scope (#986). Leave locked
      // records out of it, and the edges that touch them, so an edge never
      // points at a record the dump does not hold (#1004). Naming scopes is an
      // explicit request and is returned as asked.
      if (scopes && scopes.length > 0) return JSON.stringify(data);
      const lockedIds = new Set<string>();
      const neurons = (data.neurons as Array<Record<string, unknown>>).filter((neuron) => {
        const locked = lockedScopeOf({
          scope: neuron.scope || neuron.type || "fact",
          type: neuron.type,
          metadata: neuron.metadata,
        });
        if (locked) lockedIds.add(String(neuron.id));
        return !locked;
      });
      const synapses = (data.synapses as Array<Record<string, unknown>>).filter(
        (synapse) => !lockedIds.has(String(synapse.source_id)) && !lockedIds.has(String(synapse.target_id)),
      );
      // Say what was left out, so a restore never looks complete when it is not.
      return JSON.stringify({ ...data, neurons, synapses, excluded: { locked_neurons: lockedIds.size, note: "locked scopes (identity, private, heartwood) are omitted; request them with an explicit scopes filter" } });
    }
    case "anima_import": {
      if (!entityStore.importAll) return JSON.stringify({ status: "error", message: "import not supported" });
      let parsed: { neurons?: unknown[]; synapses?: unknown[] };
      try { parsed = JSON.parse(String(args.data ?? "")); } catch { return JSON.stringify({ status: "error", message: "invalid JSON" }); }
      const merge = args.merge !== false;
      const neurons = parsed.neurons ?? [];
      const target = recordStore(store);
      // `importAll` writes with INSERT OR REPLACE, so an incoming record can land
      // in a locked scope two ways: it declares one, or it reuses the id of an
      // existing locked record and overwrites it from a writable scope. Both are
      // refusals, and the whole snapshot is refused rather than applied in part
      // — a half-imported identity layer is worse than an unchanged one (#986).
      for (const neuron of neurons as Array<Record<string, unknown>>) {
        // `importAll` reports a non-object entry in its `errors`; the guard must
        // not turn that report into a throw (#986 review).
        if (!neuron || typeof neuron !== "object") continue;
        const id = String(neuron.id ?? "");
        // Under `merge`, an id that already exists is skipped, so nothing is
        // written and a locked row carried by an `anima_export` dump never
        // lands. Refusing there would block a backup restore and close nothing.
        if (merge && id && target.getNeuron?.(id)) continue;
        // Resolve the incoming row with `||`, the rule both stores' read paths
        // use, not `??`: an empty-string scope falls through to `type` when the
        // record is read back, so `??` would let `{scope: "", type: "identity"}`
        // past a guard that then reports the record as writable (#986 review).
        // `type` is checked on its own too — it is a persisted column that
        // `exportAll` selects on, so a writable scope does not license a locked
        // type — and so is the metadata marker the egress guard honours.
        const refusal = lockedScopeRefusal(lockedScopeOf({
          scope: neuron.scope || neuron.type || "fact",
          type: neuron.type,
          metadata: neuron.metadata,
        }))
          // This row replaces the record its id names, so that record decides
          // whether an agent may touch it.
          ?? lockedScopeRefusal(id ? lockedRecordScope(target, id) : null);
        if (refusal) return refusal;
      }
      const result = entityStore.importAll(neurons, parsed.synapses ?? [], merge);
      return JSON.stringify(result);
    }
    case "anima_invalidate": {
      // A backend that cannot enumerate the set it would write is refused here
      // rather than allowed to write unenumerated: without `dryRunInvalidateBySource`
      // there is no preflight to gate on, so "not supported" is the safe answer,
      // not a bypass (#986 review, finding 1 — confirmed by probe: the handler
      // returns `{"status":"error","message":"invalidate not supported"}`).
      if (!entityStore.dryRunInvalidateBySource || !entityStore.invalidateBySource) {
        return JSON.stringify({ status: "error", message: "invalidate not supported" });
      }
      const source = String(args.source ?? "");
      const ids = entityStore.dryRunInvalidateBySource(source);
      // Zeroing confidence is a write to every record the source wrote, so a
      // source that also wrote a locked record cannot be invalidated at all: a
      // partial invalidation would leave the caller believing the source was
      // retired while its identity entries survived (#986).
      //
      // The preflight and the mutation are both keyed on `source` alone, so the
      // set guarded here is exactly the set `invalidateBySource` updates.
      const target = recordStore(store);
      const lockedId = ids.find((id) => lockedRecordScope(target, id) !== null);
      if (lockedId) {
        return JSON.stringify({
          status: "error",
          message: `source "${source}" wrote a record in a locked scope; refusing to invalidate the whole source`,
        });
      }
      if (!args.confirm) {
        return JSON.stringify({ dry_run: true, affected_ids: ids, count: ids.length });
      }
      const changed = entityStore.invalidateBySource(source);
      return JSON.stringify({ status: "ok", invalidated: changed });
    }
    case "anima_triple_add": {
      if (!entityStore.addSynapse) return JSON.stringify({ status: "error", message: "graph not supported" });
      const sourceNeuron = entityStore.getNeuron?.(String(args.source_id ?? ""));
      if (!sourceNeuron) return JSON.stringify({ status: "error", message: `neuron not found: ${args.source_id}` });
      const targetNeuron = entityStore.getNeuron?.(String(args.target_id ?? ""));
      if (!targetNeuron) return JSON.stringify({ status: "error", message: `neuron not found: ${args.target_id}` });
      const synapseId = entityStore.addSynapse(
        String(args.source_id),
        String(args.target_id),
        String(args.type ?? "relates_to"),
        typeof args.weight === "number" ? args.weight : 0.8,
      );
      return JSON.stringify({ synapse_id: synapseId, status: "ok" });
    }
    case "anima_triple_query": {
      if (!entityStore.getSynapses) return JSON.stringify({ status: "error", message: "graph not supported" });
      const sourceId = args.source_id ? String(args.source_id) : undefined;
      const targetId = args.target_id ? String(args.target_id) : undefined;
      const typeFilter = args.type ? String(args.type) : undefined;
      // getSynapses returns WHERE source_id=? OR target_id=?, so works for both directions
      let synapses = sourceId
        ? entityStore.getSynapses(sourceId).filter((s) => !targetId || s.targetId === targetId)
        : targetId
          ? entityStore.getSynapses(targetId).filter((s) => s.targetId === targetId)
          : [];
      if (typeFilter) synapses = synapses.filter((s) => s.type === typeFilter);
      synapses.sort((a, b) => b.weight - a.weight);
      return JSON.stringify(synapses);
    }
    case "anima_scratchpad_write": {
      if (!entityStore.scratchpadSet) return JSON.stringify({ status: "error", message: "scratchpad not supported" });
      entityStore.scratchpadSet(String(args.key ?? ""), String(args.value ?? ""));
      return JSON.stringify({ status: "ok", key: args.key });
    }
    case "anima_scratchpad_read": {
      if (!entityStore.scratchpadGet) return JSON.stringify({ status: "error", message: "scratchpad not supported" });
      return JSON.stringify(entityStore.scratchpadGet(String(args.key ?? "")));
    }
    case "anima_scratchpad_clear": {
      if (!entityStore.scratchpadDelete) return JSON.stringify({ status: "error", message: "scratchpad not supported" });
      const deleted = entityStore.scratchpadDelete(args.key ? String(args.key) : undefined);
      return JSON.stringify({ status: "ok", deleted });
    }
    case "anima_memory_list": {
      if (!entityStore.listAll) return JSON.stringify({ status: "error", message: "list not supported" });
      const scope = args.scope ? String(args.scope) : undefined;
      const limit = typeof args.limit === "number" ? args.limit : 20;
      const offset = typeof args.offset === "number" ? args.offset : 0;
      const entries = entityStore.listAll(scope, limit, offset);
      return JSON.stringify({ entries, count: entries.length });
    }
    case "anima_agent_status": {
      const stats = typeof (store as any).stats === "function"
        ? await (store as any).stats()
        : {};
      return JSON.stringify({ status: "healthy", agent: agentName ?? "unknown", ...stats });
    }
    case "anima_sleep": {
      return JSON.stringify({ status: "error", message: "consolidation not implemented in this runtime" });
    }
    case "anima_tool_list": {
      const tools = [
        "anima_remember", "anima_recall", "anima_forget", "anima_bootstrap", "anima_update",
        "anima_memory_list", "anima_stats", "anima_diagnose", "anima_agent_status",
        "anima_triple_add", "anima_triple_query",
        "anima_scratchpad_write", "anima_scratchpad_read", "anima_scratchpad_clear",
        "anima_export", "anima_import", "anima_invalidate",
        "anima_context_search", "anima_context_describe",
        "anima_tool_list", "lcm_grep", "lcm_describe", "lcm_expand",
      ];
      return JSON.stringify({ tools, count: tools.length });
    }
    default:
      return JSON.stringify({ status: "error", message: `unknown memory tool: ${toolName}` });
  }
}

export async function handleLcmTool(
  toolName: string,
  args: Record<string, unknown>,
  agentName?: string,
): Promise<string> {
  if (!agentName) return JSON.stringify({ status: "error", message: "agent name required for lcm tools" });
  const dbPath = animaPaths().contextDb(agentName);
  let db: import("bun:sqlite").Database | null = null;
  try {
    db = new (await import("bun:sqlite")).Database(dbPath, { readonly: true });
  } catch {
    return JSON.stringify({ status: "error", message: `context.db not found at ${dbPath}` });
  }
  try {
    switch (toolName) {
      case "lcm_grep": {
        const pattern = String(args.pattern ?? "").trim();
        if (!pattern) return JSON.stringify({ results: [], note: "empty pattern" });
        const scope = String(args.scope ?? "both");
        const limit = Math.min(typeof args.limit === "number" ? args.limit : 50, 200);
        const safe = pattern.replace(/["'*+^:~()-]/g, " ").trim();
        const results: unknown[] = [];
        if (safe && (scope === "both" || scope === "messages")) {
          try {
            const rows = db.query(`SELECT m.message_id AS id, m.conversation_id, m.content, m.created_at FROM messages m JOIN messages_fts f ON m.rowid=f.rowid WHERE messages_fts MATCH ? ORDER BY m.created_at DESC LIMIT ?`).all(`"${safe}"`, limit);
            results.push(...(rows as unknown[]).map((r: unknown) => ({ type: "message", ...(r as object) })));
          } catch { /* fts may not exist */ }
        }
        if (safe && (scope === "both" || scope === "summaries")) {
          try {
            const rows = db.query(`SELECT s.summary_id AS id, s.conversation_id, s.content, s.created_at FROM summaries s JOIN summaries_fts f ON s.rowid=f.rowid WHERE summaries_fts MATCH ? ORDER BY s.created_at DESC LIMIT ?`).all(`"${safe}"`, limit);
            results.push(...(rows as unknown[]).map((r: unknown) => ({ type: "summary", ...(r as object) })));
          } catch { /* fts may not exist */ }
        }
        return JSON.stringify({ results: results.slice(0, limit), count: results.length });
      }
      case "lcm_describe": {
        const id = String(args.id ?? "").trim();
        if (!id) return JSON.stringify({ status: "error", message: "id required" });
        const row = db.query("SELECT * FROM summaries WHERE summary_id = ?").get(id);
        if (!row) return JSON.stringify({ status: "error", message: `not found: ${id}` });
        return JSON.stringify(row);
      }
      case "lcm_expand": {
        const summaryIds = Array.isArray(args.summaryIds) ? args.summaryIds as string[] : [];
        const query = args.query ? String(args.query).trim() : "";
        let ids = summaryIds;
        if (!ids.length && query) {
          const safe = query.replace(/["'*+^:~()-]/g, " ").trim();
          if (safe) {
            try {
              const rows = db.query(`SELECT s.summary_id FROM summaries s JOIN summaries_fts f ON s.rowid=f.rowid WHERE summaries_fts MATCH ? LIMIT 5`).all(`"${safe}"`);
              ids = (rows as Array<{ summary_id: string }>).map((r) => r.summary_id);
            } catch { /* fts may not exist */ }
          }
        }
        if (!ids.length) return JSON.stringify({ results: [], note: "no summaries matched" });
        const results = ids.slice(0, 5).map((sid) => db!.query("SELECT * FROM summaries WHERE summary_id = ?").get(sid)).filter(Boolean);
        return JSON.stringify({ results, count: results.length });
      }
      default:
        return JSON.stringify({ status: "error", message: `unknown lcm tool: ${toolName}` });
    }
  } finally {
    db.close();
  }
}

function handleAnimaContextTool(
  toolName: string,
  args: Record<string, unknown>,
  contextEngine?: ContextEngine,
): string {
  if (toolName === "anima_context_expand") {
    return JSON.stringify({ status: "error", message: "context expand not implemented — use anima_context_search instead" });
  }
  if (!contextEngine) {
    return JSON.stringify({ results: [], note: "context engine not available for this session" });
  }
  switch (toolName) {
    case "anima_context_search": {
      try {
        const results = (contextEngine as unknown as { search?: (q: string, n: number) => unknown[] }).search?.(
          String(args.query ?? ""), typeof args.limit === "number" ? args.limit : 5,
        ) ?? [];
        return JSON.stringify({ results });
      } catch { return JSON.stringify({ results: [] }); }
    }
    case "anima_context_describe": {
      try {
        const assembled = (contextEngine as unknown as { assemble: (opts: Record<string, unknown>) => { systemPromptAddition?: string } }).assemble({
          tokenBudget: 2000,
        });
        return assembled.systemPromptAddition ?? "(no context assembled yet)";
      } catch { return "(context describe failed)"; }
    }
    default:
      return JSON.stringify({ results: [], note: `unknown context tool: ${toolName}` });
  }
}


