import { createHash } from "node:crypto";
import { classifyReviewPath } from "./eligibility";

/**
 * Policy for agent-authored branches: every commit on `<agent>/*` must carry the `Agent:` trailer of the
 * branch's agent and a signature made with that agent's registered key, and the pull request needs the
 * approval of a different agent or of a human maintainer.
 *
 * Pure functions only. Git and GitHub reads, credentials and the workflow wiring live in the caller.
 */

export interface AgentSigner {
  /** Signing identity the agent's key is registered under; the name `git verify-commit` reports. */
  principal: string;
  /** `ssh-ed25519 <base64>` public key, or null while the agent is not provisioned. */
  publicKey: string | null;
  /** GitHub App slug that authors the agent's pull requests, when it has one. */
  githubApp: string | null;
}
export interface AgentSigners {
  /** Human maintainer logins: their approval also satisfies a protected path. */
  maintainers: string[];
  agents: Record<string, AgentSigner>;
}

export interface SignerEntry { principal: string; namespaces: string | null; keyType: string; key: string }
export interface CommitFacts {
  sha: string;
  message: string;
  /** `git verify-commit` result: a good signature, no signature, or a signature that does not verify. */
  signature: "good" | "none" | "bad";
  /** Fingerprint of the key that verified it, when the signature is good. */
  fingerprint: string | null;
  /** True when the commit reached the branch through a merge (not on its first-parent chain) or is reachable from a sibling agent ref. */
  viaMerge?: boolean;
  /** True when a first-parent commit is also reachable from another agent's ref. */
  viaSiblingRef?: boolean;
}
export type CommitProblem = { sha: string | null; reason:
  | "no_commits" | "key_unregistered" | "unsigned" | "bad_signature" | "foreign_key" | "foreign_commit"
  | "agent_trailer_missing" | "agent_trailer_mismatch" };

export interface ReviewFacts {
  branch: string;
  maintainers: string[];
  /** Lowercased GitHub login of each agent's App (or account) to the agent it belongs to. */
  apps: Record<string, string>;
  /** Paths the pull request changes; both sides of a rename. */
  paths: string[];
  approvals: Array<{ login: string; state: string; submitted_at?: string | null; submittedAt?: string | null }>;
}
export interface AgentReviewAudit { ok: boolean; required: boolean; problems: string[] }

/** The agent a branch belongs to, or null for every branch that is not `<agent>/*`. */
export function agentOfBranch(branch: unknown): string | null {
  if (typeof branch !== "string") return null;
  const match = /^([a-z][a-z0-9_-]{0,63})\/.+$/.exec(branch);
  if (!match) return null;
  const name = match[1]!;
  // A namespace that is one of the repository's own branch prefixes is not an agent.
  return ["work", "fix", "feat", "chore", "docs", "test", "revert", "merge", "pr", "port"].includes(name) ? null : name;
}

/** SHA256 fingerprint of an `ssh-<type> <base64>` public key, in the form `ssh-keygen -l` prints. */
export function fingerprint(publicKey: string): string {
  const key = publicKey.trim().split(/\s+/)[1];
  if (!key) throw new Error("not an ssh public key");
  return "SHA256:" + createHash("sha256").update(Buffer.from(key, "base64")).digest("base64").replace(/=+$/, "");
}

const KEY = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+/]+={0,2}$/;

/** The key type and key of an ssh public key, without the comment `ssh-keygen -C` appends. */
function canonicalKey(publicKey: string): string {
  const [keyType, key] = publicKey.trim().split(/\s+/);
  return keyType && key ? `${keyType} ${key}` : publicKey.trim();
}

interface ParsedSignerEntry extends SignerEntry { options: string }

function parseSignerEntries(text: unknown): ParsedSignerEntry[] {
  if (typeof text !== "string") return [];
  const entries: ParsedSignerEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const parts = trimmed.split(/\s+/);
    let keyIndex = -1;
    for (let index = 1; index < parts.length - 1; index++) {
      if (KEY.test(`${parts[index]} ${parts[index + 1]}`)) { keyIndex = index; break; }
    }
    if (keyIndex < 1) {
      entries.push({ principal: parts[0]!, namespaces: null, keyType: "invalid", key: "", options: parts.slice(1).join(" ") });
      continue;
    }
    const principal = parts[0]!;
    const options = parts.slice(1, keyIndex).join(" ");
    const namespaces = /(?:^|,)namespaces="([^"]*)"(?:,|$)/.exec(options)?.[1] ?? null;
    entries.push({ principal, namespaces, keyType: parts[keyIndex]!, key: parts[keyIndex + 1] ?? "", options });
  }
  return entries;
}

