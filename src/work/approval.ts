/**
 * The two small formats shared with `mesh work` (colony-mesh): the issue body digest and the job's work reference
 * `w<10 hex>.<12 hex>`.
 */

import { createHash } from "node:crypto";

/** First 12 hex characters of the SHA-256 of the issue body, as `mesh work` computes it. */
export function issueDigest12(body: string | null | undefined): string {
  return createHash("sha256").update(body ?? "", "utf8").digest("hex").slice(0, 12);
}

export interface WorkRef { workId: string; digest: string }

const WORK_REF = /^(w[0-9a-f]{10})\.([0-9a-f]{12})$/;

export function parseWorkRef(ref: string | undefined | null): WorkRef | null {
  const match = WORK_REF.exec(ref ?? "");
  return match ? { workId: match[1]!, digest: match[2]! } : null;
}

/**
 * Label that marks an approved issue as given directly to an agent, outside the work lane. The lane does not start
 * (or first-start) a work for an issue that carries it; removing the label hands the issue to the lane again.
 */
export const ASSIGNED_LABEL = "orca:assigned";

/** Prefix for issue claim labels (`claimed:<agent>`) held while an agent works an approved issue (rfcclub/anima#833). */
export const CLAIMED_LABEL_PREFIX = "claimed:";

/** Description applied when creating a `claimed:<agent>` label on a repository for the first time. */
export const CLAIM_LABEL_DESCRIPTION =
  "An agent holds this approved issue and is working it; do not start another pull request for it.";

/** Default duration (24h) after which an idle `claimed:<agent>` label with no PR or commit activity is considered stale. */
export const DEFAULT_STALE_CLAIM_MS = 24 * 60 * 60_000;

/** Canonical `claimed:<agent>` label name for an agent. */
export function claimLabelFor(agent: string): string {
  return `${CLAIMED_LABEL_PREFIX}${agent.trim().toLowerCase()}`;
}

/** Extracts the lowercased agent name from a `claimed:<agent>` label, or null if the label is not a claim label. */
export function parseClaimedAgent(label: string | null | undefined): string | null {
  if (typeof label !== "string") return null;
  if (!label.toLowerCase().startsWith(CLAIMED_LABEL_PREFIX)) return null;
  const agent = label.slice(CLAIMED_LABEL_PREFIX.length).trim().toLowerCase();
  return agent.length > 0 ? agent : null;
}

/** Returns all valid `claimed:<agent>` label names present in a label list (strings or `{ name }` objects). */
export function findClaimedLabels(
  labels: ReadonlyArray<string | { name?: string | null }> | null | undefined,
): string[] {
  if (!Array.isArray(labels)) return [];
  const found: string[] = [];
  for (const entry of labels) {
    const name = typeof entry === "string" ? entry : entry?.name;
    if (typeof name === "string" && parseClaimedAgent(name) !== null) {
      found.push(name);
    }
  }
  return found;
}

/** True when `labels` contains a `claimed:<agent>` label belonging to an agent other than `ownAgent` (or any agent if unset). */
export function hasForeignClaimLabel(
  labels: ReadonlyArray<string | { name?: string | null }> | null | undefined,
  ownAgent?: string | null,
): boolean {
  const own = ownAgent?.trim().toLowerCase() || null;
  return findClaimedLabels(labels).some((label) => {
    const agent = parseClaimedAgent(label);
    return agent !== null && (own === null || agent !== own);
  });
}
