/**
 * Read-only GitHub access for the reconciler, through the `gh` CLI (anima #135). GitHub is the evidence for a
 * work: this adapter only reads, and it refuses a repository or branch that is not a plain name before it
 * builds a request from it.
 */

import type { GhRunner } from "../mesh-jobs/github";
import type { UnresolvedThread } from "./order-threads";
import { failingCheckNames, readReviews, type PullRequestInfo, type ReviewCommentInfo, type ReviewInfo, type WorkGitHub } from "./evidence";
import type { OrderMigrationGitHub } from "./order-migration";
import type { ApprovedIssueCandidate, OpenPrCandidate, OrderScannerGitHub, PrFeedbackSummary } from "./order-scanner";
import { retryingGhReads } from "./read-retry";

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

function checkRepo(repo: string): void {
  if (!REPO.test(repo)) throw new RangeError(`not a repository name: ${JSON.stringify(repo)}`);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // `--paginate --jq '.[]'` prints one object per line
    return text.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
  }
}

/** `gh api --paginate --jq '.[]'` emits no lines, one JSON object, or multiple JSON lines. */
function parseList(text: string): any[] {
  const lines = text.split("\n").filter((line) => line.trim());
  if (lines.length === 0) return [];
  try {
    const items = lines.map((line) => JSON.parse(line));
    return items.length === 1 && Array.isArray(items[0]) ? items[0] : items;
  } catch {
    // Preserve support for a single pretty-printed JSON document.
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [parsed];
  }
}

function toPr(raw: any, repo: string): PullRequestInfo {
  return {
    repo: String(raw.base?.repo?.full_name ?? repo),
    number: Number(raw.number),
    url: String(raw.html_url),
    state: raw.state === "open" ? "open" : "closed",
    merged: raw.merged_at !== null && raw.merged_at !== undefined,
    headSha: String(raw.head?.sha ?? ""),
    headRef: String(raw.head?.ref ?? ""),
    baseRef: String(raw.base?.ref ?? ""),
    body: String(raw.body ?? ""),
    authorLogin: String(raw.user?.login ?? ""),
    ...(typeof raw.draft === "boolean" ? { draft: raw.draft } : {}),
    ...((typeof raw.mergeable === "boolean" || raw.mergeable === null) ? { mergeable: raw.mergeable } : {}),
    ...(Array.isArray(raw.labels)
      ? { labels: raw.labels.map((label: any) => String(label?.name ?? "")).filter(Boolean) }
      : {}),
  };
}

