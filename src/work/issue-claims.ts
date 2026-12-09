/**
 * Issue claim label lifecycle (`claimed:<agent>`) for approved issues (rfcclub/anima#833).
 *
 * The work lane and outside agents mark an approved issue with `claimed:<agent>` while holding it so nobody starts a
 * duplicate pull request. Each agent removes only its own `claimed:<agent>` label when work settles or is abandoned;
 * stale claims with no open pull request and no recent PR or commit activity can be released with an explanatory
 * comment.
 */

import type { GhRunner } from "../mesh-jobs/github";
import {
  CLAIM_LABEL_DESCRIPTION,
  claimLabelFor,
  findClaimedLabels,
  hasForeignClaimLabel,
  parseClaimedAgent,
} from "./approval";

export interface ClaimIssueInput {
  repo: string;
  issue: number;
  author: string;
  branch: string;
  now?: number;
}

export interface ClaimIssueResult {
  claimed: boolean;
  label: string;
  foreignClaim?: string;
}

export interface ReleaseIssueClaimInput {
  repo: string;
  issue: number;
  author: string;
  comment?: string;
}

export interface ReleaseStaleClaimInput {
  repo: string;
  issue: number;
  claimedLabel: string;
  staleClaimMs: number;
  now?: number;
}

export interface ReleaseStaleClaimResult {
  released: boolean;
  reason: string;
}

export interface IssueClaimPort {
  claimIssue(input: ClaimIssueInput): Promise<ClaimIssueResult>;
  releaseIssueClaim(input: ReleaseIssueClaimInput): Promise<void>;
  releaseStaleClaimIfIdle(input: ReleaseStaleClaimInput): Promise<ReleaseStaleClaimResult>;
}

const ALREADY_EXISTS = /already_exists|already exists|HTTP 422|\b422\b/i;
const NOT_FOUND = /HTTP 404|\b404\b|not found|label does not exist/i;
const LABEL_COLOR = "ededed";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseCommentBodies(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const bodies: string[] = [];
  for (const line of trimmed.split("\n")) {
    const entry = line.trim();
    if (!entry) continue;
    const parsed = JSON.parse(entry) as { body?: unknown };
    if (typeof parsed?.body === "string") bodies.push(parsed.body);
  }
  return bodies;
}

interface GraphQlPrNode {
  __typename?: unknown;
  number?: unknown;
  state?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  commits?: {
    nodes?: Array<{
      commit?: {
        committedDate?: unknown;
        authoredDate?: unknown;
      };
    }>;
  };
}

interface GraphQlTimelineNode {
  __typename?: unknown;
  createdAt?: unknown;
  label?: { name?: unknown } | null;
  source?: GraphQlPrNode | null;
  subject?: GraphQlPrNode | null;
}

interface StaleClaimQueryResponse {
  errors?: unknown;
  data?: {
    repository?: {
      issue?: {
        labels?: { nodes?: Array<{ name?: unknown }>; pageInfo?: { hasNextPage?: unknown } };
        comments?: { nodes?: Array<{ body?: unknown; createdAt?: unknown; updatedAt?: unknown }> };
        timelineItems?: { nodes?: Array<GraphQlTimelineNode | null> };
        closedByPullRequestsReferences?: {
          nodes?: Array<GraphQlPrNode | null>;
          pageInfo?: { hasNextPage?: unknown };
        };
      } | null;
    } | null;
  };
}

const STALE_CLAIM_QUERY = [
  "query($owner:String!,$name:String!,$number:Int!){",
  "repository(owner:$owner,name:$name){",
  "issue(number:$number){",
  "labels(first:100){nodes{name} pageInfo{hasNextPage}}",
  "comments(last:100){nodes{body createdAt updatedAt}}",
  "timelineItems(last:100,itemTypes:[LABELED_EVENT,CROSS_REFERENCED_EVENT,CONNECTED_EVENT]){",
  "nodes{__typename",
  "... on LabeledEvent{createdAt label{name}}",
  "... on CrossReferencedEvent{createdAt source{__typename ... on PullRequest{number state createdAt updatedAt commits(last:1){nodes{commit{committedDate authoredDate}}}}}}",
  "... on ConnectedEvent{createdAt subject{__typename ... on PullRequest{number state createdAt updatedAt commits(last:1){nodes{commit{committedDate authoredDate}}}}}}",
  "}}",
  "closedByPullRequestsReferences(first:50,includeClosedPrs:true){",
  "nodes{number state createdAt updatedAt commits(last:1){nodes{commit{committedDate authoredDate}}}}",
  "pageInfo{hasNextPage}",
  "}}}}",
].join(" ");

