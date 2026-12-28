/**
 * Host-side publish fallback for the work loop.
 *
 * A work session is supposed to call the `publish` tool itself. Some models commit the change and then never
 * call it, so the work blocks with committed-but-unpublished work. After a session ends, the host checks the
 * work tree: if it is clean and has a commit that is not published (a new head for a revise, or a branch ahead
 * of base for a start-work), the host pushes the branch and, for a start-work, opens the pull request with the
 * author's identity. The reviewer gate is unchanged; this only performs the mechanical publish the model skipped.
 */

import type { StopCause } from "./consumer";
import { baseForRepo } from "./config";
import { gitWithGeneratedExcludes } from "./generated-excludes";
import type { Publisher } from "./publish";
import type { HostRunResult } from "./publish-run";
import type { WorkRecord } from "./store";

export interface PublishFallbackDeps {
  publish: Publisher;
  findPullRequest: (repo: string, branch: string) => Promise<{ number: number } | null>;
  issue: (repo: string, number: number) => Promise<{ title: string; body: string }>;
  /** The base branch used when the repository has no entry in `repoBases`. */
  base: string;
  /** Per-repository base branches (anima #372); a repository without an entry uses `base`. */
  repoBases?: Record<string, string>;
  /** Runs git in the work tree and returns stdout; must throw on a non-zero exit. */
  git: (cwd: string, args: string[]) => string;
  /** Apply the low worker's host-owned generated-file exclusions when checking cleanliness. */
  excludeGenerated?: boolean;
  /**
   * Host-derived verification of the exact branch diff (allowlisted tests, no shell, bounded timeout). A clean
   * committed branch at a terminal time or session limit is published only after it passes, and then as a marked
   * draft. Absent, throwing or failing means nothing is pushed: the work stays blocked (rfcclub/anima#1293).
   */
  verify?: (work: WorkRecord, issue: { title: string; body: string }) =>
    Promise<{ ok: true; summary: string } | { ok: false; reason: string }>;
  /**
   * Publishes an uncommitted tree: the host judges it, commits it from its own repository and opens a draft pull
   * request (publish-host.ts). Absent means a dirty tree is declined, as before. A limit-terminal session in
   * `deadline` or `max_reached` may use it: a start-work opens the pull request, a revise pushes onto the open one.
   * A revise that stops `done` with a dirty tree uses it too (rfcclub/anima#841): it made edits it never committed,
   * so letting the round finish as done would leave them unpublished and the pull request head unchanged.
   */
  hostPublish?: (input: {
    work: WorkRecord;
    stopCause: "deadline" | "max_reached" | "done";
    issue: { title: string; body: string };
    /** A revise commits onto the open pull request head and opens nothing (#712). Defaults to a start-work. */
    kind?: "start-work" | "revise";
    guard: () => Promise<void>;
  }) => Promise<HostRunResult>;
}

export interface PublishFallbackInput {
  work: WorkRecord;
  kind: "start-work" | "revise";
  stopCause: StopCause;
  /** The session ended the work at its time or session limit (a start-work job only). */
  limitTerminal?: boolean;
  /** Throws when this session no longer holds the work's lease or current generation; run before every write. */
  guard?: () => void;
  /**
   * The same check after the pending lease heartbeat has been answered; awaited right before every outbound write.
   * A client-side check cannot make lease ownership and a remote write atomic: a lease lost after this check and
   * before the write lands is not visible from here.
   */
  settledGuard?: () => Promise<void>;
}

export interface PublishFallbackResult {
  published: boolean;
  reason?: string;
  /**
   * The commit the host pushed, taken from its own push (the work branch head, or the host commit). Evidence is
   * collected against it, so a pull request head GitHub has not updated yet is not mistaken for a missing push
   * (rfcclub/anima#726).
   */
  pushedSha?: string;
  /** Set when the host itself committed and published: the commit, the tool output and the checks that ran. */
  host?: { sha: string; prOutput: string; checks: string[] };
  /** Set when the host pushed the branch but a pull request may not exist (SC-027). */
  hostPushed?: boolean;
  /** The host commit on the remote when `hostPushed` is true. */
  hostSha?: string;
}

