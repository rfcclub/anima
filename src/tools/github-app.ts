import { createPrivateKey, createSign } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ToolPolicy } from "../config/types";
import registry from "../../data/github-apps.json";
import { canonicalize, isPathInside } from "./policy-enforcer";
import { deniedGithubAction } from "./github-actions";
import { reviewBudgets, type RefusalReason, type ReviewBudgets } from "./review-budget";
import { parseReviewHead, REVIEW_DIFF_ONLY_ENV, REVIEW_HEAD_ENV, withDiffOnlyNote } from "./review-head";
import { APPROVAL_BOX_MARKER, approvalMarker, APPROVAL_LABEL, intentRevision, legacyApprovalLogins, noteMarker, objectionMarker, revisionMarker, WORKFLOW_LOGIN } from "../mesh-jobs/intent-quorum";
import { reviewEventForBody, type ReviewEvent } from "../mesh-jobs/review-text";
import { decideReviewPost } from "./review-post-rules";
import { pushRefusalFromGit } from "../work/push-refusal";
import { shellPermissionLevel } from "./agent-shell-rules";

export interface GithubDeps {
  fetch: typeof fetch;
  readKeyPem: (slug: string) => string;
  runGit: (args: string[], opts: { cwd: string; env: Record<string, string> }) => Promise<{ code: number; out: string }>;
  now: () => number;
  appendLog: (line: string) => void;
  /** Intent-review budgets. Defaults to the process-wide instance, which adopts ANIMA_INTENT_REVIEW. */
  budgets?: ReviewBudgets;
  /** How far back an identical comment by the same App counts as a duplicate. Default one hour. */
  duplicateWindowMs?: number;
  /** How comments are compared for the duplicate check. Defaults to the environment, else `normalized`. */
  duplicateMatch?: DuplicateMatch;
}

export interface GithubCtx {
  agentName?: string;
  policy?: ToolPolicy | null;
  cwd?: string;
  deps?: Partial<GithubDeps>;
}

const TOOL = "anima_github";
const API = "https://api.github.com";
const PROTECTED_BRANCHES = new Set(["master", "dev"]);
const MAX_INLINE_COMMENTS = 50;
const MAX_CITED_PATHS = 20;
const THREAD_QUERY = "query($owner:String!,$name:String!,$pr:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$pr){reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{id isResolved isOutdated path line comments(first:20){nodes{databaseId author{login} body}}}}}}}";
const MAX_THREAD_PAGES = 10;
const DEFAULT_DUPLICATE_WINDOW_MS = 3_600_000;
const MAX_DUPLICATE_PAGES = 5;
const APPS = registry as Record<string, { appId: number; slug: string }>;
const tokenCache = new Map<string, { token: string; expiresAt: number }>();
const postedReviews = new Map<string, string>();

function reviewStateFor(event: ReviewEvent): "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" {
  return event === "APPROVE" ? "APPROVED" : event === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : "COMMENTED";
}

/** True when the agent name has a registered GitHub App. */
export function hasGithubApp(agent: string): boolean {
  return Object.prototype.hasOwnProperty.call(APPS, agent);
}

export function _resetGithubTokenCache(): void {
  tokenCache.clear();
  postedReviews.clear();
}

type BranchCheck = { ok: true; branch: string } | { ok: false };

/** Only a plain branch name under refs/heads is accepted: no refspec, force marker, option or protected target. */
export function validateBranch(input: unknown): BranchCheck {
  if (typeof input !== "string") return { ok: false };
  const branch = input.startsWith("refs/heads/") ? input.slice("refs/heads/".length) : input;
  if (!branch || !/^[A-Za-z0-9._/-]+$/.test(branch)) return { ok: false };
  if (branch.startsWith("-") || branch.startsWith("/") || branch.endsWith("/") || branch.includes("..") || branch.includes("//")) return { ok: false };
  if (PROTECTED_BRANCHES.has(branch.toLowerCase()) || branch === "HEAD") return { ok: false };
  return { ok: true, branch };
}

function parseRepo(input: unknown): string | null {
  return typeof input === "string" && /^rfcclub\/[A-Za-z0-9._-]+$/.test(input) ? input : null;
}

interface Link { owner: string; name: string; kind: "pull" | "issues"; n: number }

