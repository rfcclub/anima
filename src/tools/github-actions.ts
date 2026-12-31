/**
 * Which `anima_github` actions each session profile may call (#280).
 *
 * A prompt is not an authorization boundary: a review turn reads untrusted pull-request text, so the tool itself —
 * not the review instructions — must refuse every action the profile was not granted. The allowlist lives here, is
 * carried on the session's `ToolPolicy`, and every call is checked against it inside `handleGithubTool`.
 *
 * A work profile never gets the tool at all (its publish path is the `publish` tool), so nothing here can widen it.
 * A policy without an allowlist is a host-side path (the publisher, the review poster) whose actions are chosen by
 * the host, never by a model.
 */
import type { ToolPolicy } from "../config/types";

/** The session profiles that decide a GitHub action set. */
export type SessionProfile = "work" | "revise" | "review" | "intent-review";

/** One `anima_github` action, as the tool's schema names it. */
export const GITHUB_ACTIONS = [
  "issue_create", "issue_comment", "pr_create", "pr_edit", "push",
  "review", "review_threads", "review_reply", "review_resolve", "approve_intent",
] as const;
export type GithubAction = (typeof GITHUB_ACTIONS)[number];

const ACTION_ALLOWLIST: Record<SessionProfile, readonly GithubAction[]> = {
  // A work session has no GitHub tool: it publishes through the `publish` tool.
  work: [],
  revise: [],
  // A reviewer posts one review and may read the threads of the pull request it reviews; nothing else.
  review: ["review", "review_threads"],
  // An intent reviewer records the decision its own job names, and nothing else.
  "intent-review": ["approve_intent", "issue_comment"],
};

/** The actions a profile may call, in schema order. Empty: the profile gets no GitHub tool at all. */
export function githubActionsFor(profile: SessionProfile): GithubAction[] {
  const allowed = new Set<string>(ACTION_ALLOWLIST[profile]);
  return GITHUB_ACTIONS.filter((action) => allowed.has(action));
}

/**
 * The policy of a session profile: a review or intent-review turn carries the action allowlist the tool enforces,
 * and a work or revision turn never has `anima_github` in `allowedTools` whatever its configuration says.
 *
 * The allowlist never adds the tool. A room that did not grant `anima_github` has no GitHub call at all — the tool's
 * own gate refuses it before an action is read — so it also gets no allowlist. A room that did grant it is bounded.
 */
export function applySessionProfile(policy: ToolPolicy, profile: SessionProfile): ToolPolicy {
  const actions = githubActionsFor(profile);
  const tools = policy.allowedTools;
  if (actions.length === 0) {
    // An unset list stays unset: it means "whatever the caller offers", and turning it into an empty one would
    // silently take every other tool away from the session too.
    if (tools === undefined) return { ...policy };
    return { ...policy, allowedTools: tools.filter((tool) => tool !== "anima_github") };
  }
  if (!tools?.includes("anima_github")) return { ...policy };
  return { ...policy, allowedGithubActions: actions };
}

/** True when the policy names an action that this session may not call. */
export function deniedGithubAction(policy: ToolPolicy | null | undefined, action: string): boolean {
  const allowlist = policy?.allowedGithubActions;
  return Array.isArray(allowlist) && !allowlist.includes(action);
}

/** Set by the job consumer on the child it starts for a profile-specific turn (#280). */
export const GITHUB_PROFILE_ENV = "ANIMA_GITHUB_PROFILE";

/** The profile the environment names, or null: an unknown value grants nothing rather than falling back to a default. */
export function parseGithubSessionProfile(value: string | undefined): SessionProfile | null {
  return value === "review" || value === "intent-review" || value === "work" || value === "revise" ? value : null;
}

/**
 * The policy of the session profile the child's environment names (#280).
 *
 * Unset or empty leaves the policy untouched: no profile was asked for. A known name applies that profile's
 * allowlist. Any other value is a typo or a forgery, so it fails closed — the tool is dropped where the room listed
 * its tools, and an empty allowlist denies every action even where `allowedTools` is unset and means "whatever the
 * caller offers" — instead of falling back to an unrestricted session.
 */
export function applyGithubProfileEnv(policy: ToolPolicy, value: string | undefined): ToolPolicy {
  if (value === undefined || value === "") return policy;
  const profile = parseGithubSessionProfile(value);
  if (profile) return applySessionProfile(policy, profile);
  const tools = policy.allowedTools;
  return {
    ...policy,
    ...(tools === undefined ? {} : { allowedTools: tools.filter((tool) => tool !== "anima_github") }),
    allowedGithubActions: [],
  };
}
