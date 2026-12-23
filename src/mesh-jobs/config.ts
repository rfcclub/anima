import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { checkSkillsConfig, loadWorkConfig, type BudgetConfig, type WorkCaps, type WorkProfiles, type WorkProviderCaps } from "../work/config";
import type { SkillsConfig } from "../skills/types";
import { normalizeSafeRelativePath, type FoveaConfig } from "../work/fovea";
import { DEFAULT_PROVIDED_CAPS, parseProvidedCaps, type ProvidedCaps } from "../work/lane";

/** One ANIMA agent. It works as its mesh ID, with the credential of its current enrollment (rfcclub/anima#103). */
export interface MeshJobsWorker {
  agent: string;
  /** Review model for this worker's turns; set together, or neither (the room's own model). */
  provider?: string;
  model?: string;
}

/** One independent reviewer of a work's pull request (anima #135). */
export interface WorkReviewer {
  agent: string;
  meshId: string;
  login: string;
  /**
   * Whether this reviewer belongs to the main reviewer pool (default true). A reviewer outside it (one run on
   * another host) is neither counted against the review load caps nor refused by them (rfcclub/anima#823).
   */
  pool?: boolean;
}

/**
 * An agent that may also carry works, besides `author`. It works as its own mesh ID, and its pull requests and
 * reviews carry its own GitHub actor (`actor`), not the primary `authorActor`.
 */
export interface WorkExtraAuthor { agent: string; meshId: string; actor?: string; adapter?: "off" | "low" }

