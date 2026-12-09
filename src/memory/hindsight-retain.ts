import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MemoryConfig } from "../config/types";
import type { HindsightLog } from "./hindsight-adapter";

/**
 * Retain one short conclusion to a Hindsight bank (rfcclub/anima#664).
 *
 * An agent's own learning — a lucid-dream reflection, the outcome of a review of her own proposal —
 * used to reach only her `memory.db`. Hindsight is the colony's long-term knowledge service, and its
 * banks are keyed by git repository, so harness sessions land in `coding-agent::<repo>` and the
 * agents' own conclusions landed nowhere.
 *
 * The bank layering is decided by the owner: one bank per agent (`anima-<agent>`) for that agent's
 * own learning, the existing colony bank for collective conclusions, and the repository bank for
 * harness sessions only. This writer therefore refuses a repository bank and any bank that is not
 * exactly the calling agent's own: a reflection for agent A must never be retained into agent B's
 * bank.
 *
 * Outbound retaining is its own consent, separate from the recall-only `memory.hindsightBank`
 * setting: `memory.hindsightRetain: true` is what allows a write, and a room configured for recall
 * alone keeps making no network call at all. A Hindsight outage never fails the sweep or the review:
 * this function never throws. Log lines carry agent, bank, outcome, latency and reason only — never
 * the content or the token.
 */

/** The retrieval mode a conclusion is retained in: short and self-contained, not a transcript. */
export const CONCLUSION_MODE = "concise";

/** A conclusion is a conclusion, not the transcript: a longer text is cut before it is sent. */
export const MAX_CONCLUSION_CHARS = 2_000;

/** A retain that has not come back by then is treated as failed; a sweep must not hang on it. */
export const DEFAULT_RETAIN_TIMEOUT_MS = 6_000;

const DEFAULT_CONFIG_PATH = join(homedir(), ".hindsight", "coding-agent.json");

/** The bank naming a repository's harness sessions; never a destination for agent learning. */
const REPOSITORY_BANK_PREFIX = "coding-agent::";

/**
 * The colony's shared bank for collective conclusions (meeting and proposal-review decisions). It is
 * the only shared bank an agent's conclusion may reach: the repository bank holds harness sessions,
 * and an agent's own bank is private to her. The name is reserved: no agent owns it.
 */
export const COLONY_BANK = "anima-colony";

const AGENT_NAME = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * The exact bank that belongs to `agent`. Ownership is by exact name, never by prefix: agent names
 * may be hyphenated (`jade-x`), so a prefix rule would let `jade` write into `jade-x`'s bank.
 */
export function agentBank(agent: string): string {
  return `anima-${agent}`;
}

interface HindsightConfig {
  apiUrl: string;
  apiToken: string;
}

export interface RetainConclusionOptions {
  /** The agent whose learning this is. The bank must belong to her. */
  agent: string;
  /** The bank to retain into. For an agent's own learning it must be exactly `anima-<agent>`. */
  bank: string;
  /** The conclusion itself: a short statement, not a transcript. */
  content: string;
  /** Where the conclusion came from, e.g. `lucid dream reflection`. */
  context?: string;
  tags?: string[];
  /** Hindsight client config holding apiUrl and apiToken. Read on every call, never logged. */
  configPath?: string;
  /** Finite deadline for the write. */
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  log?: HindsightLog;
}

/** `ok` means the server answered the retain and counted a stored item; `queued` is accepted, not stored. */
export interface RetainConclusionResult {
  outcome: "ok" | "queued" | "error";
  reason?: string;
}

interface RetainResponse {
  operation_id?: unknown;
  operationId?: unknown;
  status?: unknown;
  success?: unknown;
  async?: unknown;
  items_count?: unknown;
}

const QUEUED_STATUSES = new Set(["queued", "pending", "processing", "in_progress", "in-progress", "running"]);
const FAILURE_STATUSES = new Set(["failed", "failure", "error", "cancelled", "canceled", "aborted", "rejected"]);

/**
 * Why `bank` cannot hold this agent's conclusion, or undefined when it can.
 *
 * Ownership is exact: the canonical `anima-<agent>` and nothing else. A hyphenated agent name makes
 * prefix matching unsafe (`jade` would claim `anima-jade-x`), and a suffix that merely looks like a
 * pilot is not an ownership proof, so neither is accepted. The repository bank is refused because it
 * holds harness sessions with private matters, and ANIMA agents never read it; another agent's bank
 * is refused because her learning is her own; the colony bank is reserved for collective conclusions
 * and is never an agent's own bank.
 */
