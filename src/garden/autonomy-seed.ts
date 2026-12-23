/**
 * Default autonomy level seeds for known colony agents.
 * Applied on first boot — agents not listed start at L0.
 *
 * L2 = trusted (code-change, review autonomous)
 * L1 = proving (code-change needs to earn trust)
 * L0 = approval required (default, not seeded)
 */
import colony from "../../data/colony.json";
import type { AutonomySeed } from "./autonomy-ladder";

interface SeedAgent {
  name: string;
  autonomy?: string;
}

/** Seeds from the roster: `autonomy: "trusted"` is L2 for code-change and review, `"proving"` is L1 for code-change. */
export function autonomySeedsFrom(agents: readonly SeedAgent[]): AutonomySeed[] {
  return agents.flatMap(({ name, autonomy }): AutonomySeed[] => {
    if (autonomy === "trusted") {
      return [
        { agentId: name, actionClass: "code-change", level: 2 },
        { agentId: name, actionClass: "review", level: 2 },
      ];
    }
    return autonomy === "proving" ? [{ agentId: name, actionClass: "code-change", level: 1 }] : [];
  });
}

export const DEFAULT_AUTONOMY_SEEDS: AutonomySeed[] = autonomySeedsFrom(colony.agents as SeedAgent[]);