/** Parse an `allowed_signers` file into its entries; comments and blank lines are not entries. */
export function parseAllowedSigners(text: unknown): SignerEntry[] {
  return parseSignerEntries(text).map(({ principal, namespaces, keyType, key }) => ({ principal, namespaces, keyType, key }));
}

const HEADER = "# Generated from data/agent-signers.json; do not edit by hand. Run `bun run agent-signers:generate`.";

/** Canonical `allowed_signers` content: one namespaced entry per provisioned agent, ordered by principal. */
export function renderAllowedSigners(registry: AgentSigners): string {
  const entries = Object.values(registry.agents)
    .filter((agent): agent is AgentSigner & { publicKey: string } => typeof agent.publicKey === "string" && agent.publicKey.length > 0)
    .map(agent => ({ principal: agent.principal, key: canonicalKey(agent.publicKey) }))
    .sort((a, b) => (a.principal < b.principal ? -1 : a.principal > b.principal ? 1 : 0));
  return [HEADER, ...entries.map(entry => `${entry.principal} namespaces="git" ${entry.key}`)].join("\n") + "\n";
}

/** Compare a committed `allowed_signers` with the registry; any difference means it is out of date. */
export function auditAllowedSigners(text: unknown, registry: AgentSigners): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  const expected = new Map<string, string>();
  for (const agent of Object.values(registry.agents)) {
    if (typeof agent.publicKey === "string" && agent.publicKey.length > 0) expected.set(agent.principal, canonicalKey(agent.publicKey));
  }
  const seen = new Set<string>();
  for (const entry of parseSignerEntries(text)) {
    if (entry.keyType === "invalid") { problems.push(`malformed ${entry.principal}`); continue; }
    if (entry.namespaces !== "git") { problems.push(`namespace ${entry.principal}`); continue; }
    if (entry.options !== 'namespaces="git"') { problems.push(`options ${entry.principal}`); continue; }
    if (seen.has(entry.principal)) { problems.push(`duplicate ${entry.principal}`); continue; }
    seen.add(entry.principal);
    if (!expected.has(entry.principal)) { problems.push(`unexpected ${entry.principal}`); continue; }
    if (expected.get(entry.principal) !== `${entry.keyType} ${entry.key}`) problems.push(`key ${entry.principal}`);
  }
  for (const principal of expected.keys()) if (!seen.has(principal)) problems.push(`missing ${principal}`);
  return { ok: problems.length === 0, problems: problems.sort() };
}

/** The single `Agent:` trailer of a commit message; a duplicate trailer is ambiguous, not a second vote. */
function trailer(message: string): { named: string | null; count: number } {
  const matches = [...message.matchAll(/^Agent: ([a-z0-9][a-z0-9_-]*)\r?$/gm)];
  return { named: matches.length === 1 ? matches[0]![1]! : null, count: matches.length };
}