export function ghWorkGitHub(run: GhRunner): WorkGitHub {
  // Every read below is retried on a transport-level outage under a cap and a total deadline (#1142); `merge` keeps
  // the plain runner, because a retried write could repeat its effect.
  const read = retryingGhReads(run);
  return {
    async findPullRequest(repo, headBranch) {
      checkRepo(repo);
      if (!BRANCH.test(headBranch) || headBranch.includes("..")) throw new RangeError(`not a branch name: ${JSON.stringify(headBranch)}`);
      const owner = repo.split("/")[0]!;
      const list = parseJson(await read(["api", `repos/${repo}/pulls?head=${owner}:${headBranch}&state=all&per_page=5`])) as any[];
      return list.length > 0 ? toPr(list[0], repo) : null;
    },

    async pullRequest(repo, number) {
      checkRepo(repo);
      if (!Number.isInteger(number) || number <= 0) throw new RangeError(`not a pull request number: ${number}`);
      // GitHub's REST pull object includes `mergeable` (true | false | null) by default; toPr preserves all three.
      return toPr(parseJson(await read(["api", `repos/${repo}/pulls/${number}`])), repo);
    },

    async repositoryReadable(repo) {
      checkRepo(repo);
      try {
        await read(["api", `repos/${repo}`, "--jq", ".full_name"]);
        return true;
      } catch (error) {
        // GitHub answers 404 both for a repository that does not exist and for one the token cannot see: neither
        // proves a missing pull request, so both are "not readable". Any other failure is a transport problem and is
        // thrown, so the caller retries instead of reading it as an answer.
        if (/HTTP 404\b/.test(error instanceof Error ? error.message : String(error))) return false;
        throw error;
      }
    },

    async reviews(repo, number): Promise<ReviewInfo[]> {
      checkRepo(repo);
      if (!Number.isInteger(number) || number <= 0) throw new RangeError(`not a pull request number: ${number}`);
      const out = await read(["api", `repos/${repo}/pulls/${number}/reviews?per_page=100`, "--paginate", "--jq", ".[]"]);
      const list = parseList(out);
      return list
        // a pending review has no submitted_at and is not a review yet
        .filter((r) => typeof r.submitted_at === "string" && typeof r.commit_id === "string")
        .map((r): ReviewInfo => ({
          id: Number(r.id), state: r.state, commitId: String(r.commit_id), authorLogin: String(r.user?.login ?? ""),
          authorType: String(r.user?.type ?? ""), url: String(r.html_url ?? ""), submittedAt: String(r.submitted_at), body: String(r.body ?? ""),
        }));
    },

    async reviewComments(repo, number): Promise<ReviewCommentInfo[]> {
      checkRepo(repo);
      if (!Number.isInteger(number) || number <= 0) throw new RangeError(`not a pull request number: ${number}`);
      const out = await read(["api", `repos/${repo}/pulls/${number}/comments?per_page=100`, "--paginate", "--jq", ".[]"]);
      const list = parseList(out);
      return list.filter((comment) => Number.isSafeInteger(comment.pull_request_review_id) &&
        typeof comment.commit_id === "string" && typeof comment.user?.login === "string").map((comment) => ({
        reviewId: comment.pull_request_review_id,
        commitId: comment.commit_id,
        authorLogin: comment.user.login,
        path: String(comment.path ?? ""),
        line: Number.isSafeInteger(comment.line) ? comment.line : null,
        body: String(comment.body ?? ""),
      }));
    },

    async checks(repo, number) {
      checkRepo(repo);
      if (!Number.isInteger(number) || number <= 0) throw new RangeError(`not a pull request number: ${number}`);
      const parsed = JSON.parse(await read(["pr", "view", String(number), "--repo", repo, "--json", "statusCheckRollup"])) as {
        statusCheckRollup?: Array<Record<string, unknown>>;
      };
      const list = Array.isArray(parsed.statusCheckRollup) ? parsed.statusCheckRollup : [];
      return list.map((entry) => ({
        name: String(entry.name ?? entry.context ?? entry.workflow ?? "check"),
        state: String(entry.conclusion || entry.state || entry.status || "UNKNOWN"),
      }));
    },

    async unresolvedThreads(repo, number) {
      checkRepo(repo);
      if (!Number.isInteger(number) || number <= 0) throw new RangeError(`not a pull request number: ${number}`);
      const [owner, name] = repo.split("/") as [string, string];
      let cursor: string | null = null;
      let unresolved = 0;
      // The merge gate fails closed; a truncated thread list must never look like zero unresolved threads.
      for (let page = 0; page < 20; page++) {
        const query = cursor
          ? "query($owner:String!,$name:String!,$number:Int!,$cursor:String!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{isResolved}}}}}"
          : "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){pageInfo{hasNextPage endCursor} nodes{isResolved}}}}}";
        const args = [
          "api", "graphql", "-f", `query=${query}`, "-F", `owner=${owner}`, "-F", `name=${name}`, "-F", `number=${number}`,
        ];
        if (cursor) args.push("-f", `cursor=${cursor}`);
        const out = await read(args);
        const threads = (JSON.parse(out) as any)?.data?.repository?.pullRequest?.reviewThreads;
        if (!Array.isArray(threads?.nodes) || typeof threads?.pageInfo?.hasNextPage !== "boolean") {
          throw new Error("GitHub returned an incomplete review-thread snapshot");
        }
        unresolved += threads.nodes.filter((thread: { isResolved?: boolean }) => thread?.isResolved !== true).length;
        if (!threads.pageInfo.hasNextPage) return unresolved;
        cursor = String(threads.pageInfo.endCursor ?? "");
        if (!cursor) throw new Error("GitHub returned an incomplete review-thread page cursor");
      }
      throw new Error("review threads exceeded the pagination cap; refusing to guess the unresolved count");
    },

    async unresolvedThreadTexts(repo, number) {
      checkRepo(repo);
      if (!Number.isInteger(number) || number <= 0) throw new RangeError(`not a pull request number: ${number}`);
      const [owner, name] = repo.split("/") as [string, string];
      const fields = "pageInfo{hasNextPage endCursor} nodes{id isResolved path line comments(first:1){nodes{body author{login}}} latest:comments(last:20){nodes{createdAt author{login}}}}";
      const found: UnresolvedThread[] = [];
      let cursor = "";
      for (let page = 0; page < 20; page++) {
        const query = cursor
          ? `query($owner:String!,$name:String!,$number:Int!,$cursor:String!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$cursor){${fields}}}}}`
          : `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){${fields}}}}}`;
        const out = await read(["api", "graphql", "-f", `query=${query}`, "-F", `owner=${owner}`, "-F", `name=${name}`, "-F", `number=${number}`, ...(cursor ? ["-f", `cursor=${cursor}`] : [])]);
        const threads = (JSON.parse(out) as any)?.data?.repository?.pullRequest?.reviewThreads;
        if (!Array.isArray(threads?.nodes)) throw new Error("GitHub returned an incomplete review-thread snapshot");
        for (const thread of threads.nodes) {
          if (thread?.isResolved === true) continue;
          found.push({
            ...(typeof thread.id === "string" ? { id: thread.id } : {}),
            path: String(thread.path ?? ""),
            line: Number.isSafeInteger(thread.line) ? thread.line : null,
            author: String(thread.comments?.nodes?.[0]?.author?.login ?? ""),
            body: String(thread.comments?.nodes?.[0]?.body ?? ""),
            latest: (thread.latest?.nodes ?? []).map((c: any) => ({ author: String(c?.author?.login ?? ""), createdAt: String(c?.createdAt ?? "") })),
          });
        }
        if (!threads.pageInfo?.hasNextPage) return found;
        cursor = String(threads.pageInfo.endCursor ?? "");
        if (!cursor) break;
      }
      throw new Error("review threads exceeded the pagination cap; refusing to list a partial set");
    },

    async merge(repo, number, head) {
      checkRepo(repo);
      if (!Number.isInteger(number) || number <= 0) throw new RangeError(`not a pull request number: ${number}`);
      if (!/^[0-9a-f]{40}$/i.test(head)) throw new RangeError(`not a commit SHA: ${JSON.stringify(head)}`);
      // The repository decides the strategy; a hardcoded --merge fails forever on a squash-only repository.
      const caps = JSON.parse(await run(["api", `repos/${repo}`])) as {
        allow_merge_commit?: boolean; allow_squash_merge?: boolean; allow_rebase_merge?: boolean;
      };
      const method = caps.allow_merge_commit ? "--merge"
        : caps.allow_squash_merge ? "--squash"
        : caps.allow_rebase_merge ? "--rebase"
        : null;
      if (!method) throw new Error(`${repo} allows no merge strategy`);
      await run(["pr", "merge", String(number), "--repo", repo, method, "--match-head-commit", head]);
    },
  };
}

