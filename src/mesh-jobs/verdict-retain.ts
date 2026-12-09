import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadRoomConfig } from "../config/types";
import { COLONY_BANK, retainVerdict, type RetainConclusionOptions } from "../memory/hindsight-retain";

/** A landed review's verdict, as the consumer hands it over. */
export interface ReviewVerdict {
  agent: string;
  repo: string;
  pr: number;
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
 * Retains a landed review's verdict to Hindsight (rfcclub/anima#664), gated per agent on
 * `memory.hindsightBank`.
 *
 * A room that did not opt in is not retained anywhere: no network call is made at all. A proposal
 * review is a collective conclusion, so the verdict also reaches the colony bank; the repository
 * bank is never a destination, which `retainVerdict` enforces. `retainVerdict` never throws, so a
 * Hindsight outage cannot change a review's outcome, and only the short conclusion is sent — never
 * the review transcript.
 */
export function reviewVerdictRetainer(
  roomsDir: string,
  options: ReviewVerdictRetainerOptions = {},
): (input: ReviewVerdict) => Promise<void> {
  return async ({ agent, repo, pr, verdict, conclusion }) => {
    let bank: string | undefined;
    try {
      const configPath = join(roomsDir, agent, "config.yaml");
      if (!existsSync(configPath)) return;
      bank = loadRoomConfig(readFileSync(configPath, "utf-8")).memory?.hindsightBank;
    } catch {
      return; // an unreadable room config is no opt-in
    }
    if (!bank) return;
    await retainVerdict({
      agent,
      agentBank: bank,
      colonyBank: COLONY_BANK,
      verdict,
      subject: `${repo}#${pr}`,
      conclusion,
      context: "proposal review verdict",
      tags: ["review-verdict"],
      ...options,
    });
  };
}