export function agentBankProblem(agent: string, bank: string): string | undefined {
  if (!AGENT_NAME.test(agent)) return "invalid-agent";
  if (!bank) return "no-bank";
  if (bank.startsWith(REPOSITORY_BANK_PREFIX)) return "repository-bank";
  if (bank === COLONY_BANK) return "reserved-colony-bank";
  if (bank === agentBank(agent)) return undefined;
  return "not-agent-bank";
}

/** Why `bank` cannot hold a collective conclusion: only the exact colony bank can. */
export function colonyBankProblem(bank: string): string | undefined {
  if (!bank) return "no-bank";
  if (bank.startsWith(REPOSITORY_BANK_PREFIX)) return "repository-bank";
  if (bank !== COLONY_BANK) return "not-colony-bank";
  return undefined;
}

/**
 * The outbound consent decision for one agent's room: where her own learning may be retained, or
 * undefined when the room has not opted in.
 *
 * `memory.hindsightRetain: true` is the opt-in and `memory.hindsightBank` names the bank; a room
 * that only sets `hindsightBank` (the older, recall-only pilot) retains nothing. The bank must be
 * exactly her own `anima-<agent>`; a room configured with any other bank has no consent to retain,
 * so a configuration mistake fails closed instead of writing into someone else's bank.
 */
export function retainBankFor(agent: string, memory: MemoryConfig | undefined): string | undefined {
  if (memory?.hindsightRetain !== true) return undefined;
  const bank = memory.hindsightBank;
  if (!bank) return undefined;
  return agentBankProblem(agent, bank) === undefined ? bank : undefined;
}

function readConfig(path: string): HindsightConfig | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<HindsightConfig>;
    if (typeof parsed.apiUrl === "string" && typeof parsed.apiToken === "string" && parsed.apiUrl && parsed.apiToken) {
      return { apiUrl: parsed.apiUrl, apiToken: parsed.apiToken };
    }
    return null;
  } catch {
    return null;
  }
}

/** Cut a long reflection to a conclusion at a line boundary where there is one; mark the cut. */
export function boundConclusion(text: string, max: number = MAX_CONCLUSION_CHARS): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const cut = trimmed.slice(0, max - 2);
  const lastLine = cut.lastIndexOf("\n");
  const kept = lastLine > max / 2 ? cut.slice(0, lastLine) : cut;
  return `${kept.trimEnd()} …`;
}

/**
 * Retain `content` to `bank` for `agent`. Never throws: every failure comes back as an `error`
 * outcome with a reason, so a caller can retain without a try/catch and without letting a Hindsight
 * outage change a reflection's or a review's outcome.
 */
export async function retainConclusion(options: RetainConclusionOptions): Promise<RetainConclusionResult> {
  // The bank is checked before anything else: a misconfigured room must fail closed, never write
  // one agent's learning into another agent's bank or into the repository bank.
  return sendConclusion(options, agentBankProblem(options.agent, options.bank));
}

/**
 * The write itself, shared by the per-agent and the colony layers. `bankProblem`, when set, refuses
 * the bank before any network call.
 */