/** `gh pr list` writes a GitHub App author as `app/<slug>`; the REST API and the configured actors use `<slug>[bot]`. */
const restLogin = (login: string): string => (login.startsWith("app/") ? `${login.slice(4)}[bot]` : login);

const BRANCH_ISSUE_RE = /^[a-z0-9][a-z0-9._-]*\/(\d+)(?:-|$)/i;
const GH_LIST_LIMIT = 500;

function collectIssueNumbersFromPr(pr: {
  headRefName?: string;
  closingIssuesReferences?: Array<{ number?: number }>;
}): number[] {
  const numbers = new Set<number>();
  for (const ref of pr.closingIssuesReferences ?? []) {
    if (Number.isSafeInteger(ref?.number) && ref.number! >= 1) numbers.add(ref.number!);
  }
  const branchMatch = BRANCH_ISSUE_RE.exec((pr.headRefName ?? "").trim());
  if (branchMatch) {
    const n = Number(branchMatch[1]);
    if (Number.isSafeInteger(n) && n >= 1) numbers.add(n);
  }
  return [...numbers];
}

function countIndependentStandingChanges(
  reviews: readonly ReviewInfo[],
  headSha: string,
  authorLogin: string,
  configuredLogins?: readonly string[],
): number {
  const headLower = headSha.toLowerCase();
  const authorLower = authorLogin.toLowerCase();
  if (configuredLogins && configuredLogins.length > 0) {
    return readReviews([...reviews], {
      head: headSha,
      authorActor: authorLogin,
      reviewerLogins: [...configuredLogins],
    }).standingChanges.length;
  }
  const latestByReviewer = new Map<string, ReviewInfo>();
  for (const review of reviews) {
    if (review.commitId.toLowerCase() !== headLower) continue;
    const login = review.authorLogin.toLowerCase();
    if (!login || login === authorLower) continue;
    if (review.state === "COMMENTED" || review.state === "PENDING") continue;
    const prev = latestByReviewer.get(login);
    if (!prev || review.submittedAt >= prev.submittedAt) {
      latestByReviewer.set(login, review);
    }
  }
  return [...latestByReviewer.values()].filter((r) => r.state === "CHANGES_REQUESTED").length;
}