/** SC-006: the tree was left uncommitted at the limit; the host judges, commits, pushes and opens the draft pull request. */
async function publishFromHost(deps: PublishFallbackDeps, input: PublishFallbackInput): Promise<PublishFallbackResult> {
  const { work, kind } = input;
  const guard = input.guard ?? (() => {});
  // The model may already have opened the pull request (SC-025): leave it to the normal flow, never open a second one.
  // A revise publishes onto that pull request, so its existence is the point, not a decline (#712).
  // A revise publishes onto the recorded head; without a verified head there is nothing to build on, and the host
  // publish would throw after the judge had already run (#712).
  if (kind === "revise" && !/^[0-9a-f]{40}$/.test(work.prHead?.toLowerCase() ?? "")) {
    return { published: false, reason: "a revise needs the recorded pull request head" };
  }
  if (kind !== "revise" && await deps.findPullRequest(work.repo, work.branch)) {
    return { published: false, reason: "pull request already exists" };
  }
  const issue = await deps.issue(work.repo, work.issue);
  const result = await deps.hostPublish!({
    work,
    stopCause: input.stopCause as "deadline" | "max_reached" | "done",
    kind,
    issue,
    guard: async () => { if (input.settledGuard) await input.settledGuard(); guard(); },
  });
  if (result.published) {
    return { published: true, pushedSha: result.sha, host: { sha: result.sha, prOutput: result.prOutput, checks: result.checks } };
  }
  // A pushed branch without a pull request is one recorded state, whether the pull request call failed or threw.
  if (result.pushed) {
    return { published: false, reason: "pr-create-failed (branch pushed)", hostPushed: true, ...(result.sha ? { hostSha: result.sha } : {}) };
  }
  return { published: false, reason: result.reason };
}

function isOk(out: string): boolean {
  try {
    return (JSON.parse(out) as { status?: unknown }).status === "ok";
  } catch {
    return false;
  }
}

/**
 * Only a clean tree can be published: uncommitted work is not the host's to guess at. The commit that is checked
 * is the one the push stages (`refs/heads/<work.branch>`), and HEAD must be on that branch. The base ref is read
 * from the author's git directory, so an author who moves it only causes a skipped publish (a false negative).
 */