/** `https://github.com/<owner>/<repo>/(pull|issues)/<n>` only; anything else is not a link. */
export function parseLink(input: unknown): Link | null {
  if (typeof input !== "string") return null;
  const m = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/(pull|issues)\/(\d+)(?:[/?#].*)?$/.exec(input.trim());
  if (!m) return null;
  const n = Number(m[4]);
  return n > 0 ? { owner: m[1], name: m[2], kind: m[3] as "pull" | "issues", n } : null;
}

const CITED_EXT = "ts|tsx|js|jsx|mjs|cjs|json|md|py|sh|yml|yaml|toml|css|html|rs|go|java|c|h|cpp|sql|lock|txt";
const CITED_PATH = new RegExp(`(?<![\\w@:/.-])((?:[A-Za-z0-9_.-]+/)*[A-Za-z][A-Za-z0-9_-]*(?:\\.[A-Za-z0-9_-]+)*\\.(?:${CITED_EXT}))(?::\\d+(?:-\\d+)?)?(?![\\w/])`, "g");

/** Product names that look like file names ("Node.js") are prose, not citations. */
const PRODUCT_NAMES = /^(node|next|vue|nuxt|react|express|three|d3|deno|bun|chart)\.js$/i;

/** File paths cited in free text: names with a known source extension, optionally with `:line`; URLs are skipped. */
export function extractCitedPaths(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(CITED_PATH)) if (!PRODUCT_NAMES.test(m[1])) found.add(m[1]);
  return [...found];
}

function homeDir(): string {
  return process.env.HOME || homedir();
}

export function defaultDeps(): GithubDeps {
  return {
    fetch: globalThis.fetch,
    readKeyPem: (slug) => {
      const dir = join(homeDir(), ".anima", "secrets");
      const files = readdirSync(dir).filter((f) => f.startsWith(`${slug}.`) && f.endsWith(".private-key.pem")).sort();
      if (files.length === 0) throw new Error("no key file");
      return readFileSync(join(dir, files[files.length - 1]), "utf8");
    },
    runGit: async (args, opts) => {
      const proc = Bun.spawn(["git", ...args], { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdout: "pipe", stderr: "pipe" });
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code: await proc.exited, out: `${out}${err}` };
    },
    now: () => Date.now(),
    appendLog: (line) => {
      const dir = process.env.ANIMA_HOME ? join(process.env.ANIMA_HOME, "logs") : join(homeDir(), ".anima", "logs");
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, "github-tool.jsonl"), `${line}\n`);
    },
  };
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function signAppJwt(appId: number, pem: string, nowMs: number): string {
  const iat = Math.floor(nowMs / 1000) - 60;
  const payload = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({ iat, exp: iat + 540, iss: appId }))}`;
  const signature = createSign("RSA-SHA256").update(payload).sign(createPrivateKey(pem));
  return `${payload}.${b64url(signature)}`;
}

type AuditReason = RefusalReason | "push-refused" | "duplicate" | "unverifiable" | "action-not-allowed";

/** A refusal or API error. `message` is safe to show to the agent; `reason` is written to the audit line. */
class ToolError extends Error {
  constructor(message: string, readonly reason?: AuditReason, readonly detail?: string) {
    super(message);
  }
}

/** Lowercase, runs of whitespace collapsed to one space, trimmed: what "the same comment" means. */
export function normalizeBody(body: string, mode: DuplicateMatch = "normalized"): string {
  const bare = body.replace(REVISION_MARKER_ANY, "");
  return mode === "exact" ? bare.trim() : bare.toLowerCase().replace(/\s+/g, " ").trim();
}

const DUPLICATE_MATCH_ENV = "ANIMA_REVIEW_DUPLICATE_MATCH";
/** How two comments are compared: `normalized` (case and whitespace ignored, the default) or `exact` (trimmed only). */
export type DuplicateMatch = "normalized" | "exact";
function duplicateMatch(override: DuplicateMatch | undefined): DuplicateMatch {
  if (override) return override;
  return process.env[DUPLICATE_MATCH_ENV] === "exact" ? "exact" : "normalized";
}

/**
 * The hidden markers an intent-review comment carries are shared with the repository workflow and the dispatcher
 * (rfcclub/anima#780): the same text means the same decision everywhere, and only this tool ever writes one.
 */
const REVISION_MARKER_ANY = /<!--\s*anima-review-(?:rev|approval):[0-9a-f]+(?:\s+by:\S+)?\s*-->/g;

/**
 * Hidden decision markers in text that is not a marker this tool wrote: a model-supplied comment body may quote issue
 * text, and issue text may contain any marker verbatim. The markers are how a decision is read, so quoted ones are
 * escaped before the body is posted (see `escapeDecisionMarkers`) and the only markers on the comment are the ones
 * this tool appends for the revision it actually read (#783 review).
 */
const DECISION_MARKER_ANY = /<!--\s*anima-(?:review-rev|review-approval|approval|objection|review-note):[0-9a-f]+(?:\s+by:\S+)?\s*-->/g;

/**
 * Neutralise marker syntax in a model-supplied body: `<!--` becomes `&lt;!--`, so a quoted marker is displayed as the
 * text it is and no reader of the comment can take it for a decision. The tool appends the real markers afterwards.
 */
export function escapeDecisionMarkers(body: string): string {
  return body.replace(DECISION_MARKER_ANY, (marker) => `&lt;!--${marker.slice("<!--".length)}`);
}

const DUPLICATE_WINDOW_ENV = "ANIMA_REVIEW_DUPLICATE_WINDOW_MS";
/** The duplicate window: the dependency override, else the environment (1 minute to 24 hours), else one hour. */
function duplicateWindow(override: number | undefined): number {
  if (override !== undefined) return override;
  const raw = process.env[DUPLICATE_WINDOW_ENV];
  const value = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return value >= 60_000 && value <= 86_400_000 ? value : DEFAULT_DUPLICATE_WINDOW_MS;
}

const BUDGET_MESSAGES: Record<RefusalReason, (issue: number) => string> = {
  "verdict-recorded": () => "Error: verdict already recorded for this intent review. Do not call anima_github again; end your turn.",
  "attempt-limit": () => "Error: attempt limit reached for this intent review. Do not call anima_github again; end your turn.",
  "not-allowed": (issue) => `Error: not allowed during an intent review (only approve_intent or issue_comment on issue #${issue}).`,
};

const basicAuth = (token: string): string => Buffer.from(`x-access-token:${token}`).toString("base64");