/** The castle work loop (anima #135). Absent unless `work.enabled` is true. */
export interface MeshJobsWorkConfig {
  /** The one logical agent that carries works; must be one of `workers`. */
  author: string;
  /** Optional work-session model; set together, or neither (the work default). */
  provider?: string;
  model?: string;
  /** Optional stronger exploration model for native prewalk (#276). */
  walker?: { provider: string; model: string };
  externalAdapter?: "off" | "low";
  /** Observe repeated calls by default; enforcement requires explicit operator opt-in. */
  progressGuardEnforce?: boolean;
  /** Total snapshot time per session; exhaustion skips observations and disables enforcement. */
  progressObservationBudgetMs?: number;
  /** Exact relative paths whose read calls are known polling. */
  progressPollingReadPaths?: string[];
  /** Exact shell command strings whose executions are known polling. */
  progressPollingCommands?: string[];
  /**
   * Pull-based work order lane cutover mode (#917).
   * - `shadow` (default): scanner & Backops run beside the legacy work loop while skipping live legacy issues.
   * - `active`: disables legacy crash recovery and runs pull-based work orders without in-place resumption.
   */
  orderMode?: "shadow" | "active";
  /**
   * Pull-based review order lane cutover mode (#935).
   * - `shadow` (default): scanner writes review orders beside legacy `dispatchPrReviews`.
   * - `active`: starts the production review-lane worker and disables `dispatchPrReviews`.
   */
  reviewOrderMode?: "shadow" | "active";
  /**
   * When true, a work that ends at its time or session limit with an uncommitted tree is judged, committed and opened
   * as a draft pull request by the host (rfcclub/anima#305). Off unless the operator sets it.
   */
  hostPublish: boolean;
  /** Opt-in silent tool-argument repairs per work profile (rfcclub/anima#277). Off by default. */
  silentToolRepairs?: boolean;
  /** Opt-in sandboxed fovea code-map configuration (rfcclub/anima#278). Off by default. */
  codeMap?: FoveaConfig;
  /** Opt-in Agent Skills (agentskills.io) configuration (rfcclub/anima#274). Clean profile by default. */
  skills?: SkillsConfig;
  /** Optional limits for new works; omitted limits use the work defaults. */
  caps?: Partial<WorkCaps>;
  /**
   * Named provider profiles (issue #740) and the name of the default one. Absent: the single configured pair is the
   * default and every work behaves as before. A profile carries no key, token or endpoint.
   */
  profiles?: WorkProfiles;
  defaultProfile?: string;
  /** Per-provider session capacity, shared by every profile that names the provider (issue #740). */
  providerCaps?: Record<string, WorkProviderCaps>;
  /** The budget granted to each agent (rfcclub/anima#776); omitted values use the work defaults. */
  budget?: Partial<BudgetConfig>;
  /** The GitHub login the author's pull requests and reviews carry. */
  authorActor: string;
  authorMeshId: string;
  /**
   * More agents that may carry works, so several works run at once (one writer per work). Each must be a listed
   * worker and never a reviewer, and may name its own GitHub `actor` (the login its pull requests and reviews
   * carry); without one its works fail closed, since no actor is guessed. A work is pinned to the author that first
   * claims it and is verified against that author's actor. They share the model and the limits above.
   * Absent or empty: `author` alone carries every work, as before.
   */
  extraAuthors?: WorkExtraAuthor[];
  /** Model answering a turn when the work's own provider is rate limited, out of quota, failing or timing out. */
  fallback?: { provider: string; model: string };
  /** Maximum simultaneous works in this runtime. Defaults to the number of authors. */
  maxConcurrentWorks?: number;
  /** The presence agent whose mesh identity enqueues and confirms review and revise jobs. */
  enqueuer: string;
  base: string;
  /** Per-repository base branch (anima #372); a repository without an entry uses `base`. */
  repoBases?: Record<string, string>;
  reviewers: WorkReviewer[];
  /**
   * How many open pull requests one pool reviewer may hold at a time (rfcclub/anima#823). Absent means no cap, so
   * the claim behavior is unchanged.
   */
  reviewerLoadCap?: number;
  /** How many pool reviewers may work one pull request head (rfcclub/anima#823). Absent means no cap. */
  reviewersPerPullRequestCap?: number;
  /**
   * GitHub logins of outside reviewers (a cloud review bot, the owner's own review account) whose standing change
   * request on the current head starts a revise. They never count as approvals for the merge. Operator config only.
   */
  externalReviewers: string[];
  /**
   * The mesh ID told once when a lane review job stays unclaimed past both re-review deadlines (rfcclub/anima#730).
   * Absent: the reconciler logs one error instead and nobody is told.
   * Also where the lane sends its scheduled telemetry report (rfcclub/anima#715). The report is local work telemetry,
   * so delivery stays on this machine: a recipient on any other machine is refused at the send and the report is
   * written to the lane log instead. Absent, it goes to the lane log, never over Mesh.
   */
  ownerMeshId?: string;
  /** Dedicated, independently controlled Mesh installations authorized for manual budget decisions. */
  budgetOwnerMeshId?: string;
  budgetOrchestratorMeshId?: string;
  /** How long a lane review job may sit unclaimed before one other reviewer is offered it. Defaults to 15 minutes. */
  rereviewFirstDeadlineMs?: number;
  /** How long the offer may sit unclaimed before the owner is told once. Defaults to 45 minutes. */
  rereviewSecondDeadlineMs?: number;
  /**
   * How long a notified reviewer may stay silent about the current head without its standing change request blocking
   * the merge (rfcclub/anima#731). Counted from the notification about that head, per reviewer and per head. Default
   * two hours.
   */
  staleChangeRequestMs: number;
  /**
   * How long a revise job may produce no report before its work is parked as stalled (rfcclub/anima#781). Default two
   * hours. Counted from the job's dispatch and from the last event that shows the job did something.
   */
  reviseStallMs: number;
  releaseBackoffMs: number;
  reconcileIntervalMs: number;
  perToolCallMs: number;
  /**
   * Listed workers that may carry a `provided` work (anima #741): they run their own session with their own tokens
   * and get only the broker capability, never a GitHub credential. Never the author or a reviewer. Absent or empty:
   * no provided claimer, and every work is an `anima` work, as before.
   */
  providedClaimers: string[];
  /** Caps of provided sessions; separate from the in-process caps. */
  providedCaps: ProvidedCaps;
  /**
   * Where a work clones from; `{repo}` is replaced by owner/name. Either an https URL or an absolute path on this
   * machine (a checkout kept up to date by the operator), which needs no network and no credential.
   */
  cloneUrl: string;
}

export interface MeshJobsConfig {
  gatewayUrl: string;
  intervalMs: number;
  heartbeatMs: number;
  turnTimeoutMs: number;
  workers: MeshJobsWorker[];
  work?: MeshJobsWorkConfig;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);

export function defaultMeshJobsConfigPath(): string {
  return Bun.env.ANIMA_MESH_JOBS_CONFIG ?? join(process.env.HOME ?? "~", ".anima", "secrets", "mesh-jobs.json");
}

/**
 * Returns null when the file is absent (consumer off). Throws on any invalid
 * field. Error messages name the field and never include its value.
 */