export async function publishCommittedWork(
  deps: PublishFallbackDeps, input: PublishFallbackInput,
): Promise<PublishFallbackResult> {
  const { work, kind } = input;
  const guard = input.guard ?? (() => {});
  const beforeWrite = async () => { if (input.settledGuard) await input.settledGuard(); guard(); };
  const tree = `${work.root}/tree`;
  const statusArgs = ["status", "--porcelain", "--untracked-files=all"];
  const status = deps.excludeGenerated
    ? gitWithGeneratedExcludes(deps.git, tree, statusArgs)
    : deps.git(tree, statusArgs);
  if (status.trim() !== "") {
    // A start-work reaches the host publish only at a limit stop that ends the work. A revise stopped `done` over a
    // dirty tree is the same failure (rfcclub/anima#841): its edits are uncommitted, so the round cannot finish as
    // done with nothing pushed. Its pull request exists, so the host commit pushes onto it and opens nothing.
    const limitStop = input.limitTerminal === true &&
      (input.stopCause === "deadline" || input.stopCause === "max_reached");
    const dirtyDoneRevise = kind === "revise" && input.stopCause === "done";
    const hostMayPublish = deps.hostPublish && (limitStop || dirtyDoneRevise);
    if (!hostMayPublish) return { published: false, reason: "working tree is not clean" };
    return publishFromHost(deps, input);
  }

  const ref = `refs/heads/${work.branch}`;
  let onBranch: string;
  try {
    onBranch = deps.git(tree, ["symbolic-ref", "-q", "HEAD"]).trim();
  } catch {
    return { published: false, reason: "HEAD is detached, not on the work branch" };
  }
  if (onBranch !== ref) return { published: false, reason: "HEAD is not on the work branch" };

  const head = deps.git(tree, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
  if (!/^[0-9a-f]{40}$/i.test(head)) return { published: false, reason: "work branch is not a commit SHA" };

  if (kind === "revise") {
    if (!work.prHead || head.toLowerCase() === work.prHead.toLowerCase()) {
      return { published: false, reason: "no new commit since the reviewed head" };
    }
  } else {
    // A PR may already exist (the agent pushed/opened it but evidence was not collected yet): leave it to the
    // normal flow, which collects the evidence, instead of creating a second one.
    if (await deps.findPullRequest(work.repo, work.branch)) {
      return { published: false, reason: "pull request already exists" };
    }
    const base = baseForRepo(deps.repoBases, deps.base, work.repo);
    const ahead = Number(deps.git(tree, ["rev-list", "--count", ref, "--not", base]).trim());
    if (!Number.isInteger(ahead) || ahead <= 0) return { published: false, reason: "no commit ahead of base" };
  }

  // A terminal limit publishes a verified change as a marked draft; any other stop keeps the ordinary path.
  const terminalDraft = kind === "start-work" && input.limitTerminal === true &&
    (input.stopCause === "deadline" || input.stopCause === "max_reached");
  let issueText: { title: string; body: string } | undefined;
  let verified = "";
  if (terminalDraft) {
    issueText = await deps.issue(work.repo, work.issue);
    if (typeof deps.publish.openDraftPr !== "function") return { published: false, reason: "draft-unavailable: the publisher cannot open a draft" };
    if (!deps.verify) return { published: false, reason: "verification-unavailable: no host verification is configured" };
    let outcome: Awaited<ReturnType<NonNullable<PublishFallbackDeps["verify"]>>>;
    try {
      outcome = await deps.verify(work, issueText);
    } catch {
      return { published: false, reason: "verification-failed: the check could not run" };
    }
    if (!outcome.ok) return { published: false, reason: `verification-failed: ${outcome.reason.slice(0, 300)}` };
    verified = outcome.summary.slice(0, 300);
  }

  await beforeWrite();
  // The publisher stages the branch itself and knows the commit it staged; that commit is what the push landed, so
  // evidence is collected against it rather than against a second read of the branch (#726).
  const pushBranch = deps.publish.pushWorkBranch;
  const pushed = pushBranch
    ? await pushBranch.call(deps.publish, work, beforeWrite)
    : { output: await deps.publish(work, { action: "push" }, beforeWrite), sha: undefined };
  if (!isOk(pushed.output)) return { published: false, reason: `push failed: ${pushed.output.slice(0, 300)}` };

  if (kind === "start-work") {
    const issue = issueText ?? await deps.issue(work.repo, work.issue);
    const issueTitle = issue.title.trim();
    let title: string;
    let body: string;
    if (terminalDraft) {
      title = `[Host-published draft] ${issueTitle}`.trim().slice(0, 200) || `Host-published draft for issue #${work.issue}`;
      body = `Closes #${work.issue}\n\nPublished by the work host as a draft, not by the author agent. The session stopped at its ${input.stopCause} limit. Work id: ${work.workId}\n\nVerification: ${verified}\n\nReview this draft before marking it ready.`;
    } else {
      title = issueTitle.slice(0, 200) || `Work for issue #${work.issue}`;
      const base = baseForRepo(deps.repoBases, deps.base, work.repo);
      let subjects = "";
      try {
        const log = deps.git(tree, ["log", "--format=%s", "--max-count=20", ref, "--not", base]).trim();
        subjects = log.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => `- ${l}`).join("\n");
      } catch { /* the description still names the issue */ }
      body = `Closes #${work.issue}\n\nAutomated publish fallback: the session committed the change but did not call publish.`
        + (subjects ? `\n\nCommits:\n${subjects}` : "")
        + "\n\nThe author can replace this text with the publish edit_pr action (keep the Closes #<issue> line).";
    }
    await beforeWrite();
    // The draft flag is host-only: the model's open_pr ignores it, so the draft goes through the host's own method.
    const prOut = terminalDraft
      ? await deps.publish.openDraftPr(work, { title, body }, beforeWrite)
      : await deps.publish(work, { action: "open_pr", title, body }, beforeWrite);
    if (!isOk(prOut)) return { published: false, reason: `open_pr failed: ${prOut.slice(0, 300)}` };
  }
  // The commit the push staged is the one the evidence check waits for: never what GitHub reports (rfcclub/anima#726).
  // A publisher that does not report the staged commit (a plain-function fake) leaves the branch head as the answer.
  return { published: true, pushedSha: pushed.sha ?? head };
}
