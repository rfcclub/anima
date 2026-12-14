/**
 * Who the order lane works for: the configured authors, then every other agent with a GitHub App, so work and claims
 * are not limited to the few pinned authors. How many run at once is unchanged (ANIMA_WORK_ORDER_CONCURRENCY).
 */
import registry from "../../data/github-apps.json";
import { authorActorsByAgent } from "./evidence";

/** Not run by the lane: the orchestrator, and an agent kept on another repository. */
export const DEFAULT_LANE_EXCLUDED = ["aria", "coda"] as const;

export interface LaneAgents {
  /** The configured authors only: an `assigned:` or `claimed:` label naming anyone else still holds the issue. */
  authors: string[];
  /** Everyone the worker runs, configured authors first. */
  agents: string[];
  /** The GitHub login each agent's pull requests carry. */
  actors: Record<string, string>;
}

export function laneAgents(
  config: { author: string; authorActor: string; extraAuthors?: Array<{ agent: string; actor?: string }> },
  env: Record<string, string | undefined> = process.env,
  apps: Record<string, { slug: string }> = registry,
): LaneAgents {
  const authors = [config.author, ...(config.extraAuthors ?? []).map((extra) => extra.agent)];
  const listed = env.ANIMA_WORK_ORDER_EXCLUDE;
  const excluded = new Set<string>(
    listed === undefined ? DEFAULT_LANE_EXCLUDED : listed.split(",").map((name) => name.trim().toLowerCase()).filter(Boolean),
  );
  const added = Object.keys(apps).filter((agent) => !authors.includes(agent) && !excluded.has(agent));
  return {
    authors,
    agents: [...authors, ...added],
    actors: {
      ...Object.fromEntries(added.map((agent) => [agent, `${apps[agent]!.slug}[bot]`])),
      ...authorActorsByAgent(config),
    },
  };
}
