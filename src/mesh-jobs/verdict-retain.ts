import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadRoomConfig } from "../config/types";
import { retainBankFor, retainVerdict, type RetainConclusionOptions } from "../memory/hindsight-retain";

/**
 * What a review decided on. A `proposal` review is a decision about an intent of record, which is
 * the colony's business; a `change` review is about one pull request's code.
 */
export type ReviewKind = "proposal" | "change";

/**
 * A repository's visibility, as GitHub reports it. `unknown` is not "public": a visibility that
 * could not be read fails closed, because sharing a private repository's verdict with the colony
 * cannot be undone.
 */
export type RepoVisibility = "public" | "private" | "internal" | "unknown";

/** A landed review's verdict, as the consumer hands it over. */
export interface ReviewVerdict {
  agent: string;
  repo: string;
  /** The pull request or issue the review was posted on. */
  number: number;
  /** `pr` for a change review, `issue` for a proposal (intent) review. */
  on: "pr" | "issue";
  /** What the review decided on. */
  kind: ReviewKind;
  /** The repository's visibility; `unknown` fails closed and never reaches the colony. */
  visibility: RepoVisibility;
  verdict: string;
  conclusion: string;
}

export interface ReviewVerdictRetainerOptions {
  configPath?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  log?: RetainConclusionOptions["log"];
}

/**
 * Whether this verdict is a collective conclusion the colony bank may hold.
 *
 * Two independent conditions, both required: the review decided on a proposal (not on one pull
 * request's code), and the repository is public. A verdict on a private repository is that agent's
 * own learning and never the colony's, whatever kind of review it was.
 */
export function isCollectiveVerdict(kind: ReviewKind | undefined, visibility: RepoVisibility | undefined): boolean {
  return kind === "proposal" && visibility === "public";
}

/**
 * Retains a landed review's verdict to Hindsight (rfcclub/anima#664), gated per agent on the
 * outbound consent in her room (`memory.hindsightRetain: true` plus her exact `anima-<agent>` bank).
 *
 * A room that did not opt in is not retained anywhere: no network call is made at all, so a
 * recall-only room behaves exactly as before. A collective verdict — a proposal review of a public
 * repository — also reaches the colony bank; an ordinary pull-request verdict, or one on a private
 * repository, never does. The repository bank is never a destination, which `retainVerdict`
 * enforces. `retainVerdict` never throws, so a Hindsight outage cannot change a review's outcome,
 * and only the short conclusion is sent — never the review transcript.
 */
export function reviewVerdictRetainer(
  roomsDir: string,
  options: ReviewVerdictRetainerOptions = {},
): (input: ReviewVerdict) => Promise<void> {
  return async ({ agent, repo, number, verdict, conclusion, kind, visibility }) => {
    let bank: string | undefined;
    try {
      const configPath = join(roomsDir, agent, "config.yaml");
      if (!existsSync(configPath)) return;
      bank = retainBankFor(agent, loadRoomConfig(readFileSync(configPath, "utf-8")).memory);
    } catch {
      return; // an unreadable room config is no opt-in
    }
    if (!bank) return;
    await retainVerdict({
      agent,
      agentBank: bank,
      collective: isCollectiveVerdict(kind, visibility),
      verdict,
      subject: `${repo}#${number}`,
      conclusion,
      context: kind === "proposal" ? "proposal review verdict" : "review verdict",
      tags: ["review-verdict"],
      ...options,
    });
  };
}