export async function mintGithubReadToken(agentName: string, repoInput: string, overrides?: Partial<GithubDeps>): Promise<string> {
  const app = Object.prototype.hasOwnProperty.call(APPS, agentName) ? APPS[agentName] : undefined;
  if (!app) throw new Error(`unknown agent identity for GitHub token: ${agentName}`);
  const repo = parseRepo(repoInput);
  if (!repo) throw new Error(`repo not allowed for GitHub read token: ${repoInput}`);
  const deps: GithubDeps = { ...defaultDeps(), ...overrides };
  const key = `${agentName}:${repo}:contents-read`;
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt - 60_000 > deps.now()) return cached.token;
  const jwt = signAppJwt(app.appId, deps.readKeyPem(app.slug), deps.now());
  const ghRead = async (method: string, path: string, body?: unknown) => {
    const res = await deps.fetch(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${jwt}`, Accept: "application/vnd.github+json", "User-Agent": "anima-github-tool", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { message: text }; }
    if (res.status >= 300) throw new Error(`GitHub token request failed (${res.status}): ${String(json?.message ?? "").slice(0, 200)}`);
    return json;
  };
  const inst = await ghRead("GET", `/repos/${repo}/installation`);
  const tok = await ghRead("POST", `/app/installations/${inst.id}/access_tokens`, { permissions: { contents: "read" } });
  const token = String(tok.token ?? "");
  if (!token) throw new Error("GitHub returned an empty installation token");
  tokenCache.set(key, { token, expiresAt: Date.parse(tok.expires_at) });
  return token;
}

const SHELL_PERMISSIONS = ["metadata", "contents", "pull_requests", "issues", "checks", "statuses", "actions"] as const;
const PERMISSION_LEVELS: Record<string, number> = { read: 1, write: 2, admin: 3 };

/**
 * Token for the shell of an agent (#1353): read access to what the App's installation already has, nothing more.
 * Writes go through `anima_github`.
 */
export async function mintGithubShellToken(agentName: string, overrides?: Partial<GithubDeps>): Promise<string> {
  const app = Object.prototype.hasOwnProperty.call(APPS, agentName) ? APPS[agentName] : undefined;
  if (!app) throw new Error(`unknown agent identity for GitHub token: ${agentName}`);
  const deps: GithubDeps = { ...defaultDeps(), ...overrides };
  const key = `${agentName}:shell-read`;
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt - 60_000 > deps.now()) return cached.token;
  const jwt = signAppJwt(app.appId, deps.readKeyPem(app.slug), deps.now());
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await deps.fetch(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${jwt}`, Accept: "application/vnd.github+json", "User-Agent": "anima-github-tool", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    let json: any = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { message: text }; }
    if (res.status >= 300) throw new Error(`GitHub token request failed (${res.status}): ${String(json?.message ?? "").slice(0, 200)}`);
    return json;
  };
  const inst = await call("GET", "/repos/rfcclub/anima/installation");
  const permissions: Record<string, "read"> = {};
  for (const name of SHELL_PERMISSIONS) {
    if (shellPermissionLevel(PERMISSION_LEVELS[String(inst.permissions?.[name])] ?? 0) === 1) permissions[name] = "read";
  }
  // An empty permission list would mint a token with everything the installation has.
  if (Object.keys(permissions).length === 0) throw new Error("the App installation grants nothing a shell may read");
  const tok = await call("POST", `/app/installations/${inst.id}/access_tokens`, { permissions });
  const token = String(tok.token ?? "");
  if (!token) throw new Error("GitHub returned an empty installation token");
  tokenCache.set(key, { token, expiresAt: Date.parse(tok.expires_at) });
  return token;
}