async function sendConclusion(
  options: RetainConclusionOptions,
  bankProblem?: string,
): Promise<RetainConclusionResult> {
  const started = Date.now();
  const done = (outcome: RetainConclusionResult["outcome"], reason?: string): RetainConclusionResult => {
    const level = outcome === "ok" ? "info" : "warn";
    (options.log ?? (() => {}))(level, "hindsight retain conclusion", {
      agent: options.agent,
      bank: options.bank,
      latencyMs: Date.now() - started,
      outcome,
      ...(reason ? { reason } : {}),
    });
    return { outcome, ...(reason ? { reason } : {}) };
  };

  if (bankProblem) return done("error", bankProblem);

  const content = boundConclusion(options.content);
  if (!content) return done("error", "empty-conclusion");

  const config = readConfig(options.configPath ?? DEFAULT_CONFIG_PATH);
  if (!config) return done("error", "config-unavailable");

  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_RETAIN_TIMEOUT_MS;
  const url = `${config.apiUrl.replace(/\/+$/, "")}/v1/default/banks/${encodeURIComponent(options.bank)}/memories`;
  const controller = new AbortController();
  // Race the request against the abort so a `fetchFn` that ignores the signal (a stub, or a host
  // that keeps the socket open) still cannot hold the caller past the deadline.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timer = undefined; // it fired; there is nothing left to clear
      controller.abort();
      reject(new DOMException("retain deadline exceeded", "AbortError"));
    }, timeoutMs);
  });
  try {
    const res = await Promise.race([
      (options.fetchFn ?? fetch)(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.apiToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          items: [
            {
              content,
              context: options.context ?? "agent conclusion",
              ...(options.tags && options.tags.length > 0 ? { tags: options.tags } : {}),
            },
          ],
          // The extraction mode the plugin's own retain uses: what survives is the conclusion, not
          // a transcript. Top-level, beside `items`, as the bank's retain request takes it.
          mode: CONCLUSION_MODE,
          async: false,
        }),
        signal: controller.signal,
      }),
      deadline,
    ]);
    if (!res.ok) return done("error", `status-${res.status}`);

    let body: RetainResponse | null = null;
    try {
      const text = (await Promise.race([res.text(), deadline])) as string;
      const parsed: unknown = text.trim() ? JSON.parse(text) : null;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as RetainResponse;
    } catch {
      // an unreadable body is no evidence of a stored conclusion, handled below
    }

    const status = typeof body?.status === "string" ? body.status.toLowerCase() : "";
    if (FAILURE_STATUSES.has(status)) return done("error", `status-${status}`);
    if (body?.success === false) return done("error", "success-false");
    const operationId = body?.operation_id ?? body?.operationId;
    if (res.status === 202 || operationId || QUEUED_STATUSES.has(status) || body?.async === true) {
      return done("queued", "not-confirmed");
    }
    // `success: true` alone proves the request was answered, not that anything was stored: Hindsight
    // 1.2.0's synchronous retain names a stored item with `items_count: 1`, and without that count the
    // acknowledgement stays unconfirmed rather than being reported as stored.
    const stored = typeof body?.items_count === "number" ? body.items_count : Number.NaN;
    if (!Number.isFinite(stored)) return done("error", body ? "no-item-count" : "unreadable-body");
    return stored >= 1 ? done("ok") : done("error", "no-items");
  } catch (error) {
    const aborted = controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
    return done("error", aborted ? "timeout" : error instanceof Error ? error.name : "unknown");
  } finally {
    // Every exit clears the deadline — success, HTTP failure, thrown request and timeout alike — so a
    // completed retain leaves no timer behind to fire against an already-finished call.
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }
}

export interface RetainVerdictOptions {
  /** The agent who reached the verdict. */
  agent: string;
  /**
   * Her own bank, when her room opted in. Her learning about her own review — what she saw and
   * decided — belongs here; absent means no per-agent retain.
   */
  agentBank?: string;
  /**
   * True when this verdict is a collective conclusion the colony may share. The caller decides this
   * from the review's kind and the repository's visibility; without it nothing reaches the colony
   * bank, so a private review stays private.
   */
  collective?: boolean;
  /** The verdict itself, e.g. `APPROVE`. Kept as one word so the conclusion stays short. */
  verdict: string;
  /** The short conclusion: the finding, not the review transcript. */
  conclusion: string;
  /** What was reviewed, so a later reader can tell two verdicts apart. */
  subject: string;
  context?: string;
  tags?: string[];
  configPath?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  log?: HindsightLog;
}

export interface RetainVerdictResult {
  /** The per-agent retain, when a bank was configured. */
  agent?: RetainConclusionResult;
  /** The colony retain, when a collective verdict was shared. */
  colony?: RetainConclusionResult;
}

/**
 * Retain a review verdict: once to the agent's own bank and, only for a verdict the caller marks
 * collective, once to the colony bank. A repository bank is refused for both, since ANIMA agents
 * never read harness sessions. Never throws, like `retainConclusion`; a Hindsight failure cannot
 * change the review.
 */
export async function retainVerdict(options: RetainVerdictOptions): Promise<RetainVerdictResult> {
  const content = `${options.subject}: ${options.verdict}\n\n${boundConclusion(options.conclusion)}`;
  const shared = {
    agent: options.agent,
    content,
    ...(options.context ? { context: options.context } : {}),
    ...(options.tags ? { tags: options.tags } : {}),
    ...(options.configPath ? { configPath: options.configPath } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    ...(options.log ? { log: options.log } : {}),
  };
  const result: RetainVerdictResult = {};
  if (options.agentBank) result.agent = await retainConclusion({ ...shared, bank: options.agentBank });
  if (options.collective === true) {
    // Only the exact colony bank is a shared destination; the repository bank is never one.
    result.colony = await sendConclusion({ ...shared, bank: COLONY_BANK }, colonyBankProblem(COLONY_BANK));
  }
  return result;
}