export function loadMeshJobsConfig(path: string): MeshJobsConfig | null {
  if (!existsSync(path)) return null;
  const mode = statSync(path).mode & 0o777;
  if (mode !== 0o600) throw new Error(`mesh jobs config must be mode 0600, got ${mode.toString(8)}`);

  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  } catch {
    throw new Error("mesh jobs config must contain valid JSON");
  }

  const gatewayUrl = parseGatewayUrl(raw.gatewayUrl);
  const intervalMs = parseMs(raw.intervalMs, "intervalMs", 60_000, 10_000);
  const heartbeatMs = parseMs(raw.heartbeatMs, "heartbeatMs", 60_000, 1_000);
  const turnTimeoutMs = parseMs(raw.turnTimeoutMs, "turnTimeoutMs", 600_000, 1_000);

  if (!Array.isArray(raw.workers) || raw.workers.length === 0) {
    throw new Error("mesh jobs config needs at least one entry in workers");
  }
  const workers = raw.workers.map((value, index) => parseWorker(value, index));
  const work = parseWork(raw.work, workers);
  return { gatewayUrl, intervalMs, heartbeatMs, turnTimeoutMs, workers, ...(work ? { work } : {}) };
}

function parseGatewayUrl(value: unknown): string {
  let url: URL;
  try {
    url = new URL(typeof value === "string" ? value : "");
  } catch {
    throw new Error("mesh jobs config: invalid gatewayUrl");
  }
  // The gateway is loopback-only (colony-mesh#4 is open), so a remote URL is a mistake.
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname) || !url.port) {
    throw new Error("mesh jobs config: gatewayUrl must be http://127.0.0.1:<port> or http://localhost:<port>");
  }
  return url.origin;
}

function parseMs(value: unknown, field: string, fallback: number, min: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new Error(`mesh jobs config: ${field} must be an integer of at least ${min}`);
  }
  return value;
}

/**
 * A worker's logical agent name. It is the identity every agent-shaped field is written in and the one a claim
 * carries (`worker.agent`), which is why the provided allow-list uses it too: an entry written in any other shape
 * (a mesh ID, a login) could never match a claimant. Defined once so the worker list and the allow-list cannot drift.
 */
const AGENT_NAME = /^[a-z0-9][a-z0-9_-]*$/;

function parseWorker(value: unknown, index: number): MeshJobsWorker {
  const worker = (value ?? {}) as Record<string, unknown>;
  const fail = (field: string): never => {
    throw new Error(`mesh jobs worker ${index}: invalid ${field}`);
  };
  const agent = typeof worker.agent === "string" && AGENT_NAME.test(worker.agent) ? worker.agent : fail("agent");
  for (const field of ["address", "capability"]) {
    if (field in worker) throw new Error(`mesh jobs worker ${index}: remove ${field}; the worker uses the agent's mesh ID and enrollment`);
  }
  if (worker.provider === undefined && worker.model === undefined) return { agent };
  const provider = typeof worker.provider === "string" && worker.provider.length > 0 ? worker.provider : fail("provider");
  const model = typeof worker.model === "string" && worker.model.length > 0 ? worker.model : fail("model");
  return { agent, provider, model };
}

const MESH_ID = /^[a-z0-9][a-z0-9_.-]*@[a-z0-9][a-z0-9_.-]*$/;
const WORK_KEYS = new Set(["enabled", "author", "provider", "model", "walker", "caps", "budget", "profiles", "defaultProfile", "providerCaps", "externalAdapter", "orderMode", "reviewOrderMode", "hostPublish", "progressGuardEnforce", "progressObservationBudgetMs", "progressPollingReadPaths", "progressPollingCommands", "silentToolRepairs", "codeMap", "skills", "authorActor", "authorMeshId", "extraAuthors", "maxConcurrentWorks", "fallback", "enqueuer", "base", "repoBases", "reviewers", "reviewerLoadCap", "reviewersPerPullRequestCap", "externalReviewers", "staleChangeRequestMs", "reviseStallMs", "releaseBackoffMs", "reconcileIntervalMs", "perToolCallMs", "cloneUrl", "ownerMeshId", "budgetOwnerMeshId", "budgetOrchestratorMeshId", "rereviewFirstDeadlineMs", "rereviewSecondDeadlineMs", "providedClaimers", "providedCaps"]);

const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BASE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

/**
 * A branch name git accepts as a ref (`git check-ref-format --branch`). The character set is already limited, so the
 * remaining rules are per component: not empty, not starting with a dot, not ending in `.lock`; and not ending in a
 * dot or holding `..` anywhere.
 */