export async function handleGithubTool(args: Record<string, unknown>, ctx: GithubCtx): Promise<string> {
  const deps: GithubDeps = { ...defaultDeps(), ...ctx.deps };
  const action = String(args.action ?? "");
  const link = args.url === undefined ? null : parseLink(args.url);
  const repo = parseRepo(link ? `${link.owner}/${link.name}` : (args.repo ?? "rfcclub/anima"));
  const secrets: string[] = [];
  let target = "";
  let status = 0;

  const redact = (text: string): string => {
    let out = text;
    for (const s of secrets) if (s) out = out.split(s).join("[redacted]");
    return out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted]");
  };

  const finish = (ok: boolean, text: string, reason?: AuditReason, detail?: string): string => {
    const result = redact(text);
    try {
      deps.appendLog(JSON.stringify({ ts: new Date(deps.now()).toISOString(), agent: ctx.agentName, action, repo, target, ok, status, ...(reason ? { reason } : {}), ...(detail ? { error: redact(detail).slice(0, 400) } : {}) }));
    } catch {
      // a failing log must not break the call, but the audit relies on it; the executor also logs the call
    }
    return result;
  };

  const budgets = deps.budgets ?? reviewBudgets;
  const agentName = ctx.agentName as string;
  // An admitted call holds the verdict until its write succeeds; every failure path gives it back.
  let holdsVerdict = false;

  try {
    const app = ctx.agentName ? APPS[ctx.agentName] : undefined;
    if (!app) throw new ToolError("Error: unknown agent identity");
    if (!ctx.policy?.allowedTools?.includes(TOOL)) throw new ToolError(`Error: ${TOOL} not in allowedTools for this agent`);
    // The session profile's action allowlist (#280): a denied action fails closed here, in the tool, so a hostile
    // diff or description cannot steer a review turn into a write the prompt merely discourages.
    if (deniedGithubAction(ctx.policy, action)) {
      const allowed = ctx.policy?.allowedGithubActions ?? [];
      throw new ToolError(
        `Error: action "${action}" is not allowed in this session (allowed: ${allowed.length > 0 ? allowed.join(", ") : "none"}).`,
        "action-not-allowed",
      );
    }
    if (!repo) throw new ToolError("Error: repo not allowed (rfcclub/<name> only)");
    if (args.force || args.force_with_lease) throw new ToolError("Error: force not allowed");
    if (args.url !== undefined) {
      if (!link) throw new ToolError("Error: url must be https://github.com/rfcclub/<repo>/pull/<n> or /issues/<n>");
      const needs = ["review", "review_threads", "review_reply", "review_resolve", "pr_edit"].includes(action) ? "pull" : action === "approve_intent" ? "issues" : null;
      if (needs && link.kind !== needs) throw new ToolError(`Error: ${action} needs a ${needs === "pull" ? "/pull/" : "/issues/"} link`);
      if (args.repo !== undefined && parseRepo(args.repo) !== repo) throw new ToolError("Error: url and repo disagree");
      const given = link.kind === "pull" ? args.pr : args.issue;
      if (given !== undefined && Number(given) !== link.n) throw new ToolError(`Error: url and ${link.kind === "pull" ? "pr" : "issue"} disagree`);
      args = { ...args, [link.kind === "pull" ? "pr" : "issue"]: link.n };
    }
    const ownLogin = `${app.slug}[bot]`;

    // Whether this call records a decision comes from the call, never from the comment text: a comment that happens
    // to mention "not ready" is still an ordinary comment, and issue text cannot forge a verdict (#780 review). An
    // unknown value is refused before any request, so a typo cannot pass as an ordinary comment either.
    if (action === "issue_comment" && args.verdict !== undefined && args.verdict !== "not-ready") {
      throw new ToolError('Error: verdict must be "not-ready" when given; omit it for an ordinary comment');
    }

    // Intent-review budget: only active while the consumer runs a review-intent turn for this agent.
    budgets.adoptFromEnv(agentName);
    const budget = budgets.active(agentName);
    // Only approve_intent and a comment that explicitly says it is a "not-ready" verdict are decisions. An ordinary
    // comment spends an attempt but no verdict, so the reviewer can still record its decision afterwards.
    const recordsDecision = action === "approve_intent"
      || (action === "issue_comment" && args.verdict === "not-ready");
    if (budget) {
      const issueArg = Number(args.issue);
      const verdict = budgets.admit(agentName, { action, repo, issue: issueArg, verdict: recordsDecision });
      if (!verdict.ok) {
        if (Number.isInteger(issueArg) && issueArg > 0) target = `issue#${issueArg}`;
        throw new ToolError(BUDGET_MESSAGES[verdict.reason](budget.issue), verdict.reason);
      }
      // Only a reserved verdict is settled on failure; an ordinary comment reserved none.
      holdsVerdict = recordsDecision;
    }

    const gh = async (method: string, path: string, token: string, body?: unknown): Promise<{ status: number; json: any }> => {
      const res = await deps.fetch(`${API}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "anima-github-tool", ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      status = res.status;
      const text = await res.text();
      let json: any = {};
      try { json = text ? JSON.parse(text) : {}; } catch { json = { message: text }; }
      return { status: res.status, json };
    };
    const must = (r: { status: number; json: any }, what: string): any => {
      if (r.status >= 300) throw new ToolError(`Error: ${what} failed (${r.status}): ${String(r.json?.message ?? "").slice(0, 200)}`);
      return r.json;
    };

    const gql = async (token: string, query: string, variables: Record<string, unknown>): Promise<any> => {
      const r = await gh("POST", "/graphql", token, { query, variables });
      if (r.status >= 300 || r.json?.errors) throw new ToolError(`Error: graphql failed (${r.status}): ${String(r.json?.errors?.[0]?.message ?? r.json?.message ?? "").slice(0, 200)}`);
      return r.json.data;
    };
    const prNumber = (input: unknown): number => {
      const n = Number(input);
      if (!Number.isInteger(n) || n <= 0) throw new ToolError("Error: pr must be a positive integer");
      return n;
    };

    /** All review threads of a PR, paged; `truncated` is true only if the page limit was hit. */
    const fetchThreads = async (token: string, n: number): Promise<{ nodes: any[]; truncated: boolean }> => {
      const [owner, name] = repo.split("/");
      const nodes: any[] = [];
      let after: string | null = null;
      for (let page = 0; page < MAX_THREAD_PAGES; page++) {
        const data = await gql(token, THREAD_QUERY, { owner, name, pr: n, after });
        const threads = data?.repository?.pullRequest?.reviewThreads;
        if (!threads) throw new ToolError(`Error: pull request ${n} not found in ${repo}`);
        nodes.push(...(threads.nodes ?? []));
        if (!threads.pageInfo?.hasNextPage) return { nodes, truncated: false };
        after = threads.pageInfo.endCursor;
      }
      return { nodes, truncated: true };
    };

    const getToken = async (): Promise<string> => {
      const key = `${ctx.agentName}:${repo}`;
      const cached = tokenCache.get(key);
      if (cached && cached.expiresAt - 60_000 > deps.now()) {
        secrets.push(cached.token);
        return cached.token;
      }
      const jwt = signAppJwt(app.appId, deps.readKeyPem(app.slug), deps.now());
      secrets.push(jwt);
      const inst = must(await gh("GET", `/repos/${repo}/installation`, jwt), "installation lookup");
      const tok = must(await gh("POST", `/app/installations/${inst.id}/access_tokens`, jwt, {}), "token exchange");
      secrets.push(tok.token);
      tokenCache.set(key, { token: tok.token, expiresAt: Date.parse(tok.expires_at) });
      return tok.token;
    };

    /**
     * Whether this App already left a verdict comment for the revision of the intent under review. A new review
     * turn (a job retried after a successful write) is a new process with a fresh budget, so the earlier verdict
     * is found on GitHub, where it was written, not in memory. Unreadable comments are refused (fail closed).
     */
    const priorVerdictForRevision = async (token: string, n: number, revision: string): Promise<boolean> => {
      for (let page = 1; ; page++) {
        const read = await gh("GET", `/repos/${repo}/issues/${n}/comments?per_page=100&page=${page}`, token);
        if (read.status !== 200 || !Array.isArray(read.json)) throw new ToolError(`Error: could not verify earlier comments (GitHub answered ${read.status}); nothing written`, "unverifiable");
        const earlier = read.json as Array<{ user?: { login?: string }; body?: string }>;
        // Our own verdict is a comment GitHub attributes to this App that names this revision: its approval record or
        // its "not ready" note. Nobody else's comment can stand in for it (rfcclub/anima#780). An ordinary comment
        // (a question, a clarification) is not a verdict, so it does not stop this reviewer from recording one.
        // A comment marked as an ordinary note (`noteMarker`) is no decision; every other comment of ours that names
        // this revision is one, which keeps verdicts written before the note marker existed counted.
        const isOwnVerdict = (c: { user?: { login?: string }; body?: string }): boolean => {
          if (c.user?.login !== ownLogin) return false;
          const body = String(c.body ?? "");
          if ([approvalMarker(revision), objectionMarker(revision)].some((marker) => body.includes(marker))) return true;
          return body.includes(revisionMarker(revision)) && !body.includes(noteMarker(revision));
        };
        // Before per-reviewer records, an approval was a legacy `by:` marker with our login, written into the
        // workflow's shared box, so it is on a comment GitHub attributes to the workflow, not to us. It is still our
        // approval of this revision: it must be refused exactly like one of our own comments, or a retried turn would
        // review twice. Only the workflow's box counts, since anyone can post a lookalike with a public marker.
        const isLegacyOwnApproval = (c: { user?: { login?: string }; body?: string }): boolean =>
          c.user?.login === WORKFLOW_LOGIN
          && legacyApprovalLogins(String(c.body ?? ""), revision).some((login) => login.toLowerCase() === ownLogin.toLowerCase());
        if (earlier.some((c) => isOwnVerdict(c) || isLegacyOwnApproval(c))) return true;
        if (earlier.length < 100) return false;
        if (page >= MAX_DUPLICATE_PAGES) throw new ToolError("Error: could not verify earlier comments (too many comments); nothing written", "unverifiable");
      }
    };
    const REVISION_RECORDED = (n: number): string => `Error: verdict already recorded for this revision of issue #${n} by an earlier review turn (a verdict comment or an approval). Do not call anima_github again; end your turn.`;

    switch (action) {
      case "issue_create": {
        target = String(args.title ?? "");
        // The approval label is the workflow's alone (rfcclub/anima#780): an agent asking for it is refused, so no
        // issue can be born approved and no issue body can forge an approval.
        if (Array.isArray(args.labels) && args.labels.some((label) => String(label).trim().toLowerCase() === APPROVAL_LABEL)) {
          throw new ToolError("Error: only the Orca workflow applies " + APPROVAL_LABEL + "; an agent cannot approve an intent");
        }
        const token = await getToken();
        const body: Record<string, unknown> = { title: args.title, body: args.body };
        if (Array.isArray(args.labels)) body.labels = args.labels;
        const out = must(await gh("POST", `/repos/${repo}/issues`, token, body), "issue_create");
        return finish(true, JSON.stringify({ status: "ok", number: out.number, url: out.html_url }));
      }
      case "issue_comment": {
        const n = Number(args.issue);
        if (!Number.isInteger(n) || n <= 0) throw new ToolError("Error: issue must be a positive integer");
        if (typeof args.body !== "string" || !args.body.trim()) throw new ToolError("Error: body must be a non-empty string");
        target = `issue#${n}`;
        const token = await getToken();
        // The same App must not post the same text twice in a window. Fail closed when GitHub cannot say.
        const windowMs = duplicateWindow(deps.duplicateWindowMs);
        // Inside a review of a known revision, only a comment written for that same revision is a duplicate.
        const revision = budget?.revision;
        // Whether this comment is the reviewer's verdict comes from the call, never from the comment text (validated
        // above, before any request). Prose that happens to mention "not ready" is still an ordinary comment.
        const isVerdict = revision !== undefined && args.verdict === "not-ready";
        // Only a verdict is checked against (and reserves) the one decision this reviewer owns; an ordinary comment
        // may be posted before it and does not use it up.
        if (isVerdict && revision && await priorVerdictForRevision(token, n, revision)) throw new ToolError(REVISION_RECORDED(n), "verdict-recorded");
        const cutoff = deps.now() - windowMs;
        const match = duplicateMatch(deps.duplicateMatch);
        // The body is model-supplied and may quote issue text, so marker syntax in it is neutralised: the only
        // decision markers on the posted comment are the ones appended below for the revision this turn read
        // (#783 review). The duplicate check compares what is actually posted.
        const text = escapeDecisionMarkers(args.body);
        const wanted = normalizeBody(text, match);
        const since = encodeURIComponent(new Date(cutoff).toISOString());
        for (let page = 1; ; page++) {
          const read = await gh("GET", `/repos/${repo}/issues/${n}/comments?since=${since}&per_page=100&page=${page}`, token);
          if (read.status !== 200 || !Array.isArray(read.json)) throw new ToolError(`Error: could not verify earlier comments (GitHub answered ${read.status}); comment not posted`, "unverifiable");
          const earlier = read.json as Array<{ user?: { login?: string }; body?: string; created_at?: string }>;
          if (earlier.some((c) => c.user?.login === ownLogin && Date.parse(String(c.created_at)) >= cutoff
            && normalizeBody(String(c.body ?? ""), match) === wanted
            && (!revision || String(c.body ?? "").includes(revisionMarker(revision))))) {
            throw new ToolError(`Error: duplicate comment: this App already posted the same text on issue #${n} within the last ${Math.round(windowMs / 60_000)} minutes. Do not post it again.`, "duplicate");
          }
          if (earlier.length < 100) break;
          if (page >= MAX_DUPLICATE_PAGES) throw new ToolError("Error: could not verify earlier comments (too many recent comments); comment not posted", "unverifiable");
        }
        // A verdict during an intent review is this reviewer's own "not ready": its own comment, carrying the
        // objection marker GitHub attributes to this App (rfcclub/anima#780). An ordinary comment carries the note
        // marker instead: it names the revision it read but is no decision, so it neither ends the revision nor
        // spends the reviewer's one verdict (#780 review).
        const markers = revision
          ? `${revisionMarker(revision)}\n${isVerdict ? objectionMarker(revision) : noteMarker(revision)}`
          : "";
        const out = must(await gh("POST", `/repos/${repo}/issues/${n}/comments`, token, { body: revision ? `${text}\n\n${markers}` : text }), "issue_comment");
        // An ordinary comment never reserved the verdict (see `admit`), so it neither settles nor releases one.
        if (holdsVerdict) { budgets.commit(agentName); holdsVerdict = false; }
        return finish(true, JSON.stringify({ status: "ok", url: out.html_url }));
      }
      case "pr_create": {
        const head = validateBranch(args.head);
        if (!head.ok) throw new ToolError("Error: branch not allowed");
        target = head.branch;
        const token = await getToken();
        const body: Record<string, unknown> = { title: args.title, body: args.body, head: head.branch, base: String(args.base ?? "master") };
        if (args.draft === true) body.draft = true;
        const out = must(await gh("POST", `/repos/${repo}/pulls`, token, body), "pr_create");
        return finish(true, JSON.stringify({ status: "ok", number: out.number, url: out.html_url }));
      }
      case "pr_edit": {
        const n = prNumber(args.pr);
        const patch: Record<string, unknown> = {};
        for (const key of ["title", "body"] as const) {
          if (args[key] === undefined) continue;
          if (typeof args[key] !== "string" || !String(args[key]).trim()) throw new ToolError(`Error: ${key} must be a non-empty string`);
          patch[key] = args[key];
        }
        if (Object.keys(patch).length === 0) throw new ToolError("Error: pr_edit needs a title or a body");
        target = `pr#${n}`;
        const token = await getToken();
        const pr = must(await gh("GET", `/repos/${repo}/pulls/${n}`, token), "pr lookup");
        if (pr.user?.login !== ownLogin) throw new ToolError(`Error: four-eyes: only ${String(pr.user?.login ?? "the PR author")} may edit this PR`);
        const out = must(await gh("PATCH", `/repos/${repo}/pulls/${n}`, token, patch), "pr_edit");
        return finish(true, JSON.stringify({ status: "ok", number: n, url: out.html_url }));
      }
      case "push": {
        const branch = validateBranch(args.branch);
        if (!branch.ok) throw new ToolError("Error: branch not allowed");
        target = branch.branch;
        const dir = canonicalize(String(args.dir ?? ctx.cwd ?? ""));
        const roots = (ctx.policy?.allowedRoots ?? []).map((r) => canonicalize(r));
        if (!dir || !roots.some((r) => isPathInside(r, dir))) throw new ToolError("Error: dir not allowed (outside allowedRoots)");
        const ref = `refs/heads/${branch.branch}`;
        let source = "HEAD";
        let lease: string[] = [];
        const verifiedEnv: Record<string, string> = {};
        const hasExpectedHead = Object.hasOwn(args, "expectedHead");
        const hasExpectedCommit = Object.hasOwn(args, "expectedCommit");
        const expected = args.expectedHead;
        const expectedCommit = args.expectedCommit;
        if (hasExpectedHead && (typeof expected !== "string" || !/^[0-9a-f]{40}$/.test(expected))) {
          throw new ToolError("Error: invalid expected branch head");
        }
        if (hasExpectedCommit && (typeof expectedCommit !== "string" || !/^[0-9a-f]{40}$/.test(expectedCommit))) {
          throw new ToolError("Error: invalid expected commit");
        }
        if (hasExpectedHead || hasExpectedCommit) {
          // Inspect raw objects with replacement and graft views disabled. Use the resolved object ID for push,
          // so a staging-ref change after inspection cannot substitute a different commit.
          Object.assign(verifiedEnv, { GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null",
            GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
          const inspect = (argv: string[]) => deps.runGit(["--no-replace-objects", "-c", "advice.graftFileDeprecated=false", ...argv], { cwd: dir, env: verifiedEnv });
          const resolved = await inspect(["rev-parse", "--verify", "HEAD^{commit}"]);
          const sha = resolved.out.trim();
          if (resolved.code !== 0 || !/^[0-9a-f]{40}$/.test(sha)) throw new ToolError("Error: guarded commit cannot be verified");
          if (hasExpectedCommit && sha !== expectedCommit) throw new ToolError("Error: staged commit changed");
          if (hasExpectedHead) {
            // A raw one-parent commit makes the leased update a fast-forward even though Git spells it as force.
            const size = await inspect(["cat-file", "-s", sha]);
            const bytes = Number(size.out.trim());
            if (size.code !== 0 || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > 1_048_576) {
              throw new ToolError("Error: guarded commit cannot be inspected");
            }
            const raw = await inspect(["cat-file", "commit", sha]);
            const end = raw.out.indexOf("\n\n");
            if (raw.code !== 0 || end < 0) throw new ToolError("Error: guarded commit cannot be inspected");
            const parents = raw.out.slice(0, end).split("\n").filter((line) => line.startsWith("parent "));
            if (parents.length !== 1 || parents[0] !== `parent ${expected}`) {
              throw new ToolError("Error: guarded commit does not have the expected single parent");
            }
            lease = [`--force-with-lease=${ref}:${expected}`];
          }
          source = sha;
        }
        const token = await getToken();
        const run = await deps.runGit(["push", ...lease, `https://github.com/${repo}.git`, `${source}:${ref}`], {
          cwd: dir,
          env: { ...verifiedEnv, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraheader", GIT_CONFIG_VALUE_0: `Authorization: Basic ${basicAuth(token)}`, GIT_TERMINAL_PROMPT: "0" },
        });
        secrets.push(basicAuth(token));
        if (run.code !== 0) {
          const cleaned = redact(run.out);
          const refusal = pushRefusalFromGit(cleaned);
          if (refusal) throw new ToolError(`Error: ${refusal}`, "push-refused", cleaned);
          throw new ToolError(`Error: push failed (${run.code}): ${run.out.slice(0, 400)}`, undefined, cleaned);
        }
        return finish(true, JSON.stringify({ status: "ok", branch: branch.branch }));
      }
      case "review": {
        const requestedEvent = String(args.event ?? "");
        if (!["APPROVE", "REQUEST_CHANGES", "COMMENT"].includes(requestedEvent)) throw new ToolError("Error: event must be APPROVE, REQUEST_CHANGES or COMMENT");
        // Empty, whitespace-only, or missing bodies are refused before any network call (#1335).
        const rawBody = typeof args.body === "string" ? args.body : "";
        const hasBody = rawBody.trim().length > 0 ? 1 : 0;
        if (decideReviewPost(hasBody, 0, 0) === 1) {
          throw new ToolError("Error: review body is required and cannot be empty");
        }
        // GitHub counts only a real CHANGES_REQUESTED review as a blocking review; a COMMENT review whose body
        // verdict is REQUEST_CHANGES would be invisible to the merge gate and to auto-merge (#1105).
        const event = reviewEventForBody(requestedEvent as ReviewEvent, rawBody);
        const reviewPr = prNumber(args.pr);
        target = `pr#${reviewPr}`;
        let inline: Array<{ path: string; line: number; body: string; side: string }> | undefined;
        if (args.comments !== undefined) {
          if (!Array.isArray(args.comments)) throw new ToolError("Error: comments must be an array of { path, line, body }");
          if (args.comments.length > MAX_INLINE_COMMENTS) throw new ToolError(`Error: at most ${MAX_INLINE_COMMENTS} inline comments per review`);
          inline = args.comments.map((c: any) => {
            if (typeof c?.path !== "string" || !c.path || !Number.isInteger(c?.line) || c.line <= 0 || typeof c?.body !== "string" || !c.body.trim()) {
              throw new ToolError("Error: each comment needs a path, a positive integer line and a non-empty body");
            }
            return { path: c.path, line: c.line, body: c.body, side: "RIGHT" };
          });
        }
        // A review may be bound to one revision (#725): the host posts a verdict reached on its own checkout, and
        // GitHub would otherwise attach it to whatever the PR head is now.
        // The host told this child which revision its claim is for. The pull request must be the one named, or the
        // variable does not apply (#725).
        const bound = parseReviewHead(process.env[REVIEW_HEAD_ENV]);
        const boundHead = bound && bound.repo === repo && bound.pr === reviewPr ? bound.headSha : undefined;
        let commitId: string | undefined;
        if (args.commit_id !== undefined) {
          if (typeof args.commit_id !== "string" || !/^[0-9a-f]{40}$/i.test(args.commit_id)) {
            throw new ToolError("Error: commit_id must be a full 40-character commit SHA");
          }
          commitId = args.commit_id.toLowerCase();
          // The model cannot widen or move the pinned revision: a differing SHA is refused, not posted.
          if (boundHead && commitId !== boundHead) {
            throw new ToolError(`Error: commit_id ${commitId.slice(0, 7)} is not the head under review (${boundHead.slice(0, 7)}): refusing to post a review for another revision`);
          }
        } else {
          // The model cannot know the SHA: bind the POST to the claim's head even when `commit_id` is left out.
          commitId = boundHead;
        }
        const token = await getToken();
        const pr = must(await gh("GET", `/repos/${repo}/pulls/${reviewPr}`, token), "pr lookup");
        if (pr.user?.login === ownLogin) throw new ToolError("Error: four-eyes: cannot review a PR authored by the same App");
        if (commitId && String(pr.head?.sha ?? "").toLowerCase() !== commitId) {
          throw new ToolError(`Error: PR head moved (now ${String(pr.head?.sha ?? "unknown").slice(0, 7)}): refusing to post a review written for ${commitId.slice(0, 7)}`);
        }
        // Duplicate guard (#1335): ignore pre-existing blank reviews; refuse only a repeat non-empty review
        // by this reviewer on the same PR head and effective verdict.
        const targetHead = (commitId ?? String(pr.head?.sha ?? "")).toLowerCase();
        const targetState = reviewStateFor(event);
        const localKey = `${ownLogin.toLowerCase()}|${repo}#${reviewPr}@${targetHead}`;
        let sameHead = 0;
        let sameVerdict = 0;
        if (targetHead && postedReviews.has(localKey) && (targetState === "COMMENTED" ? postedReviews.get(localKey) === "COMMENTED" : postedReviews.get(localKey) === targetState)) {
          sameHead = 1;
          sameVerdict = 1;
        } else if (targetHead) {
          for (let page = 1; ; page++) {
            const read = await gh("GET", `/repos/${repo}/pulls/${reviewPr}/reviews?per_page=100&page=${page}`, token);
            if (read.status !== 200 || !Array.isArray(read.json)) {
              throw new ToolError(`Error: could not verify earlier reviews (GitHub answered ${read.status}); review not posted`, "unverifiable");
            }
            const earlier = read.json as Array<{ user?: { login?: string }; state?: string; commit_id?: string; body?: string }>;
            for (const r of earlier) {
              if (String(r.user?.login ?? "").toLowerCase() !== ownLogin.toLowerCase()) continue;
              if (typeof r.body !== "string" || !r.body.trim()) continue;
              if (String(r.commit_id ?? "").toLowerCase() !== targetHead) continue;
              sameHead = 1;
              const st = String(r.state ?? "").toUpperCase();
              if (targetState === "COMMENTED") { if (st === "COMMENTED") sameVerdict = 1; }
              else if (st === "APPROVED" || st === "CHANGES_REQUESTED" || st === "DISMISSED") sameVerdict = st === targetState ? 1 : 0;
            }
                        if (earlier.length < 100) break;
            if (page >= MAX_DUPLICATE_PAGES) {
              throw new ToolError("Error: could not verify earlier reviews (too many reviews); review not posted", "unverifiable");
            }
          }
        }
        if (decideReviewPost(hasBody, sameHead, sameVerdict) === 2) {
          throw new ToolError(`Error: review already posted for PR #${reviewPr} at ${targetHead.slice(0, 7)} with verdict ${event}`, "duplicate");
        }
        const cited = [...new Set([...extractCitedPaths(String(args.body ?? "")), ...(inline ?? []).map((c) => c.path)])];
        if (cited.length > MAX_CITED_PATHS) throw new ToolError(`Error: the review cites ${cited.length} files, at most ${MAX_CITED_PATHS} can be checked`);
        if (cited.length > 0) {
          const headSha = pr.head?.sha;
          if (typeof headSha !== "string" || !headSha) throw new ToolError("Error: could not verify the cited files (no PR head)");
          let prFiles: string[] | null = null;
          const exists = async (path: string): Promise<boolean> => {
            const r = await gh("GET", `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${headSha}`, token);
            if (r.status === 200) return true;
            if (r.status === 404) return false;
            throw new ToolError(`Error: could not verify the cited files (GitHub answered ${r.status})`);
          };
          const missing: string[] = [];
          for (const path of cited) {
            let ok = await exists(path);
            if (!ok && /^[ab]\//.test(path)) ok = await exists(path.slice(2));
            if (!ok && !path.includes("/")) {
              if (prFiles === null) {
                prFiles = [];
                for (let page = 1; page <= 10; page++) {
                  const files = await gh("GET", `/repos/${repo}/pulls/${reviewPr}/files?per_page=100&page=${page}`, token);
                  if (files.status !== 200) throw new ToolError(`Error: could not verify the cited files (GitHub answered ${files.status})`);
                  const list: Array<{ filename: string }> = Array.isArray(files.json) ? files.json : [];
                  prFiles.push(...list.map((f) => f.filename));
                  if (list.length < 100) break;
                }
              }
              ok = prFiles.some((f) => f === path || f.endsWith(`/${path}`));
            }
            if (!ok) missing.push(path);
          }
          if (missing.length > 0) throw new ToolError(`Error: not found at the PR head: ${missing.join(", ")}. Cite only files that exist in the PR or the repository, then submit the review again.`);
        }
        const finalBody = withDiffOnlyNote(rawBody, process.env[REVIEW_DIFF_ONLY_ENV] === "1" && Boolean(boundHead));
        must(await gh("POST", `/repos/${repo}/pulls/${reviewPr}/reviews`, token, {
          event, body: finalBody,
          ...(commitId ? { commit_id: commitId } : {}),
          ...(inline ? { comments: inline } : {}),
        }), "review");
        if (targetHead) postedReviews.set(localKey, targetState);
        return finish(true, JSON.stringify({ status: "ok", event, ...(event !== requestedEvent ? { requested_event: requestedEvent } : {}) }));
      }
      case "review_threads": {
        const n = prNumber(args.pr);
        target = `pr#${n}`;
        const token = await getToken();
        const { nodes, truncated } = await fetchThreads(token, n);
        const open = nodes.filter((th) => !th.isResolved).map((th) => ({
          thread: th.id,
          outdated: th.isOutdated === true,
          path: th.path,
          line: th.line,
          comments: (th.comments?.nodes ?? []).map((c: any) => ({ id: c.databaseId, author: c.author?.login, body: String(c.body ?? "").slice(0, 500) })),
        }));
        return finish(true, JSON.stringify({ status: "ok", threads: open, truncated }));
      }
      case "review_reply": {
        const n = prNumber(args.pr);
        const commentId = Number(args.comment);
        if (!Number.isInteger(commentId) || commentId <= 0) throw new ToolError("Error: comment must be a positive integer");
        if (typeof args.body !== "string" || !args.body.trim()) throw new ToolError("Error: body must be a non-empty string");
        target = `pr#${n}`;
        const token = await getToken();
        const parent = must(await gh("GET", `/repos/${repo}/pulls/comments/${commentId}`, token), "comment lookup");
        if (!String(parent.pull_request_url ?? "").endsWith(`/pulls/${n}`)) throw new ToolError(`Error: comment is not a review comment of pull request ${n}`);
        const out = must(await gh("POST", `/repos/${repo}/pulls/${n}/comments/${commentId}/replies`, token, { body: args.body }), "review_reply");
        return finish(true, JSON.stringify({ status: "ok", url: out.html_url }));
      }
      case "review_resolve": {
        const n = prNumber(args.pr);
        if (typeof args.thread !== "string" || !args.thread) throw new ToolError("Error: thread must be a thread id");
        target = `pr#${n}`;
        const token = await getToken();
        const pr = must(await gh("GET", `/repos/${repo}/pulls/${n}`, token), "pr lookup");
        if (pr.user?.login !== ownLogin) throw new ToolError(`Error: four-eyes: only ${String(pr.user?.login ?? "the PR author")} may resolve a thread on this PR`);
        const { nodes, truncated } = await fetchThreads(token, n);
        if (!nodes.some((th) => th.id === args.thread)) {
          throw new ToolError(truncated ? `Error: thread not found in the first ${MAX_THREAD_PAGES * 100} threads of pull request ${n}; refusing to resolve` : `Error: thread is not a review thread of pull request ${n}`);
        }
        const data = await gql(token, "mutation($thread:ID!){resolveReviewThread(input:{threadId:$thread}){thread{id isResolved}}}", { thread: args.thread });
        if (data?.resolveReviewThread?.thread?.isResolved !== true) throw new ToolError("Error: thread was not resolved");
        return finish(true, JSON.stringify({ status: "ok", thread: args.thread }));
      }
      case "approve_intent": {
        const n = Number(args.issue);
        target = `issue#${n}`;
        const token = await getToken();
        const issue = must(await gh("GET", `/repos/${repo}/issues/${n}`, token), "issue lookup");
        if (issue.user?.login === ownLogin) throw new ToolError("Error: four-eyes: cannot approve an intent authored by the same App");
        if (budget?.revision && await priorVerdictForRevision(token, n, budget.revision)) throw new ToolError(REVISION_RECORDED(n), "verdict-recorded");
        const comments = must(await gh("GET", `/repos/${repo}/issues/${n}/comments?per_page=100`, token), "comments lookup") as Array<{
          id: number; body: string; user?: { login?: string };
        }>;
        const workflowBox = comments.find((c) => c.body.includes(APPROVAL_BOX_MARKER) && c.user?.login === WORKFLOW_LOGIN);
        // A repository without the Orca Issue workflow has no box. The verdict is still recorded in this App's own
        // comment, with a note saying no workflow will apply the label there, so the approval is never lost.
        // The vote is bound to the revision this call actually read, not to a name passed in from outside.
        const revision = budget?.revision ?? intentRevision(String(issue.title ?? ""), String(issue.body ?? ""));
        // Each reviewer records its own decision in its own comment, so GitHub itself attributes the vote to this App
        // and a later writer can never drop another reviewer's decision (rfcclub/anima#780). The shared box is display
        // only: an App may not be allowed to edit a comment the workflow owns, and the quorum never reads it.
        const record = revision
          ? `Approved: this revision is the intent of record and is ready for work.\n\n${approvalMarker(revision)}`
          : "Approved: this intent is the intent of record.";
        const note = workflowBox ? "" : "\n\nNote: this repository has no Orca Issue workflow (no Approve box), so no approval label will be applied automatically.";
        must(await gh("POST", `/repos/${repo}/issues/${n}/comments`, token, { body: record + note }), "approve");
        if (holdsVerdict) { budgets.commit(agentName); holdsVerdict = false; }
        return finish(true, JSON.stringify({ status: "ok", issue: n, ...(workflowBox ? {} : { workflow: "missing" }) }));
      }
      default:
        throw new ToolError("Error: unknown action (issue_create, issue_comment, pr_create, pr_edit, push, review, review_threads, review_reply, review_resolve, approve_intent)");
    }
  } catch (err) {
    if (holdsVerdict) {
      if (err instanceof ToolError && err.reason === "duplicate") budgets.refund(agentName);
      else budgets.release(agentName);
    }
    if (err instanceof ToolError) return finish(false, err.message, err.reason, err.detail);
    return finish(false, `Error: ${TOOL} failed (${(err as Error).name})`);
  }
}