/**
 * GitHub adapter for `scanWorkOrders` and `migrateBlockedWorksToOrders` (#917),
 * backed by the caller's `GhRunner` and sharing `ghWorkGitHub` fail-closed parsing.
 */
export function ghOrderScannerGitHub(
  run: GhRunner,
  options: { approvalLabel?: string; reviewerLogins?: readonly string[] } = {},
): OrderScannerGitHub & OrderMigrationGitHub {
  const approvalLabel = options.approvalLabel ?? "orca:approved";
  const workGh = ghWorkGitHub(run);

  async function readPrFeedback(repo: string, number: number): Promise<PrFeedbackSummary> {
    checkRepo(repo);
    if (!Number.isInteger(number) || number <= 0) throw new RangeError(`not a pull request number: ${number}`);
    const [pr, reviews, unresolvedComments, checks] = await Promise.all([
      workGh.pullRequest(repo, number),
      workGh.reviews(repo, number),
      workGh.unresolvedThreads!(repo, number),
      // Check reads supplement review feedback; a transient check query failure must not hide standing reviews or threads.
      workGh.checks!(repo, number).catch(() => []),
    ]);
    const headLower = pr.headSha.toLowerCase();
    const changeRequests = countIndependentStandingChanges(
      reviews,
      pr.headSha,
      pr.authorLogin,
      options.reviewerLogins,
    );
    const changesOnHead = reviews.filter(
      (r) => r.commitId.toLowerCase() === headLower && r.state === "CHANGES_REQUESTED",
    ).length;
    // Only an explicit `false` is a conflict: `null` means GitHub has not computed it yet.
    const conflicting = pr.mergeable === false;
    const failingChecks = failingCheckNames(checks);
    const reviewRound = changesOnHead > 0
      ? changesOnHead
      : unresolvedComments > 0 || conflicting || failingChecks.length > 0 ? 1 : 0;
    const actor = (login: string): string => login.toLowerCase().replace(/\[bot\]$/, "");
    const threads = unresolvedComments > 0 ? await workGh.unresolvedThreadTexts!(repo, number) : [];
    const written = [
      ...reviews.filter((r) => r.state === "CHANGES_REQUESTED").map((r) => ({ author: r.authorLogin, createdAt: r.submittedAt })),
      ...threads.flatMap((t) => t.latest ?? []),
    ].filter((c) => actor(c.author) !== actor(pr.authorLogin)).map((c) => Date.parse(c.createdAt)).filter(Number.isFinite);
    return {
      headSha: pr.headSha,
      state: pr.state,
      merged: pr.merged,
      authorLogin: pr.authorLogin,
      ...(written.length > 0 ? { newestFeedbackAt: new Date(Math.max(...written)).toISOString() } : {}),
      changeRequests,
      unresolvedComments,
      ...(conflicting ? { conflicting: true } : {}),
      ...(failingChecks.length > 0 ? { failingChecks } : {}),
      reviewRound,
    };
  }

  return {
    async listApprovedIssues(repo: string): Promise<ApprovedIssueCandidate[]> {
      checkRepo(repo);
      const [rawIssues, rawPrs] = await Promise.all([
        run([
          "issue", "list", "--repo", repo, "--state", "open", "--label", approvalLabel,
          "--json", "number,title,body,labels,comments,createdAt", "--limit", String(GH_LIST_LIMIT),
        ]),
        run([
          "pr", "list", "--repo", repo, "--state", "open",
          "--json", "number,headRefName,closingIssuesReferences", "--limit", String(GH_LIST_LIMIT),
        ]),
      ]);
      const issues = JSON.parse(rawIssues) as Array<{ number: number; title?: string; body?: string; labels?: Array<{ name?: string }>; comments?: Array<{ createdAt?: string; author?: { login?: string } }>; createdAt?: string }>;
      const prs = JSON.parse(rawPrs) as Array<{
        number: number; headRefName?: string;
        closingIssuesReferences?: Array<{ number?: number }>;
      }>;
      if (!Array.isArray(issues) || !Array.isArray(prs)) {
        throw new Error(`unexpected GitHub list response for ${repo}`);
      }
      if (issues.length >= GH_LIST_LIMIT) {
        throw new Error(`approved issue list truncated at limit ${GH_LIST_LIMIT} for ${repo}`);
      }
      if (prs.length >= GH_LIST_LIMIT) {
        throw new Error(`open pull request list truncated at limit ${GH_LIST_LIMIT} for ${repo}`);
      }
      const issuesWithPr = new Set<number>();
      for (const pr of prs) {
        for (const num of collectIssueNumbersFromPr(pr)) issuesWithPr.add(num);
      }
      const out: ApprovedIssueCandidate[] = [];
      for (const item of issues) {
        if (!Array.isArray(item.labels)) throw new Error(`issue labels unreadable: ${repo}#${item.number}`);
        const labels = item.labels.map((l) => String(l?.name ?? "")).filter(Boolean);
        if (labels.some((l) => l.toLowerCase() === "orca:backlog")) continue;
        const commentTimes = (item.comments ?? []).map((c) => String(c?.createdAt ?? "")).filter((t) => Number.isFinite(Date.parse(t)));
        const lastCommentAt = commentTimes.sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
        out.push({
          repo,
          number: item.number,
          title: item.title,
          labels,
          ...(typeof item.body === "string" ? { body: item.body } : {}),
          ...(lastCommentAt ? { lastCommentAt } : {}),
          comments: (item.comments ?? []).map((c) => ({ author: String(c?.author?.login ?? ""), createdAt: String(c?.createdAt ?? "") })),
          ...(typeof item.createdAt === "string" && item.createdAt.trim() ? { createdAt: item.createdAt.trim() } : {}),
          hasOpenPr: issuesWithPr.has(item.number),
        });
      }
      return out;
    },

    async listOpenPrs(repo: string): Promise<OpenPrCandidate[]> {
      checkRepo(repo);
      const raw = await run([
        "pr", "list", "--repo", repo, "--state", "open",
        "--json", "number,headRefOid,headRefName,author,isDraft,createdAt,labels,assignees,closingIssuesReferences", "--limit", String(GH_LIST_LIMIT),
      ]);
      const prs = JSON.parse(raw) as Array<{
        number: number; headRefOid?: string; headRefName?: string; author?: { login?: string }; isDraft?: boolean;
        createdAt?: string; labels?: Array<{ name?: string }>; assignees?: Array<{ login?: string }>;
        closingIssuesReferences?: Array<{ number?: number }>;
      }>;
      if (!Array.isArray(prs)) throw new Error(`unexpected PR list response for ${repo}`);
      if (prs.length >= GH_LIST_LIMIT) {
        throw new Error(`open pull request list truncated at limit ${GH_LIST_LIMIT} for ${repo}`);
      }
      return prs
        .filter((p) => !p.isDraft && typeof p.headRefOid === "string" && p.headRefOid.length > 0)
        .map((p) => ({
          repo,
          number: p.number,
          headSha: String(p.headRefOid),
          ...(typeof p.headRefName === "string" && p.headRefName.trim() ? { headRefName: p.headRefName.trim() } : {}),
          ...(typeof p.createdAt === "string" && p.createdAt.trim() ? { createdAt: p.createdAt.trim() } : {}),
          ...(Array.isArray(p.assignees)
            ? { assignees: p.assignees.map((a) => restLogin(String(a?.login ?? ""))).filter(Boolean) }
            : {}),
          closingIssues: collectIssueNumbersFromPr(p),
          authorLogin: restLogin(String(p.author?.login ?? "")),
          state: "open" as const,
          merged: false,
          labels: Array.isArray(p.labels) ? p.labels.map((l) => String(l?.name ?? "")).filter(Boolean) : [],
        }));
    },

    readPrFeedback,
    readPrReviews: workGh.reviews,

    async isIssueOpenAndApproved(repo: string, number: number): Promise<{ open: boolean; approved: boolean }> {
      checkRepo(repo);
      if (!Number.isInteger(number) || number <= 0) throw new RangeError(`not an issue number: ${number}`);
      const parsed = JSON.parse(await run([
        "issue", "view", String(number), "--repo", repo, "--json", "state,labels",
      ])) as { state?: string; labels?: Array<{ name?: string }> };
      if (!Array.isArray(parsed.labels)) throw new Error(`issue labels unreadable: ${repo}#${number}`);
      const labels = parsed.labels.map((l) => String(l?.name ?? "").toLowerCase()).filter(Boolean);
      return {
        open: String(parsed.state ?? "").toUpperCase() === "OPEN",
        approved: labels.includes(approvalLabel.toLowerCase()) && !labels.includes("orca:backlog"),
      };
    },
  };
}