/** Every commit of an agent branch must be signed by that agent's key and carry that agent's trailer. */
export function auditCommits(agent: string, publicKey: string | null, commits: CommitFacts[]): { ok: boolean; problems: CommitProblem[] } {
  const problems: CommitProblem[] = [];
  if (commits.length === 0) return { ok: false, problems: [{ sha: null, reason: "no_commits" }] };
  let expected: string | null = null;
  try { expected = publicKey ? fingerprint(publicKey) : null; } catch { expected = null; }
  for (const commit of commits) {
    const reason = ((): CommitProblem["reason"] | null => {
      if (!expected) return "key_unregistered";
      // Keep this check below `!expected` so unprovisioned agents still report `key_unregistered`.
      // Unsigned, badly signed, or missing-trailer merged commits collapse intentionally into `foreign_commit`.
      // When a first-parent commit is also reachable from a sibling ref (#1286), an owner-signed commit
      // missing a trailer reports `agent_trailer_missing` and an unsigned commit carrying a single owner
      // `Agent:` trailer reports `unsigned`; untrailed unsigned commits stay `foreign_commit` because
      // their git DAG is indistinguishable from a fast-forwarded sibling commit (#1253).
      if (commit.viaMerge || commit.viaSiblingRef) {
        const { named, count } = trailer(commit.message);
        if (commit.signature === "good" && commit.fingerprint === expected) {
          if (count === 1 && named === agent) return null;
          return commit.viaSiblingRef && count === 0 ? "agent_trailer_missing" : "foreign_commit";
        }
        if (commit.viaSiblingRef && commit.signature === "none" && count === 1 && named === agent) {
          return "unsigned";
        }
        return "foreign_commit";
      }
      if (commit.signature === "none") return "unsigned";
      if (commit.signature === "bad" || !commit.fingerprint) return "bad_signature";
      if (commit.fingerprint !== expected) {
        const { named, count } = trailer(commit.message);
        return count === 1 && named !== null && named !== agent ? "foreign_commit" : "foreign_key";
      }
      const { named, count } = trailer(commit.message);
      if (count === 0) return "agent_trailer_missing";
      if (named !== agent) return "agent_trailer_mismatch";
      return null;
    })();
    if (reason) problems.push({ sha: commit.sha, reason });
  }
  return { ok: problems.length === 0, problems };
}

const VERDICT_STATES = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);

function parseTimestamp(value: string | null | undefined): number | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * A pull request from `<agent>/*` needs an approval by a different agent or by a human maintainer.
 * A protected path (`.github/`, policy, secrets configuration) always needs a human maintainer.
 */
export function auditAgentReview(facts: ReviewFacts): AgentReviewAudit {
  const agent = agentOfBranch(facts.branch);
  const problems = new Set<string>();
  const maintainers = new Set(facts.maintainers.filter(name => typeof name === "string").map(name => name.toLowerCase()));
  const apps = new Map(Object.entries(facts.apps).map(([login, name]) => [login.toLowerCase(), name]));
  const owners = agent
    ? new Set(Object.entries(facts.apps).filter(([, name]) => name === agent).map(([login]) => login.toLowerCase()))
    : new Set<string>();
  const latest = new Map<string, { state: string; ts: number | null; index: number }>();
  for (let index = 0; index < facts.approvals.length; index++) {
    const approval = facts.approvals[index]!;
    if (!VERDICT_STATES.has(approval.state)) continue;
    const login = approval.login.toLowerCase();
    const ts = parseTimestamp(approval.submitted_at ?? approval.submittedAt);
    const existing = latest.get(login);
    const replace = !existing
      || (existing.ts !== null && ts !== null
        ? ts > existing.ts || (ts === existing.ts && index > existing.index)
        : index > existing.index);
    if (replace) latest.set(login, { state: approval.state, ts, index });
  }
  const approvers: string[] = [];
  // A block counts only from an account that may approve: a maintainer or a non-owner registry App.
  const standing = (login: string) => maintainers.has(login) || (apps.has(login) && !owners.has(login));
  for (const [login, verdict] of latest) {
    if (verdict.state === "APPROVED") approvers.push(login);
    else if (verdict.state === "CHANGES_REQUESTED" && standing(login)) problems.add("changes_requested");
  }
  const human = approvers.some(login => maintainers.has(login));
  if (agent) {
    const others = approvers.filter(login => !owners.has(login));
    const peer = others.some(login => {
      const reviewer = apps.get(login);
      return typeof reviewer === "string" && reviewer !== agent;
    });
    if (!human && !peer) problems.add("approval_missing");
  }
  // A protected path is classified from the paths alone, never from the branch name: a work-lane
  // branch touching `.github/`, policy or secrets configuration also needs a human maintainer.
  const protectedPath = facts.paths.some(path => {
    const kind = classifyReviewPath(path);
    return kind === "human" || kind === "invalid";
  });
  if (protectedPath && !human) problems.add("human_approval_missing");
  return { ok: problems.size === 0, required: Boolean(agent) || protectedPath, problems: [...problems].sort() };
}