function validBaseBranch(branch: string): boolean {
  if (!BASE_BRANCH.test(branch) || branch.includes("..") || branch.endsWith(".")) return false;
  return branch.split("/").every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"));
}

/**
 * Per-repository base branches (anima #372): `{ "owner/name": "branch" }`. Keys are normalised to lower case and
 * a repository may appear only once, in any case. A branch is checked with the same rules the workspace applies.
 * Never names the offending value, only the field.
 */
function parseRepoBases(value: unknown): Record<string, string> {
  const fail = (): never => { throw new Error("mesh jobs config: invalid work.repoBases"); };
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail();
  const out: Record<string, string> = {};
  for (const [repo, branch] of Object.entries(value as Record<string, unknown>)) {
    if (!REPO_NAME.test(repo) || repo.includes("..")) fail();
    const key = repo.toLowerCase();
    if (key in out) fail();
    if (typeof branch !== "string" || !validBaseBranch(branch)) fail();
    out[key] = branch as string;
  }
  return out;
}

const LOGIN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?(?:\[bot\])?$/i;

/**
 * `work.extraAuthors`: `[{ agent, meshId, actor? }]`. Every agent is a listed worker, differs from the primary author
 * and from every reviewer, and no agent, mesh ID or GitHub actor repeats, so an author never reviews and no identity is
 * shared. `actor` is the GitHub login this author's own pull requests and reviews carry; it is optional, and a work
 * pinned to an author without one fails closed. An actor that equals a reviewer's or an outside reviewer's login is
 * rejected here, as an `extraAuthors` error. Never names the offending value, only the field.
 */
function parseExtraAuthors(
  value: unknown, workers: MeshJobsWorker[], author: string, authorMeshId: string, authorActor: string, reviewers: unknown,
  externalReviewers: unknown,
): WorkExtraAuthor[] {
  const fail = (): never => { throw new Error("mesh jobs config: invalid work.extraAuthors"); };
  if (value === undefined) return [];
  if (!Array.isArray(value)) return fail();
  const reviewerList = Array.isArray(reviewers) ? (reviewers as Array<Record<string, unknown>>) : [];
  const reviewerLogins = new Set(reviewerList.flatMap((r) => (typeof r?.login === "string" ? [r.login.toLowerCase()] : [])));
  // Read before `externalReviewers` itself is validated: only its string entries can collide with an actor.
  for (const login of Array.isArray(externalReviewers) ? externalReviewers : []) {
    if (typeof login === "string") reviewerLogins.add(login.toLowerCase());
  }
  const agents = new Set<string>([author]);
  const meshIds = new Set<string>([authorMeshId.toLowerCase()]);
  const actors = new Set<string>([authorActor.toLowerCase()]);
  const out: WorkExtraAuthor[] = [];
  for (const entry of value as unknown[]) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return fail();
    const { agent, meshId, actor, adapter, ...rest } = entry as Record<string, unknown>;
    if (Object.keys(rest).length > 0) return fail();
    if (typeof agent !== "string" || !AGENT_NAME.test(agent)) return fail();
    if (typeof meshId !== "string" || !MESH_ID.test(meshId)) return fail();
    if (actor !== undefined && (typeof actor !== "string" || !LOGIN.test(actor))) return fail();
    if (adapter !== undefined && adapter !== "off" && adapter !== "low") return fail();
    if (!workers.some((worker) => worker.agent === agent)) return fail();
    if (agents.has(agent) || meshIds.has(meshId.toLowerCase())) return fail();
    if (reviewerList.some((r) => r?.agent === agent || (typeof r?.meshId === "string" && r.meshId.toLowerCase() === meshId.toLowerCase()))) return fail();
    if (typeof actor === "string") {
      if (actors.has(actor.toLowerCase()) || reviewerLogins.has(actor.toLowerCase())) return fail();
      actors.add(actor.toLowerCase());
    }
    agents.add(agent);
    meshIds.add(meshId.toLowerCase());
    out.push({ agent, meshId, ...(typeof actor === "string" ? { actor } : {}), ...(adapter !== undefined ? { adapter } : {}) });
  }
  return out;
}

/**
 * `work.providedClaimers`: listed workers that may carry a `provided` work (anima #741). An entry names a worker by its
 * logical agent name — the same identity `workers[].agent` and a claim's `worker` field use, validated by the same
 * `AGENT_NAME` — so any accepted entry is one the claim check can actually match. A mesh ID or a GitHub login is not
 * that identity and is refused rather than stored as an allow-list entry that could never match a claimant.
 * Each must be a listed worker and may not be an author or a reviewer, since one agent has one lane kind. No repeats.
 * Absent or empty: no provided claimer. Never names the offending value, only the field.
 */