/** GitHub-backed issue claim lifecycle using the `gh` CLI. */
export function createGhIssueClaimPort(gh: GhRunner): IssueClaimPort {
  async function removeLabelIgnoreAbsent(repo: string, issue: number, label: string): Promise<void> {
    try {
      await gh(["api", "-X", "DELETE", `repos/${repo}/issues/${issue}/labels/${encodeURIComponent(label)}`]);
    } catch (error) {
      if (NOT_FOUND.test(errorText(error))) return;
      throw error;
    }
  }

  async function postComment(repo: string, issue: number, body: string): Promise<void> {
    await gh(["api", "-X", "POST", `repos/${repo}/issues/${issue}/comments`, "-f", `body=${body}`]);
  }

  return {
    async claimIssue({ repo, issue, author, branch, now }): Promise<ClaimIssueResult> {
      const label = claimLabelFor(author);
      const rawLabels = await gh(["api", `repos/${repo}/issues/${issue}`, "--jq", "[.labels[].name]"]);
      const parsedLabels = JSON.parse(rawLabels) as unknown;
      if (!Array.isArray(parsedLabels) || !parsedLabels.every((entry) => typeof entry === "string")) {
        throw new Error(`issue labels unreadable: ${repo}#${issue}`);
      }
      const labels = parsedLabels as string[];
      if (hasForeignClaimLabel(labels, author)) {
        const foreignClaim = findClaimedLabels(labels).find((entry) => parseClaimedAgent(entry) !== parseClaimedAgent(label));
        return { claimed: false, label, ...(foreignClaim ? { foreignClaim } : {}) };
      }

      const alreadyLabeled = labels.some((entry) => entry.toLowerCase() === label.toLowerCase());
      if (!alreadyLabeled) {
        try {
          await gh([
            "api", "-X", "POST", `repos/${repo}/labels`,
            "-f", `name=${label}`,
            "-f", `description=${CLAIM_LABEL_DESCRIPTION}`,
            "-f", `color=${LABEL_COLOR}`,
          ]);
        } catch (error) {
          if (!ALREADY_EXISTS.test(errorText(error))) throw error;
        }
        await gh(["api", "-X", "POST", `repos/${repo}/issues/${issue}/labels`, "-f", `labels[]=${label}`]);
      }

      const rawComments = await gh([
        "api", `repos/${repo}/issues/${issue}/comments?per_page=100`, "--paginate", "--jq", ".[] | {body: .body}",
      ]);
      const bodies = parseCommentBodies(rawComments);
      const authorPrefix = `claimed by ${author.trim().toLowerCase()} at `;
      const branchMarker = `(intended branch: ${branch})`;
      const alreadyCommented = bodies.some((body) => {
        const lower = body.toLowerCase();
        return lower.includes(authorPrefix) && body.includes(branchMarker);
      });
      if (!alreadyCommented) {
        const iso = new Date(now ?? Date.now()).toISOString();
        await postComment(repo, issue, `Claimed by ${author} at ${iso} (intended branch: ${branch}).`);
      }
      return { claimed: true, label };
    },

    async releaseIssueClaim({ repo, issue, author, comment }): Promise<void> {
      const label = claimLabelFor(author);
      await removeLabelIgnoreAbsent(repo, issue, label);
      if (comment && comment.trim().length > 0) {
        await postComment(repo, issue, comment);
      }
    },

    async releaseStaleClaimIfIdle({ repo, issue, claimedLabel, staleClaimMs, now }): Promise<ReleaseStaleClaimResult> {
      const claimedAgent = parseClaimedAgent(claimedLabel);
      if (!claimedAgent) {
        return { released: false, reason: "not a claim label" };
      }
      const [owner, name] = repo.split("/");
      if (!owner || !name) {
        return { released: false, reason: "invalid repository" };
      }
      const nowMs = now ?? Date.now();

      let parsed: StaleClaimQueryResponse;
      try {
        const raw = await gh([
          "api", "graphql",
          "-f", `query=${STALE_CLAIM_QUERY}`,
          "-f", `owner=${owner}`,
          "-f", `name=${name}`,
          "-F", `number=${issue}`,
        ]);
        parsed = JSON.parse(raw) as StaleClaimQueryResponse;
      } catch {
        return { released: false, reason: "activity unreadable" };
      }

      const current = parsed.data?.repository?.issue;
      const labels = current?.labels;
      const timeline = current?.timelineItems;
      const closingPrs = current?.closedByPullRequestsReferences;
      if (
        parsed.errors
        || !current
        || !Array.isArray(labels?.nodes)
        || labels.pageInfo?.hasNextPage !== false
        || !Array.isArray(timeline?.nodes)
        || !Array.isArray(closingPrs?.nodes)
        || closingPrs.pageInfo?.hasNextPage !== false
      ) {
        return { released: false, reason: "activity unreadable" };
      }

      const labelNames = labels.nodes
        .map((entry) => (typeof entry?.name === "string" ? entry.name : ""))
        .filter(Boolean);
      const exactLabel = labelNames.find((entry) => entry.toLowerCase() === claimedLabel.toLowerCase());
      if (!exactLabel) {
        return { released: false, reason: "claim label no longer present" };
      }

      let latestClaimAt: number | null = null;
      const recordClaimAt = (ts: number | null) => {
        if (ts !== null && (latestClaimAt === null || ts > latestClaimAt)) latestClaimAt = ts;
      };

      const linkedPrs: GraphQlPrNode[] = [];
      let latestActivityAt: number | null = null;
      const recordActivityAt = (ts: number | null) => {
        if (ts !== null && (latestActivityAt === null || ts > latestActivityAt)) latestActivityAt = ts;
      };

      for (const node of timeline.nodes) {
        if (!node) continue;
        if (node.__typename === "LabeledEvent") {
          const nameValue = node.label?.name;
          if (typeof nameValue === "string" && nameValue.toLowerCase() === exactLabel.toLowerCase()) {
            recordClaimAt(parseTimestamp(node.createdAt));
          }
        } else if (node.__typename === "CrossReferencedEvent" && node.source?.__typename === "PullRequest") {
          linkedPrs.push(node.source);
          recordActivityAt(parseTimestamp(node.createdAt));
        } else if (node.__typename === "ConnectedEvent" && node.subject?.__typename === "PullRequest") {
          linkedPrs.push(node.subject);
          recordActivityAt(parseTimestamp(node.createdAt));
        }
      }

      for (const pr of closingPrs.nodes) {
        if (pr) linkedPrs.push(pr);
      }

      const claimCommentMarker = `claimed by ${claimedAgent}`;
      for (const comment of current.comments?.nodes ?? []) {
        if (typeof comment?.body === "string" && comment.body.toLowerCase().includes(claimCommentMarker)) {
          recordClaimAt(parseTimestamp(comment.updatedAt) ?? parseTimestamp(comment.createdAt));
        }
      }

      if (latestClaimAt === null) {
        return { released: false, reason: "claim timestamp unreadable" };
      }
      if (nowMs - latestClaimAt < staleClaimMs) {
        return { released: false, reason: "claim is not stale" };
      }

      for (const pr of linkedPrs) {
        if (pr.state !== "CLOSED" && pr.state !== "MERGED") {
          return { released: false, reason: "open pull request exists" };
        }
        recordActivityAt(parseTimestamp(pr.createdAt));
        recordActivityAt(parseTimestamp(pr.updatedAt));
        for (const commitNode of pr.commits?.nodes ?? []) {
          recordActivityAt(parseTimestamp(commitNode?.commit?.committedDate));
          recordActivityAt(parseTimestamp(commitNode?.commit?.authoredDate));
        }
      }

      if (latestActivityAt !== null && nowMs - latestActivityAt < staleClaimMs) {
        return { released: false, reason: "recent pull request or commit activity" };
      }

      const hours = Math.max(1, Math.round(staleClaimMs / 3_600_000));
      await removeLabelIgnoreAbsent(repo, issue, exactLabel);
      await postComment(
        repo,
        issue,
        `Releasing stale claim \`${exactLabel}\` after ${hours}h with no pull request or commit activity.`,
      );
      return { released: true, reason: `released stale claim after ${hours}h` };
    },
  };
}
