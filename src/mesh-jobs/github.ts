import type { GitHubReader, PullRequestReview } from "./consumer";

/** Runs `gh <args>` and returns stdout; throws on a non-zero exit. */
export type GhRunner = (args: string[]) => Promise<string>;

/** Read-only GitHub access through the `gh` CLI (already logged in for request-review.sh). */
export function ghReader(run: GhRunner): GitHubReader {
  return {
    async pullRequest(repo, n) {
      const pr = JSON.parse(await run(["pr", "view", String(n), "--repo", repo, "--json", "headRefOid,baseRefName,state,mergedAt,title,body,author"])) as {
        headRefOid: string; baseRefName?: unknown; state: unknown; mergedAt: unknown; title: string; body: string | null; author: { login: string };
      };
      if (!["OPEN", "CLOSED", "MERGED"].includes(String(pr.state)) ||
          !(pr.mergedAt === null || (typeof pr.mergedAt === "string" && pr.mergedAt.length > 0))) {
        throw new Error("GitHub pull request state or mergedAt is missing or invalid");
      }
      const baseRef = typeof pr.baseRefName === "string" && pr.baseRefName.trim() ? pr.baseRefName.trim() : undefined;
      return {
        headSha: pr.headRefOid, state: pr.state === "OPEN" ? "open" : "closed",
        merged: pr.state === "MERGED" || pr.mergedAt !== null,
        title: pr.title, body: pr.body ?? "", author: pr.author.login,
        ...(baseRef ? { baseRef } : {}),
      };
    },
    async diff(repo, n) {
      return run(["pr", "diff", String(n), "--repo", repo]);
    },
    async issue(repo, n) {
      const issue = JSON.parse(await run(["issue", "view", String(n), "--repo", repo, "--json", "title,body,labels"])) as {
        title: string; body: string | null; labels?: Array<{ name?: string }>;
      };
      // A response without a labels array is an unknown, not "no labels": the dispatcher would run a first
      // session on an issue it may have been assigned away from. Absent labels fail closed (rfcclub/anima#733).
      if (!Array.isArray(issue.labels)) throw new Error(`issue labels unreadable: ${repo}#${n}`);
      return { title: issue.title, body: issue.body ?? "", labels: issue.labels.map((label) => String(label?.name ?? "")).filter(Boolean) };
    },
    async issueState(repo, n) {
      const issue = JSON.parse(await run(["api", `repos/${repo}/issues/${n}`])) as {
        title: string; body: string | null; labels: Array<{ name?: string }>; user?: { login?: string };
      };
      const out = await run(["api", `repos/${repo}/issues/${n}/comments?per_page=100`, "--paginate", "--jq", ".[]"]);
      const comments = out.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as {
        id: number; body: string; user?: { login?: string }; updated_at?: string; html_url?: string;
      });
      return {
        title: String(issue.title ?? ""),
        body: String(issue.body ?? ""),
        labels: (issue.labels ?? []).map((label) => String(label.name ?? "")).filter(Boolean),
        authorLogin: String(issue.user?.login ?? ""),
        comments: comments.map((comment) => ({
          id: Number(comment.id),
          body: String(comment.body ?? ""),
          author: String(comment.user?.login ?? ""),
          updatedAt: String(comment.updated_at ?? ""),
          url: String(comment.html_url ?? ""),
        })),
      };
    },
    async repositoryVisibility(repo) {
      // The audience of a verdict, so the colony bank only ever holds a public conclusion (#664). Anything
      // other than an explicit "public" is not public: a read failure is `unknown`, never a grant.
      try {
        const raw = await run(["api", `repos/${repo}`, "--jq", ".visibility"]);
        const visibility = raw.trim().toLowerCase();
        return visibility === "public" || visibility === "private" || visibility === "internal"
          ? visibility
          : "unknown";
      } catch {
        return "unknown";
      }
    },
    async reviews(repo, n) {
      const out = await run([
        "api", `repos/${repo}/pulls/${n}/reviews`, "--paginate",
        "--jq", ".[] | {commitId: .commit_id, body: .body, submittedAt: .submitted_at, url: .html_url, authorType: .user.type}",
      ]);
      return out.split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Partial<PullRequestReview> & { submittedAt: string | null })
        // A pending (unsubmitted) review has no submitted_at and is not evidence.
        .filter((review): review is PullRequestReview => typeof review.submittedAt === "string" && typeof review.commitId === "string");
    },
  };
}

/**
 * How long a pipe drain may wait after the child is gone. A process that forks (a shell wrapper, a pager) leaves a
 * grandchild holding the write end past the kill, so a drain that waits for the pipe to close never returns.
 */
const DRAIN_GRACE_MS = 250;

/**
 * Reads a pipe while it runs and settles with the text read so far. The read starts immediately so the child never
 * blocks on a full pipe, and `settle` bounds the wait for the closing write end.
 */
function drainPipe(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let closed = false;
  const done = (async () => {
    try {
      for (;;) {
        const { done: ended, value } = await reader.read();
        if (ended) break;
        text += decoder.decode(value, { stream: true });
      }
    } catch { /* the pipe died with the child */ }
    closed = true;
  })();
  return {
    async settle(graceMs: number): Promise<string> {
      await Promise.race([done, Bun.sleep(graceMs)]);
      // The write end outlived the child: stop reading and keep what arrived instead of gating the result on it.
      if (!closed) await reader.cancel().catch(() => {});
      return text;
    },
  };
}

/** Production runner: spawns `gh` with a timeout. */
export function spawnGh(ghPath = Bun.which("gh") ?? "/opt/homebrew/bin/gh", timeoutMs = 60_000): GhRunner {
  return async (args) => {
    const proc = Bun.spawn([ghPath, ...args], { stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
    const out = drainPipe(proc.stdout);
    const err = drainPipe(proc.stderr);
    const code = await proc.exited;
    // A grandchild that inherited the pipes survives the kill, so the drains are bounded rather than awaited outright
    // (rfcclub/anima#426 review).
    const [stdout, stderr] = await Promise.all([out.settle(DRAIN_GRACE_MS), err.settle(DRAIN_GRACE_MS)]);
    if (code !== 0) {
      // 143 is how Bun's spawn timeout kills the child, and it is the only reason gh dies that way here. The kill is
      // reported as a timeout even when gh had already written progress or a warning to stderr: an `exited 143: ...`
      // string would not be recognised as an outage (rfcclub/anima#426 review).
      if (code === 143) {
        const said = stderr.trim().slice(0, 200);
        throw new Error(`gh ${args.slice(0, 2).join(" ")} timed out after ${timeoutMs}ms${said ? `: ${said}` : ""}`);
      }
      throw new Error(`gh ${args.slice(0, 2).join(" ")} exited ${code}: ${stderr.trim().slice(0, 200)}`);
    }
    return stdout;
  };
}