function parseProvidedClaimers(value: unknown, workers: MeshJobsWorker[], animaLane: Set<string>): string[] {
  const fail = (): never => { throw new Error("mesh jobs config: invalid work.providedClaimers"); };
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20) return fail();
  const out: string[] = [];
  for (const agent of value as unknown[]) {
    if (typeof agent !== "string" || !AGENT_NAME.test(agent)) return fail();
    if (!workers.some((worker) => worker.agent === agent)) return fail();
    if (animaLane.has(agent) || out.includes(agent)) return fail();
    out.push(agent);
  }
  return out;
}

/** Null when absent or disabled. Every other problem is an error naming `work.<field>`. */
function parseWork(value: unknown, workers: MeshJobsWorker[]): MeshJobsWorkConfig | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("mesh jobs config: work must be an object");
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) if (!WORK_KEYS.has(key)) throw new Error(`mesh jobs config: unknown field work.${key}`);
  if (raw.enabled !== true) return null;

  const fail = (field: string): never => { throw new Error(`mesh jobs config: invalid work.${field}`); };
  const text = (field: string): string => (typeof raw[field] === "string" && (raw[field] as string).trim() !== "" ? (raw[field] as string) : fail(field));
  const name = (field: string): string => { const v = text(field); return AGENT_NAME.test(v) ? v : fail(field); };
  const meshId = (field: string): string => { const v = text(field); return MESH_ID.test(v) ? v : fail(field); };
  const ms = (field: string, fallback: number, min: number, max = 3_600_000): number => {
    if (raw[field] === undefined) return fallback;
    const v = raw[field];
    return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : fail(field);
  };

  const author = name("author");
  const externalAdapter = raw.externalAdapter === undefined ? "off" : raw.externalAdapter;
  if (externalAdapter !== "off" && externalAdapter !== "low") fail("externalAdapter");
  const orderMode = raw.orderMode;
  if (orderMode !== undefined && orderMode !== "shadow" && orderMode !== "active") fail("orderMode");
  const reviewOrderMode = raw.reviewOrderMode;
  if (reviewOrderMode !== undefined && reviewOrderMode !== "shadow" && reviewOrderMode !== "active") fail("reviewOrderMode");
  const hostPublish = raw.hostPublish === undefined ? false : raw.hostPublish;
  if (typeof hostPublish !== "boolean") fail("hostPublish");
  const progressGuardEnforce = raw.progressGuardEnforce === undefined ? false : raw.progressGuardEnforce;
  if (typeof progressGuardEnforce !== "boolean") fail("progressGuardEnforce");
  const progressObservationBudgetMs = ms("progressObservationBudgetMs", 1_000, 0);
  let progressPollingReadPaths: string[] = [];
  if (raw.progressPollingReadPaths !== undefined) {
    if (!Array.isArray(raw.progressPollingReadPaths) || raw.progressPollingReadPaths.length > 64) fail("progressPollingReadPaths");
    progressPollingReadPaths = (raw.progressPollingReadPaths as unknown[]).map((path) => {
      if (typeof path !== "string" || path.length === 0 || path.length > 512 || /[\\\x00-\x1f\x7f]/.test(path) ||
          path.startsWith("/") || path.split("/").some((part) => part === "" || part === "." || part === "..")) {
        return fail("progressPollingReadPaths");
      }
      return path;
    });
  }
  let progressPollingCommands: string[] = [];
  if (raw.progressPollingCommands !== undefined) {
    if (!Array.isArray(raw.progressPollingCommands) || raw.progressPollingCommands.length > 64) fail("progressPollingCommands");
    progressPollingCommands = (raw.progressPollingCommands as unknown[]).map((command) => {
      if (typeof command !== "string" || command.length === 0 || command.length > 512 || /[\x00-\x1f\x7f]/.test(command)) {
        return fail("progressPollingCommands");
      }
      return command;
    });
  }
  if (!workers.some((worker) => worker.agent === author)) fail("author");
  let provider: string | undefined;
  let model: string | undefined;
  if (raw.provider !== undefined || raw.model !== undefined) {
    provider = text("provider");
    model = text("model");
  }
  let caps: Partial<WorkCaps> | undefined;
  if (raw.caps !== undefined) {
    if (typeof raw.caps !== "object" || raw.caps === null || Array.isArray(raw.caps)) fail("caps");
    caps = raw.caps as Partial<WorkCaps>;
    try {
      loadWorkConfig({ caps });
    } catch {
      fail("caps");
    }
  }
  // Named profiles (issue #740): the same validation the work config uses, so a bad profile is refused here.
  let profiles: WorkProfiles | undefined;
  let providerCaps: Record<string, WorkProviderCaps> | undefined;
  // Each map is validated on its own, so a bad profile is reported as `profiles` and a bad pool as `providerCaps`
  // even when both are present (issue #740).
  if (raw.profiles !== undefined || raw.defaultProfile !== undefined) {
    try {
      profiles = loadWorkConfig({
        ...(caps !== undefined ? { caps } : {}),
        profiles: { defaultProfile: raw.defaultProfile, profiles: raw.profiles } as unknown as WorkProfiles,
      }).profiles;
    } catch {
      fail("profiles");
    }
  }
  if (raw.providerCaps !== undefined) {
    try {
      providerCaps = loadWorkConfig({ providerCaps: raw.providerCaps as Record<string, WorkProviderCaps> }).providerCaps;
    } catch {
      fail("providerCaps");
    }
  }
  let budget: Partial<BudgetConfig> | undefined;
  if (raw.budget !== undefined) {
    if (typeof raw.budget !== "object" || raw.budget === null || Array.isArray(raw.budget)) fail("budget");
    budget = raw.budget as Partial<BudgetConfig>;
    try {
      loadWorkConfig({ budget });
    } catch {
      fail("budget");
    }
  }
  const authorActor = text("authorActor");
  const authorMeshId = meshId("authorMeshId");
  const enqueuer = name("enqueuer");
  const base = text("base");
  const repoBases = raw.repoBases === undefined ? undefined : parseRepoBases(raw.repoBases);

  const extraAuthors = parseExtraAuthors(raw.extraAuthors, workers, author, authorMeshId, authorActor, raw.reviewers, raw.externalReviewers);
  // Every author, primary or extra, has its own GitHub actor: no reviewer or outside reviewer may share one.
  const authorActors = new Set<string>([authorActor.toLowerCase(), ...extraAuthors.flatMap((extra) => extra.actor ? [extra.actor.toLowerCase()] : [])]);
  const parsePair = (field: "fallback" | "walker"): { provider: string; model: string } | undefined => {
    if (raw[field] === undefined) return undefined;
    const p = raw[field] as Record<string, unknown>;
    if (typeof p !== "object" || p === null || Array.isArray(p) || Object.keys(p).some((k) => k !== "provider" && k !== "model")) fail(field);
    if (typeof p.provider !== "string" || !p.provider.trim() || typeof p.model !== "string" || !p.model.trim()) fail(field);
    return { provider: p.provider as string, model: p.model as string };
  };
  const walker = parsePair("walker");
  const fallback = parsePair("fallback");
  const maxConcurrentWorks = raw.maxConcurrentWorks === undefined ? 1 + extraAuthors.length : raw.maxConcurrentWorks;
  if (typeof maxConcurrentWorks !== "number" || !Number.isSafeInteger(maxConcurrentWorks) || maxConcurrentWorks < 1) {
    fail("maxConcurrentWorks");
  }

  if (!Array.isArray(raw.reviewers) || raw.reviewers.length === 0) fail("reviewers");
  const reviewers: WorkReviewer[] = (raw.reviewers as unknown[]).map((entry) => {
    const r = (entry ?? {}) as Record<string, unknown>;
    const ok = typeof r.agent === "string" && AGENT_NAME.test(r.agent)
      && typeof r.meshId === "string" && MESH_ID.test(r.meshId)
      && typeof r.login === "string" && r.login.trim() !== ""
      && (r.pool === undefined || typeof r.pool === "boolean");
    if (!ok) return fail("reviewers");
    // the author never reviews its own work
    if (r.agent === author || r.meshId === authorMeshId || authorActors.has((r.login as string).toLowerCase())) return fail("reviewers");
    return {
      agent: r.agent as string, meshId: r.meshId as string, login: r.login as string,
      ...(r.pool === false ? { pool: false } : {}),
    };
  });

  // The two review load caps (rfcclub/anima#823): optional positive integers, absent means off.
  const reviewCap = (field: "reviewerLoadCap" | "reviewersPerPullRequestCap"): number | undefined => {
    if (raw[field] === undefined) return undefined;
    const v = raw[field];
    return typeof v === "number" && Number.isSafeInteger(v) && v >= 1 ? v : fail(field);
  };
  const reviewerLoadCap = reviewCap("reviewerLoadCap");
  const reviewersPerPullRequestCap = reviewCap("reviewersPerPullRequestCap");

  const externalReviewers: string[] = [];
  if (raw.externalReviewers !== undefined) {
    if (!Array.isArray(raw.externalReviewers) || raw.externalReviewers.length > 10) fail("externalReviewers");
    for (const login of raw.externalReviewers as unknown[]) {
      const ok = typeof login === "string" && LOGIN.test(login)
        && !authorActors.has(login.toLowerCase())
        && !externalReviewers.some((seen) => seen.toLowerCase() === login.toLowerCase());
      if (!ok) fail("externalReviewers");
      externalReviewers.push(login as string);
    }
  }

  // A provided claimer is never an in-process author or a reviewer: one agent has one lane kind.
  const providedClaimers = parseProvidedClaimers(raw.providedClaimers, workers, new Set([
    author, ...extraAuthors.map((extra) => extra.agent), ...reviewers.map((r) => r.agent),
  ]));
  let providedCaps: ProvidedCaps = DEFAULT_PROVIDED_CAPS as ProvidedCaps;
  if (raw.providedCaps !== undefined) {
    try {
      providedCaps = parseProvidedCaps(raw.providedCaps as Partial<ProvidedCaps>);
    } catch {
      fail("providedCaps");
    }
  }

  const cloneUrl = raw.cloneUrl === undefined ? "https://github.com/{repo}.git" : text("cloneUrl");
  const localPath = cloneUrl.startsWith("/") && !cloneUrl.split("/").includes("..") && !/["\\\n\r\0]/.test(cloneUrl);
  if (!(cloneUrl.startsWith("https://") || localPath) || !cloneUrl.includes("{repo}")) fail("cloneUrl");

  const ownerMeshId = raw.ownerMeshId === undefined ? undefined : meshId("ownerMeshId");

  const decisionPrincipal = (field: "budgetOwnerMeshId" | "budgetOrchestratorMeshId") => {
    if (raw[field] === undefined) return undefined;
    const value = meshId(field);
    if (!/^[a-z0-9][a-z0-9_-]*-[a-z0-9_-]+@[a-z0-9_-]+$/.test(value) ||
        [authorMeshId, ...extraAuthors.map((entry) => entry.meshId), ...reviewers.map((entry) => entry.meshId)].includes(value)) fail(field);
    return value;
  };
  const budgetOwnerMeshId = decisionPrincipal("budgetOwnerMeshId");
  const budgetOrchestratorMeshId = decisionPrincipal("budgetOrchestratorMeshId");
  if (budgetOwnerMeshId && budgetOwnerMeshId === budgetOrchestratorMeshId) fail("budgetOrchestratorMeshId");

  const silentToolRepairs = raw.silentToolRepairs === undefined ? false : raw.silentToolRepairs;
  if (typeof silentToolRepairs !== "boolean") fail("silentToolRepairs");
  const codeMap = raw.codeMap === undefined ? undefined : parseCodeMap(raw.codeMap);
  let skills: SkillsConfig | undefined;
  if (raw.skills !== undefined) {
    try {
      skills = checkSkillsConfig(raw.skills);
    } catch {
      fail("skills");
    }
  }
  const staleChangeRequestMs = ms("staleChangeRequestMs", 7_200_000, 60_000, 7 * 24 * 3_600_000);
  const reviseStallMs = ms("reviseStallMs", 7_200_000, 60_000, 7 * 24 * 3_600_000);
  return {
    author, ...(ownerMeshId !== undefined ? { ownerMeshId } : {}), ...(provider && model ? { provider, model } : {}), ...(walker ? { walker } : {}), ...(fallback ? { fallback } : {}), ...(caps !== undefined ? { caps } : {}), ...(budget !== undefined ? { budget } : {}), ...(profiles ? { profiles, defaultProfile: profiles.defaultProfile } : {}), ...(providerCaps ? { providerCaps } : {}), externalAdapter: externalAdapter as "off" | "low", ...(orderMode ? { orderMode: orderMode as "shadow" | "active" } : {}), ...(reviewOrderMode ? { reviewOrderMode: reviewOrderMode as "shadow" | "active" } : orderMode === "active" ? { reviewOrderMode: "active" as const } : {}), hostPublish: hostPublish as boolean, ...(silentToolRepairs ? { silentToolRepairs: true } : {}), ...(codeMap ? { codeMap } : {}), ...(skills ? { skills } : {}),
    authorActor, authorMeshId, extraAuthors, maxConcurrentWorks: maxConcurrentWorks as number, enqueuer, base, ...(repoBases ? { repoBases } : {}), reviewers, ...(reviewerLoadCap !== undefined ? { reviewerLoadCap } : {}),
    ...(reviewersPerPullRequestCap !== undefined ? { reviewersPerPullRequestCap } : {}),
    externalReviewers, cloneUrl, staleChangeRequestMs, reviseStallMs,
    ...(budgetOwnerMeshId ? { budgetOwnerMeshId } : {}),
    ...(budgetOrchestratorMeshId ? { budgetOrchestratorMeshId } : {}),
    rereviewFirstDeadlineMs: ms("rereviewFirstDeadlineMs", 15 * 60_000, 60_000),
    rereviewSecondDeadlineMs: ms("rereviewSecondDeadlineMs", 45 * 60_000, 120_000),
    providedClaimers, providedCaps,
    progressGuardEnforce: progressGuardEnforce as boolean, progressObservationBudgetMs, progressPollingReadPaths, progressPollingCommands,
    releaseBackoffMs: ms("releaseBackoffMs", 30_000, 5_000),
    reconcileIntervalMs: ms("reconcileIntervalMs", 60_000, 10_000),
    perToolCallMs: ms("perToolCallMs", 120_000, 1_000, 600_000),
  };
}

