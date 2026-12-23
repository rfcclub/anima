/**
 * The review a turn wrote as text (#725). Both the child process and the job consumer need to recognise it: the
 * child to keep it as the turn's final answer, the consumer to post it for an agent that never called the tool.
 * No imports, so either side can use it without pulling in the other.
 */

/** The verdict a review text carries; the three GitHub review events. */
export type ReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";

/**
 * One verdict line: a standalone verdict word, optionally written as `Verdict: <word>` (with optional markdown
 * emphasis), which is how reviewer agents format the first line after their signature. Prose with a verdict word
 * inside it never matches.
 */
const VERDICT_LINE = /^(?:\*\*|__)?(?:[Vv]erdict\s*:\s*)?(?:\*\*|__)?\s*(APPROVE|REQUEST_CHANGES|COMMENT)\s*(?:\*\*|__)?\s*$/;

function parseVerdictLine(line: string): ReviewEvent | null {
  const match = VERDICT_LINE.exec(line.trim());
  return match ? (match[1] as ReviewEvent) : null;
}

/**
 * The review the agent wrote as plain text, if it is one this job may post: a first line
 * `Reviewer: <agent>` naming exactly the claiming agent, and one standalone verdict line naming the event.
 * The text is returned unchanged — the host never writes or edits review content — with only the verdict read out.
 *
 * Prose is not a verdict: a sentence such as "I cannot approve while the check is pending" must not be posted as
 * APPROVE, and a text carrying two different verdicts is ambiguous and refused.
 */
export function parseReviewText(text: string | undefined, agent: string): { event: ReviewEvent; body: string } | null {
  if (typeof text !== "string" || text === "") return null;
  const lines = text.split("\n");
  // The Reviewer line is the review's signature (`findReview` reads it at the start of the body), so it is the
  // first line that carries anything. The identity is exact: `Reviewer: <agent>-x` is not a review by `<agent>`.
  const name = agent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const signature = new RegExp(`^\\s*Reviewer:\\s*${name}\\s*$`, "i");
  const firstContent = lines.find((line) => line.trim() !== "");
  if (firstContent === undefined || !signature.test(firstContent)) return null;
  // The verdict sits at the prescribed position: the first line with content after the signature. A standalone
  // verdict line anywhere else (a quoted finding, or a verdict after prose) is not this review's verdict.
  const signatureAt = lines.indexOf(firstContent);
  const verdictAt = lines.findIndex((line, index) => index > signatureAt && line.trim() !== "");
  if (verdictAt === -1) return null;
  const verdict = parseVerdictLine(lines[verdictAt]!);
  if (!verdict) return null;
  // A further standalone verdict line naming a different event makes the text ambiguous, so it is refused rather
  // than guessed at; repeating the same verdict is the same event.
  const others = lines.slice(verdictAt + 1).map(parseVerdictLine).filter((other): other is ReviewEvent => other !== null && other !== verdict);
  if (others.length > 0) return null;
  return { event: verdict, body: text };
}

/**
 * The GitHub review event a reviewer's body actually asks for. GitHub treats a COMMENTED review as non-blocking,
 * so a review that declares a REQUEST_CHANGES verdict in its prescribed verdict line must be posted as
 * REQUEST_CHANGES rather than COMMENT (or APPROVE). The body text itself is never altered.
 */
export function reviewEventForBody(event: ReviewEvent, body: string): ReviewEvent {
  if (event === "REQUEST_CHANGES") return event;
  const lines = body.split("\n");
  const firstContentAt = lines.findIndex((line) => line.trim() !== "");
  if (firstContentAt < 0) return event;
  const hasReviewerLine = /^\s*reviewer\s*:/i.test(lines[firstContentAt]!);
  const verdictAt = hasReviewerLine
    ? lines.findIndex((line, index) => index > firstContentAt && line.trim() !== "")
    : firstContentAt;
  if (verdictAt < 0 || parseVerdictLine(lines[verdictAt]!) !== "REQUEST_CHANGES") return event;
  return "REQUEST_CHANGES";
}

/**
 * The review text a headless review child printed on stdout (#725). The child writes the turn's final answer
 * followed by one newline as its frame; that frame newline is removed and nothing else, so the host posts the
 * agent's text with its own leading and trailing whitespace intact.
 */
export function reviewStdoutText(stdout: string): string {
  return stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
}

/** One tool call a talk turn made, as the CLI records it: what was asked and what came back. */
export interface ToolCallRecord {
  name: string;
  arguments: string;
  result: string;
  blocked: boolean;
}

/** The repository a GitHub call works on when it names none; the tool's own default. */
const DEFAULT_REPO = "rfcclub/anima";

/**
 * True when these tool calls contain a successful `anima_github action=review` for this repository (and, when
 * known, this pull request). The text prefix `[anima_github]` is not evidence: a read of the review threads, a
 * refused review or a review on another pull request all produce one (#725).
 */
export function postedReview(
  calls: readonly ToolCallRecord[],
  target: { repo: string; pr?: number },
): boolean {
  return calls.some((call) => {
    if (call.name !== "anima_github" || call.blocked) return false;
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(call.arguments) as Record<string, unknown>;
    } catch {
      return false;
    }
    if (args.action !== "review") return false;
    const repo = typeof args.repo === "string" ? args.repo : DEFAULT_REPO;
    if (repo !== target.repo) return false;
    if (target.pr !== undefined && Number(args.pr) !== target.pr) return false;
    try {
      const out = JSON.parse(call.result) as { status?: unknown };
      return out.status === "ok";
    } catch {
      return false;
    }
  });
}

/**
 * What a review turn reports as its final answer, given the answer it first wrote and the answer to the one
 * re-ask to post it. A well-formed review the agent wrote must survive that re-ask: a reply that only talks about
 * posting it would otherwise replace the review and lose it (#725).
 */
export function reviewFinalText(input: {
  agent: string;
  /** The turn's first text answer. */
  first: string;
  /** The answer to the one re-ask to post the review. */
  retry: string;
  /** True when the re-ask really posted a review for this job, so a review is on GitHub whatever the text says. */
  posted: boolean;
}): string {
  // A review is reported exactly as the agent wrote it: the host never edits review content, so a chosen answer is
  // returned unchanged rather than trimmed for submission (#725).
  const first = input.first;
  const retry = input.retry;
  const blank = (text: string) => text.trim() === "";
  if (input.posted) return blank(retry) ? first : retry;
  if (parseReviewText(retry, input.agent)) return retry;
  if (parseReviewText(first, input.agent)) return first;
  return blank(retry) ? first : retry;
}

/**
 * The short conclusion a review text states: its body without the `Reviewer:` signature and the
 * standalone verdict line. A Hindsight bank gets this conclusion, never the review transcript.
 * "" when the text is not this agent's review or states nothing beyond the verdict.
 */
export function reviewConclusion(text: string, agent: string): string {
  if (!parseReviewText(text, agent)) return "";
  const lines = text.split("\n");
  const name = agent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const signature = new RegExp(`^\\s*Reviewer:\\s*${name}\\s*$`, "i");
  const signatureAt = lines.findIndex((line) => signature.test(line));
  const rest = lines.slice(signatureAt + 1);
  // The verdict sits at the first line with content after the signature; the body is what follows it.
  const verdictAt = rest.findIndex((line) => line.trim() !== "");
  if (verdictAt < 0) return "";
  return rest.slice(verdictAt + 1).join("\n").trim();
}