const CODE_MAP_KEYS = new Set(["enabled", "binary", "timeoutMs", "maxMemoryMb", "memoryPollMs", "maxFilesHint", "maxOutputChars", "ignorePaths", "useDefaultIgnoreProfile"]);

function parseCodeMap(value: unknown): FoveaConfig {
  const fail = (sub?: string): never => {
    throw new Error(sub ? `mesh jobs config: invalid work.codeMap.${sub}` : "mesh jobs config: invalid work.codeMap");
  };
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail();
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) if (!CODE_MAP_KEYS.has(key)) fail(key);
  if (typeof raw.enabled !== "boolean") fail("enabled");
  const enabled = raw.enabled as boolean;
  const rawBin = raw.binary === undefined ? "" : raw.binary;
  if (typeof rawBin !== "string" || /[\0\r\n]/.test(rawBin)) fail("binary");
  const binary = rawBin as string;
  if (enabled && (!binary || !binary.startsWith("/"))) fail("binary");
  if (!enabled && binary && !binary.startsWith("/")) fail("binary");

  const intOpt = (field: string, min: number, max: number): number | undefined => {
    if (raw[field] === undefined) return undefined;
    const n = raw[field];
    if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max) fail(field);
    return n as number;
  };
  const timeoutMs = intOpt("timeoutMs", 100, 60_000);
  const maxMemoryMb = intOpt("maxMemoryMb", 32, 4_096);
  const memoryPollMs = intOpt("memoryPollMs", 25, 500);
  const maxFilesHint = intOpt("maxFilesHint", 100, 50_000);
  const maxOutputChars = intOpt("maxOutputChars", 256, 60_000);
  if (raw.useDefaultIgnoreProfile !== undefined && typeof raw.useDefaultIgnoreProfile !== "boolean") {
    fail("useDefaultIgnoreProfile");
  }
  const useDefaultIgnoreProfile = raw.useDefaultIgnoreProfile as boolean | undefined;
  let ignorePaths: string[] | undefined;
  if (raw.ignorePaths !== undefined) {
    if (!Array.isArray(raw.ignorePaths) || raw.ignorePaths.length > 50) fail("ignorePaths");
    ignorePaths = (raw.ignorePaths as unknown[]).map((entry) => {
      const normalized = normalizeSafeRelativePath(entry);
      return normalized ?? fail("ignorePaths");
    });
  }
  return {
    enabled,
    binary,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxMemoryMb !== undefined ? { maxMemoryMb } : {}),
    ...(memoryPollMs !== undefined ? { memoryPollMs } : {}),
    ...(maxFilesHint !== undefined ? { maxFilesHint } : {}),
    ...(maxOutputChars !== undefined ? { maxOutputChars } : {}),
    ...(useDefaultIgnoreProfile !== undefined ? { useDefaultIgnoreProfile } : {}),
    ...(ignorePaths !== undefined ? { ignorePaths } : {}),
  };
}
